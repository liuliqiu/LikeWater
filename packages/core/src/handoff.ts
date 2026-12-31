import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { redactSensitiveText } from "./redaction.js";
import { type VerifierSpec, VerifierSpecSchema } from "./schema.js";
import { ensureDir, nowIso, truncate, writeJsonFileAtomic } from "./util.js";

/**
 * Protocol-agnostic handoff contract (issue #34).
 *
 * A HandoffContract describes WHAT is handed off, TO WHOM, what the receiver is
 * allowed to do, how the result is verified and how to roll back on failure.
 * It intentionally carries no protocol/wire details (ACP/A2A/MCP mapping is done
 * by later issues) and never carries model-private chain-of-thought.
 */

/** Business action: escalate / delegate / offload. Not equivalent to capability direction. */
export const HandoffDirectionSchema = z.enum(["escalate", "delegate", "offload"]);
export type HandoffDirection = z.infer<typeof HandoffDirectionSchema>;

/**
 * Capability relation between source and target, determined by the Router (#2).
 * Decides required brief fields and filtering/redaction rules.
 */
export const HandoffBriefProfileSchema = z.enum(["strong-to-weak", "weak-to-strong"]);
export type HandoffBriefProfile = z.infer<typeof HandoffBriefProfileSchema>;

import {
  type HandoffTargetKind,
  HandoffTargetKindSchema,
  type HandoffTargetRef,
  HandoffTargetRefSchema,
} from "./handoff-target.js";

export {
  type HandoffTargetKind,
  HandoffTargetKindSchema,
  type HandoffTargetRef,
  HandoffTargetRefSchema,
};

export const HandoffWorkspaceRefSchema = z.object({
  mode: z.enum(["copy", "worktree", "inPlace"]).optional(),
  dir: z.string().optional(),
  baseCommit: z.string().optional(),
  baseSnapshot: z.string().optional(),
  diffRef: z.string().optional(),
});
export type HandoffWorkspaceRef = z.infer<typeof HandoffWorkspaceRefSchema>;

export const HandoffArtifactSchema = z.object({
  label: z.string().min(1),
  ref: z.string().optional(),
  summary: z.string().optional(),
  sha256: z.string().optional(),
});
export type HandoffArtifact = z.infer<typeof HandoffArtifactSchema>;

export const HandoffEvidenceKindSchema = z.enum([
  "test",
  "command",
  "diff",
  "artifact",
  "error",
  "workspace",
  "note",
]);
export type HandoffEvidenceKind = z.infer<typeof HandoffEvidenceKindSchema>;

export const HandoffEvidenceSchema = z.object({
  kind: HandoffEvidenceKindSchema,
  label: z.string().min(1),
  ref: z.string().optional(),
  summary: z.string().optional(),
  pass: z.boolean().optional(),
  truncated: z.boolean().optional(),
});
export type HandoffEvidence = z.infer<typeof HandoffEvidenceSchema>;

/**
 * Handoff state. Deliberately free of any free-form assistant reasoning /
 * thought / private guess fields: only artifacts, evidence, one-line attempted
 * routes and open issues may cross the boundary.
 */
export const HandoffStateSchema = z.object({
  workspace: HandoffWorkspaceRefSchema.default({}),
  artifacts: z.array(HandoffArtifactSchema).default([]),
  evidence: z.array(HandoffEvidenceSchema).default([]),
  /** Only "route + one-line outcome"; private reasoning is forbidden here. */
  attemptedRoutes: z.array(z.string()).default([]),
  openIssues: z.array(z.string()).default([]),
});
export type HandoffState = z.infer<typeof HandoffStateSchema>;

export const HandoffPermissionsSchema = z.object({
  tools: z.array(z.string().min(1)).default([]),
  writeScope: z.string().optional(),
  network: z.boolean().default(false),
  approvalPolicy: z.enum(["none", "ask", "human-required", "deny"]).default("ask"),
  allowIrreversible: z.boolean().default(false),
});
export type HandoffPermissions = z.infer<typeof HandoffPermissionsSchema>;

/**
 * Default minimal permissions. Callers should spread this and opt in
 * explicitly to extra tools/network/irreversible actions.
 */
export const DEFAULT_HANDOFF_PERMISSIONS: HandoffPermissions = {
  tools: [],
  network: false,
  approvalPolicy: "ask",
  allowIrreversible: false,
};

export const HandoffBudgetSchema = z.object({
  maxUsd: z.number().nonnegative().optional(),
  maxTurns: z.number().int().positive().optional(),
  maxLatencyMs: z.number().int().positive().optional(),
  deadline: z.string().optional(),
});
export type HandoffBudget = z.infer<typeof HandoffBudgetSchema>;

export const HandoffRollbackStrategySchema = z.enum([
  "workspace-snapshot",
  "git-worktree",
  "restore-checkpoint",
  "none",
]);
export type HandoffRollbackStrategy = z.infer<typeof HandoffRollbackStrategySchema>;

export const HandoffRollbackSchema = z.object({
  strategy: HandoffRollbackStrategySchema,
  checkpointRef: z.string().optional(),
});
export type HandoffRollback = z.infer<typeof HandoffRollbackSchema>;

export const HandoffOwnershipSchema = z.object({
  /** Initiator targetId or "like-water". */
  initiator: z.string().min(1),
  /** Executor targetId. */
  executor: z.string().min(1),
  /** Final verifier; defaults to the initiator (never the executor alone). */
  verifier: z.string().min(1),
  budgetOwner: z.string().min(1),
  user: z.string().optional(),
});
export type HandoffOwnership = z.infer<typeof HandoffOwnershipSchema>;

