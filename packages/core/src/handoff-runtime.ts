import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createHandoffContract,
  createHandoffReceipt,
  type HandoffContract,
  type HandoffDirection,
  type HandoffEvidence,
  type HandoffPermissions,
  type HandoffReceipt,
  type HandoffReceiptStatus,
  handoffFilePaths,
  renderHandoffBrief,
  writeHandoffFiles,
} from "./handoff.js";
import {
  type AgentTargetDescriptor,
  type HandoffDecision,
  HandoffDecisionSchema,
} from "./handoff-decision.js";
import type {
  HandoffApprovalHandler,
  HandoffExecutionRequest,
  HandoffHistoryState,
  HandoffRuntimeOptions,
  HandoffTargetKind,
  HandoffTrigger,
} from "./handoff-execution.js";
import type { Outcome, TaskSpec, WorkspaceOrigin } from "./schema.js";
import type { TraceWriter } from "./trace.js";
import { traceCost } from "./trace.js";
import { ensureDir, round, truncate, writeJsonFileAtomic } from "./util.js";
import { runVerifiers, type VerificationResult } from "./verifier.js";
import { gitHeadCommit, gitToplevel } from "./workspace.js";

/** Cache/dependency directories excluded from verifier staging and checkpoints. */
const COPY_EXCLUDE_DIRS: readonly string[] = [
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

function copyWorkspace(src: string, dest: string): void {
  fs.rmSync(dest, { recursive: true, force: true });
  if (!fs.existsSync(src)) return;
  const resolvedSrc = path.resolve(src);
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (source) => {
      if (path.resolve(source) === resolvedSrc) return true;
      const parts = path.relative(resolvedSrc, source).split(path.sep);
      return !parts.some((part) => COPY_EXCLUDE_DIRS.includes(part));
    },
  });
}

/**
 * Run the task's own verifiers against a workspace using a throwaway staging
 * copy (hidden verifiers never live under runs/<traceId>/). Shared by the
 * local runtime loop and automatic handoff verification (#36).
 */
