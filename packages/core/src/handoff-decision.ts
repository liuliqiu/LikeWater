import { z } from "zod";
import {
  HandoffTargetKindSchema,
  type HandoffTargetRef,
  HandoffTargetRefSchema,
} from "./handoff-target.js";

/**
 * Handoff decision layer (issue #35).
 *
 * Defines AgentTarget descriptors, AgentScore entries, HandoffTrigger /
 * HandoffDecision output and the injectable Runtime handoff interfaces.
 * This module intentionally has no dependency on schema.ts to keep the
 * Dependency graph acyclic (schema.ts embeds HandoffDecision as an optional
 * block on DispatchDecision).
 */

export { HandoffTargetKindSchema, HandoffTargetRefSchema };
export type AgentTargetKind = z.infer<typeof HandoffTargetKindSchema>;
export type { HandoffTargetRef };

// ---------------------------------------------------------------------------
// AgentTarget descriptors
// ---------------------------------------------------------------------------

export const AgentTargetCapabilitiesSchema = z.object({
  tools: z.boolean(),
  structuredOutput: z.boolean().optional(),
  workspaceWrite: z.boolean(),
  contextWindow: z.number().int().positive().optional(),
  modalities: z.array(z.string().min(1)).optional(),
  taskKinds: z.array(z.string().min(1)).optional(),
});
export type AgentTargetCapabilities = z.infer<typeof AgentTargetCapabilitiesSchema>;

export const AgentTargetCostModelSchema = z
  .object({
    unit: z.enum(["token", "call", "time", "none"]),
    fixedUsd: z.number().nonnegative().optional(),
    costPerMTok: z
      .object({
        in: z.number().nonnegative(),
        out: z.number().nonnegative(),
      })
      .optional(),
    perSecondUsd: z.number().nonnegative().optional(),
  })
  .superRefine((cost, ctx) => {
    if (cost.unit === "token" && !cost.costPerMTok) {
      ctx.addIssue({
        code: "custom",
        path: ["costPerMTok"],
        message: "costModel.costPerMTok is required when unit=token",
      });
    }
    if (cost.unit === "time" && cost.perSecondUsd === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["perSecondUsd"],
        message: "costModel.perSecondUsd is required when unit=time",
      });
    }
    if (cost.unit === "call" && cost.fixedUsd === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["fixedUsd"],
        message: "costModel.fixedUsd is required when unit=call",
      });
    }
  });
export type AgentTargetCostModel = z.infer<typeof AgentTargetCostModelSchema>;

export const AgentTargetPermissionsSchema = z.object({
  tools: z.array(z.string().min(1)).optional(),
  writeScope: z.string().optional(),
  network: z.boolean().optional(),
  approvalPolicy: z.enum(["none", "ask", "human-required", "deny"]).optional(),
  allowIrreversible: z.boolean().optional(),
});
export type AgentTargetPermissions = z.infer<typeof AgentTargetPermissionsSchema>;

