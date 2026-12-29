import fs from "node:fs";
import path from "node:path";
import {
  commandTimeoutMsFromEnv,
  isolationModeFromEnv,
  loadContextConfig,
  loadCustomTools,
  loadIsolationConfig,
  loadYamlFile,
  type ModelAdapter,
  type ReportContext,
  type RunResult,
  type RunTaskOptions,
  type RuntimeDeps,
  resumeTask,
  runTask,
  SessionSearchService,
  type SessionState,
  SessionStateSchema,
  type TaskSpec,
  TaskSpecSchema,
} from "@likewater/core";
import { HarnessLibrary } from "@likewater/harness";
import {
  allModelsUnavailableMessage,
  cassetteModeFromEnv,
  createModelAdapter,
  type FakeStep,
  findModelConfig,
  isCircuitBreakerOpen,
  isFakeModelEnv,
  loadModelsConfigWithOverrides,
  type ModelConfig,
  type ModelPartition,
  type PricingOverrideFile,
  partitionAvailableModels,
  resolveEffectivePricing,
} from "@likewater/models";
import { loadModelBlendedScores } from "./benchmarks.js";
import { loadScoringConfig, type ScoringConfig } from "./config.js";
import { Estimator, ruleEstimate } from "./estimator.js";
import {
  type HandoffConfig,
  type HandoffHistoryState,
  loadAgentScores,
  loadHandoffConfig,
  routeTaskWithHandoff,
} from "./handoff.js";
import { loadObservedLatency, refreshObservedLatency } from "./latency.js";
import { Reporter } from "./reporter.js";
import { routeTask } from "./router.js";
import { loadCalibration, recomputeScores } from "./scoring.js";

export type AdapterStage = "estimate" | "execute" | "report";

export type AdapterFactory = (
  modelId: string,
  context: { stage: AdapterStage; task: TaskSpec; taskDir: string; config: ModelConfig },
) => ModelAdapter;

export interface PipelineOptions {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  fake?: boolean;
  adapterFactory?: AdapterFactory;
  solutionDirName?: string;
  /** Optional random source for estimator exploration (tests / determinism). */
  rng?: () => number;
  /** Optional clock injected into pricing/night-discount evaluation. */
  now?: () => Date;
  /** Explicit external pricing override file (defaults to data/pricing-override.yaml). */
  pricingOverridePath?: string;
  /** Optional local session search service override (tests / CLI reuse). */
  sessionSearch?: SessionSearchService;
}

export interface PipelineRunOptions extends Omit<RunTaskOptions, "rootDir" | "task" | "taskDir"> {
  task?: TaskSpec;
  taskDir?: string;
  taskPath?: string;
  /** Path to a persisted session.json to resume from. */
  resumePath?: string;
  /** Absolute turn cap for a resumed run (defaults to session.turns + harness.maxTurns). */
  maxTurns?: number;
  recompute?: boolean;
  /** Explicit session search scope override ("all" must be explicitly enabled via config/task/CLI). */
  sessionScopeMode?: "workspace" | "all";
  /** Explicit project label for session scope (CLI --project / task.project). */
  project?: string;
}

export function loadTaskFile(taskPath: string): {
  task: TaskSpec;
  taskDir: string;
  taskPath: string;
} {
  const resolved = path.resolve(taskPath);
  if (!fs.existsSync(resolved)) throw new Error(`Task file not found: ${resolved}`);
  const raw = loadYamlFile<unknown>(resolved);
  const task = TaskSpecSchema.parse(raw);
  return { task, taskDir: path.dirname(resolved), taskPath: resolved };
}

function collectSolutionFiles(dir: string, base = dir): Array<{ rel: string; content: string }> {
  if (!fs.existsSync(dir)) return [];
  const out: Array<{ rel: string; content: string }> = [];
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSolutionFiles(full, base));
    } else if (entry.isFile()) {
      out.push({
        rel: path.relative(base, full).split(path.sep).join("/"),
        content: fs.readFileSync(full, "utf8"),
      });
    }
  }
  return out;
}