const DEFAULT_STATE: HandoffState = {
  workspace: {},
  artifacts: [],
  evidence: [],
  attemptedRoutes: [],
  openIssues: [],
};

const DEFAULT_PERMISSIONS: HandoffPermissions = {
  tools: [],
  network: false,
  approvalPolicy: "ask",
  allowIrreversible: false,
};

export const HandoffContractSchema = z.object({
  schemaVersion: z.literal(1),
  handoffId: z.string().min(1),
  taskId: z.string().min(1),
  parentHandoffId: z.string().min(1).optional(),
  contextId: z.string().optional(),
  createdAt: z.string(),
  direction: HandoffDirectionSchema,
  briefProfile: HandoffBriefProfileSchema,
  from: HandoffTargetRefSchema,
  to: HandoffTargetRefSchema,
  objective: z.string(),
  originalConstraints: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()),
  verifierSpecs: z.array(VerifierSpecSchema).optional(),
  state: HandoffStateSchema.default(DEFAULT_STATE),
  permissions: HandoffPermissionsSchema.default(DEFAULT_PERMISSIONS),
  budget: HandoffBudgetSchema.default({}),
  stopConditions: z.array(z.string()).default([]),
  escalateConditions: z.array(z.string()).default([]),
  rollback: HandoffRollbackSchema.default({ strategy: "none" }),
  ownership: HandoffOwnershipSchema,
});
export type HandoffContract = z.infer<typeof HandoffContractSchema>;
export type HandoffContractInput = z.input<typeof HandoffContractSchema>;

export const HandoffReceiptStatusSchema = z.enum([
  "completed",
  "needs-input",
  "needs-auth",
  "blocked",
  "failed",
  "cancelled",
  "unverified",
]);
export type HandoffReceiptStatus = z.infer<typeof HandoffReceiptStatusSchema>;

export const HandoffNextActionSchema = z.enum([
  "complete",
  "retry",
  "escalate",
  "handoff",
  "human",
  "stop",
]);
export type HandoffNextAction = z.infer<typeof HandoffNextActionSchema>;

export const HandoffReceiptArtifactSchema = z.object({
  label: z.string().min(1),
  ref: z.string().optional(),
  summary: z.string().optional(),
});
export type HandoffReceiptArtifact = z.infer<typeof HandoffReceiptArtifactSchema>;

export const HandoffReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    handoffId: z.string().min(1),
    receivedAt: z.string(),
    status: HandoffReceiptStatusSchema,
    stopReason: z.string().optional(),
    artifacts: z.array(HandoffReceiptArtifactSchema).default([]),
    evidence: z.array(HandoffEvidenceSchema).default([]),
    /** Receiver's self-reported result; NOT proof of verification. */
    claimedResult: z.string().optional(),
    /** Omit (or set costUnknown) when unknown — never fake 0. */
    costUsd: z.number().nonnegative().optional(),
    costUnknown: z.boolean().optional(),
    latencyMs: z.number().nonnegative().optional(),
    nextAction: HandoffNextActionSchema.optional(),
    error: z.string().optional(),
    /** Permission decisions recorded during handoff execution (for replay). */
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
    /** Evidence file paths (e.g. external tool/diff/answer result JSON). */
    evidenceRefs: z.array(z.string()).optional(),
  })
  .superRefine((receipt, ctx) => {
    if (receipt.costUnknown === true && receipt.costUsd !== undefined && receipt.costUsd !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["costUsd"],
        message: "costUsd must be omitted when costUnknown is true",
      });
    }
  });
export type HandoffReceipt = z.infer<typeof HandoffReceiptSchema>;
export type HandoffReceiptInput = z.input<typeof HandoffReceiptSchema>;

/**
 * Build a contract with safe defaults (minimal permissions, no rollback,
 * ownership defaulting verifier/budgetOwner to the initiator) and validate it.
 * Throws a zod error when the input is invalid.
 */
export type HandoffContractCreateInput = Omit<HandoffContractInput, "ownership"> & {
  ownership: Partial<Omit<HandoffOwnership, "initiator">> & { initiator?: string };
};

export function createHandoffContract(input: HandoffContractCreateInput): HandoffContract {
  const ownership = input.ownership;
  const state = input.state as Partial<HandoffState> | undefined;
  const permissions = input.permissions as Partial<HandoffPermissions> | undefined;
  const initiator = ownership?.initiator ?? "like-water";
  const merged: HandoffContractInput = {
    ...input,
    createdAt: input.createdAt ?? nowIso(),
    state: {
      workspace: state?.workspace ?? {},
      artifacts: state?.artifacts ?? [],
      evidence: state?.evidence ?? [],
      attemptedRoutes: state?.attemptedRoutes ?? [],
      openIssues: state?.openIssues ?? [],
    },
    permissions: {
      ...DEFAULT_HANDOFF_PERMISSIONS,
      ...(permissions ?? {}),
    },
    budget: input.budget ?? {},
    stopConditions: input.stopConditions ?? [],
    escalateConditions: input.escalateConditions ?? [],
    rollback: input.rollback ?? { strategy: "none" },
    ownership: {
      initiator,
      executor: ownership?.executor ?? input.to.targetId,
      verifier: ownership?.verifier ?? initiator,
      budgetOwner: ownership?.budgetOwner ?? initiator,
      ...(ownership?.user ? { user: ownership.user } : {}),
    },
  };
  return HandoffContractSchema.parse(merged);
}

