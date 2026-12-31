import fs from "node:fs";
import path from "node:path";
import {
  type AgentTargetCapabilities,
  type AgentTargetCostModel,
  type AgentTargetDescriptor,
  type AgentTargetPermissions,
  createHandoffReceipt,
  findPrivateHandoffLeaks,
  type HandoffApprovalHandler,
  type HandoffExecutionRequest,
  type HandoffPermissions,
  type HandoffReceipt,
  type HandoffReceiptStatus,
  handoffDir,
  redactHandoffSecrets,
  redactSensitiveValue,
  round,
  type TaskSpec,
  truncate,
  writeJsonFileAtomic,
} from "@likewater/core";
import {
  AcpClient,
  AcpClientError,
  type AcpDelegateToolCall,
  type AcpInitializeInfo,
  type AcpPermissionDecision,
  type AcpPermissionRequest,
  splitAcpCommand,
} from "./acp/client.js";

type JsonObject = Record<string, unknown>;

const DEFAULT_ACP_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_PROMPT_CHARS = 12_000;
const DEFAULT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "USER",
  "SHELL",
];
const SECRET_ENV_PATTERN = /(?:API_KEY|_TOKEN|_SECRET|_PASSWORD|PASSWORD|CREDENTIAL|AUTH$)/i;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => contentText(item)).join("");
  if (!isRecord(value)) return "";
  if (value.type === "text" && typeof value.text === "string") return value.text;
  if (value.type === "content" && "content" in value) return contentText(value.content);
  return "";
}

function summarizeToolContent(content: unknown): {
  diff?: { path?: string; oldText?: string; newText?: string };
  text?: string;
} {
  if (!Array.isArray(content)) {
    const text = contentText(content);
    return text ? { text } : {};
  }
  const diffs: Array<{ path?: string; oldText?: string; newText?: string }> = [];
  const texts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) {
      const text = contentText(item);
      if (text) texts.push(text);
      continue;
    }
    if (item.type === "diff") {
      diffs.push({
        ...(typeof item.path === "string" ? { path: item.path } : {}),
        ...(typeof item.oldText === "string" ? { oldText: item.oldText } : {}),
        ...(typeof item.newText === "string" ? { newText: item.newText } : {}),
      });
    } else {
      const text = contentText(item);
      if (text) texts.push(text);
    }
  }
  return {
    ...(diffs.length > 0 ? { diff: diffs[0] } : {}),
    ...(texts.length > 0 ? { text: texts.join("") } : {}),
  };
}

const APPROVAL_STRICTNESS: Record<HandoffPermissions["approvalPolicy"], number> = {
  none: 0,
  ask: 1,
  "human-required": 2,
  deny: 3,
};

function strictestApproval(
  a: HandoffPermissions["approvalPolicy"],
  b: HandoffPermissions["approvalPolicy"],
): HandoffPermissions["approvalPolicy"] {
  return APPROVAL_STRICTNESS[a] >= APPROVAL_STRICTNESS[b] ? a : b;
}

/** Intersect contract permissions with target-level permissions (never expands). */
export function intersectHandoffPermissions(
  contract: HandoffPermissions,
  target: AgentTargetPermissions | undefined,
): HandoffPermissions {
  const approvalPolicy = strictestApproval(
    contract.approvalPolicy,
    target?.approvalPolicy ?? contract.approvalPolicy,
  );
  const allowIrreversible =
    contract.allowIrreversible && (target?.allowIrreversible ?? contract.allowIrreversible);
  const network = contract.network && (target?.network ?? contract.network);
  // Target tools list is an additional ceiling when declared (non-empty).
  let tools = [...contract.tools];
  if (target?.tools && target.tools.length > 0) {
    tools = tools.filter((tool) => target.tools!.includes(tool));
  }
  // If the contract denied all tools, the intersection is empty — target cannot broaden it.
  return {
    tools,
    ...(contract.writeScope ? { writeScope: contract.writeScope } : {}),
    ...(target?.writeScope && !contract.writeScope ? { writeScope: target.writeScope } : {}),
    network,
    approvalPolicy,
    allowIrreversible,
  };
}

