import type {
  ActualMetrics,
  BudgetStopInfo,
  DispatchDecision,
  ExecutionReport,
  Outcome,
  PartialResult,
  TaskEstimate,
  TaskSpec,
  TraceEvent,
  WorkspaceDiff,
  WorkspaceOrigin,
} from "./schema.js";
import { round } from "./util.js";

export interface EstimateKindBaseline {
  difficulty: TaskEstimate["difficulty"];
  expectedTurns: number;
  capabilities: string[];
}

/** Cold-start kind baselines shared by ruleEstimates and deterministic fallback. */
export const KIND_BASELINES: Record<string, EstimateKindBaseline> = {
  "code-fix": { difficulty: 3, expectedTurns: 6, capabilities: ["code", "tools"] },
  "data-extract": { difficulty: 2, expectedTurns: 4, capabilities: ["tools"] },
  refactor: { difficulty: 3, expectedTurns: 7, capabilities: ["code", "tools", "planning"] },
};

export const DEFAULT_KIND_BASELINE: EstimateKindBaseline = {
  difficulty: 3,
  expectedTurns: 6,
  capabilities: ["tools"],
};

/** Conservative default pricing/latency/token assumptions for keyless baselines. */
export const DEFAULT_ESTIMATE_BASELINE = {
  costPerMTok: { in: 0.14, out: 0.42 },
  latencyP95Ms: 6000,
  contextTokensPerTurn: 2000,
  outputTokensPerTurn: 500,
};

export function kindBaseline(kind: string): EstimateKindBaseline {
  return KIND_BASELINES[kind] ?? DEFAULT_KIND_BASELINE;
}

export interface RuleBaselineNumbers {
  difficulty: TaskEstimate["difficulty"];
  expectedTurns: number;
  capabilities: string[];
  expectedCostUsd: number;
  expectedLatencyMs: number;
}

/** Compute non-zero baseline numbers without requiring a model config. */
export function ruleBaselineNumbers(task: Pick<TaskSpec, "kind">): RuleBaselineNumbers {
  const baseline = kindBaseline(task.kind);
  const perTurn =
    (DEFAULT_ESTIMATE_BASELINE.contextTokensPerTurn / 1_000_000) *
      DEFAULT_ESTIMATE_BASELINE.costPerMTok.in +
    (DEFAULT_ESTIMATE_BASELINE.outputTokensPerTurn / 1_000_000) *
      DEFAULT_ESTIMATE_BASELINE.costPerMTok.out;
  return {
    difficulty: baseline.difficulty,
    expectedTurns: baseline.expectedTurns,
    capabilities: [...baseline.capabilities],
    expectedCostUsd: Number((perTurn * baseline.expectedTurns).toFixed(6)),
    expectedLatencyMs: DEFAULT_ESTIMATE_BASELINE.latencyP95Ms * baseline.expectedTurns,
  };
}

export function fallbackEstimate(
  task: TaskSpec,
  reasons: string[] = ["fallback"],
  source: "fallback" | "rules" = "fallback",
): TaskEstimate {
  const risk =
    task.risk ??
    (task.sideEffect === "irreversible"
      ? "high"
      : task.sideEffect === "reversible"
        ? "medium"
        : "low");
  const baseline = ruleBaselineNumbers(task);
  const neededCapabilities = [...baseline.capabilities];
  if (task.verifiers.some((v) => v.type !== "command")) {
    neededCapabilities.push("structured-output");
  }
  return {
    difficulty: baseline.difficulty,
    risk,
    verifiability: task.verifiers.length > 0 ? "objective" : "none",
    expectedTurns: baseline.expectedTurns,
    neededCapabilities,
    expectedCostUsd: baseline.expectedCostUsd,
    expectedLatencyMs: baseline.expectedLatencyMs,
    confidence: 0.2,
    reasons: [...reasons, `rule-baseline:${task.kind}`],
    source,
  };
}

export interface ThoroughTriggerConfig {
  difficultyErrorAbs: number;
  costRatio: number;
  latencyRatio: number;
}