export interface HandoffIssue {
  field: string;
  message: string;
}

export interface HandoffValidationResult {
  ok: boolean;
  issues: HandoffIssue[];
  /** Machine-readable hint for receivers when a contract is incomplete. */
  status?: "needs-input";
}

function isBlank(value: string | undefined): boolean {
  return !value || value.trim().length === 0;
}

function nonBlankCount(values: string[]): number {
  return values.filter((v) => v.trim().length > 0).length;
}

/**
 * Direction/profile-aware validation. Never silently produces an empty brief:
 * returns explicit issues so callers can fail or answer `needs-input`.
 */
export function validateHandoffContractForDirection(
  contract: HandoffContract,
): HandoffValidationResult {
  const issues: HandoffIssue[] = [];
  const add = (field: string, message: string) => issues.push({ field, message });

  if (isBlank(contract.objective)) add("objective", "objective is required");
  if (isBlank(contract.from?.targetId)) add("from.targetId", "from.targetId is required");
  if (isBlank(contract.to?.targetId)) add("to.targetId", "to.targetId is required");
  if (isBlank(contract.ownership?.initiator)) {
    add("ownership.initiator", "ownership.initiator is required");
  }
  if (isBlank(contract.ownership?.executor)) {
    add("ownership.executor", "ownership.executor is required");
  }
  if (isBlank(contract.ownership?.verifier)) {
    add("ownership.verifier", "ownership.verifier is required");
  }
  if (isBlank(contract.ownership?.budgetOwner)) {
    add("ownership.budgetOwner", "ownership.budgetOwner is required");
  }
  if (
    contract.ownership?.verifier &&
    contract.ownership.verifier === contract.ownership.executor &&
    contract.ownership.verifier !== contract.ownership.initiator
  ) {
    add(
      "ownership.verifier",
      "verifier must be the initiator (or explicit human/other), never only the executor",
    );
  }
  if (
    contract.from?.targetId &&
    contract.to?.targetId &&
    contract.from.targetId === contract.to.targetId
  ) {
    add("to.targetId", "to.targetId must differ from from.targetId");
  }
  if (contract.permissions.network && contract.permissions.approvalPolicy === "deny") {
    add("permissions.network", "network=true conflicts with approvalPolicy=deny");
  }
  if (contract.state.attemptedRoutes.some((route) => route.includes("\n"))) {
    add("state.attemptedRoutes", "attemptedRoutes entries must be single-line");
  }

  if (contract.briefProfile === "strong-to-weak") {
    if (nonBlankCount(contract.originalConstraints) === 0) {
      add("originalConstraints", "strong-to-weak brief requires originalConstraints");
    }
    if (nonBlankCount(contract.acceptanceCriteria) === 0) {
      add("acceptanceCriteria", "strong-to-weak brief requires acceptanceCriteria");
    }
    if (isBlank(contract.permissions.writeScope)) {
      add("permissions.writeScope", "strong-to-weak brief requires permissions.writeScope");
    }
    if (contract.permissions.tools.length === 0) {
      add("permissions.tools", "strong-to-weak brief requires permissions.tools");
    }
    if (nonBlankCount(contract.stopConditions) === 0) {
      add("stopConditions", "strong-to-weak brief requires stopConditions");
    }
    if (nonBlankCount(contract.escalateConditions) === 0) {
      add("escalateConditions", "strong-to-weak brief requires escalateConditions");
    }
  } else {
    // weak-to-strong: raw task + constraints, workspace/diff/artifact refs,
    // test/error evidence, attemptedRoutes, openIssues.
    const state = contract.state;
    const hasWorkspace =
      !isBlank(state.workspace.dir) ||
      !isBlank(state.workspace.diffRef) ||
      !isBlank(state.workspace.baseCommit) ||
      !isBlank(state.workspace.baseSnapshot);
    const hasArtifacts = state.artifacts.length > 0;
    if (!hasWorkspace && !hasArtifacts) {
      add("state.workspace", "weak-to-strong brief requires workspace/diff/artifact references");
    }
    const hasEvidence = state.evidence.some(
      (ev) => ev.kind === "test" || ev.kind === "error" || ev.kind === "command",
    );
    if (!hasEvidence) {
      add("state.evidence", "weak-to-strong brief requires test/error evidence");
    }
    if (nonBlankCount(state.attemptedRoutes) === 0) {
      add("state.attemptedRoutes", "weak-to-strong brief requires attemptedRoutes");
    }
    if (nonBlankCount(state.openIssues) === 0) {
      add("state.openIssues", "weak-to-strong brief requires openIssues");
    }
  }

  if (issues.length === 0) return { ok: true, issues: [] };
  return { ok: false, issues, status: "needs-input" };
}

/** Fields that must never appear as keys in a handoff contract/brief/receipt. */
const FORBIDDEN_PRIVATE_FIELD_SET = new Set<string>([
  "reasoning",
  "thought",
  "thoughts",
  "chainOfThought",
  "chain_of_thought",
  "privateReasoning",
  "internalReasoning",
  "hiddenReasoning",
  "scratchpad",
  "privateGuess",
  "guess",
]);

