import { z } from "zod";
import { PartialContextConfigSchema } from "./context/config.js";
import { MAX_COMMAND_TIMEOUT_MS } from "./exec.js";
import { HandoffDecisionSchema } from "./handoff-decision.js";
import { TaskIsolationSchema } from "./isolation.js";

/** A JSON value, used for verifier expected values and tool arguments. */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const SideEffectSchema = z.enum(["none", "reversible", "irreversible"]);
export type SideEffect = z.infer<typeof SideEffectSchema>;

export const BudgetSchema = z.object({
  maxUsd: z.number().nonnegative().optional(),
  maxTurns: z.number().int().positive().optional(),
  maxLatencyMs: z.number().int().positive().optional(),
});
export type Budget = z.infer<typeof BudgetSchema>;

export const CommandVerifierSchema = z.object({
  type: z.literal("command"),
  cmd: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
});

export const JsonSchemaVerifierSchema = z.object({
  type: z.literal("json_schema"),
  /** Inline JSON Schema object serialized as a string, or a path to a schema file. */
  schema: z.string().min(1),
});

export const EqualsVerifierSchema = z.object({
  type: z.literal("equals"),
  /** Dot-separated path into final.json, e.g. "customer.name" or "items.0.id". */
  field: z.string().min(1),
  value: JsonValueSchema,
});

export const VerifierSpecSchema = z.discriminatedUnion("type", [
  CommandVerifierSchema,
  JsonSchemaVerifierSchema,
  EqualsVerifierSchema,
]);
export type VerifierSpec = z.infer<typeof VerifierSpecSchema>;

/** Workspace handling mode for a run. */
export const WorkspaceModeSchema = z.enum(["copy", "worktree", "inPlace"]);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

/** task.yaml `workspaceMode` (accepts "in-place" as an alias for "inPlace"). */
export const TaskWorkspaceModeSchema = z.preprocess(
  (value) => (value === "in-place" ? "inPlace" : value),
  WorkspaceModeSchema,
);

/**
 * Provenance for the workspace a run executed against: how it was created,
 * where it came from and (when available) the git baseline/diff anchor.
 */
export const WorkspaceOriginSchema = z.object({
  mode: WorkspaceModeSchema,
  /** Effective workspace directory used by the run. */
  workspaceDir: z.string(),
  /** Original run workspace path when the persisted session workspace is a snapshot copy. */
  runWorkspaceDir: z.string().optional(),
  /** Directory the workspace was copied from (copy fixture / git repo root). */
  sourceWorkspaceDir: z.string().optional(),
  /** Declared logical origin (task.yaml `workspaceOrigin`) or git repo root. */
  originWorkspaceDir: z.string().optional(),
  /** Git HEAD commit of the origin/source at run start. */
  baseCommit: z.string().optional(),
  /** Synthetic commit created from a dirty source (worktree mode snapshot). */
  baseSnapshot: z.string().optional(),
  /** True when the origin/source had uncommitted changes at run start. */
  sourceDirty: z.boolean().optional(),
});
export type WorkspaceOrigin = z.infer<typeof WorkspaceOriginSchema>;

/** Summary of changes made inside a run workspace (git status/diff). */
export const WorkspaceDiffSchema = z.object({
  available: z.boolean(),
  baseCommit: z.string().optional(),
  baseSnapshot: z.string().optional(),
  changedFiles: z.array(z.string()).optional(),
  statusShort: z.array(z.string()).optional(),
  diffStat: z.string().optional(),
  diff: z.string().optional(),
  truncated: z.boolean().optional(),
  note: z.string().optional(),
});
export type WorkspaceDiff = z.infer<typeof WorkspaceDiffSchema>;

