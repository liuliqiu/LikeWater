import fs from "node:fs";
import path from "node:path";
import {
  type AgentScoreEntry,
  type AgentScoreSource,
  type AgentScoresFile,
  AgentScoresFileSchema,
  type AgentTargetDescriptor,
  AgentTargetDescriptorSchema,
  type DispatchDecision,
  type HandoffAction,
  type HandoffCandidateEvaluation,
  type HandoffDecision,
  type HandoffFallback,
  type HandoffHistoryState,
  type HandoffTargetRef,
  type HandoffTrigger,
  type HarnessSpec,
  repoPaths,
  round,
  type TaskEstimate,
  type TaskSpec,
} from "@likewater/core";

export type { HandoffHistoryState } from "@likewater/core";

import { validateAgentCardUrl } from "@likewater/agents";
import type { ModelConfig } from "@likewater/models";
import YAML from "yaml";
import { z } from "zod";
import {
  DEFAULT_UTILITY_COST_WEIGHT,
  DEFAULT_UTILITY_LATENCY_WEIGHT,
  type RouterConfig,
} from "./config.js";
import { isStrongModel, strengthOf } from "./cost.js";
import {
  evaluateInternalCandidate,
  type InternalCandidateEvaluation,
  RouterError,
  resolveRouterCandidates,
  routeTask,
} from "./router.js";

// ---------------------------------------------------------------------------
// Config: optional root handoff.yaml
// ---------------------------------------------------------------------------

export const DEFAULT_HANDOFF_POLICY_VERSION = "handoff-policy-v1";

export const HandoffTriggersConfigSchema = z.object({
  maxToolFailures: z.number().int().nonnegative().default(3),
  contextRatio: z.number().positive().max(1).default(0.85),
  costRatio: z.number().positive().default(1.5),
  latencyRatio: z.number().positive().default(2.0),
});
export type HandoffTriggersConfig = z.infer<typeof HandoffTriggersConfigSchema>;

const HANDOFF_POLICY_DEFAULTS = {
  maxHops: 2,
  cooldownMs: 30_000,
  restartCandidate: true,
  allowDowngradeWithoutVerification: false,
  irreversibleRequires: "human-or-strong" as const,
  maxTransferBudgetRatio: 0.5,
  verificationCostRatio: 0.15,
  transferUsdPer1kChars: 0.002,
  transferCharsPer1kTokens: 4,
  triggers: {
    maxToolFailures: 3,
    contextRatio: 0.85,
    costRatio: 1.5,
    latencyRatio: 2.0,
  },
};

export const HandoffPolicySchema = z.object({
  maxHops: z.number().int().nonnegative().default(HANDOFF_POLICY_DEFAULTS.maxHops),
  cooldownMs: z.number().int().nonnegative().default(HANDOFF_POLICY_DEFAULTS.cooldownMs),
  restartCandidate: z.boolean().default(HANDOFF_POLICY_DEFAULTS.restartCandidate),
  allowDowngradeWithoutVerification: z
    .boolean()
    .default(HANDOFF_POLICY_DEFAULTS.allowDowngradeWithoutVerification),
  irreversibleRequires: z
    .enum(["human", "strong", "human-or-strong"])
    .default(HANDOFF_POLICY_DEFAULTS.irreversibleRequires),
  /** Max cumulative handoff transfer cost as a fraction of task maxUsd. */
  maxTransferBudgetRatio: z
    .number()
    .positive()
    .default(HANDOFF_POLICY_DEFAULTS.maxTransferBudgetRatio),
  /** Share of the local execution estimate used for verifying an external result. */
  verificationCostRatio: z
    .number()
    .min(0)
    .max(1)
    .default(HANDOFF_POLICY_DEFAULTS.verificationCostRatio),
  /** Estimated USD per 1K chars of handoff brief/evidence payload. */
  transferUsdPer1kChars: z
    .number()
    .nonnegative()
    .default(HANDOFF_POLICY_DEFAULTS.transferUsdPer1kChars),
  /** Chars per token when estimating transfer latency. */
  transferCharsPer1kTokens: z
    .number()
    .nonnegative()
    .default(HANDOFF_POLICY_DEFAULTS.transferCharsPer1kTokens),
  triggers: HandoffTriggersConfigSchema.default(HANDOFF_POLICY_DEFAULTS.triggers),
  policyVersion: z.string().min(1).optional(),
});
export type HandoffPolicy = z.infer<typeof HandoffPolicySchema>;

export const HandoffSectionSchema = z.object({
  enabled: z.boolean().default(false),
  policy: HandoffPolicySchema.default(HANDOFF_POLICY_DEFAULTS),
  targets: z.array(AgentTargetDescriptorSchema).default([]),
  /** Extra estimated chars for evidence/brief payloads beyond the task input. */
  transferEvidenceChars: z.number().nonnegative().default(0),
  /** Optional preferred fallback target id; must reference a declared target or "human". */
  fallbackTargetId: z.string().min(1).optional(),
});
export type HandoffSection = z.infer<typeof HandoffSectionSchema>;

export const HandoffConfigSchema = z.object({
  handoff: HandoffSectionSchema.default({
    enabled: false,
    policy: HANDOFF_POLICY_DEFAULTS,
    targets: [],
    transferEvidenceChars: 0,
  }),
});
export type HandoffConfig = z.infer<typeof HandoffConfigSchema>;

export interface LoadHandoffConfigOptions {
  /** Explicit path to handoff.yaml (defaults to <rootDir>/handoff.yaml). */
  path?: string;
}

/** Validate a raw handoff config object, rejecting unknown/undeclared references cleanly. */
function rawTargetIds(raw: unknown): Map<number, string> {
  const ids = new Map<number, string>();
  if (!raw || typeof raw !== "object") return ids;
  const handoff = (raw as Record<string, unknown>).handoff;
  if (!handoff || typeof handoff !== "object") return ids;
  const targets = (handoff as Record<string, unknown>).targets;
  if (!Array.isArray(targets)) return ids;
  targets.forEach((target, index) => {
    if (target && typeof target === "object") {
      const id = (target as Record<string, unknown>).id;
      if (typeof id === "string" && id.length > 0) ids.set(index, id);
    }
  });
  return ids;
}