/** Patterns matching assistant-private reasoning or unverified guesses in free text. */
const FORBIDDEN_PRIVATE_TEXT_PATTERNS: { name: string; pattern: RegExp }[] = [
  { name: "reasoning", pattern: /<reasoning>[\s\S]*?<\/reasoning>/i },
  { name: "thought", pattern: /<thought>[\s\S]*?<\/thought>/i },
  { name: "analysis", pattern: /<analysis>[\s\S]*?<\/analysis>/i },
  { name: "chain-of-thought", pattern: /\bchain[- ]of[- ]thought\b/i },
  {
    name: "private-guess",
    pattern: /\b(?:i think|i believe|my guess|probably because)\b|我觉得|我认为|猜测原因|应该是/iu,
  },
];

/** Patterns for secrets that must be scrubbed before writing files. */
const SECRET_PATTERNS: { name: string; pattern: RegExp; replacement: string }[] = [
  {
    name: "authorization",
    pattern: /\bAuthorization\s*:\s*[^\r\n]+/gi,
    replacement: "Authorization: [REDACTED]",
  },
  {
    name: "bearer",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g,
    replacement: "Bearer [REDACTED]",
  },
  {
    name: "api-key",
    pattern: /\b(?:sk|pk|rk|ak|ghp|gho|github_pat|xox[baprs]|AIza)[-_A-Za-z0-9]{10,}\b/g,
    replacement: "[REDACTED]",
  },
  {
    name: "env-assignment",
    pattern:
      /\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)[A-Z0-9_]*)\s*=\s*("[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n]+)/g,
    replacement: "$1=[REDACTED]",
  },
  {
    name: "credential-path",
    pattern:
      /(?:~|\/(?:home|Users|root|etc|var))\/[^\s"'`]*?(?:\.env(?:\.[A-Za-z0-9_.-]+)?|id_rsa|id_ed25519|\.aws\/credentials|\.ssh\/[A-Za-z0-9_.-]+|\.netrc|credentials\.json|service[-_]?account[^\s"'`]*\.json)/gi,
    replacement: "[REDACTED_CREDENTIAL_PATH]",
  },
];

/** Remove/neutralize secret-looking values from text (shared redactor, issue #39). */
export function redactHandoffSecrets(text: string): string {
  let out = redactSensitiveText(text, { includeEnvSecrets: true });
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Find forbidden private fields (keys) or private-reasoning text. Used by tests
 * and defensive checks; the generated weak-to-strong brief never includes them.
 */
export function findPrivateHandoffLeaks(value: unknown): string[] {
  const leaks: string[] = [];
  const walk = (node: unknown, at: string): void => {
    if (typeof node === "string") {
      for (const { name, pattern } of FORBIDDEN_PRIVATE_TEXT_PATTERNS) {
        if (pattern.test(node)) leaks.push(`${at}:${name}`);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let idx = 0; idx < node.length; idx++) walk(node[idx], `${at}[${idx}]`);
      return;
    }
    if (node && typeof node === "object") {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_PRIVATE_FIELD_SET.has(key)) leaks.push(`${at}.${key}`);
        walk(child, `${at}.${key}`);
      }
    }
  };
  walk(value, "$");
  return leaks;
}

export interface HandoffBriefOptions {
  /** Max chars for a single evidence summary before truncation (default 1200). */
  maxEvidenceChars?: number;
  /** Max total brief size in chars before further evidence truncation (default 24000). */
  maxTotalChars?: number;
  /** Optional previous receipt folded into the brief for context. */
  previousReceipt?: HandoffReceipt;
}

export interface HandoffBriefResult {
  brief: string;
  bytes: number;
  truncated: boolean;
  /** Evidence labels that were truncated due to size limits. */
  truncatedEvidence: string[];
  /** Non-fatal warnings (e.g. secrets redacted, oversized non-evidence sections). */
  warnings: string[];
}

const BRIEF_HEADER = "<!-- likewater-handoff-brief v1 -->";

function stripPrivateReasoning(text: string): string {
  return text
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "")
    .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
    .replace(/<analysis>[\s\S]*?<\/analysis>/gi, "");
}

function scrubInline(text: string, field: string, warnings: string[]): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  const withoutPrivate = stripPrivateReasoning(normalized);
  if (withoutPrivate !== normalized) warnings.push(`private reasoning removed from ${field}`);
  const redacted = redactHandoffSecrets(withoutPrivate);
  if (redacted !== withoutPrivate) warnings.push(`secrets redacted in ${field}`);
  return redacted.trim();
}

function scrubBlock(text: string, field: string, warnings: string[]): string {
  const withoutPrivate = stripPrivateReasoning(text);
  if (withoutPrivate !== text) warnings.push(`private reasoning removed from ${field}`);
  const redacted = redactHandoffSecrets(withoutPrivate);
  if (redacted !== withoutPrivate) warnings.push(`secrets redacted in ${field}`);
  return redacted.trim();
}

function verifierLabel(spec: VerifierSpec): string {
  switch (spec.type) {
    case "command":
      return `command(${spec.cmd})`;
    case "json_schema":
      return `json_schema(${spec.schema.slice(0, 60)})`;
    case "equals":
      return `equals(${spec.field})`;
    default:
      return "verifier";
  }
}

interface RenderPassResult {
  brief: string;
  truncatedEvidence: string[];
  warnings: string[];
}

