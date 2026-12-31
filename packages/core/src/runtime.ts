import fs from "node:fs";
import path from "node:path";
import {
  BUDGET_WARNING_THRESHOLDS,
  type BudgetEstimateAction,
  budgetWarningMessage,
  budgetWrapUpMessage,
  estimateCallCostUsd,
  estimateOutputTokens,
  estimateRequestInputTokens,
  hasKnownPricing,
  shrinkMessagesForBudget,
} from "./budget.js";
import { loadYamlFile } from "./config.js";
import {
  CONTEXT_QUERY_TOOL_NAME,
  type ContextConfig,
  ContextManager,
  contextQueryToolDefinition,
  loadContextConfig,
  mergeContextConfig,
  toContextManagerConfig,
  toSchedulerConfig,
} from "./context/index.js";
import { loadCustomTools } from "./custom-tools.js";
import { resolveCommandTimeoutMs } from "./exec.js";
import type { HandoffEvaluator, HandoffExecutor } from "./handoff-decision.js";
import type {
  HandoffHistoryState,
  HandoffRuntimeOptions,
  HandoffTrigger,
} from "./handoff-execution.js";
import {
  type HandoffScoreSample,
  runHandoffPhase,
  summarizeHandoffReport,
  verifyWorkspace,
} from "./handoff-runtime.js";
import {
  type IsolationConfig,
  type IsolationMode,
  type PartialIsolationConfig,
  resolveIsolationConfig,
} from "./isolation.js";
import type {
  ModelAdapter,
  ModelMessage,
  ModelPricingHint,
  ModelResponse,
  ModelToolCall,
} from "./model.js";
import { isRawDiagnosticsEnabled, redactSensitiveText, redactSensitiveValue } from "./redaction.js";
import {
  buildDeterministicReport,
  buildPartialResult,
  DEFAULT_THOROUGH_TRIGGER,
  evaluateThoroughReview,
  fallbackEstimate,
  type ThoroughReviewDecision,
  type ThoroughTriggerConfig,
} from "./report.js";
import {
  type ActualMetrics,
  type BudgetStopInfo,
  type DispatchDecision,
  type ExecutionReport,
  ExecutionReportSchema,
  type HarnessSpec,
  type Outcome,
  type PartialResult,
  type PauseReason,
  type SessionCounters,
  type SessionState,
  type SessionStatus,
  type TaskEstimate,
  type TaskSpec,
  TaskSpecSchema,
  type TraceEvent,
  type WorkspaceMode,
  type WorkspaceOrigin,
} from "./schema.js";
import {
  buildSessionQueryScope,
  type SessionQueryScope,
  type SessionSearchService,
} from "./session-search/index.js";
import { ALL_TOOL_NAMES, ToolRegistry, ToolRejectedError } from "./tools.js";
import { generateTraceId, TraceWriter, traceCost } from "./trace.js";
import { appendJsonl, ensureDir, round, toTokenCount, writeJsonFileAtomic } from "./util.js";
import {
  buildCopyPathMappings,
  buildCopyWorkspaceOrigin,
  collectWorkspaceDiff,
  createWorktreeWorkspace,
  removeWorktreeMetadata,
  resolveTaskWorkspaceOrigin,
  resolveTaskWorkspaceSource,
} from "./workspace.js";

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
  /** Present when the run stopped on a budget (used to avoid extra model calls). */
  budgetStop?: BudgetStopInfo;
  /** Deterministic partial results collected when stopped on a cost budget. */
  partial?: PartialResult;
  /** Workspace provenance for this run (mode, origin, baseline). */
  workspaceOrigin?: WorkspaceOrigin;
}

export interface EstimateOutput {
  estimate: TaskEstimate;
  mode?: "fast" | "thorough";
  exploration?: boolean;
}

export type EstimateResult = TaskEstimate | EstimateOutput;

function isEstimateOutput(result: EstimateResult): result is EstimateOutput {
  return typeof result === "object" && result !== null && "estimate" in result;
}

/** Cache pricing knobs resolved from the active model's ModelConfig. */
export interface ModelCachePricing {
  cacheHitRatio?: number;
  cacheWritePremium?: number;
}

export interface ToolApprovalRequest {
  toolName: string;
  args: unknown;
  toolCallId?: string;
  sideEffect?: "none" | "reversible" | "irreversible";
  /** Workspace directory where the tool will run (for approval UI display). */
  workspaceDir?: string;
}

export type ToolApprovalHandler = (request: ToolApprovalRequest) => Promise<boolean> | boolean;

/**
 * Live UI-channel events emitted before completion for interactive frontends.
 * These are not part of the persisted trace; trace.jsonl remains the canonical
 * record and keeps its existing shape (no per-token events).
 */
export type UiEvent =
  | { type: "assistant.call.started"; turn: number; modelId: string }
  | { type: "assistant.delta"; text: string }
  | { type: "assistant.reset" }
  | {
      type: "assistant.completed";
      turn: number;
      modelId: string;
      text: string;
      streamed: boolean;
    }
  | {
      type: "tool.approval.requested";
      toolName: string;
      args: unknown;
      argsSummary: string;
      toolCallId?: string;
      sideEffect?: "none" | "reversible" | "irreversible";
      workspaceDir?: string;
    }
  | {
      type: "tool.approval.resolved";
      toolName: string;
      toolCallId?: string;
      approved: boolean;
    }
  | {
      type: "tool.started";
      name: string;
      args: string;
      argsSummary: string;
      argsValue?: unknown;
      toolCallId?: string;
      sideEffect?: "none" | "reversible" | "irreversible";
    }
  | {
      type: "tool.finished";
      name: string;
      args: string;
      argsSummary: string;
      argsValue?: unknown;
      ok: boolean;
      error?: string;
      latencyMs: number;
      output?: string;
      toolCallId?: string;
      sideEffect?: "none" | "reversible" | "irreversible";
    };

export type UiEventHandler = (event: UiEvent) => void;

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "list_dir",
  "glob",
  "grep",
  "context_query",
  "session_search",
  "session_read",
]);

/** True when a tool can edit files or run commands and should be approved first. */
export function toolRequiresApproval(toolName: string): boolean {
  return !READ_ONLY_TOOLS.has(toolName);
}

/** Best-effort side-effect classification for a tool name. */
export function toolSideEffect(toolName: string): "none" | "reversible" | "irreversible" {
  if (READ_ONLY_TOOLS.has(toolName)) return "none";
  if (toolName === "edit_file" || toolName === "write_file") return "reversible";
  return "irreversible";
}

function parseApprovalArgs(rawArgs: unknown): unknown {
  if (typeof rawArgs !== "string") return rawArgs ?? {};
  try {
    return JSON.parse(rawArgs) as unknown;
  } catch {
    return rawArgs;
  }
}

export interface RuntimeDeps {
  estimate: (ctx: EstimateContext) => Promise<EstimateResult> | EstimateResult;
  route: (ctx: RouteContext) => Promise<DispatchDecision> | DispatchDecision;
  loadHarness: (id: string) => CompiledHarnessView;
  report: (ctx: ReportContext) => Promise<ExecutionReport> | ExecutionReport;
  getAdapter: (modelId: string) => ModelAdapter;
  /** Optional cache pricing lookup for the context scheduler (defaults to 1/50, 0). */
  getModelCachePricing?: (modelId: string) => ModelCachePricing;
  /** Optional effective per-token pricing lookup for pre-call cost estimation. */
  getModelPricing?: (modelId: string) => ModelPricingHint | undefined;
  /**
   * Optional handoff execution hook (issue #35, types only). When absent the
   * runtime behaves exactly as before. #36/#37 provide real implementations.
   */
  handoffExecutor?: HandoffExecutor;
  /** Optional handoff re-decision hook invoked when a trigger fires. */
  evaluateHandoff?: HandoffEvaluator;
  /** Optional AgentScore sink invoked after each handoff attempt (#36). */
  recordAgentScore?: (sample: HandoffScoreSample) => void | Promise<void>;
}

export type { WorkspaceMode } from "./schema.js";

export interface RunTaskOptions {
  rootDir: string;
  task: TaskSpec;
  taskDir: string;
  /**
   * Workspace handling mode:
   * - "copy" (default): copy the task workspace fixture into runs/<traceId>/workspace.
   * - "worktree": detached git worktree of the task workspace fixture (git repos only;
   *   dirty sources are snapshotted without mutating the source repo).
   * - "inPlace": use workspaceDir directly without copying, so edits/commands
   *   mutate the real target directory.
   */
  workspaceMode?: WorkspaceMode;
  /** Target workspace directory used by "inPlace" mode (required for inPlace). */
  workspaceDir?: string;
  traceId?: string;
  modelId?: string;
  harnessId?: string;
  dryRun?: boolean;
  noReport?: boolean;
  allowIrreversible?: boolean;
  reporterMode?: "auto" | "deterministic";
  signal?: AbortSignal;
  date?: string;
  // Thresholds for the deviation-triggered thorough review (defaults to scoring defaults).
  thoroughTrigger?: ThoroughTriggerConfig;
  /** Root run_command isolation config (isolation.yaml); task.isolation / isolationMode override it. */
  isolation?: PartialIsolationConfig;
  /** Highest-priority isolation mode override (CLI --isolation or env LW_ISOLATION). */
  isolationMode?: IsolationMode | string;
  /**
   * Default run_command timeout (ms) override (CLI --command-timeout-ms or env
   * LW_COMMAND_TIMEOUT_MS). Precedence: per-call timeoutMs > this > task > harness > 60s.
   */
  commandTimeoutMs?: number;
  /** Optional context_tool integration (default "off" preserves legacy behavior). */
  contextMode?: "off" | "on";
  /** Optional context_tool configuration (already merged; task.context still applies). */
  contextConfig?: Partial<ContextConfig>;
  /** Optional per-tool approval callback invoked before edit/command tools execute. */
  onToolApproval?: ToolApprovalHandler;
  /** Optional synchronous observer invoked after each trace event is persisted. */
  onEvent?: (event: TraceEvent) => void;
  /** Optional live UI-event observer (text deltas, tool started/finished, approvals). */
  onUiEvent?: UiEventHandler;
  /** Optional local session search service (core SessionSearchService, injected by Pipeline). */
  sessionSearch?: SessionSearchService;
  /** Override session search scope mode ("all" must be explicitly enabled by config/task/CLI). */
  sessionScopeMode?: "workspace" | "all";
  /** Explicit project label override for session scope (CLI --project). */
  project?: string;
  /** Automatic handoff runtime options (issue #36; absent = disabled). */
  handoff?: HandoffRuntimeOptions;
}

