import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelAdapter, ModelMessage, ModelResponse, ModelToolCall } from "./model.js";
import { buildDeterministicReport, fallbackEstimate } from "./report.js";
import {
  type ActualMetrics,
  type DispatchDecision,
  type ExecutionReport,
  ExecutionReportSchema,
  type HarnessSpec,
  type Outcome,
  type SessionState,
  type TaskEstimate,
  type TaskSpec,
  type TraceEvent,
} from "./schema.js";
import { ALL_TOOL_NAMES, ToolRegistry, ToolRejectedError } from "./tools.js";
import { generateTraceId, TraceWriter, traceCost } from "./trace.js";
import { appendJsonl, ensureDir, round, toTokenCount, writeJsonFileAtomic } from "./util.js";
import { runVerifiers } from "./verifier.js";

export interface CompiledHarnessView {
  spec: HarnessSpec;
  render(vars: Record<string, string>): string;
}

export interface EstimateContext {
  task: TaskSpec;
  taskDir: string;
  trace?: TraceWriter;
}

export interface RouteContext {
  task: TaskSpec;
  taskDir: string;
  estimate: TaskEstimate;
  trace: TraceWriter;
  modelId?: string;
  harnessId?: string;
}

export interface ReportContext {
  traceId: string;
  task: TaskSpec;
  taskDir: string;
  trace: TraceWriter;
  decision: DispatchDecision;
  harness: CompiledHarnessView;
  modelId: string;
  harnessId: string;
  outcome: Outcome;
  estimate: TaskEstimate;
  actual: ActualMetrics;
  maxTurns: number;
  events: TraceEvent[];
  reporterMode: "auto" | "deterministic";
  error?: string;
}

export interface RuntimeDeps {
  estimate: (ctx: EstimateContext) => Promise<TaskEstimate> | TaskEstimate;
  route: (ctx: RouteContext) => Promise<DispatchDecision> | DispatchDecision;
  loadHarness: (id: string) => CompiledHarnessView;
  report: (ctx: ReportContext) => Promise<ExecutionReport> | ExecutionReport;
  getAdapter: (modelId: string) => ModelAdapter;
}

export interface RunTaskOptions {
  rootDir: string;
  task: TaskSpec;
  taskDir: string;
  traceId?: string;
  modelId?: string;
  harnessId?: string;
  dryRun?: boolean;
  noReport?: boolean;
  allowIrreversible?: boolean;
  reporterMode?: "auto" | "deterministic";
  signal?: AbortSignal;
  date?: string;
}

export interface RunResult {
  traceId: string;
  tracePath: string;
  runDir: string;
  workspaceDir: string;
  outcome: Outcome;
  estimate: TaskEstimate;
  decision?: DispatchDecision;
  report?: ExecutionReport;
  costUsd: number;
  latencyMs: number;
  turns: number;
  events: TraceEvent[];
}

function describeVerifiers(task: TaskSpec): string {
  if (task.verifiers.length === 0) return "No explicit verifiers.";
  return task.verifiers
    .map((verifier) => {
      if (verifier.type === "command")
        return "- A verification command will run in the workspace and must exit 0.";
      if (verifier.type === "json_schema")
        return "- final.json must satisfy the required JSON schema.";
      return `- final.json field "${verifier.field}" must equal the expected value.`;
    })
    .join("\n");
}

function summarizeArgs(args: unknown): string {
  try {
    const text = typeof args === "string" ? args : JSON.stringify(args);
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return String(args);
  }
}

function cleanToolCall(call: ModelToolCall): ModelToolCall {
  return { id: call.id, name: call.name, arguments: call.arguments };
}

function copyDirIfExists(src: string, dest: string): void {
  fs.rmSync(dest, { recursive: true, force: true });
  if (!fs.existsSync(src)) return;
  fs.cpSync(src, dest, { recursive: true });
}