export const AgentTargetDescriptorSchema = z.object({
  id: z.string().min(1),
  kind: HandoffTargetKindSchema,
  label: z.string().optional(),
  capabilities: AgentTargetCapabilitiesSchema,
  costModel: AgentTargetCostModelSchema,
  permissions: AgentTargetPermissionsSchema.optional(),
  /** 0..1 cold-start prior. Never replaces measured AgentScore samples. */
  trust: z.number().min(0).max(1).optional(),
  /** Optional static latency estimate (ms) for targets whose costModel is not time-based. */
  estLatencyMs: z.number().nonnegative().optional(),
  /**
   * Optional local availability requirements (checked without spawning
   * processes or network calls). Missing env/command eliminates the target.
   */
  requirements: z
    .object({
      env: z.array(z.string().min(1)).optional(),
      command: z.string().min(1).optional(),
    })
    .optional(),
  notes: z.string().optional(),
  // -------------------------------------------------------------------------
  // External ACP target configuration (issue #36). Optional so legacy
  // descriptors/tests that only declare capabilities/cost/permissions keep
  // parsing unchanged; an ACP target without `command` is reported unavailable
  // at execution time.
  // -------------------------------------------------------------------------
  /** Command line for an ACP agent (quotes/paths split via splitAcpCommand). */
  command: z.string().min(1).optional(),
  /** Working directory override ("workspace" = current run workspace, or explicit path). */
  cwd: z.string().min(1).optional(),
  /** Environment variable allowlist passed to the external agent (minimal env). */
  envAllowlist: z.array(z.string().min(1)).optional(),
  /** Per-attempt timeout in ms (defaults to 120000). */
  timeoutMs: z.number().int().positive().optional(),
  /** Max chars of the brief sent in session/prompt (full brief stays on disk). */
  maxPromptChars: z.number().int().positive().optional(),
  // -------------------------------------------------------------------------
  // External A2A target configuration (issue #37). Optional so ACP/internal
  // descriptors keep parsing unchanged; an A2A target without `agentCardUrl`
  // is rejected by handoff config validation and reported unavailable.
  // -------------------------------------------------------------------------
  /** Agent Card URL (full URL or base URL -> /.well-known/agent-card.json). */
  agentCardUrl: z.string().min(1).optional(),
  /** Static credential injection (resolved from env only; never stored in YAML). */
  auth: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("none") }),
      z.object({ type: z.literal("bearer"), tokenEnv: z.string().min(1) }),
      z.object({
        type: z.literal("api-key"),
        apiKeyEnv: z.string().min(1),
        headerName: z.string().min(1).optional(),
      }),
    ])
    .optional(),
  /** GetTask polling interval in ms (default 1000). */
  pollIntervalMs: z.number().int().positive().optional(),
  /** Prefer SendStreamingMessage when the Agent Card advertises streaming (default true). */
  stream: z.boolean().optional(),
  /** Max bytes per landed artifact (default 1048576). */
  maxArtifactBytes: z.number().int().positive().optional(),
  /** Host allowlist for remote artifact URL downloads (empty = no downloads). */
  allowedArtifactHosts: z.array(z.string().min(1)).optional(),
  /** Agent Card cache TTL in ms (default 300000). */
  cardCacheTtlMs: z.number().int().positive().optional(),
  /** Explicitly allow plain http:// for localhost/127.0.0.1 (tests/dev only; default false). */
  allowInsecureLocalhost: z.boolean().optional(),
  /** Copy landed artifacts into the run workspace when the target can write (default true). */
  materializeArtifacts: z.boolean().optional(),
});
export type AgentTargetDescriptor = z.infer<typeof AgentTargetDescriptorSchema>;
export type AgentTargetDescriptorInput = z.input<typeof AgentTargetDescriptorSchema>;

// ---------------------------------------------------------------------------
// AgentScore
// ---------------------------------------------------------------------------

export const AgentScoreSourceSchema = z.enum(["static", "measured", "blended", "cold-start"]);
export type AgentScoreSource = z.infer<typeof AgentScoreSourceSchema>;

export const AgentScoreEntrySchema = z.object({
  targetId: z.string().min(1),
  taskClass: z.string().min(1),
  samples: z.number().int().nonnegative(),
  successRate: z.number().min(0).max(1),
  firstPassRate: z.number().min(0).max(1).optional(),
  reworkRate: z.number().min(0).max(1).optional(),
  escalationRate: z.number().min(0).max(1).optional(),
  costPerSuccessUsd: z.number().nonnegative().optional(),
  p95LatencyMs: z.number().nonnegative().optional(),
  trust: z.number().min(0).max(1).optional(),
  source: AgentScoreSourceSchema,
  updatedAt: z.string().min(1),
  /** Additive accumulators used for incremental AgentScore updates (#36). */
  successCount: z.number().int().nonnegative().optional(),
  reworkCount: z.number().int().nonnegative().optional(),
  escalationCount: z.number().int().nonnegative().optional(),
  totalLatencyMs: z.number().nonnegative().optional(),
  totalCostUsd: z.number().nonnegative().optional(),
  /** Number of samples whose cost was known (costUnknown samples excluded). */
  knownCostSamples: z.number().int().nonnegative().optional(),
  firstPassCount: z.number().int().nonnegative().optional(),
  /** Rolling latency samples (capped) used to compute p95LatencyMs. */
  latencySamples: z.array(z.number().nonnegative()).optional(),
});
export type AgentScoreEntry = z.infer<typeof AgentScoreEntrySchema>;