export interface ResumeTaskOptions {
  rootDir: string;
  /** Previously persisted session state (validated by the caller). */
  session: SessionState;
  /** Workspace handling mode; defaults based on whether session.workspaceDir is a copy workspace. */
  workspaceMode?: WorkspaceMode;
  /** Optional workspace directory override (defaults to session.workspaceDir). */
  workspaceDir?: string;
  /** Absolute turn cap for this resumed segment; defaults to session.turns + harness.maxTurns. */
  maxTurns?: number;
  noReport?: boolean;
  allowIrreversible?: boolean;
  reporterMode?: "auto" | "deterministic";
  signal?: AbortSignal;
  date?: string;
  // Thresholds for the deviation-triggered thorough review (defaults to scoring defaults).
  thoroughTrigger?: ThoroughTriggerConfig;
  /** Root run_command isolation config (isolation.yaml); task.isolation / isolationMode override it. */
  isolation?: PartialIsolationConfig;
  /** Highest-priority isolation mode override (CLI --isolation or env LW_ISOLATION). */
  isolationMode?: IsolationMode | string;
  /**
   * Default run_command timeout (ms) override (CLI --command-timeout-ms or env
   * LW_COMMAND_TIMEOUT_MS). Precedence: per-call timeoutMs > this > task > harness > 60s.
   */
  commandTimeoutMs?: number;
  /** Optional per-tool approval callback invoked before edit/command tools execute. */
  onToolApproval?: ToolApprovalHandler;
  /** Optional synchronous observer invoked after each trace event is persisted. */
  onEvent?: (event: TraceEvent) => void;
  /** Optional live UI-event observer (text deltas, tool started/finished, approvals). */
  onUiEvent?: UiEventHandler;
  /** Optional local session search service (injected by Pipeline). */
  sessionSearch?: SessionSearchService;
  /** Override session search scope mode ("all" must be explicitly enabled). */
  sessionScopeMode?: "workspace" | "all";
  /** Explicit project label override for session scope (CLI --project). */
  project?: string;
  /** Automatic handoff runtime options (issue #36; absent = disabled). */
  handoff?: HandoffRuntimeOptions;
}