export const TaskSpecSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  input: z.string().min(1),
  sideEffect: SideEffectSchema,
  tools: z.array(z.string().min(1)).optional(),
  budget: BudgetSchema.optional(),
  /** Workspace fixture path relative to the task directory (default: "workspace"). */
  workspace: z.string().optional(),
  /**
   * Optional logical origin for the workspace (absolute path, or relative to the
   * task directory). Copy/worktree runs record it as provenance and remap
   * absolute paths under it to the run workspace; the origin is never mutated.
   */
  workspaceOrigin: z.string().min(1).optional(),
  /** Optional workspace mode for this task (copy default; worktree requires git). */
  workspaceMode: TaskWorkspaceModeSchema.optional(),
  verifiers: z.array(VerifierSpecSchema).default([]),
  /** Ground-truth difficulty annotation used by calibration/eval, not shown to the model. */
  difficulty: z.number().int().min(1).max(5).optional(),
  /** Optional risk override for the estimator fallback. */
  risk: z.enum(["low", "medium", "high"]).optional(),
  /** Optional context_tool config overrides (merged over root context.yaml). */
  context: PartialContextConfigSchema.optional(),
  /** Optional run_command isolation override: "container" | "none" or partial config object. */
  isolation: TaskIsolationSchema.optional(),
  /**
   * Optional default run_command timeout (ms) for this task.
   * Precedence: per-call timeoutMs > CLI --command-timeout-ms / LW_COMMAND_TIMEOUT_MS > task > harness > 60s.
   */
  commandTimeoutMs: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
  /** Optional explicit project label for session search scoping (e.g. "SelfLoop"). */
  project: z.string().min(1).optional(),
  /** Optional session search overrides (scope "all" must be explicitly enabled here/config/CLI). */
  sessionSearch: z
    .object({
      scope: z.enum(["workspace", "all"]).optional(),
      enabled: z.boolean().optional(),
    })
    .optional(),
});
export type TaskSpec = z.infer<typeof TaskSpecSchema>;

export const DifficultySchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);

export const RiskSchema = z.enum(["low", "medium", "high"]);
export const VerifiabilitySchema = z.enum(["objective", "weak", "none"]);

/**
 * A closed non-negative [min, max] interval. Encoded as a fixed-size array
 * (object `items` + minItems/maxItems) rather than a zod tuple: tuple JSON
 * Schema produces `items: [...]`, which OpenAI-compatible providers reject.
 */
const NonNegativeRangeSchema = z.array(z.number().nonnegative()).min(2).max(2);

/** Optional p25-p75 credible intervals for history-calibrated estimates. */
export const TaskEstimateRangesSchema = z.object({
  costUsd: NonNegativeRangeSchema.optional(),
  turns: NonNegativeRangeSchema.optional(),
  latencyMs: NonNegativeRangeSchema.optional(),
});
export type TaskEstimateRanges = z.infer<typeof TaskEstimateRangesSchema>;

export const TaskEstimateSchema = z.object({
  difficulty: DifficultySchema,
  risk: RiskSchema,
  verifiability: VerifiabilitySchema,
  expectedTurns: z.number().positive(),
  neededCapabilities: z.array(z.string()),
  expectedCostUsd: z.number().nonnegative(),
  expectedLatencyMs: z.number().nonnegative(),
  confidence: z.number().min(0).max(1),
  reasons: z.array(z.string()),
  source: z.enum(["model", "fallback", "rules"]).optional(),
  ranges: TaskEstimateRangesSchema.optional(),
});
export type TaskEstimate = z.infer<typeof TaskEstimateSchema>;

export const CandidateEvaluationSchema = z.object({
  modelId: z.string(),
  harnessId: z.string(),
  pSuccess: z.number(),
  costEst: z.number(),
  latencyEst: z.number(),
  composite: z.number(),
  /** P2-2 utility detail: estimated cost in USD (optional for legacy v0 traces). */
  costEstUsd: z.number().optional(),
  /** P2-2 utility detail: estimated latency in ms (optional for legacy v0 traces). */
  latencyEstMs: z.number().optional(),
  /** P2-2 rule-based utility: pSuccess - costWeight*costEstUsd - latencyWeight*(latencyEstMs/1000). */
  utility: z.number().optional(),
  passedQualityGate: z.boolean(),
  eliminatedReason: z.string().optional(),
});
export type CandidateEvaluation = z.infer<typeof CandidateEvaluationSchema>;