function renderBriefPass(
  contract: HandoffContract,
  evidenceCap: number,
  options: HandoffBriefOptions,
  warnings: string[],
): RenderPassResult {
  const truncatedEvidence: string[] = [];
  const evidenceLines: string[] = [];
  for (const ev of contract.state.evidence) {
    let summary = ev.summary ? scrubBlock(ev.summary, `evidence:${ev.label}`, warnings) : undefined;
    let truncatedFlag = ev.truncated === true;
    if (summary && summary.length > evidenceCap) {
      summary = truncate(summary, evidenceCap);
      truncatedFlag = true;
    }
    if (truncatedFlag) truncatedEvidence.push(ev.label);
    const label = scrubInline(ev.label, `evidence.label:${ev.label}`, warnings);
    const attrs: string[] = [];
    if (ev.pass !== undefined) attrs.push(`pass=${ev.pass}`);
    if (truncatedFlag) attrs.push("truncated=true");
    if (ev.ref) attrs.push(`ref=${scrubInline(ev.ref, `evidence.ref:${ev.label}`, warnings)}`);
    evidenceLines.push(`- [${ev.kind}] ${label}${attrs.length ? ` (${attrs.join(", ")})` : ""}`);
    if (summary) {
      for (const line of summary.split(/\r?\n/)) evidenceLines.push(`  ${line}`);
    }
  }

  const lines: string[] = [];
  const objectiveFirstLine = scrubInline(
    contract.objective.split(/\r?\n/)[0] ?? "",
    "objective",
    warnings,
  );
  lines.push(BRIEF_HEADER);
  lines.push(`# Handoff Brief: ${objectiveFirstLine}`);
  lines.push("");
  lines.push(`- handoffId: ${contract.handoffId}`);
  lines.push(`- taskId: ${contract.taskId}`);
  if (contract.parentHandoffId) lines.push(`- parentHandoffId: ${contract.parentHandoffId}`);
  if (contract.contextId) lines.push(`- contextId: ${contract.contextId}`);
  lines.push(`- direction: ${contract.direction}`);
  lines.push(`- briefProfile: ${contract.briefProfile}`);
  lines.push(`- createdAt: ${contract.createdAt}`);
  lines.push(`- from: ${contract.from.targetId} (${contract.from.kind})`);
  lines.push(`- to: ${contract.to.targetId} (${contract.to.kind})`);
  lines.push(
    `- ownership: initiator=${contract.ownership.initiator} executor=${contract.ownership.executor} verifier=${contract.ownership.verifier} budgetOwner=${contract.ownership.budgetOwner}${contract.ownership.user ? ` user=${contract.ownership.user}` : ""}`,
  );
  lines.push("");

  lines.push("## Objective");
  lines.push("");
  lines.push(scrubBlock(contract.objective, "objective", warnings));
  lines.push("");

  lines.push("## Original Constraints");
  lines.push("");
  if (contract.originalConstraints.length === 0) {
    lines.push("- (none)");
  } else {
    for (const c of contract.originalConstraints) {
      lines.push(`- ${scrubInline(c, "originalConstraints", warnings)}`);
    }
  }
  lines.push("");

  lines.push("## Acceptance Criteria");
  lines.push("");
  if (contract.acceptanceCriteria.length === 0) {
    lines.push("- (none)");
  } else {
    for (const c of contract.acceptanceCriteria) {
      lines.push(`- ${scrubInline(c, "acceptanceCriteria", warnings)}`);
    }
  }
  if (contract.verifierSpecs && contract.verifierSpecs.length > 0) {
    lines.push(`- verifierSpecs: ${contract.verifierSpecs.map(verifierLabel).join(", ")}`);
  }
  lines.push("");

  lines.push("## Workspace");
  lines.push("");
  const ws = contract.state.workspace;
  lines.push(`- mode: ${ws.mode ?? "unspecified"}`);
  if (ws.dir) lines.push(`- dir: ${scrubInline(ws.dir, "state.workspace.dir", warnings)}`);
  if (ws.baseCommit) {
    lines.push(
      `- baseCommit: ${scrubInline(ws.baseCommit, "state.workspace.baseCommit", warnings)}`,
    );
  }
  if (ws.baseSnapshot) {
    lines.push(
      `- baseSnapshot: ${scrubInline(ws.baseSnapshot, "state.workspace.baseSnapshot", warnings)}`,
    );
  }
  if (ws.diffRef) {
    lines.push(`- diffRef: ${scrubInline(ws.diffRef, "state.workspace.diffRef", warnings)}`);
  }
  lines.push("");

  lines.push("## Artifacts");
  lines.push("");
  if (contract.state.artifacts.length === 0) {
    lines.push("- (none)");
  } else {
    for (const a of contract.state.artifacts) {
      const parts: string[] = [`- ${scrubInline(a.label, "state.artifacts.label", warnings)}`];
      if (a.ref) parts.push(`ref=${scrubInline(a.ref, "state.artifacts.ref", warnings)}`);
      if (a.sha256) parts.push(`sha256=${a.sha256}`);
      if (a.summary) {
        parts.push(`— ${scrubInline(a.summary, "state.artifacts.summary", warnings)}`);
      }
      lines.push(parts.join(" "));
    }
  }
  lines.push("");

  lines.push("## Evidence");
  lines.push("");
  if (evidenceLines.length === 0) {
    lines.push("- (none)");
  } else {
    lines.push(...evidenceLines);
  }
  lines.push("");

  lines.push("## Attempted Routes");
  lines.push("");
  if (contract.state.attemptedRoutes.length === 0) {
    lines.push("- (none)");
  } else {
    for (const r of contract.state.attemptedRoutes) {
      lines.push(`- ${scrubInline(r, "state.attemptedRoutes", warnings)}`);
    }
  }
  lines.push("");

  lines.push("## Open Issues");
  lines.push("");
  if (contract.state.openIssues.length === 0) {
    lines.push("- (none)");
  } else {
    for (const issue of contract.state.openIssues) {
      lines.push(`- ${scrubInline(issue, "state.openIssues", warnings)}`);
    }
  }
  lines.push("");

  lines.push("## Permissions");
  lines.push("");
  lines.push(
    `- tools: ${contract.permissions.tools.length === 0 ? "(none)" : contract.permissions.tools.join(", ")}`,
  );
  lines.push(`- writeScope: ${contract.permissions.writeScope ?? "(none)"}`);
  lines.push(`- network: ${contract.permissions.network}`);
  lines.push(`- approvalPolicy: ${contract.permissions.approvalPolicy}`);
  lines.push(`- allowIrreversible: ${contract.permissions.allowIrreversible}`);
  lines.push("");

  lines.push("## Budget");
  lines.push("");
  const b = contract.budget;
  lines.push(`- maxUsd: ${b.maxUsd === undefined ? "(unbounded)" : b.maxUsd}`);
  lines.push(`- maxTurns: ${b.maxTurns === undefined ? "(unbounded)" : b.maxTurns}`);
  lines.push(`- maxLatencyMs: ${b.maxLatencyMs === undefined ? "(unbounded)" : b.maxLatencyMs}`);
  lines.push(`- deadline: ${b.deadline ?? "(none)"}`);
  lines.push("");

  lines.push("## Stop Conditions");
  lines.push("");
  if (contract.stopConditions.length === 0) {
    lines.push("- (none)");
  } else {
    for (const s of contract.stopConditions) {
      lines.push(`- ${scrubInline(s, "stopConditions", warnings)}`);
    }
  }
  lines.push("");

  lines.push("## Escalate Conditions");
  lines.push("");
  if (contract.escalateConditions.length === 0) {
    lines.push("- (none)");
  } else {
    for (const s of contract.escalateConditions) {
      lines.push(`- ${scrubInline(s, "escalateConditions", warnings)}`);
    }
  }
  lines.push("");

  lines.push("## Rollback");
  lines.push("");
  lines.push(`- strategy: ${contract.rollback.strategy}`);
  lines.push(`- checkpointRef: ${contract.rollback.checkpointRef ?? "(none)"}`);
  lines.push("");

  lines.push("## Receiver Notes");
  lines.push("");
  if (contract.briefProfile === "strong-to-weak") {
    lines.push(
      "- Follow the objective and acceptance criteria literally; do not assume implicit context.",
    );
    lines.push("- Stop and escalate when any Escalate Condition is hit.");
  } else {
    lines.push(
      "- Prior attempts are summarized as one line each; raw failure transcripts and model-private notes are intentionally omitted.",
    );
    lines.push("- Re-verify from workspace/evidence; treat open issues as the remaining work.");
  }
  lines.push("");

  if (options.previousReceipt) {
    lines.push("## Previous Receipt");
    lines.push("");
    lines.push(`- status: ${options.previousReceipt.status}`);
    if (options.previousReceipt.stopReason) {
      lines.push(
        `- stopReason: ${scrubInline(options.previousReceipt.stopReason, "previousReceipt.stopReason", warnings)}`,
      );
    }
    if (options.previousReceipt.error) {
      lines.push(
        `- error: ${scrubInline(options.previousReceipt.error, "previousReceipt.error", warnings)}`,
      );
    }
    lines.push("");
  }

  return { brief: lines.join("\n"), truncatedEvidence, warnings };
}