export const AgentScoresFileSchema = z.object({
  generatedAt: z.string().optional(),
  entries: z.array(AgentScoreEntrySchema),
});
export type AgentScoresFile = z.infer<typeof AgentScoresFileSchema>;

// ---------------------------------------------------------------------------
// Triggers & decision
// ---------------------------------------------------------------------------

export const HandoffTriggerCodeSchema = z.enum([
  "preflight-capability-mismatch",
  "preflight-context-limit",
  "preflight-tools-missing",
  "preflight-risk",
  "preflight-budget",
  "preflight-unavailable",
  "verification-failed",
  "tool-failures",
  "turns-near-limit",
  "context-near-limit",
  "cost-over-threshold",
  "latency-over-threshold",
  "scope-changed",
  "agent-requested",
  "human-requested",
]);
export type HandoffTriggerCode = z.infer<typeof HandoffTriggerCodeSchema>;

export const HandoffTriggerSchema = z.object({
  code: HandoffTriggerCodeSchema,
  detail: z.string().min(1),
  evidenceRef: z.string().optional(),
});
export type HandoffTrigger = z.infer<typeof HandoffTriggerSchema>;

export const HandoffActionSchema = z.enum([
  "execute-local",
  "handoff",
  "restart-stronger",
  "human",
]);
export type HandoffAction = z.infer<typeof HandoffActionSchema>;

export const HandoffCandidateEvaluationSchema = z.object({
  targetId: z.string().min(1),
  kind: HandoffTargetKindSchema,
  modelId: z.string().optional(),
  harnessId: z.string().optional(),
  pSuccess: z.number(),
  costEstUsd: z.number(),
  latencyEstMs: z.number(),
  composite: z.number(),
  utility: z.number(),
  passedQualityGate: z.boolean(),
  eliminatedReason: z.string().optional(),
  scoreSource: AgentScoreSourceSchema,
  transferCostUsd: z.number().optional(),
});
export type HandoffCandidateEvaluation = z.infer<typeof HandoffCandidateEvaluationSchema>;

export const HandoffFallbackSchema = z.object({
  targetId: z.string().optional(),
  modelId: z.string().optional(),
  harnessId: z.string().optional(),
  reason: z.string(),
});
export type HandoffFallback = z.infer<typeof HandoffFallbackSchema>;

export const HandoffDecisionSchema = z.object({
  handoffId: z.string().min(1),
  taskId: z.string().min(1),
  action: HandoffActionSchema,
  direction: z.enum(["escalate", "delegate", "offload"]).optional(),
  briefProfile: z.enum(["strong-to-weak", "weak-to-strong"]).optional(),
  from: HandoffTargetRefSchema,
  selected: HandoffTargetRefSchema,
  modelId: z.string().optional(),
  harnessId: z.string().optional(),
  triggers: z.array(HandoffTriggerSchema),
  reasons: z.array(z.string()),
  candidates: z.array(HandoffCandidateEvaluationSchema),
  fallback: HandoffFallbackSchema.optional(),
  policyVersion: z.string().optional(),
});
export type HandoffDecision = z.infer<typeof HandoffDecisionSchema>;

// ---------------------------------------------------------------------------
// Attempt history shared by Router and Runtime (#35/#36)
// ---------------------------------------------------------------------------

export interface HandoffHistoryState {
  hops: number;
  visitedTargetIds: string[];
  lastFailureTargetId?: string;
  lastHandoffAtMs?: number;
  spentHandoffUsd?: number;
}

// ---------------------------------------------------------------------------
// Injectable Runtime handoff interfaces (types only; execution lives in #36/#37)
// ---------------------------------------------------------------------------

export type {
  HandoffApprovalHandler,
  HandoffApprovalRequest,
  HandoffEvaluationRequest,
  HandoffEvaluator,
  HandoffExecutionOutcome,
  HandoffExecutionRequest,
  HandoffExecutor,
  HandoffRuntimeOptions,
} from "./handoff-execution.js";