export const DispatchDecisionSchema = z.object({
  modelId: z.string(),
  harnessId: z.string(),
  delegate: z.literal(false),
  utility: z.number(),
  reasons: z.array(z.string()),
  fallback: z
    .object({
      modelId: z.string().optional(),
      harnessId: z.string().optional(),
      reason: z.string(),
    })
    .optional(),
  candidates: z.array(CandidateEvaluationSchema).optional(),
  /**
   * Optional handoff decision block (issue #35). Present only when handoff
   * routing is enabled; legacy decisions without it parse unchanged. `delegate`
   * stays `literal(false)` for backward compatibility.
   */
  handoff: HandoffDecisionSchema.optional(),
});
export type DispatchDecision = z.infer<typeof DispatchDecisionSchema>;

export const HarnessStepSchema = z.object({
  id: z.string().min(1),
  instruction: z.string().min(1),
  outputSchema: z.string().optional(),
});

export const CheckpointSchema = z.object({
  afterStep: z.string().min(1).optional(),
  kind: z.enum(["self-check", "run-verifier"]),
});

export const EscalationPolicySchema = z.object({
  onVerificationFail: z.enum(["stronger-model", "none"]).optional(),
});

export const HarnessSpecSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  level: z.enum(["loose", "medium", "tight"]),
  target: z
    .object({
      models: z.array(z.string()).optional(),
      taskKinds: z.array(z.string()).optional(),
    })
    .optional(),
  systemTemplate: z.string().min(1),
  steps: z.array(HarnessStepSchema).optional(),
  checkpoints: z.array(CheckpointSchema).optional(),
  tools: z.object({ allow: z.array(z.string()) }),
  outputSchema: z.string().optional(),
  maxTurns: z.number().int().positive(),
  /**
   * Optional default run_command timeout (ms) for runs using this harness.
   * Lower precedence than task/CLI/config defaults and per-call `timeoutMs`.
   */
  commandTimeoutMs: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
  escalationPolicy: EscalationPolicySchema.optional(),
  createdBy: z.enum(["hand", "generated"]),
  notes: z.string().optional(),
});
export type HarnessSpec = z.infer<typeof HarnessSpecSchema>;

export const OutcomeSchema = z.enum(["success", "failed", "escalated-success", "human", "aborted"]);
export type Outcome = z.infer<typeof OutcomeSchema>;