function finalizeBrief(brief: string, warnings: string[]): string {
  const unique = [...new Set(warnings)];
  if (unique.length === 0) return brief;
  const note = `<!-- warnings: ${unique.join(" | ")} -->`;
  if (brief.startsWith(BRIEF_HEADER)) {
    return `${BRIEF_HEADER}\n${note}${brief.slice(BRIEF_HEADER.length)}`;
  }
  return `${note}\n${brief}`;
}

/**
 * Render a stable, readable Markdown brief for a contract. Pure function: no
 * filesystem/network access. Throws HandoffValidationError when the contract
 * fails direction-aware validation (never emits an empty shell brief).
 */
export function renderHandoffBrief(
  contract: HandoffContract,
  options: HandoffBriefOptions = {},
): HandoffBriefResult {
  const parsed = HandoffContractSchema.parse(contract);
  const validation = validateHandoffContractForDirection(parsed);
  if (!validation.ok) {
    throw new HandoffValidationError(validation);
  }

  const maxEvidenceChars = options.maxEvidenceChars ?? 1200;
  const maxTotalChars = options.maxTotalChars ?? 24_000;
  const warnings: string[] = [];

  let cap = maxEvidenceChars;
  let result = renderBriefPass(parsed, cap, options, warnings);
  const truncatedEvidence = [...result.truncatedEvidence];

  while (result.brief.length > maxTotalChars && cap > 40) {
    cap = Math.max(40, Math.floor(cap / 2));
    result = renderBriefPass(parsed, cap, options, warnings);
    for (const label of result.truncatedEvidence) {
      if (!truncatedEvidence.includes(label)) truncatedEvidence.push(label);
    }
  }
  if (result.brief.length > maxTotalChars) {
    warnings.push(
      "brief exceeds maxTotalChars because non-evidence sections are large; constraints and criteria were preserved",
    );
  }

  const uniqueWarnings = [...new Set(warnings)];
  const brief = finalizeBrief(result.brief, uniqueWarnings);
  return {
    brief,
    bytes: Buffer.byteLength(brief, "utf8"),
    truncated: truncatedEvidence.length > 0,
    truncatedEvidence,
    warnings: uniqueWarnings,
  };
}