export function fakeEstimateStep(
  task: TaskSpec,
  config: ModelConfig,
  scoring: ScoringConfig,
  observedLatency?: import("./latency.js").ObservedLatencyFile,
  now?: Date,
): FakeStep {
  const estimate = ruleEstimate(task, {
    modelConfig: config,
    routerConfig: scoring.router,
    ...(observedLatency ? { observedLatency } : {}),
    ...(now ? { now } : {}),
  });
  return { object: estimate, usage: { inputTokens: 180, outputTokens: 120 } };
}

export function fakeExecutionScript(taskDir: string, solutionDirName = "solution"): FakeStep[] {
  const files = collectSolutionFiles(path.join(taskDir, solutionDirName));
  const steps: FakeStep[] = [];
  steps.push({ toolCalls: [{ name: "list_dir", arguments: { path: "." } }] });
  if (files.length > 0) {
    steps.push({
      toolCalls: files.map((file) => ({
        name: "write_file",
        arguments: { path: file.rel, content: file.content },
      })),
    });
    steps.push({ text: "Done. Applied the reference solution files." });
  } else {
    steps.push({
      text: "Done. Fake model has no reference solution script for this task.",
    });
  }
  return steps;
}

export class Pipeline {
  readonly rootDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fake: boolean;
  readonly scoring: ScoringConfig;
  readonly models: ReturnType<typeof loadModelsConfigWithOverrides>["config"];
  readonly pricingOverride?: PricingOverrideFile;
  readonly library: HarnessLibrary;
  readonly sessionSearch?: SessionSearchService;
  /** Optional handoff config (default disabled: legacy routing unchanged). */
  readonly handoff: HandoffConfig;
  private readonly adapterFactory?: AdapterFactory;
  private readonly solutionDirName: string;
  private readonly rng?: () => number;
  private readonly now?: () => Date;
  private readonly warnedUnavailable = new Set<string>();

  constructor(options: PipelineOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.env = options.env ?? process.env;
    this.fake = options.fake ?? isFakeModelEnv(this.env);
    this.scoring = loadScoringConfig(this.rootDir);
    this.handoff = loadHandoffConfig(this.rootDir);
    const loadedModels = loadModelsConfigWithOverrides(
      path.join(this.rootDir, "models", "models.yaml"),
      {
        rootDir: this.rootDir,
        ...(options.pricingOverridePath ? { overridePath: options.pricingOverridePath } : {}),
      },
    );
    this.models = loadedModels.config;
    this.pricingOverride = loadedModels.override;
    this.library = new HarnessLibrary({
      dir: path.join(this.rootDir, "harnesses"),
      extraToolNames: loadCustomTools(this.rootDir).map((def) => def.name),
    });
    this.sessionSearch =
      options.sessionSearch ?? new SessionSearchService({ rootDir: this.rootDir, env: this.env });
    this.adapterFactory = options.adapterFactory;
    this.solutionDirName = options.solutionDirName ?? "solution";
    this.rng = options.rng;
    this.now = options.now;
  }

  modelConfig(modelId: string): ModelConfig {
    return findModelConfig(this.models, modelId);
  }

  /** Partition configured models into live-usable and missing-credential sets. */
  modelAvailability(): ModelPartition {
    return partitionAvailableModels(this.models.models, this.env, {
      fake: this.fake,
      cassetteMode: cassetteModeFromEnv(this.env),
    });
  }

  warnUnavailableModels(partition: ModelPartition): void {
    for (const info of partition.unavailable) {
      const key = `${info.model.id}:${info.availability.missingEnv.join(",")}`;
      if (this.warnedUnavailable.has(key)) continue;
      this.warnedUnavailable.add(key);
      console.warn(
        `Warning: model ${info.model.id} (provider ${info.availability.provider}) is unavailable: missing env ${info.availability.missingEnv.join(", ")}; excluding it from routing/eval.`,
      );
    }
  }