export const SessionStatusSchema = z.enum(["running", "finished", "paused"]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/** Why a session was paused before reaching a terminal outcome. */
export const PauseReasonSchema = z.enum(["max-turns"]);
export type PauseReason = z.infer<typeof PauseReasonSchema>;

export const ActualMetricsSchema = z.object({
  turns: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  /** Total failures (toolFailures = toolRejected + commandFailed). */
  toolFailures: z.number().int().nonnegative(),
  /** Tool calls rejected before execution (path guard, approval denial, ...). */
  toolRejected: z.number().int().nonnegative().optional(),
  /** Executed tool calls that failed (nonzero command exit, timeout, tool error). */
  commandFailed: z.number().int().nonnegative().optional(),
  verificationsPassed: z.number().int().nonnegative(),
  verificationsFailed: z.number().int().nonnegative(),
  escalations: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  latencyMs: z.number().nonnegative(),
});
export type ActualMetrics = z.infer<typeof ActualMetricsSchema>;

const CostPerMTokLikeSchema = z.object({
  in: z.number().nonnegative(),
  out: z.number().nonnegative(),
});

export const ReportCalibrationSchema = z.object({
  difficultyError: z.number(),
  /** Omitted when the expected cost was 0/missing (ratio would be meaningless). */
  costRatio: z.number().nonnegative().optional(),
  /** Omitted when the expected latency was 0/missing (ratio would be meaningless). */
  latencyRatio: z.number().nonnegative().optional(),
});

/** Effective pricing provenance recorded on model calls, traces and reports. */
export const PricingMetadataSchema = z.object({
  source: z.string(),
  version: z.string(),
  costPerMTok: CostPerMTokLikeSchema,
  baseCostPerMTok: CostPerMTokLikeSchema.optional(),
  overrideApplied: z.boolean(),
  nightDiscountApplied: z.boolean(),
  nightDiscountFactor: z.number().nonnegative(),
});
export type PricingMetadata = z.infer<typeof PricingMetadataSchema>;

/** Cause of a single-call cost overshoot (cost before the call vs budget limit). */
export const OvershootCauseSchema = z.enum([
  "single-call",
  "pre-call-estimate-rejected",
  "cumulative",
]);
export type OvershootCause = z.infer<typeof OvershootCauseSchema>;

export const BudgetStopInfoSchema = z.object({
  kind: z.enum(["cost", "turns", "latency"]),
  limit: z.number(),
  actual: z.number(),
  /** True when one model call pushed spend from within budget to over budget. */
  singleCallOvershoot: z.boolean(),
  overshootCause: OvershootCauseSchema.optional(),
  /** Cost spent immediately before the overshooting call (when attributable). */
  priorCostUsd: z.number().nonnegative().optional(),
  /** Pre-call estimate produced before the overshooting call, if any. */
  estimatedCallCostUsd: z.number().nonnegative().optional(),
  overshootUsd: z.number().nonnegative().optional(),
  overshootRatio: z.number().nonnegative().optional(),
  /** Highest budget warning threshold (0.8 / 0.9) injected before stopping. */
  warningThreshold: z.number().optional(),
  /** True when a final wrap-up turn (or shrink attempt) was used before stopping. */
  wrapUpTurnUsed: z.boolean().optional(),
  /** True when no model/tool call was made after the budget stop. */
  stoppedModelCalls: z.boolean().optional(),
});
export type BudgetStopInfo = z.infer<typeof BudgetStopInfoSchema>;

export const PartialResultSchema = z.object({
  reason: z.literal("budget"),
  /** Events observed before the stop, by category (deterministic summary). */
  toolCalls: z.number().int().nonnegative(),
  toolFailures: z.number().int().nonnegative(),
  toolNames: z.array(z.string()),
  filesTouched: z.array(z.string()),
  lastToolOutput: z.string().optional(),
  lastAssistantText: z.string().optional(),
  verifications: z.array(z.object({ pass: z.boolean(), detail: z.string().optional() })),
  /** Completed work markers seen in the trace (model text / tool successes). */
  completed: z.array(z.string()),
  /** Verification status summary ("passed" | "failed" | "not-run"). */
  verificationStatus: z.enum(["passed", "failed", "not-run"]),
  /** Unfinished work markers (unverified assistant output / pending errors). */
  unfinished: z.array(z.string()),
  turns: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  maxTurns: z.number().int().nonnegative(),
});
export type PartialResult = z.infer<typeof PartialResultSchema>;

export const ReportHandoffSchema = z.object({
  attempts: z.number().int().nonnegative(),
  targets: z.array(z.string()),
  verifiedPassed: z.number().int().nonnegative(),
  verifiedFailed: z.number().int().nonnegative(),
  unverified: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  costUnknown: z.boolean().optional(),
});
export type ReportHandoff = z.infer<typeof ReportHandoffSchema>;

export const ExecutionReportSchema = z.object({
  traceId: z.string(),
  taskId: z.string(),
  modelId: z.string(),
  harnessId: z.string(),
  outcome: OutcomeSchema,
  estimate: TaskEstimateSchema,
  actual: ActualMetricsSchema,
  observedDifficulty: z.number().min(1).max(5),
  calibration: ReportCalibrationSchema,
  attribution: z.array(z.string()),
  recommendations: z.array(z.string()),
  taskClass: z.string().optional(),
  reporter: z.enum(["model", "deterministic"]).optional(),
  // Optional: true when estimate-vs-actual deviation should trigger a thorough review.
  needsThoroughReview: z.boolean().optional(),
  thoroughReasons: z.array(z.string()).optional(),
  /** Effective pricing provenance used for this run's cost accounting. */
  pricing: PricingMetadataSchema.optional(),
  /** Paths to full verifier logs saved for this run's command verifiers. */
  verificationLogs: z.array(z.string()).optional(),
  /** Present when the run stopped early on a resumable pause (e.g. maxTurns exhausted). */
  pauseReason: PauseReasonSchema.optional(),
  /**
   * Present when a cost budget stopped the run: records whether the overshoot
   * was caused by a single model call (pre-call estimate could not prevent it)
   * and how much warning/wrap-up the runtime injected before stopping.
   */
  budgetStop: BudgetStopInfoSchema.optional(),
  /** Partial results collected when the run stopped on a budget before finishing. */
  partial: PartialResultSchema.optional(),
  /** Workspace provenance (mode, origin, baseline) for this run. */
  workspaceOrigin: WorkspaceOriginSchema.optional(),
  /** Git status/diff summary of the run workspace after execution (when available). */
  workspaceDiff: WorkspaceDiffSchema.optional(),
  /** Optional handoff summary for runs that used automatic handoff (issue #36). */
  handoff: ReportHandoffSchema.optional(),
});
export type ExecutionReport = z.infer<typeof ExecutionReportSchema>;

const traceBase = {
  traceId: z.string(),
  seq: z.number().int().nonnegative(),
  at: z.string(),
};

export const TraceEventSchema = z.discriminatedUnion("type", [
  z.object({
    ...traceBase,
    type: z.literal("run.started"),
    taskId: z.string(),
    taskKind: z.string().optional(),
    sideEffect: SideEffectSchema.optional(),
    modelOverride: z.string().optional(),
    harnessOverride: z.string().optional(),
    /** True when this segment resumes an existing session. */
    resumed: z.boolean().optional(),
    /** Turns already consumed before this resumed segment started. */
    previousTurns: z.number().int().nonnegative().optional(),
    /** Turn cap for this resumed segment. */
    maxTurns: z.number().int().positive().optional(),
    /** Effective workspace directory used by the run (real cwd in in-place mode). */
    workspaceDir: z.string().optional(),
    /** Workspace provenance (mode, origin, baseline). */
    workspaceOrigin: WorkspaceOriginSchema.optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("estimate.produced"),
    estimate: TaskEstimateSchema,
    mode: z.enum(["fast", "thorough"]).optional(),
    exploration: z.boolean().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("dispatch.decided"),
    decision: DispatchDecisionSchema,
  }),
  z.object({
    ...traceBase,
    type: z.literal("harness.loaded"),
    harnessId: z.string(),
    version: z.number().int(),
    level: z.enum(["loose", "medium", "tight"]),
  }),
  z.object({
    ...traceBase,
    type: z.literal("turn.started"),
    turn: z.number().int().positive(),
    modelId: z.string().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("model.retry"),
    modelId: z.string(),
    attempt: z.number().int().positive(),
    delayMs: z.number().nonnegative(),
    reason: z.string(),
    statusCode: z.number().int().optional(),
    stage: z.string().optional(),
    /** Normalized error code (timeout, rate_limited, server_error, ...). */
    code: z.string().optional(),
    /** Timeout used for the failed attempt (ms). */
    timeoutMs: z.number().int().positive().optional(),
    /** Timeout that will be used for the next attempt (ms, escalated after timeout). */
    nextTimeoutMs: z.number().int().positive().optional(),
    /** Wall-clock duration of the failed attempt (ms). */
    elapsedMs: z.number().nonnegative().optional(),
    /** Estimated context tokens for the request. */
    contextTokens: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("model.attempt"),
    modelId: z.string(),
    attempt: z.number().int().positive(),
    timeoutMs: z.number().int().positive(),
    elapsedMs: z.number().nonnegative(),
    contextTokens: z.number().int().nonnegative(),
    timeoutAdaptive: z.boolean(),
    outcome: z.enum(["success", "error"]),
    code: z.string().optional(),
    statusCode: z.number().int().optional(),
    retryable: z.boolean().optional(),
    timeoutStage: z.enum(["total", "connect"]).optional(),
    error: z.string().optional(),
    retryPlanned: z.boolean().optional(),
    nextTimeoutMs: z.number().int().positive().optional(),
    stopReason: z.enum(["max-attempts", "non-retryable", "call-budget"]).optional(),
    stage: z.string().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("model.called"),
    modelId: z.string(),
    tokens: z.object({
      input: z.number().nonnegative(),
      output: z.number().nonnegative(),
      total: z.number().nonnegative().optional(),
    }),
    costUsd: z.number().nonnegative(),
    latencyMs: z.number().nonnegative(),
    finishReason: z.string(),
    stage: z.string().optional(),
    /** Total attempts made for this model call (1 = no retries). */
    attempts: z.number().int().positive().optional(),
    /** Number of retries before the successful call (attempts - 1). */
    retries: z.number().int().nonnegative().optional(),
    /** Per-attempt timeout used for the successful attempt (ms). */
    timeoutMs: z.number().int().positive().optional(),
    /** True when timeoutMs was widened because of long context. */
    timeoutAdaptive: z.boolean().optional(),
    /** Estimated context tokens for the request. */
    contextTokens: z.number().int().nonnegative().optional(),
    /** Effective pricing provenance used for this call (optional for legacy traces). */
    pricing: PricingMetadataSchema.optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("tool.called"),
    name: z.string(),
    args: z.string(),
    ok: z.boolean(),
    latencyMs: z.number().nonnegative(),
    error: z.string().optional(),
    /** Truncated tool output summary (used for ACP tool_call_update content). */
    output: z.string().optional(),
    toolCallId: z.string().optional(),
    sideEffect: SideEffectSchema.optional(),
    /**
     * Effective run_command isolation for this call: none | container | fallback
     * (unavailable when container was requested but Docker was missing).
     * Optional so legacy traces remain parseable.
     */
    isolation: z.enum(["none", "container", "fallback", "unavailable"]).optional(),
    /** Optional truncation metadata for tools with output caps (grep/read_file). */
    truncation: z
      .object({
        truncated: z.boolean(),
        originalSize: z.number().int().nonnegative().optional(),
        shownSize: z.number().int().nonnegative().optional(),
        lineTruncated: z.boolean().optional(),
        skippedFiles: z
          .array(
            z.object({
              path: z.string(),
              reason: z.string(),
              sizeBytes: z.number().int().nonnegative().optional(),
            }),
          )
          .optional(),
      })
      .optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("tool.rejected"),
    name: z.string(),
    args: z.string().optional(),
    reason: z.string(),
    toolCallId: z.string().optional(),
    sideEffect: SideEffectSchema.optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("verification.result"),
    pass: z.boolean(),
    checks: z.array(
      z.object({
        type: z.string(),
        pass: z.boolean(),
        detail: z.string().optional(),
        /** Full verifier log file path (relative to run dir or absolute), if saved. */
        logPath: z.string().optional(),
      }),
    ),
    /** Optional link to the handoff whose result is being verified. */
    handoffId: z.string().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("escalated"),
    fromModelId: z.string(),
    toModelId: z.string(),
    reason: z.string(),
  }),
  // Handoff lifecycle events (issue #34). All optional-heavy/additive so old
  // traces and summaries keep parsing and replaying.
  z.object({
    ...traceBase,
    type: z.literal("handoff.decided"),
    handoffId: z.string().min(1),
    direction: z.enum(["escalate", "delegate", "offload"]),
    fromTargetId: z.string().min(1),
    toTargetId: z.string().min(1),
    reason: z.string(),
    policyVersion: z.string().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("handoff.sent"),
    handoffId: z.string().min(1),
    toTargetId: z.string().min(1),
    briefRef: z.string().min(1),
    briefBytes: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("handoff.received"),
    handoffId: z.string().min(1),
    status: z.enum([
      "completed",
      "needs-input",
      "needs-auth",
      "blocked",
      "failed",
      "cancelled",
      "unverified",
    ]),
    stopReason: z.string().optional(),
    receiptRef: z.string().optional(),
    artifactRefs: z.array(z.string()).optional(),
    evidenceRefs: z.array(z.string()).optional(),
    costUsd: z.number().nonnegative().optional(),
    costUnknown: z.boolean().optional(),
    latencyMs: z.number().nonnegative().optional(),
    targetId: z.string().optional(),
    permissionDecisions: z
      .array(
        z.object({
          toolCallId: z.string().optional(),
          toolKind: z.string().optional(),
          toolName: z.string().optional(),
          allowed: z.boolean(),
          optionId: z.string().optional(),
          reason: z.string().optional(),
        }),
      )
      .optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("handoff.verified"),
    handoffId: z.string().min(1),
    pass: z.boolean(),
    checks: z.array(
      z.object({
        type: z.string(),
        pass: z.boolean(),
        detail: z.string().optional(),
        logPath: z.string().optional(),
      }),
    ),
  }),
  z.object({
    ...traceBase,
    type: z.literal("handoff.failed"),
    handoffId: z.string().min(1),
    reason: z.string(),
    recoverable: z.boolean().optional(),
    /** Rollback status for the failed handoff attempt (additive, optional). */
    rollback: z
      .object({
        strategy: z.string(),
        checkpointRef: z.string().optional(),
        restored: z.boolean(),
        error: z.string().optional(),
      })
      .optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("budget.exceeded"),
    kind: z.enum(["cost", "turns", "latency"]),
    limit: z.number(),
    actual: z.number(),
    /** Pre-call estimate fields (present when the stop involved cost estimation). */
    estimatedCallCostUsd: z.number().nonnegative().optional(),
    estimatedInputTokens: z.number().int().nonnegative().optional(),
    stage: z.enum(["pre-call", "post-call", "pre-turn"]).optional(),
    /** True when a single call moved spend from within budget to over budget. */
    singleCallOvershoot: z.boolean().optional(),
    priorCostUsd: z.number().nonnegative().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("budget.estimated"),
    modelId: z.string(),
    spentUsd: z.number().nonnegative(),
    limitUsd: z.number().nonnegative(),
    remainingUsd: z.number(),
    ratio: z.number(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    estimatedCostUsd: z.number().nonnegative().optional(),
    action: z.enum(["proceed", "wrap-up", "shrink", "stop"]),
    warningThreshold: z.number().optional(),
    wrapUp: z.boolean(),
    contextShrunk: z.boolean().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("budget.warning"),
    modelId: z.string(),
    threshold: z.number(),
    spentUsd: z.number().nonnegative(),
    limitUsd: z.number().nonnegative(),
    remainingUsd: z.number(),
    message: z.string(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("budget.wrapup"),
    modelId: z.string(),
    spentUsd: z.number().nonnegative(),
    limitUsd: z.number().nonnegative(),
    remainingUsd: z.number(),
    estimatedCallCostUsd: z.number().nonnegative().optional(),
    contextShrunk: z.boolean().optional(),
    toolsDisabled: z.boolean(),
    message: z.string(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("budget.report"),
    reason: z.literal("budget"),
    attribution: z.string().optional(),
    singleCallOvershoot: z.boolean().optional(),
    partial: z.boolean(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("context.checked"),
    threshold: z.number(),
    ratio: z.number(),
    remainingTurns: z.number(),
    probability: z.number(),
    groupCompressible: z.number(),
    rolled: z.boolean(),
    paybackOk: z.boolean(),
    /** Cache-hit price ratio d = cache-hit price / miss price (default 1/50). */
    cacheHitRatio: z.number().optional(),
    /** Explicit cache-write premium w (relative to miss price; default 0). */
    cacheWritePremium: z.number().optional(),
    /** Scheduler reason when notable (e.g. "no-user-turn-groups", "payback"). */
    reason: z.string().optional(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("context.compacted"),
    groups: z.array(z.string()),
    chunks: z.number(),
    contextTokens: z.number(),
    blueprintTokens: z.number(),
    ratio: z.number(),
    reason: z.enum(["prob", "forced", "hard"]),
  }),
  z.object({
    ...traceBase,
    type: z.literal("context.queried"),
    question: z.string(),
    budget: z.number(),
    hits: z.number(),
    scores: z.array(z.number()),
    truncated: z.boolean(),
    latencyMs: z.number(),
  }),
  z.object({
    ...traceBase,
    type: z.literal("context.injected"),
    anchor: z.string(),
    kind: z.enum(["blueprint", "query"]),
    tokens: z.number(),
    chunkIds: z.array(z.string()),
  }),
  z.object({
    ...traceBase,
    type: z.literal("context.evicted"),
    anchor: z.string(),
    reason: z.enum(["ttl", "pressure"]),
  }),
  z.object({
    ...traceBase,
    type: z.literal("report.produced"),
    report: ExecutionReportSchema,
  }),
  z.object({
    ...traceBase,
    type: z.literal("run.finished"),
    outcome: OutcomeSchema,
    costUsd: z.number().nonnegative(),
    latencyMs: z.number().nonnegative(),
    turns: z.number().int().nonnegative().optional(),
    /** Effective pricing version of the last model call in this run (optional). */
    pricingVersion: z.string().optional(),
    /** Present when the run paused on a resumable limit (e.g. maxTurns exhausted). */
    pauseReason: PauseReasonSchema.optional(),
  }),
]);
export type TraceEvent = z.infer<typeof TraceEventSchema>;
export type TraceEventType = TraceEvent["type"];

export type TraceEventInput = {
  [K in TraceEventType]: Omit<Extract<TraceEvent, { type: K }>, "traceId" | "seq" | "at">;
}[TraceEventType];

export const TRACE_EVENT_TYPES: TraceEventType[] = [
  "run.started",
  "estimate.produced",
  "dispatch.decided",
  "harness.loaded",
  "turn.started",
  "model.retry",
  "model.attempt",
  "model.called",
  "tool.called",
  "tool.rejected",
  "verification.result",
  "escalated",
  "handoff.decided",
  "handoff.sent",
  "handoff.received",
  "handoff.verified",
  "handoff.failed",
  "budget.exceeded",
  "budget.estimated",
  "budget.warning",
  "budget.wrapup",
  "budget.report",
  "context.checked",
  "context.compacted",
  "context.queried",
  "context.injected",
  "context.evicted",
  "report.produced",
  "run.finished",
];

export const SessionToolCallSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.unknown(),
});

export const SessionMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
  toolCalls: z.array(SessionToolCallSchema).optional(),
  toolCallId: z.string().optional(),
  name: z.string().optional(),
});
export type SessionMessage = z.infer<typeof SessionMessageSchema>;

export const SessionCountersSchema = z.object({
  toolCalls: z.number().int().nonnegative(),
  toolFailures: z.number().int().nonnegative(),
  toolRejected: z.number().int().nonnegative().optional(),
  commandFailed: z.number().int().nonnegative().optional(),
  verificationsPassed: z.number().int().nonnegative(),
  verificationsFailed: z.number().int().nonnegative(),
  escalations: z.number().int().nonnegative(),
});
export type SessionCounters = z.infer<typeof SessionCountersSchema>;

export const SessionStateSchema = z.object({
  version: z.literal(1),
  traceId: z.string(),
  taskId: z.string(),
  taskDir: z.string(),
  workspaceDir: z.string(),
  /** Workspace provenance recorded for this session (optional for legacy sessions). */
  workspaceOrigin: WorkspaceOriginSchema.optional(),
  modelId: z.string(),
  harnessId: z.string(),
  turns: z.number().int().nonnegative(),
  maxTurns: z.number().int().nonnegative(),
  messages: z.array(SessionMessageSchema),
  counters: SessionCountersSchema,
  estimate: TaskEstimateSchema.optional(),
  decision: DispatchDecisionSchema.optional(),
  status: SessionStatusSchema,
  outcome: OutcomeSchema.optional(),
  pauseReason: PauseReasonSchema.optional(),
  traceFile: z.string(),
});
export type SessionState = z.infer<typeof SessionStateSchema>;

export const ModelCapabilitiesSchema = z.object({
  tools: z.boolean(),
  structuredOutput: z.boolean(),
  streaming: z.boolean().optional(),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().optional(),
  modalities: z.array(z.string()).optional(),
});