export function parseHandoffConfig(raw: unknown, source = "config"): HandoffConfig {
  const parsed = HandoffConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const ids = rawTargetIds(raw);
    const issues = parsed.error.issues
      .map((issue) => {
        const at = issue.path.join(".");
        const targetIndex =
          issue.path[0] === "handoff" && issue.path[1] === "targets" ? issue.path[2] : undefined;
        const targetId = typeof targetIndex === "number" ? ids.get(targetIndex) : undefined;
        const label = targetId ? ` [target "${targetId}"]` : "";
        return at ? `${at}${label}: ${issue.message}` : issue.message;
      })
      .join("; ");
    throw new Error(`Invalid handoff config (${source}): ${issues}`);
  }
  const section = parsed.data.handoff;
  const seen = new Set<string>();
  for (const target of section.targets) {
    if (seen.has(target.id)) {
      throw new Error(`Invalid handoff config (${source}): duplicate target id "${target.id}"`);
    }
    seen.add(target.id);
    if (target.kind === "internal" || target.kind === "restart") {
      throw new Error(
        `Invalid handoff config (${source}): target "${target.id}" has kind "${target.kind}" which is generated from models/harnesses and cannot be declared manually`,
      );
    }
    if (target.kind === "a2a") {
      if (!target.agentCardUrl) {
        throw new Error(
          `Invalid handoff config (${source}): a2a target "${target.id}" requires agentCardUrl`,
        );
      }
      const urlCheck = validateAgentCardUrl(target.agentCardUrl, {
        ...(target.allowInsecureLocalhost !== undefined
          ? { allowInsecureLocalhost: target.allowInsecureLocalhost }
          : {}),
      });
      if (!urlCheck.ok) {
        throw new Error(
          `Invalid handoff config (${source}): a2a target "${target.id}" ${urlCheck.reason}`,
        );
      }
    }
  }
  if (section.fallbackTargetId) {
    const valid =
      section.fallbackTargetId === HUMAN_DEFAULT_ID || seen.has(section.fallbackTargetId);
    if (!valid) {
      throw new Error(
        `Invalid handoff config (${source}): fallbackTargetId "${section.fallbackTargetId}" does not reference a declared target or "human"`,
      );
    }
  }
  return parsed.data;
}