export interface RunResult {
  traceId: string;
  tracePath: string;
  runDir: string;
  workspaceDir: string;
  /** Workspace handling mode used for this run ("copy", "worktree" or "inPlace"). */
  workspaceMode?: WorkspaceMode;
  /** Workspace provenance (mode, origin, baseline/snapshot). */
  workspaceOrigin?: WorkspaceOrigin;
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

/** Truncated tool output kept on the trace event for progress UIs (e.g. ACP clients). */
function summarizeToolOutput(output: string | undefined): string | undefined {
  if (typeof output !== "string") return undefined;
  const trimmed = output.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}…` : trimmed;
}

function cleanToolCall(call: ModelToolCall): ModelToolCall {
  return { id: call.id, name: call.name, arguments: call.arguments };
}

/**
 * Dependency/cache directories never copied into the verifier staging workspace.
 * Copying them causes store-location churn (pnpm rebuilds store metadata) and
 * fake failures, and wastes time on large artifacts. Source and lockfiles stay.
 * NOTE: `dist`/`build` are intentionally kept because some verifier commands
 * test prebuilt artifacts; add them to `exclude` in copyDirIfExists if needed.
 */
export const STAGING_EXCLUDE_DIRS: readonly string[] = [
  "node_modules",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "__pycache__",
  ".vitest",
  ".cache",
  ".pnpm-store",
  ".turbo",
  ".nyc_output",
  "coverage",
  ".git",
];

export function copyDirIfExists(
  src: string,
  dest: string,
  options: { exclude?: readonly string[] } = {},
): void {
  fs.rmSync(dest, { recursive: true, force: true });
  if (!fs.existsSync(src)) return;
  const exclude = new Set(options.exclude ?? STAGING_EXCLUDE_DIRS);
  const resolvedSrc = path.resolve(src);
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (source) => {
      if (path.resolve(source) === resolvedSrc) return true;
      const parts = path.relative(resolvedSrc, source).split(path.sep);
      return !parts.some((part) => exclude.has(part));
    },
  });
}

interface MutableSessionState {
  traceId: string;
  taskId: string;
  taskDir: string;
  workspaceDir: string;
  workspaceOrigin?: WorkspaceOrigin;
  modelId: string;
  harnessId: string;
  turns: number;
  maxTurns: number;
  messages: ModelMessage[];
  counters: SessionCounters;
  estimate?: TaskEstimate;
  decision?: DispatchDecision;
}

interface ExecutionSetup {
  rootDir: string;
  task: TaskSpec;
  taskDir: string;
  trace: TraceWriter;
  runDir: string;
  workspaceDir: string;
  workspaceOrigin?: WorkspaceOrigin;
  sessionFile: string;
  sessionState: MutableSessionState;
  decision: DispatchDecision;
  estimate: TaskEstimate;
  harness: CompiledHarnessView;
  startedAt: number;
  /** Turns already consumed before this segment (0 for fresh runs). */
  startTurns: number;
  /** Turn cap for this segment (absolute turn number). */
  turnLimit: number;
  /** Cost already present in the trace before this segment started. */
  baseCostUsd: number;
  noReport?: boolean;
  reporterMode: "auto" | "deterministic";
  signal?: AbortSignal;
  thoroughTrigger: ThoroughTriggerConfig;
  contextManager?: ContextManager;
  contextWindow: number;
  /** Resolved run_command isolation config for this run. */
  isolation: IsolationConfig;
  /** Resolved default run_command timeout (ms) for this run. */
  commandTimeoutMs: number;
  onToolApproval?: ToolApprovalHandler;
  onUiEvent?: UiEventHandler;
  /** Optional session search service and scope settings. */
  sessionSearch?: SessionSearchService;
  sessionScopeMode?: "workspace" | "all";
  project?: string;
  /** Automatic handoff runtime options (issue #36). */
  handoff?: HandoffRuntimeOptions;
  /** Mutable handoff attempt history shared with the Router evaluator. */
  handoffHistory?: HandoffHistoryState;
}

interface LoopOutcome {
  outcome: Outcome;
  turns: number;
  actual: ActualMetrics;
  lastError?: string;
  reportMaxTurns: number;
  /** True when the run stopped solely because the turn cap was reached. */
  paused: boolean;
  /** Metadata about a budget stop (cost overshoot cause, warnings, wrap-up). */
  budgetStop?: BudgetStopInfo;
  /** Deterministic partial results when the run stopped on a cost budget. */
  partial?: PartialResult;
}

type FinishFn = (
  outcome: Outcome,
  estimate: TaskEstimate,
  extra?: Partial<Pick<RunResult, "decision" | "report" | "turns">>,
  status?: SessionStatus,
  pauseReason?: PauseReason,
) => RunResult;

/** Redact tool output/arguments persisted to session diagnostics (issue #39). */
function redactPersistedMessages(messages: MutableSessionState["messages"]) {
  if (isRawDiagnosticsEnabled()) return messages;
  return messages.map((message) => {
    if (message.role === "tool") {
      return { ...message, content: redactSensitiveText(message.content ?? "") };
    }
    if (message.toolCalls && message.toolCalls.length > 0) {
      return {
        ...message,
        toolCalls: message.toolCalls.map((call) => ({
          ...call,
          arguments: redactSensitiveValue(call.arguments),
        })),
      };
    }
    return message;
  });
}

function serializeSession(
  state: MutableSessionState,
  traceFile: string,
  status: SessionStatus,
  outcome?: Outcome,
  pauseReason?: PauseReason,
): SessionState {
  return {
    version: 1,
    traceId: state.traceId,
    taskId: state.taskId,
    taskDir: path.resolve(state.taskDir),
    workspaceDir: path.resolve(state.workspaceDir),
    ...(state.workspaceOrigin ? { workspaceOrigin: state.workspaceOrigin } : {}),
    modelId: state.modelId,
    harnessId: state.harnessId,
    turns: state.turns,
    maxTurns: state.maxTurns,
    messages: redactPersistedMessages(state.messages),
    counters: { ...state.counters },
    estimate: state.estimate,
    decision: state.decision,
    status,
    outcome,
    ...(pauseReason ? { pauseReason } : {}),
    traceFile: path.resolve(traceFile),
  };
}

export async function runTask(options: RunTaskOptions, deps: RuntimeDeps): Promise<RunResult> {
  const { task, taskDir, rootDir } = options;
  const traceId = options.traceId ?? generateTraceId();
  const startedAt = Date.now();
  const trace = new TraceWriter({
    traceId,
    rootDir,
    date: options.date,
    onEvent: options.onEvent,
  });
  const runDir = path.join(rootDir, "runs", traceId);
  const workspaceMode: WorkspaceMode = options.workspaceMode ?? task.workspaceMode ?? "copy";
  const inPlace = workspaceMode === "inPlace";
  let workspaceDir: string;
  let workspaceOrigin: WorkspaceOrigin;
  const declaredOrigin = resolveTaskWorkspaceOrigin(task, taskDir);
  if (inPlace) {
    if (!options.workspaceDir || options.workspaceDir.trim().length === 0) {
      throw new Error('workspaceMode "inPlace" requires workspaceDir');
    }
    workspaceDir = path.resolve(options.workspaceDir);
    ensureDir(workspaceDir);
    // Keep run records (trace/session/report) separate from the real workspace.
    ensureDir(runDir);
    workspaceOrigin = {
      mode: "inPlace",
      workspaceDir,
      sourceWorkspaceDir: workspaceDir,
      ...(declaredOrigin ? { originWorkspaceDir: declaredOrigin } : {}),
    };
  } else {
    // Clean any previous run directory; if it held a git worktree, remove its metadata first.
    const existingWorkspace = path.join(runDir, "workspace");
    if (fs.existsSync(existingWorkspace)) {
      removeWorktreeMetadata(existingWorkspace);
    }
    fs.rmSync(runDir, { recursive: true, force: true });
    ensureDir(runDir);
    const fixtureDir = resolveTaskWorkspaceSource(task, taskDir);
    workspaceDir = path.join(runDir, "workspace");
    if (workspaceMode === "worktree") {
      const created = createWorktreeWorkspace({
        sourceDir: fixtureDir,
        worktreeDir: workspaceDir,
        ...(declaredOrigin ? { originWorkspaceDir: declaredOrigin } : {}),
      });
      workspaceOrigin = created.origin;
    } else {
      if (fs.existsSync(fixtureDir)) {
        fs.cpSync(fixtureDir, workspaceDir, { recursive: true });
      } else {
        ensureDir(workspaceDir);
      }
      workspaceOrigin = buildCopyWorkspaceOrigin({
        workspaceDir,
        sourceWorkspaceDir: fixtureDir,
        ...(declaredOrigin ? { originWorkspaceDir: declaredOrigin } : {}),
      });
    }
  }

  const sessionFile = path.join(runDir, "session.json");
  const sessionState: MutableSessionState = {
    traceId,
    taskId: task.id,
    taskDir,
    workspaceDir,
    workspaceOrigin,
    modelId: options.modelId ?? "unassigned",
    harnessId: options.harnessId ?? "unassigned",
    turns: 0,
    maxTurns: 0,
    messages: [],
    counters: {
      toolCalls: 0,
      toolFailures: 0,
      toolRejected: 0,
      commandFailed: 0,
      verificationsPassed: 0,
      verificationsFailed: 0,
      escalations: 0,
    },
    estimate: undefined,
    decision: undefined,
  };
  const writeSession = (
    status: SessionStatus,
    outcome?: Outcome,
    pauseReason?: PauseReason,
  ): void => {
    writeJsonFileAtomic(
      sessionFile,
      serializeSession(sessionState, trace.filePath, status, outcome, pauseReason),
    );
  };

  trace.emit({
    type: "run.started",
    taskId: task.id,
    taskKind: task.kind,
    sideEffect: task.sideEffect,
    modelOverride: options.modelId,
    harnessOverride: options.harnessId,
    workspaceDir,
    workspaceOrigin,
  });
  writeSession("running");

  const finish: FinishFn = (outcome, estimate, extra = {}, status = "finished", pauseReason) => {
    const costUsd = round(traceCost(trace.events), 6);
    const latencyMs = Date.now() - startedAt;
    const turns = extra.turns ?? sessionState.turns;
    sessionState.turns = turns;
    sessionState.estimate = estimate;
    const modelCalled = [...trace.events].reverse().find((e) => e.type === "model.called");
    const pricingVersion =
      modelCalled && modelCalled.type === "model.called" ? modelCalled.pricing?.version : undefined;
    trace.emit({
      type: "run.finished",
      outcome,
      costUsd,
      latencyMs,
      turns,
      ...(pricingVersion ? { pricingVersion } : {}),
      ...(pauseReason ? { pauseReason } : {}),
    });
    writeSession(status, status === "running" ? undefined : outcome, pauseReason);
    return {
      traceId,
      tracePath: trace.filePath,
      runDir,
      workspaceDir,
      workspaceMode,
      workspaceOrigin,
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
        toolRejected: 0,
        commandFailed: 0,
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
        workspaceOrigin,
      });
      const review = evaluateThoroughReview({
        outcome: "human",
        calibration: report.calibration,
        actual: report.actual,
        estimate: report.estimate,
        trigger: options.thoroughTrigger ?? DEFAULT_THOROUGH_TRIGGER,
      });
      report = {
        ...report,
        needsThoroughReview: review.needsThoroughReview,
        thoroughReasons: review.reasons,
      };
      trace.emit({ type: "report.produced", report });
      appendReportArtifacts(rootDir, task, report, review);
    }
    return finish("human", estimate, { report, turns: 0 });
  }

  let estimate: TaskEstimate;
  let estimateMode: "fast" | "thorough" | undefined;
  let estimateExploration: boolean | undefined;
  try {
    const result = await deps.estimate({ task, taskDir, trace });
    if (isEstimateOutput(result)) {
      estimate = result.estimate;
      estimateMode = result.mode;
      estimateExploration = result.exploration;
    } else {
      estimate = result;
    }
  } catch (error) {
    estimate = fallbackEstimate(task, ["fallback", `estimator-error: ${(error as Error).message}`]);
  }
  trace.emit({
    type: "estimate.produced",
    estimate,
    mode: estimateMode,
    exploration: estimateExploration,
  });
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

  sessionState.messages = [{ role: "user", content: task.input }];
  const executeAdapter = deps.getAdapter(decision.modelId);
  const contextWindow =
    executeAdapter.capabilities.contextWindow > 0
      ? executeAdapter.capabilities.contextWindow
      : 200_000;
  const setup: ExecutionSetup = {
    rootDir,
    task,
    taskDir,
    trace,
    runDir,
    workspaceDir,
    workspaceOrigin,
    sessionFile,
    sessionState,
    decision,
    estimate,
    harness,
    startedAt,
    startTurns: 0,
    turnLimit: harness.spec.maxTurns,
    baseCostUsd: 0,
    noReport: options.noReport,
    reporterMode: options.reporterMode ?? "auto",
    signal: options.signal,
    thoroughTrigger: options.thoroughTrigger ?? DEFAULT_THOROUGH_TRIGGER,
    isolation: resolveIsolationConfig({
      root: options.isolation ?? {},
      task: task.isolation,
      modeOverride: options.isolationMode,
    }),
    commandTimeoutMs: resolveCommandTimeoutMs({
      override: options.commandTimeoutMs,
      task: task.commandTimeoutMs,
      harness: harness.spec.commandTimeoutMs,
    }),
    onToolApproval: options.onToolApproval,
    onUiEvent: options.onUiEvent,
    ...(options.sessionSearch ? { sessionSearch: options.sessionSearch } : {}),
    ...(options.sessionScopeMode ? { sessionScopeMode: options.sessionScopeMode } : {}),
    ...(options.project ? { project: options.project } : {}),
    ...(options.handoff ? { handoff: options.handoff } : {}),
    contextManager:
      options.contextMode === "on"
        ? (() => {
            const baseConfig = options.contextConfig ?? loadContextConfig(rootDir);
            const merged = mergeContextConfig(baseConfig, task.context ?? {});
            const pricing = deps.getModelCachePricing?.(decision.modelId) ?? {};
            return new ContextManager({
              runDir,
              config: toContextManagerConfig(merged),
              schedulerConfig: toSchedulerConfig(merged),
              cacheHitRatio: pricing.cacheHitRatio,
              cacheWritePremium: pricing.cacheWritePremium,
              rng: undefined,
            });
          })()
        : undefined,
    contextWindow,
  };
  const loop = await executeLoop(setup, deps);
  return finalizeRun(setup, loop, deps, finish);
}

export async function resumeTask(
  options: ResumeTaskOptions,
  deps: RuntimeDeps,
): Promise<RunResult> {
  const { rootDir, session } = options;
  if (!session.estimate || !session.decision) {
    throw new Error(
      `Session ${session.traceId} is missing estimate/decision and cannot be resumed.`,
    );
  }
  const task = loadResumeTask(session);
  const startedAt = Date.now();
  const trace = new TraceWriter({
    traceId: session.traceId,
    filePath: session.traceFile,
    rootDir,
    date: options.date,
    resume: true,
    onEvent: options.onEvent,
  });
  const baseCostUsd = traceCost(trace.events);
  const runDir = path.join(rootDir, "runs", session.traceId);
  ensureDir(runDir);
  const workspaceDir = path.resolve(options.workspaceDir ?? session.workspaceDir);
  ensureDir(workspaceDir);
  const sessionOriginMode = session.workspaceOrigin?.mode;
  const worktreeSnapshot =
    sessionOriginMode === "worktree" && !fs.existsSync(path.join(workspaceDir, ".git"));
  const workspaceMode: WorkspaceMode =
    options.workspaceMode ??
    (worktreeSnapshot
      ? "copy"
      : (sessionOriginMode ??
        (workspaceDir === path.join(runDir, "workspace") ? "copy" : "inPlace")));
  const workspaceOrigin: WorkspaceOrigin = session.workspaceOrigin
    ? { ...session.workspaceOrigin, mode: workspaceMode, workspaceDir }
    : {
        mode: workspaceMode,
        workspaceDir,
        sourceWorkspaceDir: workspaceDir,
      };
  const sessionFile = path.join(runDir, "session.json");

  const decision = session.decision;
  const estimate = session.estimate;
  const harness = deps.loadHarness(decision.harnessId);
  const startTurns = session.turns;
  const turnLimit =
    options.maxTurns !== undefined ? options.maxTurns : startTurns + harness.spec.maxTurns;
  if (turnLimit <= startTurns) {
    throw new Error(
      `Resume max turns (${turnLimit}) must be greater than session turns (${startTurns}).`,
    );
  }

  const sessionState: MutableSessionState = {
    traceId: session.traceId,
    taskId: session.taskId,
    taskDir: session.taskDir,
    workspaceDir,
    workspaceOrigin,
    modelId: decision.modelId,
    harnessId: decision.harnessId,
    turns: startTurns,
    maxTurns: turnLimit,
    messages: session.messages.map((m) => ({ ...m })),
    counters: { ...session.counters },
    estimate,
    decision,
  };
  if (sessionState.messages.length === 0) {
    sessionState.messages = [{ role: "user", content: task.input }];
  }
  const writeSession = (
    status: SessionStatus,
    outcome?: Outcome,
    pauseReason?: PauseReason,
  ): void => {
    writeJsonFileAtomic(
      sessionFile,
      serializeSession(sessionState, trace.filePath, status, outcome, pauseReason),
    );
  };

  trace.emit({
    type: "run.started",
    taskId: task.id,
    taskKind: task.kind,
    sideEffect: task.sideEffect,
    resumed: true,
    previousTurns: startTurns,
    maxTurns: turnLimit,
    workspaceDir,
    workspaceOrigin,
  });
  trace.emit({
    type: "harness.loaded",
    harnessId: harness.spec.id,
    version: harness.spec.version,
    level: harness.spec.level,
  });
  sessionState.maxTurns = turnLimit;
  writeSession("running");

  const finish: FinishFn = (
    outcome,
    finalEstimate,
    extra = {},
    status = "finished",
    pauseReason,
  ) => {
    const costUsd = round(traceCost(trace.events), 6);
    const latencyMs = Date.now() - startedAt;
    const turns = extra.turns ?? sessionState.turns;
    sessionState.turns = turns;
    sessionState.estimate = finalEstimate;
    const modelCalled = [...trace.events].reverse().find((e) => e.type === "model.called");
    const pricingVersion =
      modelCalled && modelCalled.type === "model.called" ? modelCalled.pricing?.version : undefined;
    trace.emit({
      type: "run.finished",
      outcome,
      costUsd,
      latencyMs,
      turns,
      ...(pricingVersion ? { pricingVersion } : {}),
      ...(pauseReason ? { pauseReason } : {}),
    });
    writeSession(status, status === "running" ? undefined : outcome, pauseReason);
    return {
      traceId: session.traceId,
      tracePath: trace.filePath,
      runDir,
      workspaceDir,
      workspaceMode,
      workspaceOrigin,
      outcome,
      estimate: finalEstimate,
      decision: extra.decision,
      report: extra.report,
      costUsd,
      latencyMs,
      turns,
      events: trace.events,
    };
  };

  const setup: ExecutionSetup = {
    rootDir,
    task,
    taskDir: session.taskDir,
    trace,
    runDir,
    workspaceDir,
    workspaceOrigin,
    sessionFile,
    sessionState,
    decision,
    estimate,
    harness,
    startedAt,
    startTurns,
    turnLimit,
    baseCostUsd,
    noReport: options.noReport,
    reporterMode: options.reporterMode ?? "auto",
    signal: options.signal,
    thoroughTrigger: options.thoroughTrigger ?? DEFAULT_THOROUGH_TRIGGER,
    isolation: resolveIsolationConfig({
      root: options.isolation ?? {},
      task: task.isolation,
      modeOverride: options.isolationMode,
    }),
    commandTimeoutMs: resolveCommandTimeoutMs({
      override: options.commandTimeoutMs,
      task: task.commandTimeoutMs,
      harness: harness.spec.commandTimeoutMs,
    }),
    contextWindow: 200_000,
    onToolApproval: options.onToolApproval,
    onUiEvent: options.onUiEvent,
    ...(options.sessionSearch ? { sessionSearch: options.sessionSearch } : {}),
    ...(options.sessionScopeMode ? { sessionScopeMode: options.sessionScopeMode } : {}),
    ...(options.project ? { project: options.project } : {}),
    ...(options.handoff ? { handoff: options.handoff } : {}),
  };
  const loop = await executeLoop(setup, deps);
  return finalizeRun(setup, loop, deps, finish);
}

function loadResumeTask(session: SessionState): TaskSpec {
  const taskFile = path.join(session.taskDir, "task.yaml");
  if (!fs.existsSync(taskFile)) {
    throw new Error(`Cannot resume session ${session.traceId}: task file not found at ${taskFile}`);
  }
  const parsed = TaskSpecSchema.parse(loadYamlFile<unknown>(taskFile));
  if (parsed.id !== session.taskId) {
    throw new Error(`Task id mismatch: session expects ${session.taskId}, file has ${parsed.id}`);
  }
  return parsed;
}

/** Build the session search authorization scope for a run (workspace/project derived). */
function buildSessionSearchScope(setup: ExecutionSetup): SessionQueryScope {
  const origin = setup.workspaceOrigin;
  const workspacePaths = [
    origin?.originWorkspaceDir,
    origin?.sourceWorkspaceDir,
    origin?.runWorkspaceDir,
    setup.workspaceDir,
  ].filter((value): value is string => Boolean(value));
  const mainWorkspace =
    origin?.originWorkspaceDir ??
    origin?.sourceWorkspaceDir ??
    origin?.runWorkspaceDir ??
    setup.workspaceDir;
  const explicitProject = setup.project ?? setup.task.project;
  const mode =
    setup.sessionScopeMode ??
    setup.task.sessionSearch?.scope ??
    setup.sessionSearch?.config.scope ??
    "workspace";
  return buildSessionQueryScope({
    mode,
    workspacePaths,
    ...(explicitProject ? { explicitProject } : {}),
    mainWorkspace,
  });
}

async function executeLoop(setup: ExecutionSetup, deps: RuntimeDeps): Promise<LoopOutcome> {
  const {
    task,
    workspaceDir,
    trace,
    sessionState,
    decision,
    harness,
    startedAt,
    startTurns,
    baseCostUsd,
  } = setup;

  const registry = new ToolRegistry({
    isolation: setup.isolation,
    commandTimeoutMs: setup.commandTimeoutMs,
  });
  // Copy-mode origin/source path mappings: absolute paths under the declared
  // origin or fixture source are remapped into the run workspace copy.
  const workspaceMappings =
    setup.workspaceOrigin && setup.workspaceOrigin.mode !== "inPlace"
      ? buildCopyPathMappings(
          workspaceDir,
          setup.workspaceOrigin.sourceWorkspaceDir,
          setup.workspaceOrigin.originWorkspaceDir,
        )
      : [];
  const customTools = loadCustomTools(setup.rootDir);
  for (const def of customTools) registry.registerCustomTool(def);
  const customNames = customTools.map((def) => def.name);
  const contextManager = setup.contextManager;
  const taskTools =
    task.tools && task.tools.length > 0 ? task.tools : [...ALL_TOOL_NAMES, ...customNames];
  const baseAllowedTools = harness.spec.tools.allow.filter((tool) => taskTools.includes(tool));
  const allowedTools = contextManager
    ? [...baseAllowedTools, CONTEXT_QUERY_TOOL_NAME]
    : baseAllowedTools;
  const toolDefs = [
    ...registry.getDefinitions(baseAllowedTools),
    ...(contextManager ? [contextQueryToolDefinition] : []),
  ];
  let systemPrompt = harness.render({
    input: task.input,
    tools: toolDefs.map((d) => `- ${d.name}: ${d.description}`).join("\n"),
    workspace: workspaceDir,
    acceptance: describeVerifiers(task),
  });
  if (contextManager) {
    systemPrompt += "\n若存在 Archived 蓝图且需要细节，调用 context_query。";
  }

  // Authorized session search scope derived from the run context (never model args).
  const sessionScope: SessionQueryScope | undefined = setup.sessionSearch
    ? buildSessionSearchScope(setup)
    : undefined;
  if (
    setup.sessionSearch?.enabled &&
    (allowedTools.includes("session_search") || allowedTools.includes("session_read"))
  ) {
    // Kick off chunked background indexing; queries wait at most queryWaitMs.
    setup.sessionSearch.setExcludedSessionIds([setup.sessionState.traceId]);
    setup.sessionSearch.startBackgroundIndex();
  }

  const emitContextEvents = (
    events: import("./context/index.js").ContextManagerEvents,
    turn: number,
  ): void => {
    if (events.context_checked) {
      const checked = events.context_checked;
      trace.emit({
        type: "context.checked",
        threshold: checked.threshold ?? 0,
        ratio: checked.ratio,
        remainingTurns: Math.max(0, harness.spec.maxTurns - turn),
        probability: checked.probability,
        groupCompressible: checked.groupCompressible,
        rolled: checked.rolled,
        paybackOk: checked.paybackOk,
        cacheHitRatio: checked.cacheHitRatio,
        cacheWritePremium: checked.cacheWritePremium,
        reason: checked.reason,
      });
    }
    if (events.context_compacted) {
      const compacted = events.context_compacted;
      const reason =
        compacted.reason === "forced" || compacted.reason === "hard" ? compacted.reason : "prob";
      trace.emit({
        type: "context.compacted",
        groups:
          compacted.groupIds ?? Array.from({ length: compacted.groups }, (_, i) => `g-${i + 1}`),
        chunks: compacted.chunks,
        contextTokens: compacted.contextTokens,
        blueprintTokens: compacted.blueprintTokens,
        ratio: compacted.ratio,
        reason,
      });
    }
    if (events.context_injected) {
      const injected = events.context_injected;
      trace.emit({
        type: "context.injected",
        anchor: injected.anchor,
        kind: injected.kind,
        tokens: injected.tokens,
        chunkIds: injected.chunkIds ?? [],
      });
    }
    if (events.context_evicted) {
      for (const anchor of events.context_evicted.anchors) {
        trace.emit({
          type: "context.evicted",
          anchor,
          reason: events.context_evicted.reason,
        });
      }
    }
  };

  let messages: ModelMessage[] = sessionState.messages;
  const segmentBudget = setup.turnLimit - startTurns;
  let maxTurns = setup.turnLimit;
  let currentModelId = decision.modelId;
  let adapter = deps.getAdapter(currentModelId);
  let turns = startTurns;
  let toolCalls = sessionState.counters.toolCalls;
  let toolFailures = sessionState.counters.toolFailures;
  let toolRejected = sessionState.counters.toolRejected ?? 0;
  let commandFailed = sessionState.counters.commandFailed ?? 0;
  let verificationsPassed = sessionState.counters.verificationsPassed;
  let verificationsFailed = sessionState.counters.verificationsFailed;
  let escalations = sessionState.counters.escalations;
  let outcome: Outcome | undefined;
  let lastError: string | undefined;
  let budgetKind: "cost" | "turns" | "latency" | undefined;
  let budgetStop: BudgetStopInfo | undefined;
  let lastAssistantText: string | undefined;
  let lastWarningThreshold: number | undefined;
  const warnedThresholds = new Set<number>();
  let wrapUpTurnUsed = false;
  const observedPricing = new Map<string, ModelPricingHint>();
  const pricingFor = (modelId: string): ModelPricingHint | undefined => {
    const fromDeps = deps.getModelPricing?.(modelId);
    if (fromDeps) return fromDeps;
    return observedPricing.get(modelId);
  };

  sessionState.messages = messages;
  sessionState.maxTurns = maxTurns;
  sessionState.modelId = currentModelId;
  sessionState.harnessId = decision.harnessId;
  sessionState.turns = turns;

  const persistTurn = (): void => {
    sessionState.messages = messages;
    sessionState.turns = turns;
    sessionState.maxTurns = maxTurns;
    sessionState.modelId = currentModelId;
    sessionState.counters = {
      toolCalls,
      toolFailures,
      toolRejected,
      commandFailed,
      verificationsPassed,
      verificationsFailed,
      escalations,
    };
    writeJsonFileAtomic(
      setup.sessionFile,
      serializeSession(sessionState, trace.filePath, "running"),
    );
  };
  persistTurn();

  const segmentCost = (): number => Math.max(0, traceCost(trace.events) - baseCostUsd);

  const verify = async () => {
    if (task.verifiers.length === 0) {
      return { pass: true, checks: [] };
    }
    // Hidden verifiers never live under runs/<traceId>/ where the model can
    // reach them. Stage a one-shot copy of the workspace + verifiers in an
    // unpredictable temp directory only after the model has stopped, then delete it.
    return await verifyWorkspace({
      task,
      taskDir: setup.taskDir,
      workspaceDir,
      runDir: setup.runDir,
      logFileName: "verification.log",
    });
  };

  // -------------------------------------------------------------------------
  // Automatic handoff (issue #36). Executes at most one handoff phase per
  // segment: preflight (before local model calls) or after a local verifier
  // failure. Returns true when the run should stop (handoff resolved it) or
  // updates the selected model for a restart-stronger re-decision.
  // -------------------------------------------------------------------------
  const handoffPhase = async (
    mode: "preflight" | "post-verification",
    triggers: HandoffTrigger[],
    previousVerification?: Awaited<ReturnType<typeof verify>>,
  ): Promise<{
    stop: boolean;
    outcome?: Outcome;
    lastError?: string;
    restartModelId?: string;
    restartHarnessId?: string;
  }> => {
    const decisionWithHandoff = decision.handoff;
    if (!setup.handoff || !deps.handoffExecutor) return { stop: false };
    if (!decisionWithHandoff || decisionWithHandoff.action !== "handoff") return { stop: false };
    if (mode === "post-verification") {
      // Only run in-loop when the Router actually re-decided to an external target.
      if (triggers.length === 0) return { stop: false };
    }
    const history: HandoffHistoryState = setup.handoffHistory ?? {
      hops: 0,
      visitedTargetIds: [],
    };
    setup.handoffHistory = history;
    const descriptorLookup = setup.handoff.targetDescriptor;
    const result = await runHandoffPhase({
      task,
      taskDir: setup.taskDir,
      rootDir: setup.rootDir,
      runDir: setup.runDir,
      workspaceDir,
      ...(setup.workspaceOrigin ? { workspaceOrigin: setup.workspaceOrigin } : {}),
      trace,
      decision: decisionWithHandoff,
      triggers,
      history,
      fromTargetId: decisionWithHandoff.from.targetId,
      fromTargetKind: decisionWithHandoff.from.kind,
      ...(decisionWithHandoff.direction ? { direction: decisionWithHandoff.direction } : {}),
      ...(decisionWithHandoff.briefProfile
        ? { briefProfile: decisionWithHandoff.briefProfile }
        : {}),
      ...(previousVerification ? { previousVerification } : {}),
      attemptedRoutes: [
        `local:${decision.modelId}×${decision.harnessId}: ${
          mode === "post-verification" ? "verifier failed" : "preflight handoff"
        }`,
      ],
      targetPermissions: setup.handoff.targetPermissions ?? {},
      ...(descriptorLookup ? { targetDescriptor: descriptorLookup } : {}),
      executor: deps.handoffExecutor,
      ...(deps.evaluateHandoff ? { evaluator: deps.evaluateHandoff } : {}),
      ...(setup.onToolApproval
        ? {
            onToolApproval: async (request) => {
              try {
                return await setup.onToolApproval!({
                  toolName: request.toolName,
                  args: request.args,
                  ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
                  ...(request.sideEffect ? { sideEffect: request.sideEffect } : {}),
                  workspaceDir,
                });
              } catch {
                return false;
              }
            },
          }
        : {}),
      options: {
        ...setup.handoff,
        ...(descriptorLookup ? { targetDescriptor: descriptorLookup } : {}),
      },
      ...(setup.signal ? { signal: setup.signal } : {}),
      onScore: (sample) => {
        void deps.recordAgentScore?.(sample);
      },
      startedAt,
      baseCostUsd,
    });

    if (result.verifiedPassed > 0 || result.verifiedFailed > 0) {
      verificationsPassed += result.verifiedPassed;
      verificationsFailed += result.verifiedFailed;
    }
    if (result.resolved) {
      return {
        stop: true,
        outcome: result.outcome,
        ...(result.error ? { lastError: result.error } : {}),
      };
    }
    if (result.restart) {
      return {
        stop: false,
        ...(result.error ? { lastError: result.error } : {}),
        ...(result.restart.modelId ? { restartModelId: result.restart.modelId } : {}),
        ...(result.restart.harnessId ? { restartHarnessId: result.restart.harnessId } : {}),
      };
    }
    return {
      stop: true,
      outcome: result.outcome,
      ...(result.error ? { lastError: result.error } : {}),
    };
  };

  const checkBudget = (): boolean => {
    const elapsed = Date.now() - startedAt;
    const cost = segmentCost();
    if (task.budget?.maxUsd !== undefined && cost > task.budget.maxUsd) {
      budgetKind = "cost";
      trace.emit({
        type: "budget.exceeded",
        kind: "cost",
        limit: task.budget.maxUsd,
        actual: round(cost, 6),
        stage: "pre-turn",
      });
      budgetStop = {
        kind: "cost",
        limit: task.budget.maxUsd,
        actual: round(cost, 6),
        singleCallOvershoot: false,
        priorCostUsd: round(cost, 6),
        stoppedModelCalls: true,
      };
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
      budgetStop = {
        kind: "latency",
        limit: task.budget.maxLatencyMs,
        actual: elapsed,
        singleCallOvershoot: false,
        stoppedModelCalls: true,
      };
      return true;
    }
    if (task.budget?.maxTurns !== undefined) {
      const segmentTurns = turns - startTurns;
      if (segmentTurns >= task.budget.maxTurns) {
        budgetKind = "turns";
        trace.emit({
          type: "budget.exceeded",
          kind: "turns",
          limit: task.budget.maxTurns,
          actual: segmentTurns,
        });
        budgetStop = {
          kind: "turns",
          limit: task.budget.maxTurns,
          actual: segmentTurns,
          singleCallOvershoot: false,
          stoppedModelCalls: true,
        };
        return true;
      }
    }
    return false;
  };

  // Preflight automatic handoff: when Router selected an external target before
  // any local model call, skip the local loop entirely.
  if (
    setup.handoff &&
    deps.handoffExecutor &&
    decision.handoff &&
    decision.handoff.action === "handoff"
  ) {
    const preflight = await handoffPhase("preflight", decision.handoff.triggers);
    if (preflight.lastError) lastError = preflight.lastError;
    if (preflight.stop) {
      outcome = preflight.outcome ?? "failed";
      persistTurn();
    } else if (preflight.restartModelId) {
      currentModelId = preflight.restartModelId;
      adapter = deps.getAdapter(currentModelId);
      escalations += 1;
    }
  }

  while (turns < maxTurns) {
    if (setup.signal?.aborted) {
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

    if (contextManager) {
      const estInputTokens = Math.ceil(
        messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0) / 4,
      );
      const compactResult = await contextManager.compactIfNeeded({
        messages,
        turn: turns,
        estInputTokens,
        contextWindow: setup.contextWindow,
        expectedTurns: harness.spec.maxTurns,
        u: 0.5,
      });
      if (compactResult.action === "compact") {
        messages = compactResult.messages;
        sessionState.messages = messages;
      }
      emitContextEvents(compactResult.events, turns);
    }

    const maxUsd = task.budget?.maxUsd;
    let wrapUpRequest = false;
    let requestTools = toolDefs;
    let requestMessages: ModelMessage[] | undefined;
    let estimatedCallCostUsd: number | undefined;

    // Cost budget pre-call estimation: avoid starting a model call that would
    // overshoot, inject convergence warnings near the limit, and keep one final
    // wrap-up opportunity (tools disabled) when the budget cannot afford a full call.
    if (maxUsd !== undefined) {
      const spent = segmentCost();
      const remaining = maxUsd - spent;
      const pricing = pricingFor(currentModelId);
      const outputTokens = estimateOutputTokens(adapter.capabilities.maxOutputTokens);
      const estimatePreCall = (candidateMessages: ModelMessage[], tools: typeof toolDefs) => {
        const inputTokens = estimateRequestInputTokens({
          system: systemPrompt,
          messages: candidateMessages,
          tools,
        });
        const cost = hasKnownPricing(pricing)
          ? estimateCallCostUsd(pricing, inputTokens, outputTokens)
          : undefined;
        return { inputTokens, cost };
      };

      let pre = estimatePreCall(messages, toolDefs);
      estimatedCallCostUsd = pre.cost;
      let action: BudgetEstimateAction = "proceed";
      let warningThreshold: number | undefined;
      let contextShrunk = false;
      let wrapUpMessage: string | undefined;
      const ratio = maxUsd > 0 ? spent / maxUsd : spent > 0 ? 1 : 0;

      if (pre.cost !== undefined && pre.cost > remaining) {
        // A full call (with tools) would overshoot. Try to shrink context for a
        // final tools-disabled wrap-up call that fits the remaining budget.
        const shrunk = hasKnownPricing(pricing)
          ? shrinkMessagesForBudget({
              messages,
              system: systemPrompt,
              tools: toolDefs,
              pricing,
              remainingBudgetUsd: remaining,
              outputTokens,
            })
          : { fits: false, messages };
        if (shrunk.fits) {
          // Keep the session history intact; only the wrap-up request is shrunk.
          requestMessages = shrunk.messages;
          contextShrunk = true;
          pre = estimatePreCall(requestMessages, []);
          estimatedCallCostUsd = pre.cost;
          wrapUpRequest = true;
          action = "wrap-up";
          wrapUpTurnUsed = true;
          wrapUpMessage = budgetWrapUpMessage({
            spentUsd: spent,
            limitUsd: maxUsd,
            remainingUsd: remaining,
            estimatedCostUsd: shrunk.estimatedCostUsd,
          });
        } else {
          action = "stop";
        }
      } else if (ratio >= BUDGET_WARNING_THRESHOLDS[0]) {
        for (const threshold of BUDGET_WARNING_THRESHOLDS) {
          if (ratio < threshold || warnedThresholds.has(threshold)) continue;
          warnedThresholds.add(threshold);
          lastWarningThreshold = Math.max(lastWarningThreshold ?? 0, threshold);
          warningThreshold = threshold;
          const warningText = budgetWarningMessage({
            threshold,
            spentUsd: spent,
            limitUsd: maxUsd,
            remainingUsd: remaining,
          });
          messages = [...messages, { role: "user", content: warningText }];
          sessionState.messages = messages;
          trace.emit({
            type: "budget.warning",
            modelId: currentModelId,
            threshold,
            spentUsd: round(spent, 6),
            limitUsd: maxUsd,
            remainingUsd: round(remaining, 6),
            message: warningText,
          });
        }
      }

      trace.emit({
        type: "budget.estimated",
        modelId: currentModelId,
        spentUsd: round(spent, 6),
        limitUsd: maxUsd,
        remainingUsd: round(remaining, 6),
        ratio: round(ratio, 4),
        inputTokens: pre.inputTokens,
        outputTokens,
        ...(pre.cost !== undefined ? { estimatedCostUsd: round(pre.cost, 8) } : {}),
        action,
        ...(warningThreshold !== undefined ? { warningThreshold } : {}),
        wrapUp: wrapUpRequest,
        ...(contextShrunk ? { contextShrunk: true } : {}),
      });

      if (action === "stop") {
        budgetKind = "cost";
        const projected =
          estimatedCallCostUsd !== undefined
            ? round(spent + estimatedCallCostUsd, 6)
            : round(spent, 6);
        trace.emit({
          type: "budget.exceeded",
          kind: "cost",
          limit: maxUsd,
          actual: projected,
          ...(estimatedCallCostUsd !== undefined
            ? { estimatedCallCostUsd: round(estimatedCallCostUsd, 8) }
            : {}),
          estimatedInputTokens: pre.inputTokens,
          stage: "pre-call",
          singleCallOvershoot: false,
        });
        budgetStop = {
          kind: "cost",
          limit: maxUsd,
          actual: round(spent, 6),
          singleCallOvershoot: false,
          overshootCause: "pre-call-estimate-rejected",
          priorCostUsd: round(spent, 6),
          ...(estimatedCallCostUsd !== undefined
            ? { estimatedCallCostUsd: round(estimatedCallCostUsd, 8) }
            : {}),
          ...(lastWarningThreshold !== undefined ? { warningThreshold: lastWarningThreshold } : {}),
          wrapUpTurnUsed,
          stoppedModelCalls: true,
        };
        outcome = "aborted";
        persistTurn();
        break;
      }

      if (wrapUpRequest) {
        requestTools = [];
        trace.emit({
          type: "budget.wrapup",
          modelId: currentModelId,
          spentUsd: round(spent, 6),
          limitUsd: maxUsd,
          remainingUsd: round(remaining, 6),
          ...(estimatedCallCostUsd !== undefined
            ? { estimatedCallCostUsd: round(estimatedCallCostUsd, 8) }
            : {}),
          ...(contextShrunk ? { contextShrunk: true } : {}),
          toolsDisabled: true,
          message: wrapUpMessage ?? "",
        });
        const baseMessages = requestMessages ?? messages;
        requestMessages = wrapUpMessage
          ? [...baseMessages, { role: "user", content: wrapUpMessage }]
          : baseMessages;
        // Re-estimate including the wrap-up instruction message.
        pre = estimatePreCall(requestMessages, requestTools);
        estimatedCallCostUsd = pre.cost;
      }

      // Re-check after injecting the wrap-up instruction: if it no longer fits,
      // stop deterministically without making another model call.
      if (wrapUpRequest && pre.cost !== undefined && pre.cost > remaining) {
        budgetKind = "cost";
        trace.emit({
          type: "budget.exceeded",
          kind: "cost",
          limit: maxUsd,
          actual: round(spent + (estimatedCallCostUsd ?? 0), 6),
          ...(estimatedCallCostUsd !== undefined
            ? { estimatedCallCostUsd: round(estimatedCallCostUsd, 8) }
            : {}),
          estimatedInputTokens: pre.inputTokens,
          stage: "pre-call",
          singleCallOvershoot: false,
        });
        budgetStop = {
          kind: "cost",
          limit: maxUsd,
          actual: round(spent, 6),
          singleCallOvershoot: false,
          overshootCause: "pre-call-estimate-rejected",
          priorCostUsd: round(spent, 6),
          ...(estimatedCallCostUsd !== undefined
            ? { estimatedCallCostUsd: round(estimatedCallCostUsd, 8) }
            : {}),
          ...(lastWarningThreshold !== undefined ? { warningThreshold: lastWarningThreshold } : {}),
          wrapUpTurnUsed,
          stoppedModelCalls: true,
        };
        outcome = "aborted";
        persistTurn();
        break;
      }
    }

    const request = {
      system: systemPrompt,
      messages: (requestMessages ?? messages).map((m) => ({ ...m })),
      tools: requestTools,
      temperature: 0,
    };

    let response: ModelResponse;
    let streamedDelta = false;
    setup.onUiEvent?.({ type: "assistant.call.started", turn: turns, modelId: currentModelId });
    try {
      response = await adapter.call(request, setup.signal, {
        onTextDelta: (delta) => {
          if (!delta) return;
          streamedDelta = true;
          setup.onUiEvent?.({ type: "assistant.delta", text: delta });
        },
        onRetry: (info) => {
          if (streamedDelta) {
            streamedDelta = false;
            setup.onUiEvent?.({ type: "assistant.reset" });
          }
          trace.emit({
            type: "model.retry",
            modelId: currentModelId,
            attempt: info.attempt,
            delayMs: info.delayMs,
            reason: info.reason,
            statusCode: info.statusCode,
            stage: "execute",
            ...(info.code !== undefined ? { code: info.code } : {}),
            ...(info.timeoutMs !== undefined ? { timeoutMs: info.timeoutMs } : {}),
            ...(info.nextTimeoutMs !== undefined ? { nextTimeoutMs: info.nextTimeoutMs } : {}),
            ...(info.elapsedMs !== undefined ? { elapsedMs: info.elapsedMs } : {}),
            ...(info.contextTokens !== undefined ? { contextTokens: info.contextTokens } : {}),
          });
        },
        onAttempt: (info) => {
          trace.emit({
            type: "model.attempt",
            modelId: currentModelId,
            attempt: info.attempt,
            timeoutMs: info.timeoutMs,
            elapsedMs: info.elapsedMs,
            contextTokens: info.contextTokens,
            timeoutAdaptive: info.timeoutAdaptive,
            outcome: info.outcome,
            ...(info.code !== undefined ? { code: info.code } : {}),
            ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}),
            ...(info.retryable !== undefined ? { retryable: info.retryable } : {}),
            ...(info.timeoutStage !== undefined ? { timeoutStage: info.timeoutStage } : {}),
            ...(info.error !== undefined ? { error: info.error } : {}),
            ...(info.retryPlanned !== undefined ? { retryPlanned: info.retryPlanned } : {}),
            ...(info.nextTimeoutMs !== undefined ? { nextTimeoutMs: info.nextTimeoutMs } : {}),
            ...(info.stopReason !== undefined ? { stopReason: info.stopReason } : {}),
            stage: "execute",
          });
        },
      });
    } catch (error) {
      lastError = (error as Error).message;
      persistTurn();
      break;
    }
    setup.onUiEvent?.({
      type: "assistant.completed",
      turn: turns,
      modelId: currentModelId,
      text: response.text ?? "",
      streamed: streamedDelta,
    });

    const inputTokens = toTokenCount(response.usage.inputTokens);
    const outputTokens = toTokenCount(response.usage.outputTokens);
    const totalTokens = toTokenCount(response.usage.totalTokens) || inputTokens + outputTokens;
    const costUsd =
      typeof response.usage.costUsd === "number" && Number.isFinite(response.usage.costUsd)
        ? response.usage.costUsd
        : 0;
    if (response.usage.pricing && response.usage.pricing.costPerMTok) {
      observedPricing.set(currentModelId, {
        costPerMTok: response.usage.pricing.costPerMTok,
        version: response.usage.pricing.version,
      });
    }
    if (response.text && response.text.trim().length > 0) {
      lastAssistantText = response.text;
    }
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
      attempts: response.attempts,
      retries: response.attempts !== undefined ? Math.max(0, response.attempts - 1) : undefined,
      ...(response.timeoutMs !== undefined ? { timeoutMs: response.timeoutMs } : {}),
      ...(response.timeoutAdaptive !== undefined
        ? { timeoutAdaptive: response.timeoutAdaptive }
        : {}),
      ...(response.contextTokens !== undefined ? { contextTokens: response.contextTokens } : {}),
      ...(response.usage.pricing ? { pricing: response.usage.pricing } : {}),
    });

    if (task.budget?.maxUsd !== undefined && segmentCost() > task.budget.maxUsd) {
      const limit = task.budget.maxUsd;
      const actual = round(segmentCost(), 6);
      const priorCost = round(Math.max(0, actual - round(costUsd, 8)), 6);
      const singleCallOvershoot = priorCost <= limit;
      budgetKind = "cost";
      trace.emit({
        type: "budget.exceeded",
        kind: "cost",
        limit,
        actual,
        stage: "post-call",
        singleCallOvershoot,
        priorCostUsd: priorCost,
        ...(estimatedCallCostUsd !== undefined
          ? { estimatedCallCostUsd: round(estimatedCallCostUsd, 8) }
          : {}),
      });
      const overshootUsd = Math.max(0, actual - limit);
      budgetStop = {
        kind: "cost",
        limit,
        actual,
        singleCallOvershoot,
        overshootCause: singleCallOvershoot ? "single-call" : "cumulative",
        priorCostUsd: priorCost,
        ...(estimatedCallCostUsd !== undefined
          ? { estimatedCallCostUsd: round(estimatedCallCostUsd, 8) }
          : {}),
        ...(limit > 0 ? { overshootRatio: round(overshootUsd / limit, 4) } : {}),
        overshootUsd: round(overshootUsd, 6),
        ...(lastWarningThreshold !== undefined ? { warningThreshold: lastWarningThreshold } : {}),
        wrapUpTurnUsed,
        stoppedModelCalls: true,
      };
      // Budget is now spent: no more tool calls or model calls. The deterministic
      // reporter still summarizes partial results from the trace.
      if (response.toolCalls.length === 0) {
        messages.push({ role: "assistant", content: response.text ?? "" });
      }
      outcome = "aborted";
      persistTurn();
      break;
    }

    if (wrapUpRequest) {
      // Final wrap-up turn: tools are disabled and no new tasks may start; treat
      // the response as the final answer and verify deterministically.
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
      } else {
        budgetStop = {
          kind: "cost",
          limit: task.budget?.maxUsd ?? 0,
          actual: round(segmentCost(), 6),
          singleCallOvershoot: false,
          overshootCause: "cumulative",
          ...(lastWarningThreshold !== undefined ? { warningThreshold: lastWarningThreshold } : {}),
          wrapUpTurnUsed: true,
          stoppedModelCalls: true,
        };
        outcome = "aborted";
      }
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
        if (setup.signal?.aborted) break;
        const argsSummary = summarizeArgs(call.arguments);
        if (contextManager && call.name === CONTEXT_QUERY_TOOL_NAME) {
          const rawArgs =
            typeof call.arguments === "string"
              ? (() => {
                  try {
                    return JSON.parse(call.arguments) as Record<string, unknown>;
                  } catch {
                    return {};
                  }
                })()
              : typeof call.arguments === "object" && call.arguments !== null
                ? (call.arguments as Record<string, unknown>)
                : {};
          const question = String(rawArgs.question ?? "");
          const rawBudget = rawArgs.budget;
          const budget =
            typeof rawBudget === "number" && Number.isFinite(rawBudget)
              ? rawBudget
              : contextManager.config.queryDefaultBudget;
          const queryStarted = Date.now();
          const queryResult = await contextManager.queryForTool({ question, budget });
          const parsedQuery = JSON.parse(queryResult.resultJson) as {
            results: Array<{ source: { chunkId: string }; score: number }>;
            truncated: boolean;
          };
          const latencyMs = Date.now() - queryStarted;
          toolCalls += 1;
          trace.emit({
            type: "context.queried",
            question,
            budget,
            hits: parsedQuery.results.length,
            scores: parsedQuery.results.map((r) => r.score),
            truncated: parsedQuery.truncated,
            latencyMs,
          });
          trace.emit({
            type: "context.injected",
            anchor: queryResult.anchor,
            kind: "query",
            tokens: Math.max(1, Math.ceil(queryResult.resultJson.length / 4)),
            chunkIds: parsedQuery.results.map((r) => r.source.chunkId),
          });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: `${queryResult.anchor}\n${queryResult.resultJson}`,
          });
          continue;
        }
        const sideEffect = toolSideEffect(call.name);
        if (
          setup.onToolApproval &&
          allowedTools.includes(call.name) &&
          registry.has(call.name) &&
          toolRequiresApproval(call.name)
        ) {
          let approved = false;
          const approvalRequest = {
            toolName: call.name,
            args: parseApprovalArgs(call.arguments),
            toolCallId: call.id,
            sideEffect,
            workspaceDir,
          };
          setup.onUiEvent?.({
            type: "tool.approval.requested",
            toolName: call.name,
            args: approvalRequest.args,
            argsSummary,
            toolCallId: call.id,
            sideEffect,
            workspaceDir,
          });
          try {
            approved = await setup.onToolApproval(approvalRequest);
          } catch {
            approved = false;
          }
          setup.onUiEvent?.({
            type: "tool.approval.resolved",
            toolName: call.name,
            toolCallId: call.id,
            approved,
          });
          if (!approved) {
            toolFailures += 1;
            toolRejected += 1;
            trace.emit({
              type: "tool.rejected",
              name: call.name,
              args: argsSummary,
              reason: "user-denied",
              toolCallId: call.id,
              sideEffect,
            });
            setup.onUiEvent?.({
              type: "tool.finished",
              name: call.name,
              args: argsSummary,
              argsSummary,
              argsValue: call.arguments,
              ok: false,
              error: "user-denied",
              latencyMs: 0,
              toolCallId: call.id,
              sideEffect,
            });
            messages.push({
              role: "tool",
              toolCallId: call.id,
              name: call.name,
              content: "ERROR: tool rejected: user-denied (user did not approve this tool call)",
            });
            continue;
          }
        }
        setup.onUiEvent?.({
          type: "tool.started",
          name: call.name,
          args: argsSummary,
          argsSummary,
          argsValue: call.arguments,
          toolCallId: call.id,
          sideEffect,
        });
        try {
          const result = await registry.execute(call.name, call.arguments, {
            workspaceDir,
            allowedTools,
            workspaceMappings,
            isolation: setup.isolation,
            commandTimeoutMs: setup.commandTimeoutMs,
            ...(setup.signal ? { signal: setup.signal } : {}),
            ...(setup.sessionSearch ? { sessionSearch: setup.sessionSearch } : {}),
            ...(sessionScope ? { sessionScope } : {}),
            currentSessionId: setup.sessionState.traceId,
          });
          toolCalls += 1;
          if (!result.ok) {
            toolFailures += 1;
            commandFailed += 1;
          }
          const isolation = result.meta?.isolation as
            | "none"
            | "container"
            | "fallback"
            | "unavailable"
            | undefined;
          const rawTruncation =
            result.meta && typeof result.meta === "object"
              ? (result.meta as Record<string, unknown>)
              : undefined;
          const truncation =
            rawTruncation && typeof rawTruncation.truncated === "boolean"
              ? {
                  truncated: rawTruncation.truncated,
                  ...(typeof rawTruncation.originalSize === "number"
                    ? { originalSize: rawTruncation.originalSize }
                    : {}),
                  ...(typeof rawTruncation.shownSize === "number"
                    ? { shownSize: rawTruncation.shownSize }
                    : {}),
                  ...(rawTruncation.lineTruncated === true ? { lineTruncated: true } : {}),
                  ...(Array.isArray(rawTruncation.skippedFiles)
                    ? {
                        skippedFiles: rawTruncation.skippedFiles as Array<{
                          path: string;
                          reason: string;
                          sizeBytes?: number;
                        }>,
                      }
                    : {}),
                }
              : undefined;
          const outputSummary = summarizeToolOutput(result.output);
          trace.emit({
            type: "tool.called",
            name: call.name,
            args: argsSummary,
            ok: result.ok,
            latencyMs: result.latencyMs ?? 0,
            error: result.ok ? undefined : result.error,
            ...(outputSummary !== undefined ? { output: outputSummary } : {}),
            toolCallId: call.id,
            sideEffect,
            ...(isolation ? { isolation } : {}),
            ...(truncation ? { truncation } : {}),
          });
          setup.onUiEvent?.({
            type: "tool.finished",
            name: call.name,
            args: argsSummary,
            argsSummary,
            argsValue: call.arguments,
            ok: result.ok,
            ...(result.ok ? {} : { error: result.error ?? "failed" }),
            latencyMs: result.latencyMs ?? 0,
            ...(outputSummary !== undefined ? { output: result.output } : {}),
            toolCallId: call.id,
            sideEffect,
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
            toolRejected += 1;
            trace.emit({
              type: "tool.rejected",
              name: call.name,
              args: argsSummary,
              reason: error.reason,
              toolCallId: call.id,
              sideEffect,
            });
            setup.onUiEvent?.({
              type: "tool.finished",
              name: call.name,
              args: argsSummary,
              argsSummary,
              argsValue: call.arguments,
              ok: false,
              error: error.reason,
              latencyMs: 0,
              toolCallId: call.id,
              sideEffect,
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

    // Automatic handoff after local verifier failure (issue #36). Only when a
    // HandoffDecision existed (handoff.yaml enabled) and an executor is injected.
    if (setup.handoff && deps.handoffExecutor && decision.handoff) {
      let handoffDecision = decision.handoff;
      if (deps.evaluateHandoff) {
        const history: HandoffHistoryState = setup.handoffHistory ?? {
          hops: 0,
          visitedTargetIds: [],
        };
        setup.handoffHistory = history;
        try {
          handoffDecision = await deps.evaluateHandoff({
            taskId: task.id,
            triggers: [
              {
                code: "verification-failed",
                detail: `local verifier failed (${verification.checks
                  .filter((c) => !c.pass)
                  .map((c) => `${c.type}: ${c.detail ?? "failed"}`)
                  .join("; ")})`,
              },
            ],
            decision: handoffDecision,
            ...(setup.signal ? { signal: setup.signal } : {}),
            history,
          });
        } catch (error) {
          lastError = `evaluateHandoff failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      if (handoffDecision.action === "handoff") {
        // Propagate the fresh decision to the phase by attaching it to a shallow
        // ExecutionSetup view (keeps original decision intact for the session).
        const originalHandoff = setup.handoff;
        const savedDecision = decision.handoff;
        decision.handoff = handoffDecision;
        const result = await handoffPhase(
          "post-verification",
          handoffDecision.triggers,
          verification,
        );
        decision.handoff = savedDecision;
        setup.handoff = originalHandoff;
        if (result.lastError) lastError = result.lastError;
        if (result.stop) {
          outcome = result.outcome ?? "failed";
          persistTurn();
          break;
        }
        if (result.restartModelId) {
          currentModelId = result.restartModelId;
          adapter = deps.getAdapter(currentModelId);
          escalations += 1;
          maxTurns = Math.max(maxTurns, setup.turnLimit + segmentBudget);
          messages.push({
            role: "user",
            content: `Handoff fallback requests restarting with stronger model ${currentModelId}. Fix the issues and deliver the result again.`,
          });
          persistTurn();
          continue;
        }
      }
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
      maxTurns = Math.max(maxTurns, setup.turnLimit + segmentBudget);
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