export async function verifyWorkspace(input: {
  task: TaskSpec;
  taskDir: string;
  workspaceDir: string;
  runDir: string;
  logFileName?: string;
}): Promise<VerificationResult> {
  if (input.task.verifiers.length === 0) return { pass: true, checks: [] };
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lw-verify-"));
  try {
    const stagingWorkspace = path.join(stagingRoot, "workspace");
    copyWorkspace(input.workspaceDir, stagingWorkspace);
    if (!fs.existsSync(stagingWorkspace)) ensureDir(stagingWorkspace);
    const stagingVerifiers = path.join(stagingRoot, "verifiers");
    const taskVerifiersDir = path.join(input.taskDir, "verifiers");
    if (fs.existsSync(taskVerifiersDir)) {
      fs.cpSync(taskVerifiersDir, stagingVerifiers, { recursive: true });
    }
    return await runVerifiers(input.task.verifiers, {
      workspaceDir: stagingWorkspace,
      runDir: stagingRoot,
      logDir: input.runDir,
      ...(input.logFileName ? { logFileName: input.logFileName } : {}),
    });
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export interface WorkspaceCheckpoint {
  strategy: string;
  checkpointRef?: string;
  createdAt: string;
  restore: () => void;
}

/**
 * Snapshot the workspace before a handoff so failed external work can be
 * rolled back. Uses a plain directory snapshot for all non-"none" strategies
 * (git-worktree additionally records the base commit when available).
 */
export function createWorkspaceCheckpoint(input: {
  workspaceDir: string;
  runDir: string;
  handoffId: string;
  strategy: string;
  workspaceOrigin?: WorkspaceOrigin;
}): WorkspaceCheckpoint {
  const createdAt = new Date().toISOString();
  if (input.strategy === "none") {
    return {
      strategy: "none",
      createdAt,
      restore: () => {
        // No checkpoint: workspace changes are intentionally preserved.
      },
    };
  }
  const dir = path.join(input.runDir, "handoff", input.handoffId, "checkpoint");
  const snapshotDir = path.join(dir, "workspace");
  ensureDir(dir);
  copyWorkspace(input.workspaceDir, snapshotDir);
  const baseCommit =
    input.workspaceOrigin?.baseSnapshot ??
    input.workspaceOrigin?.baseCommit ??
    (gitToplevel(input.workspaceDir) ? gitHeadCommit(input.workspaceDir) : undefined);
  writeJsonFileAtomic(path.join(dir, "checkpoint.json"), {
    handoffId: input.handoffId,
    strategy: input.strategy,
    workspaceDir: input.workspaceDir,
    snapshotDir,
    ...(baseCommit ? { baseCommit } : {}),
    createdAt,
  });
  return {
    strategy: input.strategy,
    checkpointRef: dir,
    createdAt,
    restore: () => {
      // Replace workspace contents with the snapshot (do not delete the directory itself).
      const entries = fs.readdirSync(input.workspaceDir);
      for (const entry of entries) {
        fs.rmSync(path.join(input.workspaceDir, entry), { recursive: true, force: true });
      }
      if (fs.existsSync(snapshotDir)) {
        for (const entry of fs.readdirSync(snapshotDir)) {
          fs.cpSync(path.join(snapshotDir, entry), path.join(input.workspaceDir, entry), {
            recursive: true,
          });
        }
      }
    },
  };
}

export interface HandoffScoreSample {
  targetId: string;
  taskClass: string;
  success: boolean;
  firstPass: boolean;
  rework: boolean;
  escalation: boolean;
  latencyMs: number;
  costUsd?: number;
  costUnknown: boolean;
  verified: boolean;
  unverified: boolean;
  status: HandoffReceiptStatus;
  handoffId: string;
}

export interface HandoffAttemptRecord {
  handoffId: string;
  targetId: string;
  targetKind: HandoffTargetKind;
  status: "verified" | "failed" | "unverified" | "cancelled" | "human";
  reason?: string;
  latencyMs?: number;
  costUsd?: number;
  costUnknown?: boolean;
  rollback?: { strategy: string; checkpointRef?: string; restored: boolean; error?: string };
  receipt?: HandoffReceipt;
  verified?: boolean;
  checks?: VerificationResult["checks"];
}

export interface HandoffRunParams {
  task: TaskSpec;
  taskDir: string;
  rootDir: string;
  runDir: string;
  workspaceDir: string;
  workspaceMode?: string;
  workspaceOrigin?: WorkspaceOrigin;
  trace: TraceWriter;
  decision: HandoffDecision;
  triggers: HandoffTrigger[];
  /** History so far (mutated in place for Router re-decision). */
  history: HandoffHistoryState;
  /** Current local target reference for contract `from`. */
  fromTargetId: string;
  fromTargetKind: HandoffTargetKind;
  briefProfile?: "strong-to-weak" | "weak-to-strong";
  direction?: HandoffDirection;
  /** Optional prior verification result folded into the brief evidence. */
  previousVerification?: VerificationResult;
  /** Attempted routes summary lines derived from local execution so far. */
  attemptedRoutes?: string[];
  /** Target-level permissions by target id (contract ∩ target). */
  targetPermissions?: Record<string, Partial<HandoffPermissions>>;
  /** Optional descriptor lookup for preflight/timeout info. */
  targetDescriptor?: (targetId: string) => AgentTargetDescriptor | undefined;
  executor: (request: HandoffExecutionRequest) => Promise<HandoffReceipt> | HandoffReceipt;
  evaluator?: (request: {
    taskId: string;
    triggers?: HandoffTrigger[];
    decision?: HandoffDecision;
    history?: HandoffHistoryState;
    signal?: AbortSignal;
  }) => Promise<HandoffDecision> | HandoffDecision;
  onToolApproval?: HandoffApprovalHandler;
  options?: HandoffRuntimeOptions;
  signal?: AbortSignal;
  onScore?: (sample: HandoffScoreSample) => void;
  onAttempt?: (record: HandoffAttemptRecord) => void;
  startedAt: number;
  baseCostUsd: number;
  previousHandoffIds?: string[];
}

export interface HandoffRunResult {
  outcome: Outcome;
  /** True when external handoff verified/ran the task successfully (skip local loop). */
  resolved: boolean;
  /** Set when Router re-decided to restart stronger on a local model. */
  restart?: { modelId?: string; harnessId?: string };
  attempts: HandoffAttemptRecord[];
  verifiedPassed: number;
  verifiedFailed: number;
  unverified: number;
  handoffCostUsd: number;
  handoffCostUnknown: boolean;
  error?: string;
}

const APPROVAL_RANK: Record<HandoffPermissions["approvalPolicy"], number> = {
  none: 0,
  ask: 1,
  "human-required": 2,
  deny: 3,
};

function isExternalKind(kind: HandoffTargetKind): boolean {
  return kind === "acp" || kind === "a2a";
}

function briefRefFor(rootDir: string, briefPath: string): string {
  const rel = path.relative(path.resolve(rootDir), path.resolve(briefPath));
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
  return briefPath;
}

function verifierAcceptance(task: TaskSpec): string[] {
  if (task.verifiers.length === 0) {
    return ["No automated verifier configured; result remains unverified until reviewed"];
  }
  return task.verifiers.map((verifier) => {
    if (verifier.type === "command") return `Command verifier must exit 0: ${verifier.cmd.trim()}`;
    if (verifier.type === "json_schema") return "final.json must satisfy the required JSON schema";
    return `final.json field "${verifier.field}" must equal ${JSON.stringify(verifier.value)}`;
  });
}

function buildContract(input: {
  params: HandoffRunParams;
  decision: HandoffDecision;
  handoffId: string;
  targetPermissions?: Partial<HandoffPermissions>;
}): HandoffContract {
  const { params, decision, handoffId } = input;
  const { task, workspaceDir } = params;
  const targetId = decision.selected.targetId;
  const descriptor = params.targetDescriptor?.(targetId);
  // Contract-level permissions start from the task's needs, bounded by the
  // target's declared permissions; the executor intersects again at runtime.
  const neededTools =
    task.tools && task.tools.length > 0
      ? [...task.tools]
      : (descriptor?.permissions?.tools ?? ["read_file", "write_file", "edit_file", "run_command"]);
  const targetTools = descriptor?.permissions?.tools;
  const tools =
    targetTools && targetTools.length > 0
      ? neededTools.filter((tool) => targetTools.includes(tool))
      : neededTools;
  const targetApproval =
    input.targetPermissions?.approvalPolicy ?? descriptor?.permissions?.approvalPolicy ?? "ask";
  const approvalPolicy =
    APPROVAL_RANK[targetApproval] >= APPROVAL_RANK.ask ? targetApproval : "ask";
  const targetAllowIrreversible =
    input.targetPermissions?.allowIrreversible ?? descriptor?.permissions?.allowIrreversible;
  const permissions: Partial<HandoffPermissions> = {
    tools,
    writeScope: input.targetPermissions?.writeScope ?? ".",
    network: false,
    approvalPolicy,
    allowIrreversible:
      task.sideEffect === "irreversible" ? targetAllowIrreversible === true : false,
  };
  const evidence: HandoffEvidence[] = [];
  if (params.previousVerification && params.previousVerification.checks.length > 0) {
    for (const check of params.previousVerification.checks) {
      evidence.push({
        kind: "test",
        label: `${check.type} verifier`,
        summary: truncate(check.detail ?? (check.pass ? "passed" : "failed"), 600),
        pass: check.pass,
      });
    }
  } else {
    evidence.push({
      kind: "command",
      label: "local execution",
      summary: "handoff initiated before local completion; prior local output omitted",
    });
  }
  const attemptedRoutes =
    params.attemptedRoutes && params.attemptedRoutes.length > 0
      ? params.attemptedRoutes
      : [`local:${params.fromTargetId}: handoff requested by router`];
  const failedChecks = params.previousVerification?.checks.filter((check) => !check.pass) ?? [];
  const openIssues =
    failedChecks.length > 0
      ? failedChecks.map(
          (check) =>
            `verification failed (${check.type}): ${truncate(check.detail ?? "failed", 200)}`,
        )
      : ["verification failed or local execution skipped; resolve remaining task issues"];
  const direction: HandoffDirection = params.direction ?? decision.direction ?? "delegate";
  const briefProfile = params.briefProfile ?? decision.briefProfile ?? "weak-to-strong";
  const rollbackStrategy = params.options?.rollbackStrategy ?? "none";
  const remainingMs =
    task.budget?.maxLatencyMs !== undefined
      ? Math.max(0, task.budget.maxLatencyMs - (Date.now() - params.startedAt))
      : undefined;
  const spent = round(traceCost(params.trace.events), 6);
  const remainingUsd =
    task.budget?.maxUsd !== undefined ? Math.max(0, task.budget.maxUsd - spent) : undefined;

  return createHandoffContract({
    schemaVersion: 1,
    handoffId,
    taskId: task.id,
    createdAt: new Date().toISOString(),
    direction,
    briefProfile,
    from: {
      targetId: params.fromTargetId,
      kind: params.fromTargetKind,
    },
    to: {
      targetId,
      kind: decision.selected.kind,
      ...(decision.selected.modelId ? { modelId: decision.selected.modelId } : {}),
      ...(decision.selected.harnessId ? { harnessId: decision.selected.harnessId } : {}),
      ...(decision.selected.label ? { label: decision.selected.label } : {}),
    },
    objective: task.input,
    originalConstraints: [
      `sideEffect=${task.sideEffect}`,
      `taskKind=${task.kind}`,
      `tools=${(task.tools ?? []).join(",") || "(all default)"}`,
      "Do not access secrets, credentials or paths outside the task workspace",
    ],
    acceptanceCriteria: verifierAcceptance(task),
    verifierSpecs: task.verifiers,
    state: {
      workspace: {
        ...(params.workspaceMode === "copy" ||
        params.workspaceMode === "worktree" ||
        params.workspaceMode === "inPlace"
          ? { mode: params.workspaceMode }
          : {}),
        dir: workspaceDir,
        ...(params.workspaceOrigin?.baseCommit
          ? { baseCommit: params.workspaceOrigin.baseCommit }
          : {}),
        ...(params.workspaceOrigin?.baseSnapshot
          ? { baseSnapshot: params.workspaceOrigin.baseSnapshot }
          : {}),
      },
      artifacts: [],
      evidence,
      attemptedRoutes,
      openIssues,
    },
    permissions,
    budget: {
      ...(remainingUsd !== undefined ? { maxUsd: remainingUsd } : {}),
      ...(remainingMs !== undefined && remainingMs > 0 ? { maxLatencyMs: remainingMs } : {}),
      ...(task.budget?.maxTurns !== undefined ? { maxTurns: task.budget.maxTurns } : {}),
    },
    stopConditions: [
      "Task verifier passes on the handoff workspace",
      "External agent stops (end_turn/cancelled/refusal) — receiver claims are never treated as verification",
      "maxHops reached or budget/timeout exceeded",
    ],
    escalateConditions: [
      "Verifier fails after the handoff",
      "Permission denied for a required tool",
      "Target unavailable, timed out or cancelled",
    ],
    rollback: { strategy: rollbackStrategy },
    ownership: {
      initiator: "like-water",
      executor: targetId,
      verifier: "like-water",
      budgetOwner: "like-water",
    },
  });
}

/**
 * Execute automatic handoff attempts until verification succeeds, a fallback
 * to local/restart/human is decided, or maxHops/budget stops the loop.
 * Every step is mirrored onto the parent trace so it stays self-explanatory.
 */
export async function runHandoffPhase(params: HandoffRunParams): Promise<HandoffRunResult> {
  const { task, workspaceDir, rootDir, runDir, trace, history, executor, evaluator, options } =
    params;
  const maxHops = options?.maxHops ?? 3;
  const restoreOnFailure = options?.restoreOnFailure ?? true;
  const allowUnverified = options?.allowUnverifiedCompletion ?? false;
  const targetPermissions = options?.targetPermissions ?? {};
  const attempts: HandoffAttemptRecord[] = [];
  let verifiedPassed = 0;
  let verifiedFailed = 0;
  let unverified = 0;
  let handoffCostUsd = 0;
  let handoffCostUnknown = false;
  let currentDecision: HandoffDecision = params.decision;
  let triggers: HandoffTrigger[] = params.triggers;
  let lastError: string | undefined;
  let firstPassEligible = true;
  const visited = new Set<string>(params.previousHandoffIds ?? []);
  void visited;

  const fallbackOutcome = (
    decision: HandoffDecision,
    reason: string,
  ): {
    outcome: Outcome;
    resolved: boolean;
    restart?: { modelId?: string; harnessId?: string };
  } => {
    if (decision.action === "restart-stronger" && decision.modelId && decision.harnessId) {
      return {
        outcome: "failed",
        resolved: false,
        restart: { modelId: decision.modelId, harnessId: decision.harnessId },
      };
    }
    if (decision.action === "human" || decision.fallback?.targetId === "human") {
      return { outcome: "human", resolved: true };
    }
    if (decision.fallback?.modelId && decision.fallback.harnessId) {
      return {
        outcome: "failed",
        resolved: false,
        restart: { modelId: decision.fallback.modelId, harnessId: decision.fallback.harnessId },
      };
    }
    lastError = lastError ?? reason;
    return { outcome: "failed", resolved: true };
  };

  for (let hop = 0; hop < maxHops + 1; hop += 1) {
    const target = currentDecision.selected;
    if (currentDecision.action !== "handoff" || !isExternalKind(target.kind)) {
      const fb = fallbackOutcome(currentDecision, "handoff not selected");
      return {
        outcome: fb.outcome,
        resolved: fb.resolved,
        ...(fb.restart ? { restart: fb.restart } : {}),
        attempts,
        verifiedPassed,
        verifiedFailed,
        unverified,
        handoffCostUsd: round(handoffCostUsd, 6),
        handoffCostUnknown,
        ...(lastError ? { error: lastError } : {}),
      };
    }
    const handoffId =
      hop === 0 && !(params.previousHandoffIds ?? []).includes(currentDecision.handoffId)
        ? currentDecision.handoffId
        : `ho-${Date.now()}-${hop}`;
    const startedAt = Date.now();

    // Budget + latency gate before spending on an external agent.
    const segmentSpent = Math.max(0, traceCost(trace.events) - params.baseCostUsd);
    if (task.budget?.maxUsd !== undefined && segmentSpent >= task.budget.maxUsd) {
      const reason = `budget-exceeded: $${round(segmentSpent, 6)} >= budget $${task.budget.maxUsd}`;
      trace.emit({
        type: "handoff.failed",
        handoffId,
        reason,
        recoverable: false,
      });
      const fb = fallbackOutcome(currentDecision, reason);
      return {
        outcome: fb.outcome === "failed" && task.budget ? "aborted" : fb.outcome,
        resolved: fb.resolved,
        ...(fb.restart ? { restart: fb.restart } : {}),
        attempts,
        verifiedPassed,
        verifiedFailed,
        unverified,
        handoffCostUsd: round(handoffCostUsd, 6),
        handoffCostUnknown,
        error: reason,
      };
    }
    const elapsed = Date.now() - params.startedAt;
    const remainingLatencyMs =
      task.budget?.maxLatencyMs !== undefined
        ? Math.max(0, task.budget.maxLatencyMs - elapsed)
        : undefined;
    if (remainingLatencyMs !== undefined && remainingLatencyMs <= 0) {
      const reason = `latency-budget-exceeded: elapsed ${elapsed}ms >= budget ${task.budget?.maxLatencyMs}ms`;
      trace.emit({ type: "handoff.failed", handoffId, reason, recoverable: false });
      return {
        outcome: "aborted",
        resolved: true,
        attempts,
        verifiedPassed,
        verifiedFailed,
        unverified,
        handoffCostUsd: round(handoffCostUsd, 6),
        handoffCostUnknown,
        error: reason,
      };
    }

    const descriptor = params.targetDescriptor?.(target.targetId);
    const timeoutOverride = options?.timeoutMs ?? descriptor?.timeoutMs ?? undefined;
    const effectiveTimeout =
      remainingLatencyMs !== undefined
        ? timeoutOverride !== undefined
          ? Math.min(timeoutOverride, remainingLatencyMs)
          : remainingLatencyMs
        : timeoutOverride;

    const baseContract = buildContract({
      params,
      decision: currentDecision,
      handoffId,
      ...(targetPermissions[target.targetId]
        ? { targetPermissions: targetPermissions[target.targetId] }
        : {}),
    });

    // Checkpoint before external execution when policy requires rollback.
    let checkpoint: WorkspaceCheckpoint | undefined;
    let checkpointError: string | undefined;
    try {
      checkpoint = createWorkspaceCheckpoint({
        workspaceDir,
        runDir,
        handoffId,
        strategy: baseContract.rollback.strategy,
        ...(params.workspaceOrigin ? { workspaceOrigin: params.workspaceOrigin } : {}),
      });
    } catch (error) {
      checkpointError = error instanceof Error ? error.message : String(error);
    }
    const contract = createHandoffContract({
      ...baseContract,
      rollback: {
        strategy: baseContract.rollback.strategy,
        ...(checkpoint?.checkpointRef ? { checkpointRef: checkpoint.checkpointRef } : {}),
      },
    });

    trace.emit({
      type: "handoff.decided",
      handoffId,
      direction: contract.direction,
      fromTargetId: contract.from.targetId,
      toTargetId: contract.to.targetId,
      reason:
        currentDecision.reasons[currentDecision.reasons.length - 1] ??
        triggers.map((t) => `${t.code}: ${t.detail}`).join("; ") ??
        "handoff selected",
      ...(currentDecision.policyVersion ? { policyVersion: currentDecision.policyVersion } : {}),
    });

    let briefRef: string | undefined;
    let briefText: string | undefined;
    let briefBytes: number | undefined;
    let briefError: string | undefined;
    try {
      const rendered = renderHandoffBrief(contract);
      briefText = rendered.brief;
      const written = writeHandoffFiles(contract, {
        runDir,
        handoffId,
        briefOptions: { maxTotalChars: 24_000 },
      });
      briefRef = briefPath(briefRefFor(rootDir, written.briefPath));
      briefBytes = written.briefBytes;
      void rendered;
    } catch (error) {
      briefError = error instanceof Error ? error.message : String(error);
    }
    if (!briefText || briefError) {
      const reason = `brief generation failed: ${briefError ?? "unknown error"}`;
      trace.emit({ type: "handoff.failed", handoffId, reason, recoverable: true });
      lastError = reason;
      const record: HandoffAttemptRecord = {
        handoffId,
        targetId: target.targetId,
        targetKind: target.kind,
        status: "failed",
        reason,
      };
      attempts.push(record);
      params.onAttempt?.(record);
      if (hop >= maxHops) break;
      if (!evaluator) break;
      history.hops += 1;
      history.visitedTargetIds = [...new Set([...history.visitedTargetIds, target.targetId])];
      history.lastFailureTargetId = target.targetId;
      history.lastHandoffAtMs = Date.now();
      currentDecision = HandoffDecisionSchema.parse(
        await evaluator({
          taskId: task.id,
          triggers,
          decision: currentDecision,
          ...(params.signal ? { signal: params.signal } : {}),
          history,
        }),
      );
      triggers = currentDecision.triggers;
      continue;
    }

    trace.emit({
      type: "handoff.sent",
      handoffId,
      toTargetId: target.targetId,
      briefRef:
        briefRef ?? path.join("runs", path.basename(runDir), "handoff", handoffId, "brief.md"),
      ...(briefBytes !== undefined ? { briefBytes } : {}),
    });

    let receipt: HandoffReceipt;
    try {
      const request: HandoffExecutionRequest = {
        contract,
        decision: currentDecision,
        ...(params.signal ? { signal: params.signal } : {}),
        brief: briefText,
        ...(briefRef ? { briefRef } : {}),
        workspaceDir,
        runDir,
        taskDir: params.taskDir,
        task,
        ...(params.onToolApproval ? { onToolApproval: params.onToolApproval } : {}),
        triggers,
        ...(effectiveTimeout !== undefined ? { timeoutMs: effectiveTimeout } : {}),
      };
      const raw = await executor(request);
      receipt = createHandoffReceipt({ ...raw, handoffId });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      receipt = createHandoffReceipt({
        schemaVersion: 1,
        handoffId,
        receivedAt: new Date().toISOString(),
        status: "failed",
        error: reason,
        nextAction: "escalate",
        costUnknown: true,
      });
    }

    const latencyMs = receipt.latencyMs ?? Date.now() - startedAt;
    let receiptStatus: HandoffReceiptStatus = receipt.status;
    const hasVerifier = task.verifiers.length > 0;
    if (receiptStatus === "completed" && !hasVerifier) {
      // Receiver claims completion but the task has no verifier: explicitly unverified.
      receiptStatus = "unverified";
    }
    const costUnknown = receipt.costUnknown === true;
    if (typeof receipt.costUsd === "number") handoffCostUsd += receipt.costUsd;
    if (costUnknown) handoffCostUnknown = true;

    const evidenceRefs = [
      ...(receipt.evidenceRefs ?? []),
      ...receipt.evidence.flatMap((e) => (e.ref ? [e.ref] : [])),
    ];
    const artifactRefs = receipt.artifacts.flatMap((a) => (a.ref ? [a.ref] : []));
    const receiptPath = handoffFilePaths({ runDir, handoffId }).receiptPath;
    const receiptRef = briefRefFor(rootDir, receiptPath);
    const finalReceipt: HandoffReceipt = { ...receipt, status: receiptStatus };
    try {
      writeJsonFileAtomic(receiptPath, finalReceipt);
    } catch {
      // Best-effort persistence; trace still records the status.
    }
    trace.emit({
      type: "handoff.received",
      handoffId,
      status: receiptStatus,
      ...(finalReceipt.stopReason ? { stopReason: finalReceipt.stopReason } : {}),
      receiptRef,
      ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
      ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
      ...(typeof finalReceipt.costUsd === "number" ? { costUsd: finalReceipt.costUsd } : {}),
      ...(costUnknown ? { costUnknown: true } : {}),
      latencyMs,
      targetId: target.targetId,
      ...(finalReceipt.permissionDecisions && finalReceipt.permissionDecisions.length > 0
        ? { permissionDecisions: finalReceipt.permissionDecisions }
        : {}),
    });

    let verified: boolean | undefined;
    let checks: VerificationResult["checks"] | undefined;
    let verifiedOutcome: Outcome = "failed";
    let success = false;

    if (
      receiptStatus === "failed" ||
      receiptStatus === "cancelled" ||
      receiptStatus === "blocked" ||
      receiptStatus === "needs-auth" ||
      receiptStatus === "needs-input"
    ) {
      const reason = finalReceipt.error ?? `ACP handoff status=${receiptStatus}`;
      lastError = reason;
      trace.emit({ type: "handoff.failed", handoffId, reason, recoverable: true });
    } else if (receiptStatus === "unverified") {
      // No task verifier: never claim verified success.
      unverified += 1;
      if (allowUnverified && task.sideEffect !== "irreversible") {
        success = true;
        verifiedOutcome = "success";
      } else {
        const reason =
          "unverified: no task verifier configured; result cannot be treated as verified success";
        lastError = reason;
        trace.emit({ type: "handoff.failed", handoffId, reason, recoverable: true });
      }
    } else {
      // receiptStatus === "completed" AND task has verifier(s): verify ourselves.
      const verification = await verifyWorkspace({
        task,
        taskDir: params.taskDir,
        workspaceDir,
        runDir,
        logFileName: `handoff-${handoffId}.log`,
      });
      verified = verification.pass;
      checks = verification.checks;
      trace.emit({
        type: "verification.result",
        pass: verification.pass,
        checks: verification.checks,
        handoffId,
      });
      trace.emit({
        type: "handoff.verified",
        handoffId,
        pass: verification.pass,
        checks: verification.checks,
      });
      if (verification.pass) {
        verifiedPassed += 1;
        success = true;
        verifiedOutcome = "success";
      } else {
        verifiedFailed += 1;
        const failedDetail = verification.checks
          .filter((check) => !check.pass)
          .map((check) => `${check.type}: ${check.detail ?? "failed"}`)
          .join("; ");
        const reason = `verifier failed after handoff: ${failedDetail}`;
        lastError = reason;
        triggers = [
          {
            code: "verification-failed",
            detail: truncate(reason, 400),
          },
        ];
        trace.emit({ type: "handoff.failed", handoffId, reason, recoverable: true });
      }
    }

    // Score sample (unknown cost is never written as a definite 0).
    const scoreSample: HandoffScoreSample = {
      targetId: target.targetId,
      taskClass: task.kind,
      success,
      firstPass: success && firstPassEligible,
      rework: !success,
      escalation: !success,
      latencyMs,
      ...(typeof finalReceipt.costUsd === "number" ? { costUsd: finalReceipt.costUsd } : {}),
      costUnknown: costUnknown || typeof finalReceipt.costUsd !== "number",
      verified: verified === true,
      unverified: receiptStatus === "unverified",
      status: receiptStatus,
      handoffId,
    };
    firstPassEligible = false;
    params.onScore?.(scoreSample);

    // Roll back on failure/cancel/unverified when a checkpoint exists.
    let rollbackRecord:
      | { strategy: string; checkpointRef?: string; restored: boolean; error?: string }
      | undefined;
    if (!success) {
      const strategy = contract.rollback.strategy;
      if (strategy !== "none") {
        if (!checkpoint || checkpointError) {
          rollbackRecord = {
            strategy,
            ...(checkpoint?.checkpointRef ? { checkpointRef: checkpoint.checkpointRef } : {}),
            restored: false,
            error: checkpointError ?? "checkpoint unavailable",
          };
          trace.emit({
            type: "handoff.failed",
            handoffId,
            reason: `rollback unavailable: ${rollbackRecord.error}`,
            recoverable: true,
            rollback: rollbackRecord,
          });
        } else if (restoreOnFailure) {
          try {
            checkpoint.restore();
            rollbackRecord = {
              strategy,
              ...(checkpoint.checkpointRef ? { checkpointRef: checkpoint.checkpointRef } : {}),
              restored: true,
            };
          } catch (error) {
            rollbackRecord = {
              strategy,
              ...(checkpoint.checkpointRef ? { checkpointRef: checkpoint.checkpointRef } : {}),
              restored: false,
              error: error instanceof Error ? error.message : String(error),
            };
            trace.emit({
              type: "handoff.failed",
              handoffId,
              reason: `rollback failed: ${rollbackRecord.error}`,
              recoverable: true,
              rollback: rollbackRecord,
            });
          }
        } else {
          rollbackRecord = {
            strategy,
            ...(checkpoint.checkpointRef ? { checkpointRef: checkpoint.checkpointRef } : {}),
            restored: false,
          };
        }
      }
    }

    const record: HandoffAttemptRecord = {
      handoffId,
      targetId: target.targetId,
      targetKind: target.kind,
      status: success
        ? "verified"
        : receiptStatus === "cancelled"
          ? "cancelled"
          : receiptStatus === "unverified"
            ? "unverified"
            : "failed",
      ...(success ? {} : { reason: lastError }),
      latencyMs,
      ...(typeof finalReceipt.costUsd === "number" ? { costUsd: finalReceipt.costUsd } : {}),
      ...(costUnknown ? { costUnknown: true } : {}),
      ...(rollbackRecord ? { rollback: rollbackRecord } : {}),
      receipt: finalReceipt,
      ...(verified !== undefined ? { verified } : {}),
      ...(checks ? { checks } : {}),
    };
    attempts.push(record);
    params.onAttempt?.(record);

    if (success) {
      return {
        outcome: verifiedOutcome,
        resolved: true,
        attempts,
        verifiedPassed,
        verifiedFailed,
        unverified,
        handoffCostUsd: round(handoffCostUsd, 6),
        handoffCostUnknown,
      };
    }

    // History update and next-hop decision.
    history.hops += 1;
    history.visitedTargetIds = [...new Set([...history.visitedTargetIds, target.targetId])];
    history.lastFailureTargetId = target.targetId;
    history.lastHandoffAtMs = Date.now();
    history.spentHandoffUsd = round((history.spentHandoffUsd ?? 0) + handoffCostUsd, 6);
    visited.add(handoffId);

    if (history.hops > maxHops || hop >= maxHops) {
      break;
    }
    if (!evaluator) break;
    let nextDecision: HandoffDecision;
    try {
      nextDecision = HandoffDecisionSchema.parse(
        await evaluator({
          taskId: task.id,
          triggers,
          decision: currentDecision,
          ...(params.signal ? { signal: params.signal } : {}),
          history,
        }),
      );
    } catch (error) {
      lastError = `evaluateHandoff failed: ${error instanceof Error ? error.message : String(error)}`;
      break;
    }
    if (
      nextDecision.action === "handoff" &&
      isExternalKind(nextDecision.selected.kind) &&
      !history.visitedTargetIds.includes(nextDecision.selected.targetId)
    ) {
      currentDecision = nextDecision;
      triggers = nextDecision.triggers;
      continue;
    }
    const fb = fallbackOutcome(nextDecision, lastError ?? "handoff failed");
    // When re-decision decides local execution after a failed in-loop handoff,
    // there is no verified external result; treat as failed unless human fallback.
    if (fb.outcome === "failed" && nextDecision.action === "execute-local") {
      return {
        outcome: "failed",
        resolved: true,
        attempts,
        verifiedPassed,
        verifiedFailed,
        unverified,
        handoffCostUsd: round(handoffCostUsd, 6),
        handoffCostUnknown,
        ...(lastError ? { error: lastError } : {}),
      };
    }
    return {
      outcome: fb.outcome,
      resolved: fb.resolved,
      ...(fb.restart ? { restart: fb.restart } : {}),
      attempts,
      verifiedPassed,
      verifiedFailed,
      unverified,
      handoffCostUsd: round(handoffCostUsd, 6),
      handoffCostUnknown,
      ...(lastError ? { error: lastError } : {}),
    };
  }

  return {
    outcome: "failed",
    resolved: true,
    attempts,
    verifiedPassed,
    verifiedFailed,
    unverified,
    handoffCostUsd: round(handoffCostUsd, 6),
    handoffCostUnknown,
    ...(lastError ? { error: lastError } : {}),
  };
}

function briefPath(value: string): string {
  return value;
}

/** Build a report-level handoff summary from trace events (additive field). */
export function summarizeHandoffReport(events: readonly unknown[]):
  | {
      attempts: number;
      targets: string[];
      verifiedPassed: number;
      verifiedFailed: number;
      unverified: number;
      costUsd?: number;
      costUnknown?: boolean;
    }
  | undefined {
  const decided = new Set<string>();
  const targets = new Set<string>();
  let verifiedPassed = 0;
  let verifiedFailed = 0;
  let unverified = 0;
  let costUsd = 0;
  let anyCost = false;
  let costUnknown = false;
  for (const raw of events) {
    const event = raw as Record<string, unknown>;
    if (typeof event.handoffId === "string") {
      if (event.type === "handoff.decided" || event.type === "handoff.sent") {
        decided.add(event.handoffId);
      }
      if (undefined !== event.toTargetId && typeof event.toTargetId === "string") {
        targets.add(event.toTargetId);
      }
      if (event.type === "handoff.verified" && event.pass === true) verifiedPassed += 1;
      if (event.type === "handoff.verified" && event.pass === false) verifiedFailed += 1;
      if (event.type === "handoff.received") {
        if (typeof event.targetId === "string") targets.add(event.targetId);
        if (event.status === "unverified") unverified += 1;
        if (event.costUnknown === true) {
          costUnknown = true;
        } else if (typeof event.costUsd === "number") {
          costUsd += event.costUsd;
          anyCost = true;
        }
      }
    }
  }
  if (decided.size === 0) return undefined;
  return {
    attempts: decided.size,
    targets: [...targets].sort(),
    verifiedPassed,
    verifiedFailed,
    unverified,
    ...(anyCost ? { costUsd: round(costUsd, 6) } : {}),
    ...(costUnknown ? { costUnknown: true } : {}),
  };
}

/** Emit a host-level handoff.failed for diagnostics (helper for Runtime). */
export function emitHandoffFailure(
  trace: TraceWriter,
  input: { handoffId: string; reason: string; recoverable?: boolean },
): void {
  trace.emit({
    type: "handoff.failed",
    handoffId: input.handoffId,
    reason: input.reason,
    ...(input.recoverable !== undefined ? { recoverable: input.recoverable } : {}),
  });
}