export const DEFAULT_THOROUGH_TRIGGER: ThoroughTriggerConfig = {
  difficultyErrorAbs: 2,
  costRatio: 5,
  latencyRatio: 5,
};

export interface ThoroughReviewDecision {
  needsThoroughReview: boolean;
  reasons: string[];
  difficultyError: number;
  /** Undefined when the estimated cost is 0/missing; no ratio reason is emitted then. */
  costRatio?: number;
  /** Undefined when the estimated latency is 0/missing; no ratio reason is emitted then. */
  latencyRatio?: number;
}

/**
 * Compute actual/expected only when the expected denominator is a positive
 * finite number. Returns undefined instead of 0/Infinity/NaN so callers can
 * skip meaningless ratios.
 */
export function safeRatio(actual: number, expected: number): number | undefined {
  if (!Number.isFinite(expected) || expected <= 0) return undefined;
  if (!Number.isFinite(actual)) return undefined;
  return actual / expected;
}

/**
 * Decide whether estimate-vs-actual deviation requires a thorough review.
 * Ratios are skipped when the expected denominator is 0/missing.
 */
export function evaluateThoroughReview(input: {
  outcome: Outcome;
  calibration: { difficultyError: number };
  actual: ActualMetrics;
  estimate: TaskEstimate;
  trigger?: ThoroughTriggerConfig;
}): ThoroughReviewDecision {
  const trigger = input.trigger ?? DEFAULT_THOROUGH_TRIGGER;
  const difficultyError = input.calibration.difficultyError;
  const costRatio =
    input.estimate.source === "fallback"
      ? undefined
      : safeRatio(input.actual.costUsd, input.estimate.expectedCostUsd);
  const latencyRatio =
    input.estimate.source === "fallback"
      ? undefined
      : safeRatio(input.actual.latencyMs, input.estimate.expectedLatencyMs);
  const reasons: string[] = [];
  if (input.outcome !== "success") reasons.push(`outcome:${input.outcome}`);
  const absDifficultyError = Math.abs(difficultyError);
  if (absDifficultyError >= trigger.difficultyErrorAbs) {
    reasons.push(`difficultyError:${round(absDifficultyError, 4)}>=${trigger.difficultyErrorAbs}`);
  }
  if (costRatio !== undefined && costRatio >= trigger.costRatio) {
    reasons.push(`costRatio:${round(costRatio, 4)}>=${trigger.costRatio}`);
  }
  if (latencyRatio !== undefined && latencyRatio >= trigger.latencyRatio) {
    reasons.push(`latencyRatio:${round(latencyRatio, 4)}>=${trigger.latencyRatio}`);
  }
  return {
    needsThoroughReview: reasons.length > 0,
    reasons,
    difficultyError,
    ...(costRatio !== undefined ? { costRatio } : {}),
    ...(latencyRatio !== undefined ? { latencyRatio } : {}),
  };
}

export interface DeterministicReportInput {
  traceId: string;
  task: TaskSpec;
  modelId: string;
  harnessId: string;
  outcome: Outcome;
  estimate: TaskEstimate;
  actual: ActualMetrics;
  maxTurns: number;
  events: TraceEvent[];
  error?: string;
  budgetStop?: BudgetStopInfo;
  partial?: PartialResult;
  workspaceOrigin?: WorkspaceOrigin;
  workspaceDiff?: WorkspaceDiff;
}

/**
 * Deterministically summarize partial progress from the trace so an aborted
 * cost-budget run still produces a useful report (completed work, verification
 * status, unfinished items) instead of an empty abort.
 */