/** Error thrown when a contract is not valid for its brief profile. */
export class HandoffValidationError extends Error {
  readonly issues: HandoffIssue[];
  readonly status = "needs-input" as const;
  constructor(result: HandoffValidationResult) {
    super(
      `handoff contract invalid for brief: ${result.issues
        .map((i) => `${i.field}: ${i.message}`)
        .join("; ")}`,
    );
    this.name = "HandoffValidationError";
    this.issues = result.issues;
  }
}

// ---------------------------------------------------------------------------
// Receipt helpers
// ---------------------------------------------------------------------------

/**
 * A receipt only reports the receiver's self-assessment. Returning true here
 * only means the receiver claims completion; callers must still run their own
 * verifier before treating a handoff as accepted (never trust claimedResult).
 */
export function isReceiptClaimedComplete(receipt: HandoffReceipt): boolean {
  return receipt.status === "completed";
}

/** Create a receipt with defaults and validate it. Never fakes `costUsd: 0`. */
export function createHandoffReceipt(input: HandoffReceiptInput): HandoffReceipt {
  return HandoffReceiptSchema.parse({
    ...input,
    artifacts: input.artifacts ?? [],
    evidence: input.evidence ?? [],
  });
}

// ---------------------------------------------------------------------------
// File persistence (run directory)
// ---------------------------------------------------------------------------

export interface HandoffDirOptions {
  /** Run detail directory (e.g. runs/<traceId>). */
  runDir: string;
  handoffId: string;
  /** Optional run id; defaults to basename(runDir). */
  runId?: string;
}

function sanitizeId(value: string, label: string): string {
  if (
    value.length === 0 ||
    value.length > 200 ||
    /[/\\\0]/.test(value) ||
    value === "." ||
    value === ".."
  ) {
    throw new Error(`invalid ${label}: ${value}`);
  }
  return value;
}

/** runs/<traceId>/handoff/<handoffId>/ */
export function handoffDir(options: HandoffDirOptions): string {
  const runId = options.runId ?? path.basename(path.resolve(options.runDir));
  sanitizeId(runId, "runId");
  sanitizeId(options.handoffId, "handoffId");
  return path.join(path.resolve(options.runDir), "handoff", options.handoffId);
}

/** Paths of the handoff files written inside runs/<traceId>/handoff/<handoffId>/. */
export function handoffFilePaths(options: HandoffDirOptions): {
  dir: string;
  contractPath: string;
  briefPath: string;
  receiptPath: string;
} {
  const dir = handoffDir(options);
  return {
    dir,
    contractPath: path.join(dir, "contract.json"),
    briefPath: path.join(dir, "brief.md"),
    receiptPath: path.join(dir, "receipt.json"),
  };
}

export interface HandoffWriteOptions extends HandoffDirOptions {
  briefOptions?: HandoffBriefOptions;
  /** Max bytes for contract.json + receipt.json (default 4 MiB). */
  maxJsonBytes?: number;
}

export interface HandoffWriteResult {
  dir: string;
  contractPath: string;
  briefPath: string;
  briefBytes: number;
  truncated: boolean;
  truncatedEvidence: string[];
  warnings: string[];
}

const DEFAULT_MAX_JSON_BYTES = 4 * 1024 * 1024;

function scrubDeep<T>(value: T, at: string, warnings: string[]): T {
  if (typeof value === "string") {
    const redacted = redactHandoffSecrets(value);
    if (redacted !== value) warnings.push(`secrets redacted in ${at}`);
    return redacted as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => scrubDeep(item, `${at}[${idx}]`, warnings)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrubDeep(child, `${at}.${key}`, warnings);
    }
    return out as T;
  }
  return value;
}

function writeTextFileAtomic(filePath: string, data: string): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, data, "utf8");
  fs.renameSync(tmpPath, filePath);
}

/**
 * Persist contract.json + brief.md (and optionally receipt.json) atomically
 * under runs/<traceId>/handoff/<handoffId>/. Secrets are scrubbed before
 * writing and size limits are enforced.
 */
export function writeHandoffFiles(
  contract: HandoffContract,
  options: HandoffWriteOptions & { receipt?: HandoffReceipt },
): HandoffWriteResult {
  const parsedContract = HandoffContractSchema.parse(contract);
  const parsedReceipt = options.receipt ? HandoffReceiptSchema.parse(options.receipt) : undefined;
  const warnings: string[] = [];
  const rendered = renderHandoffBrief(parsedContract, options.briefOptions);
  warnings.push(...rendered.warnings);

  const scrubbedContract = scrubDeep(parsedContract, "contract", warnings);
  const contractJson = `${JSON.stringify(scrubbedContract, null, 2)}\n`;
  const maxJsonBytes = options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES;
  if (Buffer.byteLength(contractJson, "utf8") > maxJsonBytes) {
    throw new Error(`handoff contract.json exceeds size limit (${maxJsonBytes} bytes)`);
  }

  const paths = handoffFilePaths(options);
  ensureDir(paths.dir);
  writeJsonFileAtomic(paths.contractPath, scrubbedContract);

  const brief = redactHandoffSecrets(finalizeBrief(rendered.brief, warnings));
  writeTextFileAtomic(paths.briefPath, brief);

  if (parsedReceipt) {
    const scrubbedReceipt = scrubDeep(parsedReceipt, "receipt", warnings);
    const receiptJson = `${JSON.stringify(scrubbedReceipt, null, 2)}\n`;
    if (Buffer.byteLength(receiptJson, "utf8") > maxJsonBytes) {
      throw new Error(`handoff receipt.json exceeds size limit (${maxJsonBytes} bytes)`);
    }
    writeJsonFileAtomic(paths.receiptPath, scrubbedReceipt);
  }

  const uniqueWarnings = [...new Set(warnings)];
  return {
    dir: paths.dir,
    contractPath: paths.contractPath,
    briefPath: paths.briefPath,
    briefBytes: Buffer.byteLength(brief, "utf8"),
    truncated: rendered.truncated,
    truncatedEvidence: rendered.truncatedEvidence,
    warnings: uniqueWarnings,
  };
}