export async function runTask(options: RunTaskOptions, deps: RuntimeDeps): Promise<RunResult> {
  const { task, taskDir, rootDir } = options;
  const traceId = options.traceId ?? generateTraceId();
  const startedAt = Date.now();
  const trace = new TraceWriter({ traceId, rootDir, date: options.date });
  const runDir = path.join(rootDir, "runs", traceId);
  const workspaceDir = path.join(runDir, "workspace");

  fs.rmSync(runDir, { recursive: true, force: true });
  ensureDir(runDir);
  const fixtureDir = path.resolve(taskDir, task.workspace ?? "workspace");
  if (fs.existsSync(fixtureDir)) {
    fs.cpSync(fixtureDir, workspaceDir, { recursive: true });
  } else {
    ensureDir(workspaceDir);
  }
  const taskVerifiersDir = path.join(taskDir, "verifiers");

  // Session state is persisted to runs/<traceId>/session.json so a future
  // resume can pick up exactly where this run left off. Written atomically at
  // run start, after every turn, and when the run finishes.
  const sessionState = {
    modelId: options.modelId ?? "unassigned",
    harnessId: options.harnessId ?? "unassigned",
    turns: 0,
    maxTurns: 0,
    messages: [] as ModelMessage[],
    counters: {
      toolCalls: 0,
      toolFailures: 0,
      verificationsPassed: 0,
      verificationsFailed: 0,
      escalations: 0,
    },
    estimate: undefined as TaskEstimate | undefined,
    decision: undefined as DispatchDecision | undefined,
  };
  const sessionFile = path.join(runDir, "session.json");
  const writeSession = (status: "running" | "finished", outcome?: Outcome): void => {
    const state: SessionState = {
      version: 1,
      traceId,
      taskId: task.id,
      taskDir: path.resolve(taskDir),
      workspaceDir: path.resolve(workspaceDir),
      modelId: sessionState.modelId,
      harnessId: sessionState.harnessId,
      turns: sessionState.turns,
      maxTurns: sessionState.maxTurns,
      messages: sessionState.messages,
      counters: { ...sessionState.counters },
      estimate: sessionState.estimate,
      decision: sessionState.decision,
      status,
      outcome,
      traceFile: path.resolve(trace.filePath),
    };
    writeJsonFileAtomic(sessionFile, state);
  };

  trace.emit({
    type: "run.started",
    taskId: task.id,
    taskKind: task.kind,
    sideEffect: task.sideEffect,
    modelOverride: options.modelId,
    harnessOverride: options.harnessId,
  });
  writeSession("running");

  const finish = (
    outcome: Outcome,
    estimate: TaskEstimate,
    extra: Partial<Pick<RunResult, "decision" | "report" | "turns">> = {},
  ): RunResult => {
    const costUsd = round(traceCost(trace.events), 6);
    const latencyMs = Date.now() - startedAt;
    const turns = extra.turns ?? sessionState.turns;
    sessionState.turns = turns;
    sessionState.estimate = estimate;
    trace.emit({
      type: "run.finished",
      outcome,
      costUsd,
      latencyMs,
      turns,
    });
    writeSession("finished", outcome);
    return {
      traceId,
      tracePath: trace.filePath,
      runDir,
      workspaceDir,
      outcome,
      estimate,
      decision: extra.decision,
      report: extra.report,
      costUsd,
      latencyMs,
      turns,
      events: trace.events,
    };
  };

  // Irreversible tasks require an explicit human override; P1 has no interactive gate.
  if (task.sideEffect === "irreversible" && !options.allowIrreversible) {
    const estimate = fallbackEstimate(
      task,
      ["fallback", "irreversible-requires-human"],
      "fallback",
    );
    trace.emit({ type: "estimate.produced", estimate });
    let report: ExecutionReport | undefined;
    if (!options.noReport) {
      const actual: ActualMetrics = {
        turns: 0,
        toolCalls: 0,
        toolFailures: 0,
        verificationsPassed: 0,
        verificationsFailed: 0,
        escalations: 0,
        costUsd: 0,
        latencyMs: Date.now() - startedAt,
      };
      report = buildDeterministicReport({
        traceId,
        task,
        modelId: "unassigned",
        harnessId: "unassigned",
        outcome: "human",
        estimate,
        actual,
        maxTurns: 0,
        events: trace.events,
      });
      trace.emit({ type: "report.produced", report });
      appendReportArtifacts(rootDir, task, report);
    }
    return finish("human", estimate, { report, turns: 0 });
  }

  let estimate: TaskEstimate;
  try {
    estimate = await deps.estimate({ task, taskDir, trace });
  } catch (error) {
    estimate = fallbackEstimate(task, ["fallback", `estimator-error: ${(error as Error).message}`]);
  }
  trace.emit({ type: "estimate.produced", estimate });
  sessionState.estimate = estimate;

  const decision = await deps.route({
    task,
    taskDir,
    estimate,
    trace,
    modelId: options.modelId,
    harnessId: options.harnessId,
  });
  trace.emit({ type: "dispatch.decided", decision });
  sessionState.decision = decision;
  sessionState.modelId = decision.modelId;
  sessionState.harnessId = decision.harnessId;

  const harness = deps.loadHarness(decision.harnessId);
  trace.emit({
    type: "harness.loaded",
    harnessId: harness.spec.id,
    version: harness.spec.version,
    level: harness.spec.level,
  });

  sessionState.maxTurns = harness.spec.maxTurns;
  if (options.dryRun) {
    return finish("aborted", estimate, { decision, turns: 0 });
  }

  const registry = new ToolRegistry();
  const taskTools = task.tools && task.tools.length > 0 ? task.tools : [...ALL_TOOL_NAMES];
  const allowedTools = harness.spec.tools.allow.filter((tool) => taskTools.includes(tool));
  const toolDefs = registry.getDefinitions(allowedTools);
  const systemPrompt = harness.render({
    input: task.input,
    tools: toolDefs.map((d) => `- ${d.name}: ${d.description}`).join("\n"),
    workspace: workspaceDir,
    acceptance: describeVerifiers(task),
  });

  const messages: ModelMessage[] = [{ role: "user", content: task.input }];
  const originalMaxTurns = harness.spec.maxTurns;
  let maxTurns = originalMaxTurns;
  let currentModelId = decision.modelId;
  let adapter = deps.getAdapter(currentModelId);
  let turns = 0;
  let toolCalls = 0;
  let toolFailures = 0;
  let verificationsPassed = 0;
  let verificationsFailed = 0;
  let escalations = 0;
  let outcome: Outcome | undefined;
  let lastError: string | undefined;
  let budgetKind: "cost" | "turns" | "latency" | undefined;

  sessionState.messages = messages;
  sessionState.maxTurns = maxTurns;
  sessionState.modelId = currentModelId;
  sessionState.harnessId = decision.harnessId;
  sessionState.turns = turns;
  writeSession("running");

  const persistTurn = (): void => {
    sessionState.turns = turns;
    sessionState.maxTurns = maxTurns;
    sessionState.modelId = currentModelId;
    sessionState.counters = {
      toolCalls,
      toolFailures,
      verificationsPassed,
      verificationsFailed,
      escalations,
    };
    writeSession("running");
  };

  const verify = async () => {
    // Hidden verifiers must never live under runs/<traceId>/ where the model can
    // reach them. Stage a one-shot copy of the workspace + verifiers in an
    // unpredictable temp directory only after the model has stopped, then delete it.
    const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lw-verify-"));
    try {
      const stagingWorkspace = path.join(stagingRoot, "workspace");
      copyDirIfExists(workspaceDir, stagingWorkspace);
      if (!fs.existsSync(stagingWorkspace)) ensureDir(stagingWorkspace);
      const stagingVerifiers = path.join(stagingRoot, "verifiers");
      copyDirIfExists(taskVerifiersDir, stagingVerifiers);
      return await runVerifiers(task.verifiers, {
        workspaceDir: stagingWorkspace,
        runDir: stagingRoot,
      });
    } finally {
      fs.rmSync(stagingRoot, { recursive: true, force: true });
    }
  };

  const checkBudget = (): boolean => {
    const elapsed = Date.now() - startedAt;
    const cost = traceCost(trace.events);
    if (task.budget?.maxUsd !== undefined && cost > task.budget.maxUsd) {
      budgetKind = "cost";
      trace.emit({
        type: "budget.exceeded",
        kind: "cost",
        limit: task.budget.maxUsd,
        actual: round(cost, 6),
      });
      return true;
    }
    if (task.budget?.maxLatencyMs !== undefined && elapsed > task.budget.maxLatencyMs) {
      budgetKind = "latency";
      trace.emit({
        type: "budget.exceeded",
        kind: "latency",
        limit: task.budget.maxLatencyMs,
        actual: elapsed,
      });
      return true;
    }
    if (task.budget?.maxTurns !== undefined && turns >= task.budget.maxTurns) {
      budgetKind = "turns";
      trace.emit({
        type: "budget.exceeded",
        kind: "turns",
        limit: task.budget.maxTurns,
        actual: turns,
      });
      return true;
    }
    return false;
  };

  while (turns < maxTurns) {
    if (options.signal?.aborted) {
      lastError = "aborted by signal";
      persistTurn();
      break;
    }
    if (checkBudget()) {
      outcome = "aborted";
      persistTurn();
      break;
    }
    turns += 1;
    trace.emit({ type: "turn.started", turn: turns, modelId: currentModelId });

    const request = {
      system: systemPrompt,
      messages: messages.map((m) => ({ ...m })),
      tools: toolDefs,
      temperature: 0,
    };

    let response: ModelResponse;
    try {
      response = await adapter.call(request, options.signal);
    } catch (error) {
      lastError = (error as Error).message;
      persistTurn();
      break;
    }

    const inputTokens = toTokenCount(response.usage.inputTokens);
    const outputTokens = toTokenCount(response.usage.outputTokens);
    const totalTokens = toTokenCount(response.usage.totalTokens) || inputTokens + outputTokens;
    const costUsd =
      typeof response.usage.costUsd === "number" && Number.isFinite(response.usage.costUsd)
        ? response.usage.costUsd
        : 0;
    const tokens = {
      input: inputTokens,
      output: outputTokens,
      total: totalTokens,
    };
    trace.emit({
      type: "model.called",
      modelId: currentModelId,
      tokens,
      costUsd: round(costUsd, 8),
      latencyMs: response.latencyMs,
      finishReason: response.finishReason,
      stage: "execute",
    });

    if (task.budget?.maxUsd !== undefined && traceCost(trace.events) > task.budget.maxUsd) {
      budgetKind = "cost";
      trace.emit({
        type: "budget.exceeded",
        kind: "cost",
        limit: task.budget.maxUsd,
        actual: round(traceCost(trace.events), 6),
      });
      outcome = "aborted";
      persistTurn();
      break;
    }

    if (response.toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: response.text ?? "",
        toolCalls: response.toolCalls.map(cleanToolCall),
      });
      for (const call of response.toolCalls) {
        const argsSummary = summarizeArgs(call.arguments);
        try {
          const result = await registry.execute(call.name, call.arguments, {
            workspaceDir,
            allowedTools,
          });
          toolCalls += 1;
          if (!result.ok) toolFailures += 1;
          trace.emit({
            type: "tool.called",
            name: call.name,
            args: argsSummary,
            ok: result.ok,
            latencyMs: result.latencyMs ?? 0,
            error: result.ok ? undefined : result.error,
          });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: result.output || (result.ok ? "ok" : (result.error ?? "failed")),
          });
        } catch (error) {
          if (error instanceof ToolRejectedError) {
            toolFailures += 1;
            trace.emit({
              type: "tool.rejected",
              name: call.name,
              args: argsSummary,
              reason: error.reason,
            });
            messages.push({
              role: "tool",
              toolCallId: call.id,
              name: call.name,
              content: `ERROR: tool rejected: ${error.reason}`,
            });
          } else {
            throw error;
          }
        }
      }
      persistTurn();
      continue;
    }

    messages.push({ role: "assistant", content: response.text ?? "" });
    const verification = await verify();
    if (verification.pass) verificationsPassed += 1;
    else verificationsFailed += 1;
    trace.emit({
      type: "verification.result",
      pass: verification.pass,
      checks: verification.checks,
    });

    if (verification.pass) {
      outcome = escalations > 0 ? "escalated-success" : "success";
      persistTurn();
      break;
    }

    const policy = harness.spec.escalationPolicy?.onVerificationFail;
    const fallbackModel = decision.fallback?.modelId;
    if (
      policy === "stronger-model" &&
      escalations === 0 &&
      fallbackModel &&
      fallbackModel !== currentModelId
    ) {
      const from = currentModelId;
      currentModelId = fallbackModel;
      adapter = deps.getAdapter(currentModelId);
      escalations += 1;
      maxTurns = originalMaxTurns * 2;
      const failedDetail = verification.checks
        .filter((c) => !c.pass)
        .map((c) => `${c.type}: ${c.detail ?? "failed"}`)
        .join("; ");
      trace.emit({
        type: "escalated",
        fromModelId: from,
        toModelId: currentModelId,
        reason: `verification failed (${failedDetail})`,
      });
      messages.push({
        role: "user",
        content: `Verification failed: ${failedDetail}. Retrying with a stronger model; fix the issues and deliver the result again.`,
      });
      persistTurn();
      continue;
    }

    outcome = "failed";
    persistTurn();
    break;
  }

  if (!outcome) {
    if (budgetKind) {
      outcome = "aborted";
    } else {
      outcome = "failed";
    }
  }

  const actual: ActualMetrics = {
    turns,
    toolCalls,
    toolFailures,
    verificationsPassed,
    verificationsFailed,
    escalations,
    costUsd: round(traceCost(trace.events), 6),
    latencyMs: Date.now() - startedAt,
  };

  let report: ExecutionReport | undefined;
  if (!options.noReport) {
    const reportCtx: ReportContext = {
      traceId,
      task,
      taskDir,
      trace,
      decision,
      harness,
      modelId: decision.modelId,
      harnessId: decision.harnessId,
      outcome,
      estimate,
      actual,
      maxTurns,
      events: trace.events,
      reporterMode: options.reporterMode ?? "auto",
      error: lastError,
    };
    try {
      report = await deps.report(reportCtx);
    } catch {
      report = buildDeterministicReport({
        traceId,
        task,
        modelId: decision.modelId,
        harnessId: decision.harnessId,
        outcome,
        estimate,
        actual,
        maxTurns,
        events: trace.events,
        error: lastError,
      });
    }
    report = ExecutionReportSchema.parse({
      ...report,
      traceId,
      taskId: task.id,
      modelId: decision.modelId,
      harnessId: decision.harnessId,
      outcome,
      estimate,
      actual,
      taskClass: task.kind,
    });
    trace.emit({ type: "report.produced", report });
    appendReportArtifacts(rootDir, task, report);
  }

  return finish(outcome, estimate, { decision, report, turns });
}

function appendReportArtifacts(rootDir: string, task: TaskSpec, report: ExecutionReport): void {
  const dataDir = path.join(rootDir, "data");
  appendJsonl(path.join(dataDir, "reports.jsonl"), report);
  appendJsonl(path.join(dataDir, "estimates.jsonl"), {
    traceId: report.traceId,
    taskId: task.id,
    taskClass: task.kind,
    estimate: report.estimate,
    actual: report.actual,
    observedDifficulty: report.observedDifficulty,
    calibration: report.calibration,
    at: new Date().toISOString(),
  });
}