  private requireAvailableModels(): ModelPartition {
    const partition = this.modelAvailability();
    this.warnUnavailableModels(partition);
    if (partition.available.length === 0) {
      throw new Error(allModelsUnavailableMessage(partition.unavailable));
    }
    // Exclude providers whose circuit breaker is currently open. If every
    // available model is tripped, keep them (the adapter will fast-fail with a
    // clear message rather than the router failing with "no models").
    const healthy: ModelConfig[] = [];
    for (const model of partition.available) {
      const breaker = isCircuitBreakerOpen(model);
      if (breaker.open) {
        const key = `${model.id}:circuit-open`;
        if (!this.warnedUnavailable.has(key)) {
          this.warnedUnavailable.add(key);
          console.warn(
            `Warning: model ${model.id} (provider ${model.provider}) skipped: circuit breaker open after repeated failures; retry in ${Math.ceil((breaker.retryAfterMs ?? 0) / 1000)}s.`,
          );
        }
        continue;
      }
      healthy.push(model);
    }
    return {
      available: healthy.length > 0 ? healthy : partition.available,
      unavailable: partition.unavailable,
    };
  }

  private selectRoleModel(role: "estimator" | "reporter", configuredId: string): ModelConfig {
    const partition = this.requireAvailableModels();
    const exact = partition.available.find((model) => model.id === configuredId);
    if (exact) return exact;
    const unavailable = partition.unavailable.find((info) => info.model.id === configuredId);
    const missing = unavailable
      ? ` (missing ${unavailable.availability.missingEnv.join(", ")})`
      : "";
    const tierOrder =
      role === "estimator" ? ["cheap", "medium", "strong"] : ["strong", "medium", "cheap"];
    const fallback = [...partition.available].sort((a, b) => {
      const aTier = tierOrder.indexOf(a.tier ?? "");
      const bTier = tierOrder.indexOf(b.tier ?? "");
      const aRank = aTier === -1 ? tierOrder.length : aTier;
      const bRank = bTier === -1 ? tierOrder.length : bTier;
      return aRank - bRank || a.id.localeCompare(b.id);
    })[0]!;
    console.warn(
      `Warning: configured ${role} model ${configuredId} is unavailable${missing}; falling back to ${fallback.id}.`,
    );
    return fallback;
  }

  private explainUnavailableOverride(
    modelId: string,
    partition: ModelPartition,
  ): Error | undefined {
    const configured = this.models.models.some((model) => model.id === modelId);
    if (!configured) return undefined;
    if (partition.available.some((model) => model.id === modelId)) return undefined;
    const info = partition.unavailable.find((entry) => entry.model.id === modelId);
    if (!info) return undefined;
    return new Error(
      `Model "${modelId}" is unavailable: missing env ${info.availability.missingEnv.join(", ")}`,
    );
  }

  createAdapter(
    modelId: string,
    stage: AdapterStage,
    task: TaskSpec,
    taskDir: string,
  ): ModelAdapter {
    const config = this.modelConfig(modelId);
    if (this.adapterFactory) {
      return this.adapterFactory(modelId, { stage, task, taskDir, config });
    }
    let fakeScript: FakeStep[] | undefined;
    if (this.fake || config.provider === "fake") {
      if (stage === "estimate") {
        const step = fakeEstimateStep(
          task,
          config,
          this.scoring,
          loadObservedLatency(this.rootDir),
          this.now?.(),
        );
        fakeScript = [step, step];
      } else if (stage === "execute") {
        fakeScript = fakeExecutionScript(taskDir, this.solutionDirName);
      } else {
        // Let the deterministic reporter fallback take over in offline mode.
        fakeScript = [];
      }
    }
    return createModelAdapter(config, {
      fake: this.fake,
      fakeScript,
      env: this.env,
      ...(this.now ? { now: this.now } : {}),
    });
  }

  async estimateTask(
    task: TaskSpec,
    taskDir: string,
  ): Promise<import("@likewater/core").TaskEstimate> {
    const estimatorCfg = this.scoring.meta.estimator;
    const config = this.selectRoleModel("estimator", estimatorCfg.modelId);
    const harness = this.library.load(estimatorCfg.harnessId);
    const adapter = this.createAdapter(config.id, "estimate", task, taskDir);
    const estimator = new Estimator({
      adapter,
      harness,
      modelConfig: config,
      routerConfig: this.scoring.router,
      calibration: loadCalibration(this.rootDir),
      observedLatency: loadObservedLatency(this.rootDir),
      ...(this.now ? { now: this.now } : {}),
      mode: this.scoring.meta.mode,
      explorationRate: this.scoring.meta.explorationRate,
      rng: this.rng,
      estimatesFile: path.join(this.rootDir, "data", "estimates.jsonl"),
    });
    return estimator.estimate({ task, taskDir });
  }