  const hitTurnCap =
    !outcome && turns >= maxTurns && !budgetKind && !lastError && !setup.signal?.aborted;
  if (!outcome) {
    outcome = budgetKind || setup.signal?.aborted ? "aborted" : "failed";
  }

  const actual: ActualMetrics = {
    turns,
    toolCalls,
    toolFailures,
    toolRejected,
    commandFailed,
    verificationsPassed,
    verificationsFailed,
    escalations,
    costUsd: round(traceCost(trace.events), 6),
    latencyMs: Date.now() - startedAt,
  };

  // Stopped on budget (cost/latency/turns): always produce a useful partial
  // report from deterministic trace/workspace data, never an empty abort.
  let partial: PartialResult | undefined;
  if (budgetKind) {
    partial = buildPartialResult({
      events: trace.events,
      turns,
      costUsd: actual.costUsd,
      maxTurns,
      ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
    });
  }

  return {
    outcome,
    turns,
    actual,
    lastError,
    reportMaxTurns: maxTurns,
    paused: hitTurnCap,
    ...(budgetStop ? { budgetStop } : {}),
    ...(partial ? { partial } : {}),
  };
}

async function finalizeRun(
  setup: ExecutionSetup,
  loop: LoopOutcome,
  deps: RuntimeDeps,
  finish: FinishFn,
): Promise<RunResult> {
  const { rootDir, task, taskDir, trace, decision, estimate, harness, noReport, reporterMode } =
    setup;
  const { outcome, turns, actual, lastError, reportMaxTurns, budgetStop, partial } = loop;

  let report: ExecutionReport | undefined;
  if (!noReport) {
    const reportCtx: ReportContext = {
      traceId: setup.sessionState.traceId,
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
      maxTurns: reportMaxTurns,
      events: trace.events,
      reporterMode,
      error: lastError,
      ...(setup.workspaceOrigin ? { workspaceOrigin: setup.workspaceOrigin } : {}),
      ...(budgetStop ? { budgetStop } : {}),
      ...(partial ? { partial } : {}),
    };
    if (budgetStop) {
      // Hard-budget semantics: never spend more on a model-generated report;
      // use the deterministic reporter so the partial report is always produced.
      trace.emit({
        type: "budget.report",
        reason: "budget",
        ...(budgetStop.singleCallOvershoot ? { singleCallOvershoot: true } : {}),
        partial: partial !== undefined,
      });
      report = buildDeterministicReport({
        traceId: setup.sessionState.traceId,
        task,
        modelId: decision.modelId,
        harnessId: decision.harnessId,
        outcome,
        estimate,
        actual,
        maxTurns: reportMaxTurns,
        events: trace.events,
        error: lastError,
        ...(budgetStop ? { budgetStop } : {}),
        ...(partial ? { partial } : {}),
      });
    } else {
      try {
        report = await deps.report(reportCtx);
      } catch {
        report = buildDeterministicReport({
          traceId: setup.sessionState.traceId,
          task,
          modelId: decision.modelId,
          harnessId: decision.harnessId,
          outcome,
          estimate,
          actual,
          maxTurns: reportMaxTurns,
          events: trace.events,
          error: lastError,
        });
      }
    }
    const reportModelCalled = [...trace.events].reverse().find((e) => e.type === "model.called");
    const reportPricing =
      reportModelCalled && reportModelCalled.type === "model.called"
        ? reportModelCalled.pricing
        : undefined;
    const verificationLogs = [
      ...new Set(
        trace.events.flatMap((event) =>
          event.type === "verification.result"
            ? event.checks.flatMap((check) => (check.logPath ? [check.logPath] : []))
            : [],
        ),
      ),
    ];
    const workspaceDiff = setup.workspaceOrigin
      ? collectWorkspaceDiff(setup.workspaceDir, setup.workspaceOrigin)
      : undefined;
    const handoffSummary = summarizeHandoffReport(trace.events);
    report = ExecutionReportSchema.parse({
      ...report,
      traceId: setup.sessionState.traceId,
      taskId: task.id,
      modelId: decision.modelId,
      harnessId: decision.harnessId,
      outcome,
      estimate,
      actual,
      taskClass: task.kind,
      ...(reportPricing ? { pricing: reportPricing } : {}),
      ...(verificationLogs.length > 0 ? { verificationLogs } : {}),
      ...(loop.paused ? { pauseReason: "max-turns" as const } : {}),
      ...(budgetStop ? { budgetStop } : {}),
      ...(partial ? { partial } : {}),
      ...(setup.workspaceOrigin ? { workspaceOrigin: setup.workspaceOrigin } : {}),
      ...(workspaceDiff ? { workspaceDiff } : {}),
      ...(handoffSummary ? { handoff: handoffSummary } : {}),
    });
    const review = evaluateThoroughReview({
      outcome: report.outcome,
      calibration: report.calibration,
      actual: report.actual,
      estimate: report.estimate,
      trigger: setup.thoroughTrigger,
    });
    report = ExecutionReportSchema.parse({
      ...report,
      needsThoroughReview: review.needsThoroughReview,
      thoroughReasons: review.reasons,
    });
    // Reports are diagnostics too: redact tool-derived error/output text
    // before it reaches traces, JSONL data files or persisted session exports.
    if (!isRawDiagnosticsEnabled()) {
      report = ExecutionReportSchema.parse(redactSensitiveValue(report));
    }
    trace.emit({ type: "report.produced", report });
    appendReportArtifacts(rootDir, task, report, review);
  }

  return finish(
    outcome,
    estimate,
    { decision, report, turns },
    loop.paused ? "paused" : "finished",
    loop.paused ? "max-turns" : undefined,
  );
}