/** Load optional root handoff.yaml. Missing file = disabled (legacy behavior). */
export function loadHandoffConfig(
  rootDir: string,
  options: LoadHandoffConfigOptions = {},
): HandoffConfig {
  const filePath = options.path ?? repoPaths(rootDir).handoffConfigPath;
  if (!fs.existsSync(filePath)) {
    return parseHandoffConfig({ handoff: { enabled: false, targets: [] } }, "defaults");
  }
  let raw: unknown;
  try {
    raw = YAML.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Invalid handoff config (${filePath}): ${(error as Error).message}`);
  }
  return parseHandoffConfig(raw, filePath);
}

// ---------------------------------------------------------------------------
// Target registry
// ---------------------------------------------------------------------------

export interface TargetAvailability {
  available: boolean;
  missingEnv: string[];
  missingCommand?: string;
  reason?: string;
}

export interface GeneratedTarget extends AgentTargetDescriptor {
  /** true for targets generated from models/harnesses/defaults, false for handoff.yaml. */
  generated: boolean;
}

export interface HandoffTargetRegistry {
  list(): GeneratedTarget[];
  get(id: string): GeneratedTarget | undefined;
  /** Explicit human fallback target id, if any. */
  humanTargetId(): string | undefined;
  /** Resolve a target id or throw a clear HandoffConfigError. */
  require(id: string): GeneratedTarget;
}

export class HandoffConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandoffConfigError";
  }
}

const INTERNAL_PREFIX = "internal:";
const RESTART_PREFIX = "restart:";
const HUMAN_DEFAULT_ID = "human";
/** Human target is a gate/fallback, never a cheap shortcut. */
const HUMAN_DEFAULT_LATENCY_MS = 3_600_000;

export function internalTargetId(modelId: string, harnessIdRef: string): string {
  return `${INTERNAL_PREFIX}${modelId}::${harnessIdRef}`;
}

export function restartTargetId(modelId: string, harnessIdRef: string): string {
  return `${RESTART_PREFIX}${modelId}::${harnessIdRef}`;
}

function parseGeneratedTargetId(id: string): { modelId?: string; harnessId?: string } {
  const body = id.startsWith(INTERNAL_PREFIX)
    ? id.slice(INTERNAL_PREFIX.length)
    : id.startsWith(RESTART_PREFIX)
      ? id.slice(RESTART_PREFIX.length)
      : undefined;
  if (!body) return {};
  const sep = body.indexOf("::");
  if (sep === -1) return {};
  const modelId = body.slice(0, sep);
  const harnessId = body.slice(sep + 2);
  return {
    ...(modelId ? { modelId } : {}),
    ...(harnessId ? { harnessId } : {}),
  };
}

/**
 * Build the target registry for a routing call: declared external/human targets
 * from config, plus generated internal model×harness targets, restart targets
 * (when restartCandidate=true), and a default human fallback target.
 */
export function buildTargetRegistry(params: {
  config: HandoffConfig;
  models: ModelConfig[];
  harnesses: HarnessSpec[];
  task: TaskSpec;
  modelScores: Record<string, Record<string, number>>;
}): HandoffTargetRegistry {
  const { config, models, harnesses, task, modelScores } = params;
  const declared = config.handoff.targets;
  const byId = new Map<string, GeneratedTarget>();

  for (const target of declared) {
    byId.set(target.id, { ...target, generated: false });
  }

  for (const model of models) {
    const score = modelScores[model.id]?.[task.kind] ?? 0.5;
    const strong = isStrongModel(model, score);
    for (const harness of harnesses) {
      const harnessRef = `${harness.id}@${harness.version}`;
      const id = internalTargetId(model.id, harnessRef);
      byId.set(id, {
        id,
        kind: "internal",
        label: `${model.id} × ${harnessRef}`,
        generated: true,
        capabilities: {
          tools: model.capabilities.tools,
          structuredOutput: model.capabilities.structuredOutput,
          workspaceWrite: harness.tools.allow.includes("write_file"),
          contextWindow: model.contextWindow,
          taskKinds: harness.target?.taskKinds,
        },
        costModel: { unit: "token", costPerMTok: model.costPerMTok },
        permissions: {
          tools: harness.tools.allow,
          approvalPolicy: "ask",
          allowIrreversible: harness.level !== "loose" && strong,
        },
        trust: score,
        notes: "generated internal model×harness target",
      });
    }
  }

  if (config.handoff.policy.restartCandidate) {
    for (const model of models) {
      const modelScore = modelScores[model.id]?.[task.kind] ?? 0.5;
      const strong = isStrongModel(model, modelScore);
      for (const harness of harnesses) {
        const harnessRef = `${harness.id}@${harness.version}`;
        const id = restartTargetId(model.id, harnessRef);
        byId.set(id, {
          id,
          kind: "restart",
          label: `restart from scratch: ${model.id} × ${harnessRef}`,
          generated: true,
          capabilities: {
            tools: model.capabilities.tools,
            structuredOutput: model.capabilities.structuredOutput,
            workspaceWrite: harness.tools.allow.includes("write_file"),
            contextWindow: model.contextWindow,
            taskKinds: harness.target?.taskKinds,
          },
          costModel: { unit: "token", costPerMTok: model.costPerMTok },
          permissions: {
            tools: harness.tools.allow,
            approvalPolicy: "ask",
            allowIrreversible: harness.level !== "loose" && strong,
          },
          trust: modelScore,
          notes: "generated restart (stronger model from scratch) target",
        });
      }
    }
  }

  const hasHuman = [...byId.values()].some((t) => t.kind === "human");
  if (!hasHuman) {
    byId.set(HUMAN_DEFAULT_ID, {
      id: HUMAN_DEFAULT_ID,
      kind: "human",
      label: "human operator",
      generated: true,
      capabilities: {
        tools: true,
        structuredOutput: true,
        workspaceWrite: true,
        taskKinds: [task.kind],
      },
      costModel: { unit: "none" },
      permissions: {
        tools: task.tools ?? [],
        approvalPolicy: "human-required",
        allowIrreversible: true,
      },
      trust: 0.98,
      estLatencyMs: HUMAN_DEFAULT_LATENCY_MS,
      notes: "generated human fallback target",
    });
  }

  const humanTarget = [...byId.values()]
    .filter((t) => t.kind === "human")
    .sort((a, b) => a.id.localeCompare(b.id))[0];

  return {
    list: () => [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)),
    get: (id) => byId.get(id),
    humanTargetId: () => humanTarget?.id,
    require: (id) => {
      const found = byId.get(id);
      if (!found) {
        throw new HandoffConfigError(
          `Unknown handoff target "${id}". Registered targets: ${[...byId.keys()].sort().join(", ")}`,
        );
      }
      return found;
    },
  };
}

function defaultCommandExists(env: NodeJS.ProcessEnv): (command: string) => boolean {
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return (command: string) => {
    if (command.includes("/") || command.includes("\\")) return fs.existsSync(command);
    for (const dir of dirs) {
      try {
        if (fs.statSync(path.join(dir, command)).isFile()) return true;
      } catch {
        // keep searching
      }
    }
    return false;
  };
}

/** Check target availability locally (env/command requirements only; no spawn/network). */
export function checkTargetAvailability(
  target: AgentTargetDescriptor,
  env: NodeJS.ProcessEnv = process.env,
  commandExists?: (command: string) => boolean,
): TargetAvailability {
  const requirements = target.requirements;
  const missingEnv: string[] = [];
  let missingCommand: string | undefined;
  const extraReasons: string[] = [];
  if (requirements?.env) {
    for (const key of requirements.env) {
      if (!env[key]?.trim()) missingEnv.push(key);
    }
  }
  if (requirements?.command) {
    const exists = commandExists ?? defaultCommandExists(env);
    if (!exists(requirements.command)) missingCommand = requirements.command;
  }
  if (target.kind === "a2a") {
    // Local (no-network) static checks for A2A targets: card URL safety + auth env.
    // Missing agentCardUrl is rejected at config load (parseHandoffConfig) and
    // at execution preflight; descriptors built programmatically keep parsing.
    if (target.agentCardUrl?.trim()) {
      const urlCheck = validateAgentCardUrl(target.agentCardUrl, {
        ...(target.allowInsecureLocalhost !== undefined
          ? { allowInsecureLocalhost: target.allowInsecureLocalhost }
          : {}),
      });
      if (!urlCheck.ok) extraReasons.push(urlCheck.reason);
    }
    const auth = target.auth;
    if (auth?.type === "bearer" && !env[auth.tokenEnv]?.trim()) {
      missingEnv.push(auth.tokenEnv);
    }
    if (auth?.type === "api-key" && !env[auth.apiKeyEnv]?.trim()) {
      missingEnv.push(auth.apiKeyEnv);
    }
  }
  if (missingEnv.length === 0 && !missingCommand && extraReasons.length === 0) {
    return { available: true, missingEnv: [] };
  }
  const parts: string[] = [];
  if (missingEnv.length > 0) parts.push(`missing env ${missingEnv.join(", ")}`);
  if (missingCommand) parts.push(`missing command ${missingCommand}`);
  parts.push(...extraReasons);
  return {
    available: false,
    missingEnv,
    ...(missingCommand ? { missingCommand } : {}),
    reason: `unavailable: target ${target.id} ${parts.join("; ")}`,
  };
}

// ---------------------------------------------------------------------------
// AgentScore loading and cold-start
// ---------------------------------------------------------------------------

export interface LoadedAgentScores {
  file?: AgentScoresFile;
  /** Lookup by `${targetId}::${taskClass}`. */
  entries: Map<string, AgentScoreEntry>;
}

function agentScoreKey(targetId: string, taskClass: string): string {
  return `${targetId}::${taskClass}`;
}

export function loadAgentScores(rootDir: string): LoadedAgentScores {
  const filePath = repoPaths(rootDir).agentsScoresPath;
  if (!fs.existsSync(filePath)) return { entries: new Map() };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return { entries: new Map() };
  }
  const parsed = AgentScoresFileSchema.safeParse(raw);
  if (!parsed.success) return { entries: new Map() };
  const entries = new Map<string, AgentScoreEntry>();
  for (const entry of parsed.data.entries) {
    entries.set(agentScoreKey(entry.targetId, entry.taskClass), entry);
  }
  return { file: parsed.data, entries };
}

export type AgentScoreIndex = Map<string, AgentScoreEntry> | LoadedAgentScores;

function scoreIndexMap(scores: AgentScoreIndex | undefined): Map<string, AgentScoreEntry> {
  if (!scores) return new Map();
  if (scores instanceof Map) return scores;
  return scores.entries;
}

export interface ResolvedAgentScore {
  pSuccess: number;
  source: AgentScoreSource;
  entry?: AgentScoreEntry;
}

/**
 * Resolve a target's P_success for a task class. Measured/blended samples win;
 * otherwise fall back to the cold-start prior (`trust ?? 0.5`) marked
 * source="cold-start". A missing score is never treated as 0.
 */
export function resolveAgentScore(
  target: AgentTargetDescriptor,
  taskClass: string,
  scores?: AgentScoreIndex,
): ResolvedAgentScore {
  const index = scoreIndexMap(scores);
  const entry = index.get(agentScoreKey(target.id, taskClass));
  if (entry && entry.samples > 0 && (entry.source === "measured" || entry.source === "blended")) {
    return { pSuccess: entry.successRate, source: entry.source, entry };
  }
  if (entry && entry.source === "static") {
    return { pSuccess: entry.successRate, source: "static", entry };
  }
  return {
    pSuccess: target.trust ?? 0.5,
    source: "cold-start",
    ...(entry ? { entry } : {}),
  };
}

// ---------------------------------------------------------------------------
// Triggers (pure)
// ---------------------------------------------------------------------------

export interface HandoffRuntimeState {
  verifierFailures?: number;
  verifierDetail?: string;
  verifierEvidenceRef?: string;
  consecutiveToolFailures?: number;
  toolFailureEvidenceRef?: string;
  turnsUsed?: number;
  maxTurns?: number;
  contextTokens?: number;
  contextWindow?: number;
  contextEvidenceRef?: string;
  costUsd?: number;
  latencyMs?: number;
  scopeChanged?: boolean;
  scopeDetail?: string;
  agentRequested?: boolean;
  agentRequestDetail?: string;
  humanRequested?: boolean;
  humanRequestDetail?: string;
}

export interface EvaluateHandoffTriggersInput {
  task: TaskSpec;
  estimate: TaskEstimate;
  policy: HandoffPolicy;
  current?: {
    targetId: string;
    kind?: AgentTargetDescriptor["kind"];
    capabilities?: AgentTargetDescriptor["capabilities"];
    permissions?: AgentTargetDescriptor["permissions"];
    modelId?: string;
    harnessId?: string;
    available?: boolean;
    availabilityReason?: string;
  };
  /** Remaining budget available for execution (defaults to task.budget.maxUsd). */
  budgetMaxUsd?: number;
  /** Estimated extra cost (transfer + execution) if this decision escalates. */
  handoffCostEstUsd?: number;
  state?: HandoffRuntimeState;
}

export interface EvaluateHandoffTriggersResult {
  triggers: HandoffTrigger[];
  shouldRedecide: boolean;
  suggestedAction?: HandoffAction;
}

function preflightTriggers(input: EvaluateHandoffTriggersInput): HandoffTrigger[] {
  const triggers: HandoffTrigger[] = [];
  const { task, estimate, current } = input;
  if (!current) return triggers;
  const caps = current.capabilities;
  const perms = current.permissions;
  const neededTools = task.tools ?? [];
  const needsStructured =
    estimate.neededCapabilities.includes("structured-output") ||
    estimate.neededCapabilities.includes("json_schema");
  const needsWorkspaceWrite = task.tools?.includes("write_file") === true;

  if (caps) {
    if (neededTools.length > 0 && !caps.tools) {
      triggers.push({
        code: "preflight-tools-missing",
        detail: `current target ${current.targetId} does not support tools required by task: ${neededTools.join(", ")}`,
      });
    } else if (needsStructured && !caps.structuredOutput) {
      triggers.push({
        code: "preflight-capability-mismatch",
        detail: `current target ${current.targetId} does not support structured output required by task`,
      });
    } else if (needsWorkspaceWrite && !caps.workspaceWrite) {
      triggers.push({
        code: "preflight-capability-mismatch",
        detail: `current target ${current.targetId} cannot write to workspace`,
      });
    } else if (caps.taskKinds && caps.taskKinds.length > 0 && !caps.taskKinds.includes(task.kind)) {
      triggers.push({
        code: "preflight-capability-mismatch",
        detail: `current target ${current.targetId} taskKinds [${caps.taskKinds.join(", ")}] excludes task kind ${task.kind}`,
      });
    }
  }
  if (perms && neededTools.length > 0 && perms.tools && perms.tools.length > 0) {
    const missing = neededTools.filter((tool) => !perms.tools!.includes(tool));
    if (missing.length > 0) {
      triggers.push({
        code: "preflight-tools-missing",
        detail: `current target ${current.targetId} permissions do not allow tools: ${missing.join(", ")}`,
      });
    }
  }
  if (current.available === false) {
    triggers.push({
      code: "preflight-unavailable",
      detail: current.availabilityReason ?? `current target ${current.targetId} is unavailable`,
    });
  }
  if (task.sideEffect === "irreversible" && current.kind !== "human") {
    const policy = input.policy.irreversibleRequires;
    const approval = perms?.approvalPolicy;
    const allowIrreversible = perms?.allowIrreversible === true;
    const satisfied = policy === "human" ? false : allowIrreversible && approval !== "deny";
    if (!satisfied) {
      triggers.push({
        code: "preflight-risk",
        detail: `irreversible task requires ${policy} gate, which current target ${current.targetId} does not satisfy`,
      });
    }
  }
  const budget = input.budgetMaxUsd ?? task.budget?.maxUsd;
  if (budget !== undefined) {
    const projected = estimate.expectedCostUsd + (input.handoffCostEstUsd ?? 0);
    if (projected > budget) {
      triggers.push({
        code: "preflight-budget",
        detail: `projected cost $${round(projected, 6)} exceeds remaining budget $${budget}`,
      });
    }
  }
  if (
    caps?.contextWindow !== undefined &&
    input.state?.contextTokens !== undefined &&
    input.state.contextTokens > caps.contextWindow
  ) {
    triggers.push({
      code: "preflight-context-limit",
      detail: `context ${input.state.contextTokens} exceeds target context window ${caps.contextWindow}`,
    });
  }
  return triggers;
}

function runtimeTriggers(input: EvaluateHandoffTriggersInput): HandoffTrigger[] {
  const triggers: HandoffTrigger[] = [];
  const { policy, state } = input;
  if (!state) return triggers;
  const EPSILON = 1e-9;
  const trig = policy.triggers;

  if ((state.verifierFailures ?? 0) > 0) {
    triggers.push({
      code: "verification-failed",
      detail: state.verifierDetail ?? `verifier failed ${state.verifierFailures} time(s)`,
      ...(state.verifierEvidenceRef ? { evidenceRef: state.verifierEvidenceRef } : {}),
    });
  }
  if ((state.consecutiveToolFailures ?? 0) >= trig.maxToolFailures) {
    triggers.push({
      code: "tool-failures",
      detail: `consecutive tool failures ${state.consecutiveToolFailures} >= threshold ${trig.maxToolFailures}`,
      ...(state.toolFailureEvidenceRef ? { evidenceRef: state.toolFailureEvidenceRef } : {}),
    });
  }
  if (
    state.turnsUsed !== undefined &&
    state.maxTurns !== undefined &&
    state.maxTurns > 0 &&
    state.turnsUsed / state.maxTurns >= trig.contextRatio - EPSILON
  ) {
    triggers.push({
      code: "turns-near-limit",
      detail: `turns used ${state.turnsUsed}/${state.maxTurns} >= ${trig.contextRatio} of limit`,
    });
  }
  if (
    state.contextTokens !== undefined &&
    state.contextWindow !== undefined &&
    state.contextWindow > 0 &&
    state.contextTokens / state.contextWindow >= trig.contextRatio - EPSILON
  ) {
    triggers.push({
      code: "context-near-limit",
      detail: `context ${state.contextTokens}/${state.contextWindow} >= ${trig.contextRatio} of window`,
      ...(state.contextEvidenceRef ? { evidenceRef: state.contextEvidenceRef } : {}),
    });
  }
  const expectedCost = input.estimate.expectedCostUsd;
  if (
    state.costUsd !== undefined &&
    expectedCost > 0 &&
    state.costUsd / expectedCost >= trig.costRatio - EPSILON
  ) {
    triggers.push({
      code: "cost-over-threshold",
      detail: `cost $${state.costUsd} >= ${trig.costRatio}x estimated $${expectedCost}`,
    });
  }
  const expectedLatency = input.estimate.expectedLatencyMs;
  if (
    state.latencyMs !== undefined &&
    expectedLatency > 0 &&
    state.latencyMs / expectedLatency >= trig.latencyRatio - EPSILON
  ) {
    triggers.push({
      code: "latency-over-threshold",
      detail: `latency ${state.latencyMs}ms >= ${trig.latencyRatio}x estimated ${expectedLatency}ms`,
    });
  }
  if (state.scopeChanged) {
    triggers.push({
      code: "scope-changed",
      detail: state.scopeDetail ?? "task scope changed during execution",
    });
  }
  if (state.agentRequested) {
    triggers.push({
      code: "agent-requested",
      detail: state.agentRequestDetail ?? "executing agent requested escalation/handoff",
    });
  }
  if (state.humanRequested) {
    triggers.push({
      code: "human-requested",
      detail: state.humanRequestDetail ?? "human requested handoff/re-decision",
    });
  }
  return triggers;
}

/**
 * Pure trigger evaluation for preflight and in-flight checks. Returns stable
 * code/detail triggers in deterministic order; empty when healthy.
 */
export function evaluateHandoffTriggers(
  input: EvaluateHandoffTriggersInput,
): EvaluateHandoffTriggersResult {
  const triggers = [...preflightTriggers(input), ...runtimeTriggers(input)];
  if (triggers.length === 0) return { triggers: [], shouldRedecide: false };
  const onlyBudget = triggers.every((t) => t.code === "preflight-budget");
  let suggestedAction: HandoffAction = "handoff";
  if (triggers.some((t) => t.code === "human-requested")) suggestedAction = "human";
  else if (onlyBudget) suggestedAction = "human";
  return { triggers, shouldRedecide: true, suggestedAction };
}

// ---------------------------------------------------------------------------
// Handoff routing decision
// ---------------------------------------------------------------------------

export interface HandoffRouteContext {
  task: TaskSpec;
  estimate: TaskEstimate;
  modelScores: Record<string, Record<string, number>>;
  models: ModelConfig[];
  harnesses: HarnessSpec[];
  modelOverride?: string;
  harnessOverride?: string;
  history?: HandoffHistoryState;
  triggers?: HandoffTrigger[];
  agentScores?: AgentScoreIndex;
  env?: NodeJS.ProcessEnv;
  commandExists?: (command: string) => boolean;
  nowMs?: number;
  handoffId?: string;
  routerConfig: RouterConfig;
  config: HandoffConfig;
  observedLatency?: import("./latency.js").ObservedLatencyFile;
  now?: Date;
}

interface CompiledCandidate {
  target: GeneratedTarget;
  modelId?: string;
  harnessId?: string;
  evaluation: HandoffCandidateEvaluation;
  pSuccess: number;
  costEstUsd: number;
  transferCostUsd: number;
  latencyEstMs: number;
  composite: number;
  utility: number;
  passedQualityGate: boolean;
  eliminatedReason?: string;
  scoreSource: AgentScoreSource;
}

function targetRef(
  target: AgentTargetDescriptor,
  parsedOverride?: { modelId?: string; harnessId?: string },
): HandoffTargetRef {
  const parsed =
    parsedOverride ??
    (target.kind === "internal" || target.kind === "restart"
      ? parseGeneratedTargetId(target.id)
      : {});
  return {
    targetId: target.id,
    kind: target.kind,
    ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
    ...(parsed.harnessId ? { harnessId: parsed.harnessId } : {}),
    ...(target.label ? { label: target.label } : {}),
  };
}

function estimateTransfer(params: {
  task: TaskSpec;
  target: AgentTargetDescriptor;
  policy: HandoffPolicy;
  extraChars: number;
}): { transferCostUsd: number; transferLatencyMs: number } {
  const { task, target, policy, extraChars } = params;
  if (target.kind === "human") return { transferCostUsd: 0, transferLatencyMs: 0 };
  const briefChars = task.input.length + extraChars;
  const tokens = briefChars / Math.max(1, policy.transferCharsPer1kTokens);
  const payloadCost = policy.transferUsdPer1kChars * (briefChars / 1000);
  const unit = target.costModel.unit;
  let cost = payloadCost;
  if (unit === "token") {
    const pricing = target.costModel.costPerMTok ?? { in: 0, out: 0 };
    cost += (tokens * pricing.in) / 1_000_000;
  } else if (unit === "time") {
    cost += (target.costModel.perSecondUsd ?? 0) * ((tokens * 2) / 1000);
  }
  return {
    transferCostUsd: round(cost, 6),
    transferLatencyMs: Math.max(0, Math.round(tokens * 2)),
  };
}

function descriptorExecutionCost(params: {
  target: AgentTargetDescriptor;
  estimate: TaskEstimate;
  task: TaskSpec;
  router: RouterConfig;
}): { costUsd: number; latencyMs: number } {
  const { target, estimate, router } = params;
  const unit = target.costModel.unit;
  const latencyMs = target.estLatencyMs ?? estimate.expectedLatencyMs;
  if (unit === "none") return { costUsd: 0, latencyMs };
  if (unit === "call") {
    return { costUsd: target.costModel.fixedUsd ?? 0, latencyMs };
  }
  if (unit === "time") {
    return {
      costUsd: (target.costModel.perSecondUsd ?? 0) * (latencyMs / 1000),
      latencyMs,
    };
  }
  const pricing = target.costModel.costPerMTok ?? { in: 0, out: 0 };
  const inputCost = (router.contextTokensPerTurn / 1_000_000) * pricing.in;
  const outputCost = (router.outputTokensPerTurn / 1_000_000) * pricing.out;
  return {
    costUsd: (inputCost + outputCost) * estimate.expectedTurns,
    latencyMs,
  };
}

function isStrongTarget(target: GeneratedTarget): boolean {
  if (target.kind === "human") return true;
  if (target.kind === "internal" || target.kind === "restart") {
    const harnessRef = parseGeneratedTargetId(target.id).harnessId ?? "";
    const loose = harnessRef.startsWith("execute-loose");
    return (target.permissions?.allowIrreversible ?? false) && !loose;
  }
  // Declared external target: treat as strong only when irreversible is allowed
  // and trust is high enough.
  return target.permissions?.allowIrreversible === true && (target.trust ?? 0) >= 0.8;
}

export class HandoffPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandoffPolicyError";
  }
}

interface HardConstraintParams {
  task: TaskSpec;
  estimate: TaskEstimate;
  needsStructured: boolean;
  neededTools: string[];
  isIrreversible: boolean;
  policy: HandoffPolicy;
  history: HandoffHistoryState;
  maxHopsReached: boolean;
  inCooldown: boolean;
  env?: NodeJS.ProcessEnv;
  commandExists?: (command: string) => boolean;
  humanRequested: boolean;
  internalPSuccess: number;
  verified: boolean;
  budgetMaxUsd?: number;
  accumulatedCostUsd: number;
  transferCostUsd: number;
}

function checkHardConstraints(
  target: GeneratedTarget,
  params: HardConstraintParams,
): string | undefined {
  const { task, estimate, policy, history } = params;
  const kind = target.kind;
  const caps = target.capabilities;

  if (params.humanRequested && kind !== "human") {
    return `human-requested: human explicitly requested take-over (target ${target.id})`;
  }

  // Capability.
  if (params.neededTools.length > 0 && !caps.tools) {
    return `capability-mismatch: target ${target.id} does not support tools required by task (${params.neededTools.join(", ")})`;
  }
  if (params.needsStructured && !caps.structuredOutput) {
    return `capability-mismatch: target ${target.id} does not support structured output`;
  }
  if (task.tools?.includes("write_file") && !caps.workspaceWrite) {
    return `capability-mismatch: target ${target.id} cannot write to workspace`;
  }
  if (caps.taskKinds && caps.taskKinds.length > 0 && !caps.taskKinds.includes(task.kind)) {
    return `capability-mismatch: target ${target.id} taskKinds [${caps.taskKinds.join(", ")}] excludes ${task.kind}`;
  }
  if (caps.contextWindow !== undefined) {
    const estimatedContextTokens = estimate.expectedTurns * 2000;
    if (estimatedContextTokens > caps.contextWindow) {
      return `context-limit: estimated context ${estimatedContextTokens} exceeds target ${target.id} contextWindow ${caps.contextWindow}`;
    }
  }

  // Availability.
  const availability = checkTargetAvailability(target, params.env, params.commandExists);
  if (!availability.available) {
    return availability.reason ?? `unavailable: target ${target.id} is unavailable`;
  }

  // Permissions.
  const perms = target.permissions;
  if (params.neededTools.length > 0 && perms?.tools && perms.tools.length > 0) {
    const missing = params.neededTools.filter((tool) => !perms.tools!.includes(tool));
    if (missing.length > 0) {
      return `permission-denied: target ${target.id} permissions do not cover tools ${missing.join(", ")}`;
    }
  }
  if (perms?.approvalPolicy === "deny" && params.neededTools.length > 0) {
    return `permission-denied: target ${target.id} approvalPolicy=deny`;
  }
  if (perms?.network === false && estimate.neededCapabilities.includes("network")) {
    return `permission-denied: target ${target.id} has network=false but task requires network`;
  }

  // Irreversible gate.
  if (params.isIrreversible) {
    if (policy.irreversibleRequires === "human" && kind !== "human") {
      return `irreversible-requires-human: irreversible task requires human target for ${target.id}`;
    }
    if (!isStrongTarget(target)) {
      return `irreversible-requires-strong: irreversible task requires a strong target (or human) for ${target.id}`;
    }
  }

  // Hop/cooldown/visited/ping-pong (human escalation is always allowed).
  if (kind !== "internal" && kind !== "human") {
    if (params.maxHopsReached) {
      return `max-hops-reached: maxHops=${policy.maxHops} hops=${history.hops}`;
    }
    if (params.inCooldown) {
      return `cooldown-active: cooldownMs=${policy.cooldownMs} not elapsed since last handoff`;
    }
    if (history.lastFailureTargetId && target.id === history.lastFailureTargetId) {
      return `ping-pong-blocked: target ${target.id} just failed; returning to it is forbidden`;
    }
    if (history.visitedTargetIds.includes(target.id)) {
      return `visited-target: target ${target.id} was already visited in this task`;
    }
  }

  // Downgrade without verification: declared external target must not be weaker
  // than the current local selection unless verification evidence exists.
  if (
    !policy.allowDowngradeWithoutVerification &&
    !params.verified &&
    (kind === "acp" || kind === "a2a") &&
    params.internalPSuccess - (target.trust ?? 0) > 0
  ) {
    return `downgrade-without-verification: target ${target.id} is weaker than the local selection and policy allowDowngradeWithoutVerification=false`;
  }

  // Budget.
  if (params.budgetMaxUsd !== undefined) {
    if (params.accumulatedCostUsd > params.budgetMaxUsd) {
      return `budget-exceeded: estimated cost $${round(params.accumulatedCostUsd, 6)} exceeds budget $${params.budgetMaxUsd}`;
    }
    if (params.transferCostUsd > 0) {
      const maxTransfer = params.budgetMaxUsd * policy.maxTransferBudgetRatio;
      if (params.transferCostUsd > maxTransfer) {
        return `transfer-budget-exceeded: transfer $${params.transferCostUsd} exceeds ${policy.maxTransferBudgetRatio} × budget $${params.budgetMaxUsd}`;
      }
    }
  }
  if (
    task.budget?.maxLatencyMs !== undefined &&
    kind !== "internal" &&
    kind !== "human" &&
    (estimate.expectedLatencyMs > task.budget.maxLatencyMs ||
      (target.estLatencyMs !== undefined && target.estLatencyMs > task.budget.maxLatencyMs))
  ) {
    return `latency-budget-exceeded: target ${target.id} latency exceeds budget ${task.budget.maxLatencyMs}ms`;
  }

  return undefined;
}

/**
 * Route a task with handoff candidates considered. When handoff is disabled
 * (default), behaves exactly like routeTask and returns no handoff block.
 */
export function routeTaskWithHandoff(
  context: HandoffRouteContext,
): DispatchDecision & { handoff?: HandoffDecision } {
  const section = context.config.handoff;
  if (!section.enabled) {
    return routeTask(context, context.routerConfig);
  }

  const { task, estimate, modelScores, routerConfig } = context;
  const policy = section.policy;
  const reasons: string[] = [];
  const triggers = context.triggers ?? [];

  const internalDecision = routeTask(context, routerConfig);
  const internalModelId = internalDecision.modelId;
  const internalHarnessId = internalDecision.harnessId;

  const poolReasons: string[] = [];
  const resolved = resolveRouterCandidates(context, poolReasons);
  const candidateModels = resolved.models;
  const candidateHarnesses = resolved.harnesses;

  const registry = buildTargetRegistry({
    config: context.config,
    models: candidateModels,
    harnesses: candidateHarnesses,
    task,
    modelScores,
  });

  const internalEvaluations: InternalCandidateEvaluation[] = [];
  for (const model of candidateModels) {
    for (const harness of candidateHarnesses) {
      internalEvaluations.push(evaluateInternalCandidate(model, harness, context, routerConfig));
    }
  }
  const findInternal = (modelId: string, harnessRef: string) =>
    internalEvaluations.find((c) => c.modelId === modelId && c.harnessId === harnessRef);
  const internalSelected = findInternal(internalModelId, internalHarnessId);
  if (!internalSelected) {
    throw new RouterError(
      `internal selection ${internalModelId} × ${internalHarnessId} missing from candidate pool`,
    );
  }

  const history: HandoffHistoryState = context.history ?? { hops: 0, visitedTargetIds: [] };
  const nowMs = context.nowMs ?? Date.now();
  const inCooldown =
    history.lastHandoffAtMs !== undefined && nowMs - history.lastHandoffAtMs < policy.cooldownMs;
  const maxHopsReached = history.hops >= policy.maxHops;
  const humanRequested = triggers.some((t) => t.code === "human-requested");
  const verified = triggers.some(
    (t) =>
      t.code === "verification-failed" ||
      t.code === "tool-failures" ||
      t.code === "agent-requested",
  );
  // Triggers that mean the current local executor is no longer viable; the
  // re-decision must target another candidate rather than continue local.
  const localUnhealthyTrigger = triggers.find((t) =>
    ["verification-failed", "tool-failures", "agent-requested", "scope-changed"].includes(t.code),
  );
  const needsStructured =
    estimate.neededCapabilities.includes("structured-output") ||
    estimate.neededCapabilities.includes("json_schema");
  const neededTools = task.tools ?? [];
  const isIrreversible = task.sideEffect === "irreversible";
  const budgetMaxUsd = task.budget?.maxUsd;
  const spentHandoffUsd = history.spentHandoffUsd ?? 0;
  const utilityCostWeight = routerConfig.utilityCostWeight ?? DEFAULT_UTILITY_COST_WEIGHT;
  const utilityLatencyWeight = routerConfig.utilityLatencyWeight ?? DEFAULT_UTILITY_LATENCY_WEIGHT;

  const fromTarget =
    registry.get(internalTargetId(internalModelId, internalHarnessId)) ??
    ({
      id: internalTargetId(internalModelId, internalHarnessId),
      kind: "internal",
      label: `${internalModelId} × ${internalHarnessId}`,
      generated: true,
      capabilities: { tools: true, workspaceWrite: true },
      costModel: { unit: "none" },
    } satisfies GeneratedTarget);

  const evaluations: CompiledCandidate[] = [];

  for (const target of registry.list()) {
    const kind = target.kind;
    const isFromInternal =
      kind === "internal" && target.id === internalTargetId(internalModelId, internalHarnessId);

    let modelId: string | undefined;
    let harnessId: string | undefined;
    let executionCostUsd = 0;
    let executionLatencyMs = 0;
    let pSuccess = 0;
    let scoreSource: AgentScoreSource = "cold-start";
    let transferCostUsd = 0;
    let acceptanceCostUsd = 0;
    let transferLatencyMs = 0;
    let acceptanceLatencyMs = 0;
    let eliminatedReason: string | undefined;

    if (kind === "internal") {
      const parsed = parseGeneratedTargetId(target.id);
      modelId = parsed.modelId;
      harnessId = parsed.harnessId;
      const evaluation = modelId && harnessId ? findInternal(modelId, harnessId) : undefined;
      executionCostUsd = evaluation?.costEstUsd ?? 0;
      executionLatencyMs = evaluation?.latencyEstMs ?? 0;
      pSuccess = evaluation?.pSuccess ?? 0.5;
      scoreSource = "static";
      if (!isFromInternal) {
        eliminatedReason =
          evaluation?.eliminatedReason ??
          `internal-not-selected: local execution only uses router selection ${internalModelId} × ${internalHarnessId}`;
      }
    } else if (kind === "restart") {
      const parsed = parseGeneratedTargetId(target.id);
      modelId = parsed.modelId;
      harnessId = parsed.harnessId;
      const model = candidateModels.find((m) => m.id === modelId);
      const harness = candidateHarnesses.find((h) => `${h.id}@${h.version}` === harnessId);
      if (!model || !harness) {
        eliminatedReason = `restart-unknown-model: ${target.id} does not resolve to a configured model×harness`;
      } else {
        const evaluation = evaluateInternalCandidate(model, harness, context, routerConfig);
        executionCostUsd = evaluation.costEstUsd;
        executionLatencyMs = evaluation.latencyEstMs;
        pSuccess = evaluation.pSuccess;
        scoreSource = "static";
        if (evaluation.eliminatedReason) {
          eliminatedReason = evaluation.eliminatedReason;
        } else if (
          strengthOf(model, modelScores[model.id]?.[task.kind] ?? 0.5) <=
          strengthOf(
            candidateModels.find((m) => m.id === internalModelId) ?? model,
            modelScores[internalModelId]?.[task.kind] ?? 0.5,
          )
        ) {
          eliminatedReason = `restart-not-stronger: ${model.id} is not stronger than ${internalModelId}`;
        }
      }
    } else {
      // Declared acp/a2a targets or human (declared/generated).
      const score = resolveAgentScore(target, task.kind, context.agentScores);
      pSuccess = round(score.pSuccess, 4);
      scoreSource = score.source;
      const exec = descriptorExecutionCost({
        target,
        estimate,
        task,
        router: routerConfig,
      });
      executionCostUsd = exec.costUsd;
      executionLatencyMs = exec.latencyMs;
      if (kind === "acp" || kind === "a2a") {
        const transfer = estimateTransfer({
          task,
          target,
          policy,
          extraChars: section.transferEvidenceChars,
        });
        transferCostUsd = transfer.transferCostUsd;
        transferLatencyMs = transfer.transferLatencyMs;
        acceptanceCostUsd = round(internalSelected.costEstUsd * policy.verificationCostRatio, 6);
        acceptanceLatencyMs = Math.round(
          internalSelected.latencyEstMs * policy.verificationCostRatio,
        );
      }
    }

    const totalCost = round(executionCostUsd + transferCostUsd + acceptanceCostUsd, 6);
    const totalLatency = Math.round(executionLatencyMs + transferLatencyMs + acceptanceLatencyMs);
    const composite = round(totalCost + routerConfig.timeWeight * (totalLatency / 1000), 6);
    const utility = round(
      pSuccess - utilityCostWeight * totalCost - utilityLatencyWeight * (totalLatency / 1000),
      6,
    );

    if (!eliminatedReason && isFromInternal) {
      // Local selection already passed routeTask hard constraints. Only
      // handoff-specific gates can block it: human take-over and irreversible
      // tasks that policy requires to run via a human.
      if (humanRequested) {
        eliminatedReason = `human-requested: human explicitly requested take-over (target ${target.id})`;
      } else if (localUnhealthyTrigger) {
        eliminatedReason = `current-target-unhealthy: trigger ${localUnhealthyTrigger.code} requires re-decision away from ${target.id}`;
      } else if (isIrreversible && policy.irreversibleRequires === "human") {
        eliminatedReason = `irreversible-requires-human: irreversible task requires human target for ${target.id}`;
      }
    }
    if (!eliminatedReason && !isFromInternal) {
      eliminatedReason = checkHardConstraints(target, {
        task,
        estimate,
        needsStructured,
        neededTools,
        isIrreversible,
        policy,
        history,
        maxHopsReached,
        inCooldown,
        env: context.env,
        commandExists: context.commandExists,
        humanRequested,
        internalPSuccess: internalSelected.pSuccess,
        verified,
        budgetMaxUsd,
        accumulatedCostUsd: spentHandoffUsd + totalCost,
        transferCostUsd,
      });
    }

    const evaluation: HandoffCandidateEvaluation = {
      targetId: target.id,
      kind,
      ...(modelId ? { modelId } : {}),
      ...(harnessId ? { harnessId } : {}),
      pSuccess,
      costEstUsd: totalCost,
      latencyEstMs: totalLatency,
      composite,
      utility,
      passedQualityGate: false,
      ...(eliminatedReason ? { eliminatedReason } : {}),
      scoreSource,
      ...(transferCostUsd > 0 ? { transferCostUsd } : {}),
    };

    evaluations.push({
      target,
      ...(modelId ? { modelId } : {}),
      ...(harnessId ? { harnessId } : {}),
      evaluation,
      pSuccess,
      costEstUsd: totalCost,
      transferCostUsd,
      latencyEstMs: totalLatency,
      composite,
      utility,
      passedQualityGate: false,
      ...(eliminatedReason ? { eliminatedReason } : {}),
      scoreSource,
    });
  }

  const hard = evaluations.filter((c) => !c.eliminatedReason);

  const floor = routerConfig.qualityFloor;
  const tolerance = routerConfig.qualityTolerance;
  const humanMarker = "human-fallback-only";
  for (const candidate of hard) {
    if (candidate.target.kind === "human" && !humanRequested) {
      candidate.eliminatedReason = humanMarker;
      candidate.evaluation.eliminatedReason = humanMarker;
    }
  }
  const usableHard = hard.filter((c) => !c.eliminatedReason);
  let qualityPool: CompiledCandidate[];
  let poolMaxP = 0;
  if (usableHard.length === 0) {
    // Nothing but human survives hard constraints: human is the explicit fallback.
    qualityPool = hard.filter((c) => c.target.kind === "human");
    if (qualityPool.length === 0) {
      const detail = evaluations
        .map((c) => `${c.target.id}: ${c.eliminatedReason ?? "unknown"}`)
        .join("; ");
      throw new HandoffPolicyError(`No candidate satisfies hard constraints: ${detail}`);
    }
    for (const human of qualityPool) {
      human.eliminatedReason = undefined;
      delete human.evaluation.eliminatedReason;
    }
    reasons.push("no non-human candidate satisfies hard constraints; falling back to human");
  } else {
    qualityPool = usableHard.filter((c) => c.pSuccess >= floor);
    if (qualityPool.length === 0) {
      const maxP = Math.max(...usableHard.map((c) => c.pSuccess));
      qualityPool = usableHard.filter((c) => c.pSuccess === maxP);
      poolMaxP = maxP;
      reasons.push(
        `no handoff candidate met qualityFloor=${floor}; selected highest P_success=${maxP}`,
      );
    } else {
      const maxP = Math.max(...qualityPool.map((c) => c.pSuccess));
      poolMaxP = maxP;
      if (qualityPool.length > 1 && tolerance >= 0) {
        const threshold = maxP - tolerance;
        const before = qualityPool.length;
        qualityPool = qualityPool.filter((c) => c.pSuccess >= threshold - 1e-9);
        if (qualityPool.length < before) {
          reasons.push(
            `qualityTolerance=${tolerance} trimmed ${before - qualityPool.length} handoff candidate(s) below P_success ${round(threshold, 4)}`,
          );
        }
      }
      reasons.push(
        `handoff quality gate passed by ${qualityPool.length} candidate(s) at floor=${floor}`,
      );
    }
  }

  const poolIds = new Set(qualityPool.map((c) => c.target.id));
  for (const candidate of evaluations) {
    if (poolIds.has(candidate.target.id)) {
      candidate.passedQualityGate = true;
      candidate.evaluation.passedQualityGate = true;
      if (candidate.eliminatedReason === humanMarker) {
        candidate.eliminatedReason = undefined;
        delete candidate.evaluation.eliminatedReason;
      }
      continue;
    }
    if (candidate.eliminatedReason && candidate.eliminatedReason !== humanMarker) continue;
    if (candidate.target.kind === "human") {
      candidate.eliminatedReason = humanMarker;
    } else if (poolMaxP > 0 && candidate.pSuccess < floor) {
      candidate.eliminatedReason = `below-quality-gate: below qualityFloor ${floor} (P_success=${candidate.pSuccess})`;
    } else if (poolMaxP > 0) {
      candidate.eliminatedReason = `dominated-quality-tolerance: below qualityTolerance window (P_success=${candidate.pSuccess} < ${round(poolMaxP - tolerance, 4)})`;
    }
    candidate.evaluation.eliminatedReason = candidate.eliminatedReason;
  }

  // Deterministic tie-break: composite asc, pSuccess desc, utility desc, targetId asc.
  qualityPool.sort(
    (a, b) =>
      a.composite - b.composite ||
      b.pSuccess - a.pSuccess ||
      b.utility - a.utility ||
      a.target.id.localeCompare(b.target.id),
  );
  const selected = qualityPool[0]!;
  if (qualityPool.slice(1).some((c) => c.composite === selected.composite)) {
    reasons.push(
      `tie-break among equal composite selected ${selected.target.id} by P_success/utility/targetId order`,
    );
  }

  const action: HandoffAction =
    selected.target.kind === "internal"
      ? "execute-local"
      : selected.target.kind === "restart"
        ? "restart-stronger"
        : selected.target.kind === "human"
          ? "human"
          : "handoff";

  let direction: HandoffDecision["direction"];
  let briefProfile: HandoffDecision["briefProfile"];
  if (action === "handoff") {
    const targetStronger = selected.pSuccess >= internalSelected.pSuccess;
    briefProfile = targetStronger ? "weak-to-strong" : "strong-to-weak";
    if (verified && targetStronger) direction = "escalate";
    else if (!targetStronger) direction = "offload";
    else direction = "delegate";
  } else if (action === "restart-stronger") {
    direction = "escalate";
    briefProfile = "weak-to-strong";
  }

  let fallback: HandoffFallback | undefined;
  const humanTargetId = section.fallbackTargetId ?? registry.humanTargetId();
  const internalFallback = internalDecision.fallback
    ? {
        modelId: internalDecision.fallback.modelId,
        harnessId: internalDecision.fallback.harnessId,
        reason: internalDecision.fallback.reason,
      }
    : undefined;
  if (action === "execute-local") {
    if (humanTargetId && humanTargetId !== selected.target.id) {
      fallback = {
        targetId: humanTargetId,
        reason: "human fallback available if local execution fails",
      };
    } else if (internalFallback) {
      fallback = internalFallback;
    }
  } else if (action === "handoff" || action === "restart-stronger") {
    if (internalFallback) {
      fallback = {
        ...internalFallback,
        reason: `fallback if ${action} to ${selected.target.id} fails: ${internalFallback.reason}`,
      };
    } else if (humanTargetId) {
      fallback = { targetId: humanTargetId, reason: `human fallback if ${action} fails` };
    }
  } else if (action === "human") {
    if (internalFallback) {
      fallback = {
        ...internalFallback,
        reason: `internal fallback after human gate: ${internalFallback.reason}`,
      };
    }
  }

  const selectedRef = targetRef(selected.target, {
    ...(selected.modelId ? { modelId: selected.modelId } : {}),
    ...(selected.harnessId ? { harnessId: selected.harnessId } : {}),
  });

  const handoffDecision: HandoffDecision = {
    handoffId: context.handoffId ?? `ho-${task.id}`,
    taskId: task.id,
    action,
    ...(direction ? { direction } : {}),
    ...(briefProfile ? { briefProfile } : {}),
    from: targetRef(fromTarget),
    selected: selectedRef,
    ...(action === "execute-local" || action === "restart-stronger"
      ? {
          ...(selected.modelId ? { modelId: selected.modelId } : {}),
          ...(selected.harnessId ? { harnessId: selected.harnessId } : {}),
        }
      : {}),
    triggers,
    reasons: [
      ...reasons,
      `selected handoff action=${action} target=${selected.target.id}: P_success=${selected.pSuccess}, cost_est=$${selected.costEstUsd}${selected.transferCostUsd > 0 ? ` (transfer=$${selected.transferCostUsd})` : ""}, latency_est=${selected.latencyEstMs}ms, composite=${selected.composite}, utility=${selected.utility}`,
      ...(internalDecision.reasons ?? []).slice(-1),
    ],
    candidates: evaluations.map((c) => c.evaluation),
    ...(fallback ? { fallback } : {}),
    policyVersion: policy.policyVersion ?? DEFAULT_HANDOFF_POLICY_VERSION,
  };

  return { ...internalDecision, handoff: handoffDecision };
}

export function describeHandoffDecision(decision: HandoffDecision): string {
  const cands = decision.candidates
    .map(
      (c) => `${c.targetId}${c.passedQualityGate ? "" : `[${c.eliminatedReason ?? "eliminated"}]`}`,
    )
    .join(", ");
  return `handoff action=${decision.action} selected=${decision.selected.targetId} candidates=[${cands}]`;
}

/** Look up a target descriptor from a loaded handoff config (optional helper for #36). */
export function findHandoffTargetDescriptor(
  config: HandoffConfig,
  targetId: string,
): AgentTargetDescriptor | undefined {
  return config.handoff.targets.find((target) => target.id === targetId);
}

/**
 * Target-level permissions map for the Runtime contract ∩ target intersection.
 * Only declared targets contribute; generated internal/restart/human targets are
 * handled by their own permissions in the descriptor (not passed here).
 */
export function handoffTargetPermissions(
  config: HandoffConfig,
): Record<string, Partial<import("@likewater/core").HandoffPermissions>> {
  const map: Record<string, Partial<import("@likewater/core").HandoffPermissions>> = {};
  for (const target of config.handoff.targets) {
    if (!target.permissions) continue;
    map[target.id] = { ...target.permissions };
  }
  return map;
}