export interface AcpToolMapping {
  toolNames: string[];
  kind?: string;
  title?: string;
  irreversible: boolean;
}

/**
 * Map an ACP `tool_call` (kind/title/rawInput) onto LikeWater tool names.
 * Unknown kinds map to an explicit synthetic name so policy can still deny them.
 */
export function mapAcpToolCall(toolCall: JsonObject | undefined): AcpToolMapping {
  const kind = toolCall ? asString(toolCall.kind) : undefined;
  const title = toolCall ? asString(toolCall.title) : undefined;
  const rawInput = toolCall && isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const explicit = rawInput ? (asString(rawInput.toolName) ?? asString(rawInput.name)) : undefined;
  const known = ["read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "run_command"];
  let names: string[] = [];
  if (explicit) names = [explicit];
  if (names.length === 0) {
    switch (kind) {
      case "read":
        names = ["read_file"];
        break;
      case "edit":
        names = ["edit_file", "write_file"];
        break;
      case "search":
        names = ["grep", "glob", "list_dir"];
        break;
      case "execute":
        names = ["run_command"];
        break;
      case "delete":
      case "move":
        names = ["run_command"];
        break;
      default:
        names = [];
    }
  }
  if (names.length === 0 && title) {
    const match = known.find((name) => title.includes(name));
    if (match) names = [match];
  }
  if (names.length === 0) names = [kind ? `acp:${kind}` : "acp:other"];
  const irreversible = names.includes("run_command") || kind === "execute" || kind === "delete";
  return {
    toolNames: names,
    ...(kind ? { kind } : {}),
    ...(title ? { title } : {}),
    irreversible,
  };
}

export interface AcpPermissionAudit {
  toolCallId?: string;
  toolKind?: string;
  toolName?: string;
  allowed: boolean;
  optionId?: string;
  reason?: string;
}

export interface AcpPermissionPolicyOptions {
  contractPermissions: HandoffPermissions;
  targetPermissions?: AgentTargetPermissions;
  workspaceDir: string;
  approval?: HandoffApprovalHandler;
}

export interface AcpPermissionPolicyResult {
  allowed: boolean;
  reason: string;
  toolNames: string[];
  irreversible: boolean;
}

/**
 * Evaluate an ACP `session/request_permission` against contract ∩ target
 * permissions. Conservative by default:
 * - deny if the tool is not covered by both contract and target tool lists;
 * - deny irreversible tools unless both sides explicitly allow irreversible;
 * - `ask` / `human-required` requires an approval callback (no callback => deny);
 * - `deny` always denies.
 */
export async function evaluateAcpPermission(
  request: AcpPermissionRequest,
  options: AcpPermissionPolicyOptions,
): Promise<AcpPermissionPolicyResult> {
  const effective = intersectHandoffPermissions(
    options.contractPermissions,
    options.targetPermissions,
  );
  const mapping = mapAcpToolCall(request.toolCall);
  const requestedNames = mapping.toolNames;

  if (effective.approvalPolicy === "deny") {
    return {
      allowed: false,
      reason: "approvalPolicy=deny",
      toolNames: requestedNames,
      irreversible: mapping.irreversible,
    };
  }
  // Contract is authoritative: empty contract tools means no tools are allowed.
  if (options.contractPermissions.tools.length === 0) {
    return {
      allowed: false,
      reason: "contract permissions.tools is empty (no tools allowed)",
      toolNames: requestedNames,
      irreversible: mapping.irreversible,
    };
  }
  const coveredByContract = requestedNames.some((name) =>
    options.contractPermissions.tools.includes(name),
  );
  if (!coveredByContract) {
    return {
      allowed: false,
      reason: `tool ${requestedNames.join("/") || "unknown"} not allowed by handoff contract tools [${options.contractPermissions.tools.join(", ")}]`,
      toolNames: requestedNames,
      irreversible: mapping.irreversible,
    };
  }
  const targetTools = options.targetPermissions?.tools;
  if (targetTools && targetTools.length > 0 && requestedNames.length > 0) {
    const coveredByTarget = requestedNames.some((name) => targetTools.includes(name));
    if (!coveredByTarget) {
      return {
        allowed: false,
        reason: `tool ${requestedNames.join("/")} not allowed by target permissions [${targetTools.join(", ")}]`,
        toolNames: requestedNames,
        irreversible: mapping.irreversible,
      };
    }
  }
  if (mapping.irreversible && !effective.allowIrreversible) {
    return {
      allowed: false,
      reason: `irreversible tool ${requestedNames.join("/")} requires permissions.allowIrreversible=true`,
      toolNames: requestedNames,
      irreversible: mapping.irreversible,
    };
  }
  // Write scope check when the call exposes a path.
  if (effective.writeScope && isRecord(request.toolCall) && isRecord(request.toolCall.rawInput)) {
    const rawPath = asString(request.toolCall.rawInput.path);
    if (rawPath && !pathWithinWriteScope(options.workspaceDir, rawPath, effective.writeScope)) {
      return {
        allowed: false,
        reason: `path ${rawPath} is outside writeScope ${effective.writeScope}`,
        toolNames: requestedNames,
        irreversible: mapping.irreversible,
      };
    }
  }
  const needsApproval =
    effective.approvalPolicy === "ask" ||
    effective.approvalPolicy === "human-required" ||
    mapping.irreversible;
  if (needsApproval) {
    if (!options.approval) {
      return {
        allowed: false,
        reason: `approvalPolicy=${effective.approvalPolicy} requires an approval channel; none configured`,
        toolNames: requestedNames,
        irreversible: mapping.irreversible,
      };
    }
    let approved = false;
    try {
      approved = await options.approval({
        toolName: requestedNames[0] ?? "acp:unknown",
        args: isRecord(request.toolCall) ? request.toolCall.rawInput : undefined,
        ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        workspaceDir: options.workspaceDir,
        sideEffect: mapping.irreversible ? "irreversible" : "reversible",
      });
    } catch {
      approved = false;
    }
    if (!approved) {
      return {
        allowed: false,
        reason: `approval callback denied (${effective.approvalPolicy})`,
        toolNames: requestedNames,
        irreversible: mapping.irreversible,
      };
    }
    return {
      allowed: true,
      reason: `approved by callback (${effective.approvalPolicy})`,
      toolNames: requestedNames,
      irreversible: mapping.irreversible,
    };
  }
  return {
    allowed: true,
    reason: `allowed (${effective.approvalPolicy})`,
    toolNames: requestedNames,
    irreversible: mapping.irreversible,
  };
}

function pathWithinWriteScope(workspaceDir: string, rawPath: string, writeScope: string): boolean {
  const resolved = path.resolve(workspaceDir, rawPath);
  const scope = path.resolve(workspaceDir, writeScope);
  if (resolved === scope) return true;
  const prefix = scope.endsWith(path.sep) ? scope : `${scope}${path.sep}`;
  return resolved.startsWith(prefix);
}

/** Capability preflight for a task against an ACP target descriptor. */
export function checkAcpTargetCapabilities(
  capabilities: AgentTargetCapabilities,
  task: TaskSpec,
): string[] {
  const reasons: string[] = [];
  const neededTools = task.tools ?? [];
  if (neededTools.length > 0 && !capabilities.tools) {
    reasons.push("target does not support tools required by task");
  }
  if (task.tools?.includes("write_file") && !capabilities.workspaceWrite) {
    reasons.push("target cannot write to workspace");
  }
  if (
    capabilities.taskKinds &&
    capabilities.taskKinds.length > 0 &&
    !capabilities.taskKinds.includes(task.kind)
  ) {
    reasons.push(`target taskKinds [${capabilities.taskKinds.join(", ")}] excludes ${task.kind}`);
  }
  return reasons;
}

/** Check agent-advertised ACP capabilities after initialize. */
export function checkAcpAgentCapabilities(info: AcpInitializeInfo): string[] {
  const reasons: string[] = [];
  if (info.protocolVersion !== 1) {
    reasons.push(`unsupported protocolVersion ${info.protocolVersion} (expected 1)`);
  }
  const promptCaps = isRecord(info.agentCapabilities.promptCapabilities)
    ? info.agentCapabilities.promptCapabilities
    : undefined;
  if (promptCaps && promptCaps.text === false) {
    reasons.push("agentCapabilities.promptCapabilities.text=false (text prompts unsupported)");
  }
  return reasons;
}

export interface AcpAgentTargetOptions {
  descriptor: AgentTargetDescriptor;
  /** Base environment whose allowlisted variables are passed to the subprocess. */
  env?: NodeJS.ProcessEnv;
  version?: string;
  /** Optional diagnostics sink. */
  log?: (line: string) => void;
  /** Optional status sink (tool/answer progress). */
  onStatus?: (line: string) => void;
}

export interface AcpTargetResult {
  receipt: HandoffReceipt;
  artifactRefs: string[];
  evidenceRefs: string[];
  answer: string;
  stopReason: string;
  toolCalls: AcpDelegateToolCall[];
  permissions: AcpPermissionDecision[];
  externalAgent: {
    command: string;
    pid?: number;
    sessionId?: string;
    name?: string;
    version?: string;
    protocolVersion?: number;
  };
}

function buildMinimalEnv(
  base: NodeJS.ProcessEnv,
  allowlist: string[] | undefined,
): NodeJS.ProcessEnv {
  const keys = allowlist && allowlist.length > 0 ? allowlist : DEFAULT_ENV_ALLOWLIST;
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    if (SECRET_ENV_PATTERN.test(key)) continue;
    const value = base[key];
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

function computeCost(
  costModel: AgentTargetCostModel,
  latencyMs: number,
): { costUsd?: number; costUnknown?: boolean } {
  switch (costModel.unit) {
    case "none":
      return { costUsd: 0 };
    case "call":
      return { costUsd: round(costModel.fixedUsd ?? 0, 6) };
    case "time":
      return { costUsd: round((costModel.perSecondUsd ?? 0) * (latencyMs / 1000), 6) };
    case "token":
      // External ACP agents do not report token usage back over the protocol.
      return { costUnknown: true };
    default:
      return { costUnknown: true };
  }
}

function resolveTargetCwd(descriptor: AgentTargetDescriptor, workspaceDir: string): string {
  const raw = descriptor.cwd?.trim();
  if (!raw || raw === "workspace") return path.resolve(workspaceDir);
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceDir, raw);
}

function buildPrompt(
  brief: string,
  briefRef: string | undefined,
  maxChars: number,
): { text: string; truncated: boolean } {
  const clean = redactHandoffSecrets(brief);
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  const suffix = `\n\n[brief truncated: ${clean.length - maxChars} chars omitted${
    briefRef
      ? `; full brief saved at ${briefRef} (may not be readable from the external process)`
      : ""
  }]`;
  const budget = Math.max(200, maxChars - suffix.length);
  return { text: `${clean.slice(0, budget)}${suffix}`, truncated: true };
}

/**
 * ACP external agent target (issue #36). Implements the #35 HandoffExecutor
 * contract on top of the ACP client: initialize/session/new/session/prompt,
 * permission mapping, evidence capture, cancellation/timeout and ACP cost
 * estimation. `end_turn` is only a receiver claim; Runtime verifies results.
 */
export class AcpAgentTarget {
  readonly descriptor: AgentTargetDescriptor;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly version?: string;
  private readonly log?: (line: string) => void;
  private readonly onStatus?: (line: string) => void;

  constructor(options: AcpAgentTargetOptions) {
    this.descriptor = options.descriptor;
    this.baseEnv = options.env ?? process.env;
    this.version = options.version;
    this.log = options.log;
    this.onStatus = options.onStatus;
  }

  /** Capability preflight without spawning any process. */
  preflight(task: TaskSpec): { ok: boolean; reasons: string[] } {
    const reasons = checkAcpTargetCapabilities(this.descriptor.capabilities, task);
    if (!this.descriptor.command || this.descriptor.command.trim().length === 0) {
      reasons.push("ACP target has no command configured");
    }
    return { ok: reasons.length === 0, reasons };
  }

  async execute(request: HandoffExecutionRequest): Promise<AcpTargetResult> {
    const { contract } = request;
    const startedAt = Date.now();
    const workspaceDir = request.workspaceDir ? path.resolve(request.workspaceDir) : process.cwd();
    const task = request.task;
    const handoffId = contract.handoffId;
    const runDir = request.runDir;
    const dir = runDir ? handoffDir({ runDir, handoffId }) : undefined;
    const permissionDecisions: AcpPermissionAudit[] = [];
    const artifacts: Array<{ label: string; ref?: string; summary?: string }> = [];
    const evidence: Array<{
      kind: "test" | "command" | "diff" | "artifact" | "error" | "workspace" | "note";
      label: string;
      ref?: string;
      summary?: string;
      pass?: boolean;
    }> = [];
    const toolCalls = new Map<string, AcpDelegateToolCall>();
    const plans: Array<{ entries: unknown[] }> = [];
    const permissions: AcpPermissionDecision[] = [];
    let answer = "";
    let stopReason = "error";
    let status: HandoffReceiptStatus = "failed";
    let errorMessage: string | undefined;
    let sessionId: string | undefined;
    let protocolVersion: number | undefined;
    let agentName = "external-acp";
    let agentVersion: string | undefined;
    let capabilities: JsonObject | undefined;
    const command = this.descriptor.command ?? "";

    const failReceipt = (
      reason: string,
      options: { nextAction?: HandoffReceipt["nextAction"] } = {},
    ): AcpTargetResult => {
      errorMessage = reason;
      const latencyMs = Date.now() - startedAt;
      const cost = computeCost(this.descriptor.costModel, latencyMs);
      const receipt = createHandoffReceipt({
        schemaVersion: 1,
        handoffId,
        receivedAt: new Date().toISOString(),
        status,
        ...(stopReason !== "error" ? { stopReason } : {}),
        artifacts,
        evidence,
        ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
        ...(cost.costUnknown ? { costUnknown: true } : {}),
        latencyMs,
        ...(options.nextAction ? { nextAction: options.nextAction } : {}),
        ...(permissionDecisions.length > 0 ? { permissionDecisions } : {}),
        error: reason,
      });
      const artifactRefs = artifacts.flatMap((a) => (a.ref ? [a.ref] : []));
      const evidenceRefs = evidence.flatMap((e) => (e.ref ? [e.ref] : []));
      if (dir) {
        try {
          writeJsonFileAtomic(
            path.join(dir, "external-result.json"),
            redactSensitiveValue({
              handoffId,
              outcome: status,
              stopReason,
              error: reason,
              answer,
              toolCalls: [...toolCalls.values()],
              plans,
              permissions: permissionDecisions,
              externalAgent: {
                command,
                ...(sessionId ? { sessionId } : {}),
                ...(protocolVersion ? { protocolVersion } : {}),
              },
              latencyMs,
              costModel: this.descriptor.costModel,
              ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
              ...(cost.costUnknown ? { costUnknown: true } : {}),
            }),
          );
        } catch {
          // Best-effort evidence write.
        }
      }
      return {
        receipt,
        artifactRefs,
        evidenceRefs,
        answer,
        stopReason,
        toolCalls: [...toolCalls.values()],
        permissions,
        externalAgent: {
          command,
          ...(sessionId ? { sessionId } : {}),
          ...(agentName ? { name: agentName } : {}),
          ...(agentVersion ? { version: agentVersion } : {}),
          ...(protocolVersion ? { protocolVersion } : {}),
        },
      };
    };

    // Capability preflight before spawning.
    if (!command || command.trim().length === 0) {
      return failReceipt("ACP target has no command configured", { nextAction: "human" });
    }
    if (task) {
      const preflight = this.preflight(task);
      if (!preflight.ok) {
        return failReceipt(`capability-mismatch: ${preflight.reasons.join("; ")}`, {
          nextAction: "escalate",
        });
      }
    }
    if (contract.permissions.allowIrreversible === false && task?.sideEffect === "irreversible") {
      return failReceipt(
        "permission-denied: irreversible task not allowed by handoff contract permissions",
        { nextAction: "human" },
      );
    }

    const argv = splitAcpCommand(command);
    if (argv.length === 0) {
      return failReceipt("ACP command is empty", { nextAction: "human" });
    }
    const cwd = resolveTargetCwd(this.descriptor, workspaceDir);
    if (!fs.existsSync(cwd)) {
      fs.mkdirSync(cwd, { recursive: true });
    }
    const timeoutMs = request.timeoutMs ?? this.descriptor.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS;
    const env = buildMinimalEnv(this.baseEnv, this.descriptor.envAllowlist);
    const maxPromptChars = this.descriptor.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;
    const briefPath = dir ? path.join(dir, "brief.md") : undefined;
    const briefText =
      request.brief ??
      (briefPath && fs.existsSync(briefPath)
        ? fs.readFileSync(briefPath, "utf8")
        : contract.objective);
    // Defensive: never send private reasoning markers even if a caller supplied a raw string.
    const leaks = findPrivateHandoffLeaks(briefText);
    const safeBrief = leaks.length > 0 ? stripPrivateSections(briefText) : briefText;
    const prompt = buildPrompt(
      safeBrief,
      request.briefRef ?? handoffFilePathsSafe(briefPath),
      maxPromptChars,
    );

    let client: AcpClient | undefined;

    try {
      client = new AcpClient({
        argv,
        cwd,
        env,
        ...(this.version ? { version: this.version } : {}),
        timeoutMs,
        ...(this.log ? { log: this.log } : {}),
        onUpdate: (update) => {
          const kind = asString(update.sessionUpdate);
          if (!kind) return;
          if (kind === "agent_message_chunk") {
            answer += contentText(update.content);
            return;
          }
          if (kind === "tool_call") {
            const toolCallId = asString(update.toolCallId) ?? `tool-${toolCalls.size + 1}`;
            const title = asString(update.title) ?? asString(update.kind) ?? "tool call";
            const record: AcpDelegateToolCall = {
              toolCallId,
              title,
              ...(asString(update.kind) ? { kind: asString(update.kind) } : {}),
              status: asString(update.status) ?? "pending",
              ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
            };
            toolCalls.set(toolCallId, record);
            this.onStatus?.(
              `[acp] tool ${record.kind ?? "other"} ${record.title} (${record.status})`,
            );
            return;
          }
          if (kind === "tool_call_update") {
            const toolCallId = asString(update.toolCallId) ?? `tool-${toolCalls.size + 1}`;
            const existing = toolCalls.get(toolCallId);
            const title =
              asString(update.title) ?? existing?.title ?? asString(update.kind) ?? "tool call";
            const summary = summarizeToolContent(update.content);
            const record: AcpDelegateToolCall = {
              toolCallId,
              title,
              ...(asString(update.kind) || existing?.kind
                ? { kind: asString(update.kind) ?? existing?.kind }
                : {}),
              status: asString(update.status) ?? existing?.status ?? "completed",
              ...(update.rawInput !== undefined
                ? { rawInput: update.rawInput }
                : existing?.rawInput !== undefined
                  ? { rawInput: existing.rawInput }
                  : {}),
              ...(summary.diff ? { diff: summary.diff } : {}),
              ...(summary.text ? { text: summary.text } : {}),
            };
            toolCalls.set(toolCallId, record);
            this.onStatus?.(`[acp] tool ${record.title} -> ${record.status}`);
            return;
          }
          if (kind === "plan") {
            const entries = Array.isArray(update.entries) ? update.entries : [];
            plans.push({ entries });
            this.onStatus?.(`[acp] plan (${entries.length} steps)`);
            return;
          }
          // Unknown update types ignored (forward-compatible).
        },
        permissionHandler: async (permissionRequest) => {
          const result = await evaluateAcpPermission(permissionRequest, {
            contractPermissions: contract.permissions,
            ...(this.descriptor.permissions
              ? { targetPermissions: this.descriptor.permissions }
              : {}),
            workspaceDir: cwd,
            ...(request.onToolApproval ? { approval: request.onToolApproval } : {}),
          });
          permissionDecisions.push({
            ...(permissionRequest.toolCallId ? { toolCallId: permissionRequest.toolCallId } : {}),
            ...(permissionRequest.kind ? { toolKind: permissionRequest.kind } : {}),
            ...(result.toolNames[0] ? { toolName: result.toolNames[0] } : {}),
            allowed: result.allowed,
            reason: result.reason,
          });
          return { allowed: result.allowed, reason: result.reason };
        },
        onPermission: (decision) => {
          permissions.push(decision);
          const last = permissionDecisions[permissionDecisions.length - 1];
          if (last) last.optionId = decision.optionId;
          this.onStatus?.(
            `[acp] permission ${decision.allowed ? "allowed" : "denied"}${
              decision.optionId ? ` (${decision.optionId})` : ""
            }`,
          );
        },
      });

      const info = await client.initialize({ signal: request.signal });
      protocolVersion = info.protocolVersion;
      capabilities = info.agentCapabilities;
      agentName = info.agentInfo?.name ?? "external-acp";
      agentVersion = info.agentInfo?.version;
      const agentCapReasons = checkAcpAgentCapabilities(info);
      if (agentCapReasons.length > 0) {
        status = "failed";
        return failReceipt(`capability-mismatch: ${agentCapReasons.join("; ")}`, {
          nextAction: "escalate",
        });
      }
      sessionId = await client.createSession(cwd, { signal: request.signal });
      const response = await client.prompt(sessionId, prompt.text, {
        signal: request.signal,
        timeoutMs,
      });
      stopReason = response.stopReason;
      if (stopReason === "end_turn") {
        // Receiver claims completion; Runtime still runs the task verifier.
        status = "completed";
      } else if (stopReason === "cancelled") {
        status = "cancelled";
        errorMessage = "ACP prompt was cancelled";
      } else {
        status = "failed";
        errorMessage = `ACP agent stopped with stopReason ${stopReason}`;
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.startsWith("Invalid JSON from ACP agent")) {
        stopReason = "protocol_error";
      } else if (request.signal?.aborted) {
        stopReason = "cancelled";
      } else if (errorMessage.includes("timed out")) {
        stopReason = "timeout";
      } else if (errorMessage.includes("exited")) {
        stopReason = "process_exit";
      } else if (errorMessage.includes("cancelled")) {
        stopReason = "cancelled";
      }
      status = stopReason === "cancelled" ? "cancelled" : "failed";
      if (error instanceof AcpClientError && error.message.includes("cancelled")) {
        status = request.signal?.aborted ? "cancelled" : "failed";
      }
    } finally {
      if (client) await client.close();
    }

    const latencyMs = Date.now() - startedAt;
    const cost = computeCost(this.descriptor.costModel, latencyMs);
    const toolList = [...toolCalls.values()];

    // Persist evidence: full external result + diff/tool summary.
    let resultRef: string | undefined;
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      resultRef = path.join(dir, "external-result.json");
      writeJsonFileAtomic(
        resultRef,
        redactSensitiveValue({
          handoffId,
          outcome: status,
          stopReason,
          ...(errorMessage ? { error: errorMessage } : {}),
          answer,
          truncatedBrief: prompt.truncated,
          toolCalls: toolList,
          plans,
          permissions: permissionDecisions,
          externalAgent: {
            command,
            ...(sessionId ? { sessionId } : {}),
            ...(agentName ? { name: agentName } : {}),
            ...(agentVersion ? { version: agentVersion } : {}),
            ...(protocolVersion ? { protocolVersion } : {}),
            ...(capabilities ? { agentCapabilities: capabilities } : {}),
          },
          cwd,
          latencyMs,
          costModel: this.descriptor.costModel,
          ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
          ...(cost.costUnknown ? { costUnknown: true } : {}),
        }),
      );
      artifacts.push({
        label: "external-result",
        ref: resultRef,
        summary: `ACP stopReason=${stopReason} tools=${toolList.length}`,
      });
    }
    if (answer.trim().length > 0) {
      artifacts.push({
        label: "answer",
        summary: truncate(answer.trim(), 400),
      });
    }
    for (const tool of toolList) {
      const pass = tool.status !== "failed";
      evidence.push({
        kind: tool.diff ? "diff" : "command",
        label: tool.title,
        ...(resultRef ? { ref: resultRef } : {}),
        summary: truncate(
          [tool.kind ?? "", tool.status, tool.text ?? "", tool.diff?.path ?? ""]
            .filter(Boolean)
            .join(" "),
          240,
        ),
        pass,
      });
    }
    if (permissionDecisions.some((decision) => !decision.allowed)) {
      evidence.push({
        kind: "note",
        label: "permission-denied",
        summary: permissionDecisions
          .filter((decision) => !decision.allowed)
          .map((decision) => `${decision.toolName ?? "tool"}: ${decision.reason ?? "denied"}`)
          .join("; "),
        pass: false,
      });
    }
    if (status === "failed" && errorMessage) {
      evidence.push({ kind: "error", label: "acp-error", summary: errorMessage, pass: false });
    }

    const nextAction: HandoffReceipt["nextAction"] =
      status === "completed"
        ? undefined
        : status === "cancelled"
          ? "retry"
          : permissionDecisions.some((decision) => !decision.allowed)
            ? "human"
            : "escalate";

    const costFields = {
      ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
      ...(cost.costUnknown ? { costUnknown: true } : {}),
    };
    const receipt = createHandoffReceipt({
      schemaVersion: 1,
      handoffId,
      receivedAt: new Date().toISOString(),
      status,
      ...(stopReason !== "error" ? { stopReason } : {}),
      artifacts,
      evidence,
      ...(answer.trim().length > 0 ? { claimedResult: truncate(answer.trim(), 1000) } : {}),
      ...costFields,
      latencyMs,
      ...(nextAction ? { nextAction } : {}),
      ...(permissionDecisions.length > 0 ? { permissionDecisions } : {}),
      ...(errorMessage && status !== "completed" ? { error: errorMessage } : {}),
    });
    // Defensive redaction of any secrets echoed by the external agent.
    const safeClaim = receipt.claimedResult
      ? redactHandoffSecrets(receipt.claimedResult)
      : undefined;
    const finalReceipt =
      safeClaim !== receipt.claimedResult ? { ...receipt, claimedResult: safeClaim } : receipt;
    const artifactRefs = artifacts.flatMap((a) => (a.ref ? [a.ref] : []));
    const evidenceRefs = evidence.flatMap((e) => (e.ref ? [e.ref] : []));
    return {
      receipt: finalReceipt,
      artifactRefs,
      evidenceRefs,
      answer,
      stopReason,
      toolCalls: toolList,
      permissions,
      externalAgent: {
        command,
        ...(client?.pid ? { pid: client.pid } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(agentName ? { name: agentName } : {}),
        ...(agentVersion ? { version: agentVersion } : {}),
        ...(protocolVersion ? { protocolVersion } : {}),
      },
    };
  }
}

function handoffFilePathsSafe(briefPath: string | undefined): string | undefined {
  return briefPath;
}

function stripPrivateSections(text: string): string {
  return text
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "")
    .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
    .replace(/<analysis>[\s\S]*?<\/analysis>/gi, "");
}

/**
 * Convenience wrapper: build an AcpAgentTarget from a descriptor and return a
 * HandoffExecutor function (used by Pipeline target registry wiring).
 */
export function createAcpTargetExecutor(options: AcpAgentTargetOptions): {
  target: AcpAgentTarget;
  executor: (request: HandoffExecutionRequest) => Promise<HandoffReceipt>;
} {
  const target = new AcpAgentTarget(options);
  return {
    target,
    executor: async (request) => (await target.execute(request)).receipt,
  };
}

/** Exported constants for tests/docs. */
export const ACP_TARGET_DEFAULT_MAX_PROMPT_CHARS = DEFAULT_MAX_PROMPT_CHARS;
export const ACP_TARGET_DEFAULT_ENV_ALLOWLIST: readonly string[] = DEFAULT_ENV_ALLOWLIST;
export const ACP_TARGET_DEFAULT_TIMEOUT_MS = DEFAULT_ACP_TIMEOUT_MS;
