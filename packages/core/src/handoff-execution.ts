import type {
  HandoffContract,
  HandoffPermissions,
  HandoffReceipt,
  HandoffRollbackStrategy,
} from "./handoff.js";
import type {
  AgentTargetDescriptor,
  HandoffDecision,
  HandoffHistoryState,
  HandoffTrigger,
} from "./handoff-decision.js";
import type { HandoffTargetKind } from "./handoff-target.js";
import type { TaskSpec } from "./schema.js";

export type { HandoffTargetKind } from "./handoff-target.js";
export type { HandoffHistoryState, HandoffTrigger };

/**
 * Runtime-facing handoff execution request (issue #36).
 *
 * Extends the minimal #35 HandoffExecutor request with optional context the
 * Runtime already has (workspace, run dir, rendered brief, task/estimate and an
 * optional per-tool approval callback). All fields are additive so existing
 * test doubles that only read `{ contract, decision, signal }` keep working.
 */
export interface HandoffApprovalRequest {
  toolName: string;
  args?: unknown;
  toolCallId?: string;
  workspaceDir?: string;
  sideEffect?: "none" | "reversible" | "irreversible";
}

export type HandoffApprovalHandler = (
  request: HandoffApprovalRequest,
) => Promise<boolean> | boolean;

export interface HandoffExecutionRequest {
  contract: HandoffContract;
  decision: HandoffDecision;
  signal?: AbortSignal;
  /** Rendered directional brief (already redacted/scrubbed by #34 helpers). */
  brief?: string;
  /** Absolute path of the persisted brief.md (if written by Runtime). */
  briefRef?: string;
  /** Target workspace directory for execution. */
  workspaceDir?: string;
  /** Run detail directory (runs/<traceId>). */
  runDir?: string;
  taskDir?: string;
  task?: TaskSpec;
  /** Optional per-tool approval channel (e.g. CLI/TUI approval callback). */
  onToolApproval?: HandoffApprovalHandler;
  /** Trigger that caused this handoff attempt (verification failure, etc.). */
  triggers?: HandoffTrigger[];
  /** Effective timeout override (ms). */
  timeoutMs?: number;
}

export interface HandoffExecutionOutcome {
  receipt: HandoffReceipt;
  /** Evidence file references created during execution (relative/absolute paths). */
  artifactRefs?: string[];
  evidenceRefs?: string[];
}

/**
 * Executes a prepared handoff contract on an external/internal target and
 * returns the receiver receipt. Later issues (#36 ACP / #37 A2A) implement it.
 */
export type HandoffExecutor = (
  request: HandoffExecutionRequest,
) => Promise<HandoffReceipt> | HandoffReceipt;

export interface HandoffEvaluationRequest {
  taskId: string;
  triggers?: HandoffTrigger[];
  decision?: HandoffDecision;
  signal?: AbortSignal;
  /** Attempt history maintained by Runtime (hops/visited/cooldown/spend). */
  history?: HandoffHistoryState;
}

/**
 * Optional re-evaluation hook: Runtime calls it when a trigger fires (or a
 * handoff attempt fails) to get a fresh HandoffDecision.
 */
export type HandoffEvaluator = (
  request: HandoffEvaluationRequest,
) => Promise<HandoffDecision> | HandoffDecision;

/**
 * Runtime-level handoff policy/options (issue #36). Injected by Pipeline from
 * handoff.yaml so the Runtime can build contracts, take rollback checkpoints
 * and enforce hop/cooldown limits even when only an injected executor exists.
 */
export interface HandoffRuntimeOptions {
  /** Rollback strategy for handoff attempts (default "none"). */
  rollbackStrategy?: HandoffRollbackStrategy;
  /** Restore the checkpoint when a handoff fails (default true when strategy != none). */
  restoreOnFailure?: boolean;
  /** Upper bound on handoff attempts per run (default 3). */
  maxHops?: number;
  /** Minimum ms between handoff attempts (default 0). */
  cooldownMs?: number;
  /** Effective target-level permissions by target id (contract ∩ target). */
  targetPermissions?: Record<string, Partial<HandoffPermissions>>;
  /** Allow completing an unverified handoff when policy explicitly permits it (default false). */
  allowUnverifiedCompletion?: boolean;
  /** Default timeout for external execution if the contract/descriptor has none. */
  timeoutMs?: number;
  /** Resolve a target descriptor for preflight/timeout checks (optional). */
  targetDescriptor?: (targetId: string) => AgentTargetDescriptor | undefined;
}