  async run(options: PipelineRunOptions): Promise<RunResult> {
    let resumedSession: SessionState | undefined;
    let task = options.task;
    let taskDir = options.taskDir;
    if (options.resumePath) {
      const sessionFile = path.resolve(options.resumePath);
      if (!fs.existsSync(sessionFile)) {
        throw new Error(`Session file not found: ${sessionFile}`);
      }
      resumedSession = SessionStateSchema.parse(JSON.parse(fs.readFileSync(sessionFile, "utf8")));
      const loaded = loadTaskFile(path.join(resumedSession.taskDir, "task.yaml"));
      task = loaded.task;
      taskDir = resumedSession.taskDir;
    } else if (!task || !taskDir) {
      if (!options.taskPath) throw new Error("run requires taskPath or task + taskDir");
      const loaded = loadTaskFile(options.taskPath);
      task = loaded.task;
      taskDir = loaded.taskDir;
    }
    const resolvedTask = task;
    const resolvedTaskDir = taskDir;
    const executionAdapters = new Map<string, ModelAdapter>();

    const deps: RuntimeDeps = {
      estimate: async (ctx) => {
        const estimatorCfg = this.scoring.meta.estimator;
        const config = this.selectRoleModel("estimator", estimatorCfg.modelId);
        const harness = this.library.load(estimatorCfg.harnessId);
        const adapter = this.createAdapter(config.id, "estimate", ctx.task, ctx.taskDir);
        const estimator = new Estimator({
          adapter,
          harness,
          modelConfig: config,
          routerConfig: this.scoring.router,
          calibration: loadCalibration(this.rootDir),
          observedLatency: loadObservedLatency(this.rootDir),
          ...(this.now ? { now: this.now } : {}),
          mode: this.scoring.meta.mode,
          explorationRate: this.scoring.meta.explorationRate,
          rng: this.rng,
          estimatesFile: path.join(this.rootDir, "data", "estimates.jsonl"),
        });
        const estimate = await estimator.estimate(ctx);
        return {
          estimate,
          mode: estimator.lastMeta.mode,
          exploration: estimator.lastMeta.exploration,
        };
      },
      route: (ctx) => {
        const partition = this.requireAvailableModels();
        if (options.modelId) {
          const overrideError = this.explainUnavailableOverride(options.modelId, partition);
          if (overrideError) throw overrideError;
        }
        const harnesses = this.library.listSpecs();
        const modelScores = loadModelBlendedScores(this.rootDir);
        const routeInput = {
          task: ctx.task,
          estimate: ctx.estimate,
          modelScores,
          models: partition.available,
          harnesses,
          modelOverride: options.modelId,
          harnessOverride: options.harnessId,
          observedLatency: loadObservedLatency(this.rootDir),
          ...(this.now ? { now: this.now() } : {}),
        };
        if (!this.handoff.handoff.enabled) {
          return routeTask(routeInput, this.scoring.router);
        }
        const history: HandoffHistoryState = { hops: 0, visitedTargetIds: [] };
        return routeTaskWithHandoff({
          ...routeInput,
          history,
          agentScores: loadAgentScores(this.rootDir),
          config: this.handoff,
          routerConfig: this.scoring.router,
          env: this.env,
        });
      },
      loadHarness: (idRef) => this.library.load(idRef),
      getAdapter: (modelId) => {
        let adapter = executionAdapters.get(modelId);
        if (!adapter) {
          adapter = this.createAdapter(modelId, "execute", resolvedTask, resolvedTaskDir);
          executionAdapters.set(modelId, adapter);
        }
        return adapter;
      },
      getModelCachePricing: (modelId) => {
        const config = this.models.models.find((model) => model.id === modelId);
        if (!config) return {};
        return {
          ...(config.cacheHitRatio !== undefined ? { cacheHitRatio: config.cacheHitRatio } : {}),
          ...(config.cacheWritePremium !== undefined
            ? { cacheWritePremium: config.cacheWritePremium }
            : {}),
        };
      },
      getModelPricing: (modelId) => {
        const config = this.models.models.find((model) => model.id === modelId);
        if (!config) return undefined;
        const pricing = resolveEffectivePricing(config, this.now ? { now: this.now() } : {});
        return { costPerMTok: pricing.costPerMTok, version: pricing.version };
      },
      report: async (ctx: ReportContext) => {
        const reporterCfg = this.scoring.meta.reporter;
        const harness = this.library.load(reporterCfg.harnessId);
        const mode = ctx.reporterMode;
        let adapter: ModelAdapter | undefined;
        let config: ModelConfig | undefined;
        if (mode === "auto") {
          config = this.selectRoleModel("reporter", reporterCfg.modelId);
          adapter = this.createAdapter(config.id, "report", ctx.task, ctx.taskDir);
        } else {
          config = this.models.models.find((model) => model.id === reporterCfg.modelId);
        }
        const reporter = new Reporter({
          adapter,
          harness,
          modelConfig: config,
          reporterMode: mode,
        });
        return reporter.report(ctx);
      },
    };

    const result = resumedSession
      ? await resumeTask(
          {
            rootDir: this.rootDir,
            session: resumedSession,
            workspaceMode: options.workspaceMode,
            workspaceDir: options.workspaceDir,
            maxTurns: options.maxTurns,
            noReport: options.noReport,
            allowIrreversible: options.allowIrreversible,
            reporterMode: options.reporterMode ?? (this.fake ? "deterministic" : "auto"),
            signal: options.signal,
            date: options.date,
            thoroughTrigger: this.scoring.meta.thoroughTrigger,
            isolation: loadIsolationConfig(this.rootDir),
            isolationMode: options.isolationMode ?? isolationModeFromEnv(this.env),
            commandTimeoutMs: options.commandTimeoutMs ?? commandTimeoutMsFromEnv(this.env),
            onToolApproval: options.onToolApproval,
            onEvent: options.onEvent,
            onUiEvent: options.onUiEvent,
            ...(this.sessionSearch ? { sessionSearch: this.sessionSearch } : {}),
            ...(options.sessionScopeMode || task.sessionSearch?.scope
              ? { sessionScopeMode: options.sessionScopeMode ?? task.sessionSearch?.scope }
              : {}),
            ...(options.project || task.project
              ? { project: options.project ?? task.project }
              : {}),
          },
          deps,
        )
      : await runTask(
          {
            rootDir: this.rootDir,
            task: resolvedTask,
            taskDir: resolvedTaskDir,
            workspaceMode: options.workspaceMode,
            workspaceDir: options.workspaceDir,
            traceId: options.traceId,
            modelId: options.modelId,
            harnessId: options.harnessId,
            dryRun: options.dryRun,
            noReport: options.noReport,
            allowIrreversible: options.allowIrreversible,
            reporterMode: options.reporterMode ?? (this.fake ? "deterministic" : "auto"),
            signal: options.signal,
            date: options.date,
            thoroughTrigger: this.scoring.meta.thoroughTrigger,
            contextMode: options.contextMode,
            contextConfig: loadContextConfig(this.rootDir),
            isolation: loadIsolationConfig(this.rootDir),
            isolationMode: options.isolationMode ?? isolationModeFromEnv(this.env),
            commandTimeoutMs: options.commandTimeoutMs ?? commandTimeoutMsFromEnv(this.env),
            onToolApproval: options.onToolApproval,
            onEvent: options.onEvent,
            onUiEvent: options.onUiEvent,
            ...(this.sessionSearch ? { sessionSearch: this.sessionSearch } : {}),
            ...(options.sessionScopeMode || task.sessionSearch?.scope
              ? { sessionScopeMode: options.sessionScopeMode ?? task.sessionSearch?.scope }
              : {}),
            ...(options.project || task.project
              ? { project: options.project ?? task.project }
              : {}),
          },
          deps,
        );

    if (options.recompute !== false && !options.dryRun && result.report) {
      recomputeScores(this.rootDir);
    } else if (!options.dryRun && result.events.some((event) => event.type === "model.called")) {
      // Keep observed latency fresh even when score recomputation is deferred (e.g. eval batches).
      refreshObservedLatency(this.rootDir);
    }
    return result;
  }
}