export function buildPartialResult(input: {
  events: TraceEvent[];
  turns: number;
  costUsd: number;
  maxTurns: number;
  lastAssistantText?: string;
}): PartialResult {
  const toolNames: string[] = [];
  const filesTouched: string[] = [];
  const completed: string[] = [];
  const unfinished: string[] = [];
  const verifications: PartialResult["verifications"] = [];
  let toolCalls = 0;
  let toolFailures = 0;
  let lastToolOutput: string | undefined;
  let lastSuccessOutput: string | undefined;

  for (const event of input.events) {
    if (event.type === "tool.called") {
      toolCalls += 1;
      if (!toolNames.includes(event.name)) toolNames.push(event.name);
      if (!event.ok) {
        toolFailures += 1;
        unfinished.push(`tool-failed:${event.name}${event.error ? `:${event.error}` : ""}`);
      } else {
        lastSuccessOutput = event.output;
      }
      if (event.output !== undefined) lastToolOutput = event.output;
      if (event.ok && (event.name === "write_file" || event.name === "edit_file")) {
        try {
          const args = JSON.parse(event.args) as { path?: unknown };
          if (typeof args.path === "string" && args.path.length > 0) {
            if (!filesTouched.includes(args.path)) filesTouched.push(args.path);
            completed.push(`file-updated:${args.path}`);
          }
        } catch {
          // Non-JSON args summary; skip file attribution.
        }
      }
    } else if (event.type === "verification.result") {
      const detail = event.checks
        .map(
          (check) =>
            `${check.type}:${check.pass ? "ok" : "fail"}${check.detail ? ` (${check.detail})` : ""}`,
        )
        .join("; ");
      verifications.push({ pass: event.pass, ...(detail ? { detail } : {}) });
      if (event.pass) completed.push("verification-passed");
      else unfinished.push(`verification-failed${detail ? `:${detail}` : ""}`);
    }
  }

  if (input.lastAssistantText && input.lastAssistantText.trim().length > 0) {
    completed.push(`assistant:${input.lastAssistantText.trim().slice(0, 200)}`);
  }
  const verificationStatus: PartialResult["verificationStatus"] =
    verifications.length === 0
      ? "not-run"
      : verifications[verifications.length - 1]!.pass
        ? "passed"
        : "failed";
  if (verificationStatus === "not-run") incompletePush(unfinished, "verification-not-run");
  if (
    input.lastAssistantText &&
    input.lastAssistantText.trim().length > 0 &&
    verificationStatus !== "passed"
  ) {
    incompletePush(unfinished, "final-answer-unverified");
  }
  if (completed.length === 0 && filesTouched.length === 0) {
    incompletePush(unfinished, "no-completed-work-recorded");
  }

  const successOutput = lastSuccessOutput ?? lastToolOutput;
  return {
    reason: "budget",
    toolCalls,
    toolFailures,
    toolNames,
    filesTouched,
    ...(successOutput ? { lastToolOutput: successOutput } : {}),
    ...(input.lastAssistantText !== undefined
      ? { lastAssistantText: input.lastAssistantText }
      : {}),
    verifications,
    completed,
    verificationStatus,
    unfinished,
    turns: input.turns,
    costUsd: input.costUsd,
    maxTurns: input.maxTurns,
  };
}

function incompletePush(list: string[], item: string): void {
  if (!list.includes(item)) list.push(item);
}

