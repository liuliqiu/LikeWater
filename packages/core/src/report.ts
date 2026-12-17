import type {
  ActualMetrics,
  DispatchDecision,
  ExecutionReport,
  Outcome,
  TaskEstimate,
  TaskSpec,
  TraceEvent,
} from "./schema.js";
import { round, safeDivide } from "./util.js";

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
  return {
    difficulty: 3,
    risk,
    verifiability: task.verifiers.length > 0 ? "objective" : "none",
    expectedTurns: 6,
    neededCapabilities: task.tools && task.tools.length > 0 ? ["tools"] : [],
    expectedCostUsd: 0,
    expectedLatencyMs: 0,
    confidence: 0.2,
    reasons,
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
  costRatio: number;
  latencyRatio: number;
}

function ratioOrSentinel(actual: number, expected: number): number {
  return expected > 0 ? actual / expected : 999;
}

/**
 * Decide whether estimate-vs-actual deviation requires a thorough review.
 * Ratios use a 999 sentinel when the expected denominator is <= 0.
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
  const costRatio = ratioOrSentinel(input.actual.costUsd, input.estimate.expectedCostUsd);
  const latencyRatio = ratioOrSentinel(input.actual.latencyMs, input.estimate.expectedLatencyMs);
  const reasons: string[] = [];
  if (input.outcome !== "success") reasons.push(`outcome:${input.outcome}`);
  const absDifficultyError = Math.abs(difficultyError);
  if (absDifficultyError >= trigger.difficultyErrorAbs) {
    reasons.push(`difficultyError:${round(absDifficultyError, 4)}>=${trigger.difficultyErrorAbs}`);
  }
  if (costRatio >= trigger.costRatio) {
    reasons.push(`costRatio:${round(costRatio, 4)}>=${trigger.costRatio}`);
  }
  if (latencyRatio >= trigger.latencyRatio) {
    reasons.push(`latencyRatio:${round(latencyRatio, 4)}>=${trigger.latencyRatio}`);
  }
  return {
    needsThoroughReview: reasons.length > 0,
    reasons,
    difficultyError,
    costRatio,
    latencyRatio,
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
}

export function buildDeterministicReport(input: DeterministicReportInput): ExecutionReport {
  const { task, outcome, estimate, actual, maxTurns } = input;
  let observedDifficulty: number = estimate.difficulty;
  if (outcome === "failed" || actual.escalations > 0) observedDifficulty += 1;
  if (actual.turns > estimate.expectedTurns * 1.5) observedDifficulty += 1;
  observedDifficulty = Math.max(1, Math.min(5, Math.round(observedDifficulty)));

  const calibration = {
    difficultyError: round(observedDifficulty - estimate.difficulty, 4),
    costRatio: round(
      safeDivide(actual.costUsd, estimate.expectedCostUsd, actual.costUsd > 0 ? 1 : 0),
      4,
    ),
    latencyRatio: round(
      safeDivide(actual.latencyMs, estimate.expectedLatencyMs, actual.latencyMs > 0 ? 1 : 0),
      4,
    ),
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
  if (actual.verificationsFailed > 0) add("verification-failed");
  if (outcome === "failed" && maxTurns > 0 && actual.turns >= maxTurns) add("turns-exhausted");
  if (input.error && failed) add("model-error");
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
  };
}

export function decisionSummary(decision: DispatchDecision): string {
  return `${decision.modelId} × ${decision.harnessId} (utility=${decision.utility})`;
}