function appendReportArtifacts(
  rootDir: string,
  task: TaskSpec,
  report: ExecutionReport,
  review: ThoroughReviewDecision,
): void {
  const dataDir = path.join(rootDir, "data");
  appendJsonl(path.join(dataDir, "reports.jsonl"), report);
  appendJsonl(path.join(dataDir, "estimates.jsonl"), {
    traceId: report.traceId,
    taskId: task.id,
    taskClass: task.kind,
    kind: task.kind,
    difficulty: report.estimate.difficulty,
    expectedTurns: report.estimate.expectedTurns,
    expectedCostUsd: report.estimate.expectedCostUsd,
    expectedLatencyMs: report.estimate.expectedLatencyMs,
    actualDifficulty: report.observedDifficulty,
    actualTurns: report.actual.turns,
    actualCostUsd: report.actual.costUsd,
    actualLatencyMs: report.actual.latencyMs,
    difficultyError: report.calibration.difficultyError,
    costRatio: review.costRatio,
    latencyRatio: review.latencyRatio,
    outcome: report.outcome,
    needsThoroughReview: review.needsThoroughReview,
    reasons: review.reasons,
    ...(report.budgetStop ? { budgetStop: report.budgetStop } : {}),
    ...(report.partial ? { partialReport: true } : {}),
    // Legacy/extra fields kept for existing readers and reporting.
    estimate: report.estimate,
    actual: report.actual,
    observedDifficulty: report.observedDifficulty,
    calibration: report.calibration,
    at: new Date().toISOString(),
  });
}