export function buildDeterministicReport(input: DeterministicReportInput): ExecutionReport {
  const { task, outcome, estimate, actual, maxTurns } = input;
  let observedDifficulty: number = estimate.difficulty;
  if (outcome === "failed" || actual.escalations > 0) observedDifficulty += 1;
  if (actual.turns > estimate.expectedTurns * 1.5) observedDifficulty += 1;
  observedDifficulty = Math.max(1, Math.min(5, Math.round(observedDifficulty)));

  // Fallback estimates use cold-start baselines rather than a real prediction,
  // so ratios against them are omitted instead of emitting misleading values.
  const skipRatios = estimate.source === "fallback";
  const costRatio = skipRatios ? undefined : safeRatio(actual.costUsd, estimate.expectedCostUsd);
  const latencyRatio = skipRatios
    ? undefined
    : safeRatio(actual.latencyMs, estimate.expectedLatencyMs);
  const calibration = {
    difficultyError: round(observedDifficulty - estimate.difficulty, 4),
    ...(costRatio !== undefined ? { costRatio: round(costRatio, 4) } : {}),
    ...(latencyRatio !== undefined ? { latencyRatio: round(latencyRatio, 4) } : {}),
  };

  const attribution: string[] = [];
  const add = (tag: string) => {
    if (!attribution.includes(tag)) attribution.push(tag);
  };
  const failed = outcome === "failed" || outcome === "aborted" || outcome === "human";
  if (outcome === "human") add("irreversible-human-gate");
  if (outcome === "aborted") add("budget-exceeded");
  if (actual.escalations > 0) add("escalated");
  if (actual.toolFailures > 0) add("tool-failures>0");
  if (actual.toolRejected && actual.toolRejected > 0) add("tool-rejected>0");
  if (actual.commandFailed && actual.commandFailed > 0) add("command-failed>0");
  if (actual.verificationsFailed > 0) add("verification-failed");
  if (outcome === "failed" && maxTurns > 0 && actual.turns >= maxTurns) add("turns-exhausted");
  if (input.error && failed) add("model-error");
  if (input.budgetStop?.singleCallOvershoot) add("single-call-overshoot");
  if (input.partial) add("partial-report");
  if (outcome === "failed" && attribution.length === 0) add("unknown-failure");

  const recommendations: string[] = [];
  if (attribution.includes("verification-failed")) {
    recommendations.push("Use a stronger model or a tighter harness for this task class.");
  }
  if (attribution.includes("turns-exhausted")) {
    recommendations.push(
      "Increase maxTurns or tighten steps/checkpoints so the model converges faster.",
    );
  }
  if (attribution.includes("budget-exceeded")) {
    recommendations.push("Raise the task budget or route to a cheaper model/harness.");
  }
  if (attribution.includes("tool-failures>0")) {
    recommendations.push(
      "Review tool arguments; add explicit path/usage constraints to the harness.",
    );
  }
  if (attribution.includes("tool-rejected>0")) {
    recommendations.push(
      "Tool calls were rejected by policy/path guards; ensure task prompts reference the workspace (or declare workspaceOrigin) instead of external absolute paths.",
    );
  }
  if (attribution.includes("command-failed>0")) {
    recommendations.push(
      "Inspect failed command output/timeouts and retry with narrower commands.",
    );
  }
  if (attribution.includes("escalated")) {
    recommendations.push("Route this task class directly to the stronger fallback model.");
  }
  if (attribution.includes("irreversible-human-gate")) {
    recommendations.push(
      "Review the task manually, then rerun with --allow-irreversible if approved.",
    );
  }
  if (attribution.includes("model-error")) {
    recommendations.push("Check model endpoint/key configuration and adapter error details.");
  }
  if (attribution.includes("single-call-overshoot")) {
    recommendations.push(
      "A single large-context call overshot the budget; shrink context or raise the cost budget.",
    );
  }
  if (attribution.includes("partial-report")) {
    recommendations.push(
      "Inspect report.partial for completed work, verification status and unfinished items before resuming.",
    );
  }
  if (recommendations.length === 0 && outcome === "success") {
    recommendations.push("Keep the current model/harness pairing; no changes recommended.");
  }

  return {
    traceId: input.traceId,
    taskId: task.id,
    modelId: input.modelId,
    harnessId: input.harnessId,
    outcome,
    estimate,
    actual,
    observedDifficulty,
    calibration,
    attribution,
    recommendations,
    taskClass: task.kind,
    reporter: "deterministic",
    ...(input.budgetStop ? { budgetStop: input.budgetStop } : {}),
    ...(input.partial ? { partial: input.partial } : {}),
    ...(input.workspaceOrigin ? { workspaceOrigin: input.workspaceOrigin } : {}),
    ...(input.workspaceDiff ? { workspaceDiff: input.workspaceDiff } : {}),
  };
}

export function decisionSummary(decision: DispatchDecision): string {
  return `${decision.modelId} × ${decision.harnessId} (utility=${decision.utility})`;
}