export interface HandoffReadResult {
  dir: string;
  contract: HandoffContract;
  brief?: string;
  receipt?: HandoffReceipt;
}

/**
 * Read and re-validate persisted handoff files. Pure local I/O (no external
 * agent/network), safe for offline replay.
 */
export function readHandoffFiles(options: HandoffDirOptions): HandoffReadResult {
  const paths = handoffFilePaths(options);
  const contract = HandoffContractSchema.parse(
    JSON.parse(fs.readFileSync(paths.contractPath, "utf8")),
  );
  const brief = fs.existsSync(paths.briefPath)
    ? fs.readFileSync(paths.briefPath, "utf8")
    : undefined;
  const receipt = fs.existsSync(paths.receiptPath)
    ? HandoffReceiptSchema.parse(JSON.parse(fs.readFileSync(paths.receiptPath, "utf8")))
    : undefined;
  return {
    dir: paths.dir,
    contract,
    ...(brief !== undefined ? { brief } : {}),
    ...(receipt !== undefined ? { receipt } : {}),
  };
}

/** Deterministic-ish handoff id helper (for callers that need a fresh id). */
export function generateHandoffId(prefix = "ho"): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${prefix}-${stamp}-${rand}`;
}

/** Folded view of one handoff reconstructed from its trace lifecycle events. */
export interface HandoffTraceSummary {
  handoffId: string;
  direction?: HandoffDirection;
  fromTargetId?: string;
  toTargetId?: string;
  reason?: string;
  policyVersion?: string;
  decidedAt?: string;
  sentAt?: string;
  briefRef?: string;
  briefBytes?: number;
  receivedAt?: string;
  status?: HandoffReceiptStatus;
  stopReason?: string;
  receiptRef?: string;
  artifactRefs?: string[];
  evidenceRefs?: string[];
  verifiedAt?: string;
  pass?: boolean;
  checks?: { type: string; pass: boolean; detail?: string; logPath?: string }[];
  failedAt?: string;
  failedReason?: string;
  recoverable?: boolean;
}

/**
 * Fold handoff.* trace events into per-handoff summaries so reports/replay can
 * reconstruct: why the handoff happened, what was sent, and whether it passed.
 */
export function summarizeHandoffTraceEvents(
  events: readonly { type: string }[],
): HandoffTraceSummary[] {
  const byId = new Map<string, HandoffTraceSummary>();
  const get = (id: string): HandoffTraceSummary => {
    const existing = byId.get(id);
    if (existing) return existing;
    const entry: HandoffTraceSummary = { handoffId: id };
    byId.set(id, entry);
    return entry;
  };
  for (const base of events) {
    const event = base as Record<string, unknown> & { type: string };
    const handoffId = typeof event.handoffId === "string" ? event.handoffId : undefined;
    if (!handoffId) continue;
    const entry = get(handoffId);
    const at = typeof event.at === "string" ? event.at : undefined;
    switch (event.type) {
      case "handoff.decided":
        entry.direction = event.direction as HandoffDirection;
        entry.fromTargetId = event.fromTargetId as string;
        entry.toTargetId = event.toTargetId as string;
        entry.reason = event.reason as string;
        if (typeof event.policyVersion === "string") entry.policyVersion = event.policyVersion;
        entry.decidedAt = at;
        break;
      case "handoff.sent":
        entry.toTargetId = event.toTargetId as string;
        entry.briefRef = event.briefRef as string;
        if (typeof event.briefBytes === "number") entry.briefBytes = event.briefBytes;
        entry.sentAt = at;
        break;
      case "handoff.received":
        entry.status = event.status as HandoffReceiptStatus;
        if (typeof event.stopReason === "string") entry.stopReason = event.stopReason;
        if (typeof event.receiptRef === "string") entry.receiptRef = event.receiptRef;
        if (Array.isArray(event.artifactRefs)) {
          entry.artifactRefs = event.artifactRefs as string[];
        }
        if (Array.isArray(event.evidenceRefs)) {
          entry.evidenceRefs = event.evidenceRefs as string[];
        }
        entry.receivedAt = at;
        break;
      case "handoff.verified":
        entry.pass = event.pass as boolean;
        entry.checks = event.checks as { type: string; pass: boolean; detail?: string }[];
        entry.verifiedAt = at;
        break;
      case "handoff.failed":
        entry.failedReason = event.reason as string;
        if (typeof event.recoverable === "boolean") entry.recoverable = event.recoverable;
        entry.failedAt = at;
        break;
      default:
        break;
    }
  }
  return [...byId.values()];
}
