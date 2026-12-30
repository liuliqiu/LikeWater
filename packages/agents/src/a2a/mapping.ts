import crypto from "node:crypto";
import {
  type HandoffContract,
  type HandoffEvidence,
  type HandoffReceipt,
  type HandoffReceiptStatus,
  redactHandoffSecrets,
  truncate,
} from "@likewater/core";
import {
  A2A_INTERRUPTED_STATES,
  A2A_TERMINAL_STATES,
  asString,
  extractHandoffExtensionData,
  extractMessageText,
  HANDOFF_EXTENSION_URI,
  isRecord,
  normalizeA2APart,
  normalizeTaskState,
  TASK_STATES,
} from "./types.js";

export interface A2AMessagePart {
  text?: string;
  data?: unknown;
  url?: string;
  mediaType?: string;
  filename?: string;
}

export interface A2AMessage {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: "ROLE_USER" | "ROLE_AGENT";
  parts: A2AMessagePart[];
  extensions?: string[];
  referenceTaskIds?: string[];
  metadata?: Record<string, unknown>;
}

export interface A2ATaskStatus {
  state: string;
  message?: A2AMessage;
  timestamp?: string;
}

export interface A2AArtifact {
  artifactId?: string;
  name?: string;
  description?: string;
  parts: unknown[];
  metadata?: Record<string, unknown>;
}

export interface A2ATask {
  id: string;
  contextId: string;
  status: A2ATaskStatus;
  artifacts?: A2AArtifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

export interface A2AResponseEnvelope {
  task?: A2ATask;
  message?: A2AMessage;
  raw: Record<string, unknown>;
}

const DEFAULT_MAX_BRIEF_CHARS = 8_000;
const DEFAULT_MAX_DATA_PART_BYTES = 64 * 1024;

function isAbsoluteLikePath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("~/") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^(?:\/home|\/Users|\/root|\/etc|\/var|\/tmp)\//.test(value)
  );
}

function redactPathsInString(value: string, workspaceDir?: string): string {
  let out = redactHandoffSecrets(value);
  // Home-like and system absolute paths are never sent verbatim.
  out = out.replace(/(?:~|\/(?:home|Users|root))\/[^\s"'`]+/g, (match) => {
    const workspace = workspaceDir?.replace(/\/+$/, "");
    if (workspace && match.startsWith(workspace)) {
      const rel = match.slice(workspace.length).replace(/^\/+/, "");
      return rel.length > 0 ? rel : ".";
    }
    return "[REDACTED_PATH]";
  });
  out = out.replace(/\/(?:etc|var|private|opt)\/[^\s"'`]+/g, (match) => {
    const workspace = workspaceDir?.replace(/\/+$/, "");
    if (workspace && match.startsWith(workspace)) {
      const rel = match.slice(workspace.length).replace(/^\/+/, "");
      return rel.length > 0 ? rel : ".";
    }
    return "[REDACTED_PATH]";
  });
  if (workspaceDir) {
    const workspace = workspaceDir.replace(/\/+$/, "");
    if (workspace.length > 0) out = out.split(workspace).join(".");
  }
  return out;
}

function sanitizeDeep<T>(value: T, workspaceDir?: string): T {
  if (typeof value === "string") return redactPathsInString(value, workspaceDir) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeep(item, workspaceDir)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeDeep(child, workspaceDir);
    }
    return out as T;
  }
  return value;
}

/**
 * Sanitize a HandoffContract before sending it over A2A: secrets and private
 * reasoning markers are scrubbed, local absolute paths are removed, and large
 * evidence/artifact summaries are truncated (references only, no inlining).
 */
export function sanitizeContractForRemote(
  contract: HandoffContract,
  options: { workspaceDir?: string } = {},
): Record<string, unknown> {
  const copy = sanitizeDeep(
    JSON.parse(JSON.stringify(contract)) as HandoffContract,
    options.workspaceDir,
  );
  const state = copy.state;
  const sanitizedState = {
    ...state,
    workspace: {
      ...state.workspace,
      ...(state.workspace.dir ? { dir: "." } : {}),
    },
    artifacts: state.artifacts.map((artifact) => ({
      label: truncate(redactPathsInString(artifact.label, options.workspaceDir), 200),
      ...(artifact.ref ? { ref: truncate(artifact.ref, 300) } : {}),
      ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
      ...(artifact.summary
        ? { summary: truncate(redactPathsInString(artifact.summary, options.workspaceDir), 400) }
        : {}),
    })),
    evidence: state.evidence.map((ev) => ({
      kind: ev.kind,
      label: truncate(redactPathsInString(ev.label, options.workspaceDir), 200),
      ...(ev.ref ? { ref: truncate(ev.ref, 300) } : {}),
      ...(ev.summary
        ? { summary: truncate(redactPathsInString(ev.summary, options.workspaceDir), 800) }
        : {}),
      ...(ev.pass !== undefined ? { pass: ev.pass } : {}),
      ...(ev.truncated !== undefined ? { truncated: ev.truncated } : {}),
    })),
  };
  // Drop undefined keys so JSON stays compact.
  return JSON.parse(
    JSON.stringify({
      ...copy,
      objective: redactPathsInString(copy.objective, options.workspaceDir),
      originalConstraints: copy.originalConstraints.map((c) =>
        redactPathsInString(c, options.workspaceDir),
      ),
      acceptanceCriteria: copy.acceptanceCriteria.map((c) =>
        redactPathsInString(c, options.workspaceDir),
      ),
      stopConditions: copy.stopConditions.map((c) => redactPathsInString(c, options.workspaceDir)),
      escalateConditions: copy.escalateConditions.map((c) =>
        redactPathsInString(c, options.workspaceDir),
      ),
      state: sanitizedState,
    }),
  ) as Record<string, unknown>;
}

export interface BuildHandoffMessageOptions {
  contract: HandoffContract;
  /** Directional brief rendered by #34 (markdown). Truncated, never raw history. */
  brief?: string;
  /** Reference path for the persisted brief (relative path recommended). */
  briefRef?: string;
  workspaceDir?: string;
  maxBriefChars?: number;
  maxDataPartBytes?: number;
  messageId?: string;
  contextId?: string;
}

export interface BuiltHandoffMessage {
  message: A2AMessage;
  /** True when the brief or data payload was truncated. */
  truncated: boolean;
  briefChars: number;
  dataPartBytes: number;
}

/**
 * Map a HandoffContract + brief to an A2A v1.0 Message:
 * - text part: directional brief summary (bounded size);
 * - data part: versioned extension payload (`urn:likewater:handoff:v1`) with
 *   the sanitized contract + refs (large workspace/evidence content stays as
 *   references; full conversation history/private reasoning/secrets are never
 *   sent).
 */
export function buildHandoffMessage(options: BuildHandoffMessageOptions): BuiltHandoffMessage {
  const { contract } = options;
  const maxBrief = options.maxBriefChars ?? DEFAULT_MAX_BRIEF_CHARS;
  const maxDataBytes = options.maxDataPartBytes ?? DEFAULT_MAX_DATA_PART_BYTES;
  const rawBrief = options.brief ?? contract.objective;
  const cleanBrief = redactPathsInString(rawBrief, options.workspaceDir);
  const briefTruncated = cleanBrief.length > maxBrief;
  const briefText = briefTruncated
    ? `${truncate(cleanBrief, maxBrief - 120)}\n\n[handoff brief truncated${
        options.briefRef ? `; full brief saved at ${options.briefRef}` : ""
      }]`
    : cleanBrief;

  const sanitizedContract = sanitizeContractForRemote(contract, {
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
  });
  const payload: Record<string, unknown> = {
    uri: HANDOFF_EXTENSION_URI,
    schemaVersion: 1,
    handoffId: contract.handoffId,
    taskId: contract.taskId,
    ...(contract.parentHandoffId ? { parentHandoffId: contract.parentHandoffId } : {}),
    ...(options.briefRef ? { briefRef: options.briefRef } : {}),
    direction: contract.direction,
    briefProfile: contract.briefProfile,
    contract: sanitizedContract,
  };
  let serialized = JSON.stringify(payload);
  let dataTruncated = false;
  if (Buffer.byteLength(serialized, "utf8") > maxDataBytes) {
    dataTruncated = true;
    // Keep contract identity/objective/acceptance; drop verbose evidence lists.
    const reduced = {
      ...payload,
      contract: {
        ...sanitizedContract,
        state: {
          workspace: {},
          artifacts: [],
          evidence: [],
          attemptedRoutes: contract.state.attemptedRoutes.slice(0, 3),
          openIssues: contract.state.openIssues.slice(0, 10),
        },
      },
      truncated: true,
    };
    serialized = JSON.stringify(reduced);
    payload.contract = reduced.contract;
    (payload as Record<string, unknown>).truncated = true;
  }
  const dataPartBytes = Buffer.byteLength(serialized, "utf8");
  const messageId = options.messageId ?? `lw-handoff-${contract.handoffId}`;
  const contextId = options.contextId ?? contract.contextId ?? `lw-task-${contract.taskId}`;
  return {
    message: {
      messageId,
      contextId,
      role: "ROLE_USER",
      parts: [
        { text: briefText, mediaType: "text/markdown" },
        { data: payload, mediaType: "application/json" },
      ],
      extensions: [HANDOFF_EXTENSION_URI],
      metadata: {
        handoffId: contract.handoffId,
        taskId: contract.taskId,
        from: contract.from.targetId,
        to: contract.to.targetId,
      },
    },
    truncated: briefTruncated || dataTruncated,
    briefChars: briefText.length,
    dataPartBytes,
  };
}

// ---------------------------------------------------------------------------
// Wire parsing (tolerant of wrapper shapes)
// ---------------------------------------------------------------------------

export function parseMessage(raw: unknown): A2AMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const messageId = asString(raw.messageId) ?? asString(raw.id);
  if (!messageId) return undefined;
  const roleRaw = asString(raw.role);
  const role: A2AMessage["role"] =
    roleRaw === "ROLE_AGENT" || roleRaw === "agent" || roleRaw === "assistant"
      ? "ROLE_AGENT"
      : "ROLE_USER";
  const parts = Array.isArray(raw.parts) ? (raw.parts as unknown[]).map(normalizeA2APart) : [];
  return {
    messageId,
    ...(asString(raw.contextId) ? { contextId: asString(raw.contextId) } : {}),
    ...(asString(raw.taskId) ? { taskId: asString(raw.taskId) } : {}),
    role,
    parts: parts as A2AMessagePart[],
    ...(Array.isArray(raw.extensions)
      ? { extensions: raw.extensions.filter((e): e is string => typeof e === "string") }
      : {}),
    ...(Array.isArray(raw.referenceTaskIds)
      ? {
          referenceTaskIds: raw.referenceTaskIds.filter((r): r is string => typeof r === "string"),
        }
      : {}),
    ...(isRecord(raw.metadata) ? { metadata: raw.metadata } : {}),
  };
}

export function parseTaskStatus(raw: unknown): A2ATaskStatus | undefined {
  if (!isRecord(raw)) return undefined;
  const state = normalizeTaskState(raw.state);
  if (!state) return undefined;
  return {
    state,
    ...(raw.message
      ? (() => {
          const m = parseMessage(raw.message);
          return m ? { message: m } : {};
        })()
      : {}),
    ...(asString(raw.timestamp) ? { timestamp: asString(raw.timestamp) } : {}),
  };
}

export function parseTask(raw: unknown): A2ATask | undefined {
  if (!isRecord(raw)) return undefined;
  const id = asString(raw.id) ?? asString(raw.taskId);
  const status = parseTaskStatus(raw.status);
  if (!id || !status) return undefined;
  const artifacts: A2AArtifact[] = [];
  if (Array.isArray(raw.artifacts)) {
    for (const artifact of raw.artifacts) {
      if (!isRecord(artifact)) continue;
      artifacts.push({
        ...(asString(artifact.artifactId) ? { artifactId: asString(artifact.artifactId) } : {}),
        ...(asString(artifact.name) ? { name: asString(artifact.name) } : {}),
        ...(asString(artifact.description) ? { description: asString(artifact.description) } : {}),
        parts: Array.isArray(artifact.parts) ? artifact.parts : [],
        ...(isRecord(artifact.metadata) ? { metadata: artifact.metadata } : {}),
      });
    }
  }
  return {
    id,
    contextId: asString(raw.contextId) ?? "",
    status,
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(Array.isArray(raw.history)
      ? {
          history: raw.history
            .map((m) => parseMessage(m))
            .filter((m): m is A2AMessage => m !== undefined),
        }
      : {}),
    ...(isRecord(raw.metadata) ? { metadata: raw.metadata } : {}),
  };
}

/** Parse a SendMessage / SendStreamingMessage / GetTask response payload. */
export function parseA2AResponse(raw: unknown): A2AResponseEnvelope | undefined {
  if (!isRecord(raw)) return undefined;
  const task = raw.task ? parseTask(raw.task) : undefined;
  const message = raw.message ? parseMessage(raw.message) : undefined;
  if (task || message) {
    return {
      ...(task ? { task } : {}),
      ...(message ? { message } : {}),
      raw,
    };
  }
  // Tolerate a bare Task or Message payload.
  const directTask = parseTask(raw);
  if (directTask) return { task: directTask, raw };
  const directMessage = parseMessage(raw);
  if (directMessage) return { message: directMessage, raw };
  return undefined;
}

// ---------------------------------------------------------------------------
// Receipt mapping
// ---------------------------------------------------------------------------

export type A2AReceiptStatus = HandoffReceiptStatus;

export function mapTaskStateToReceiptStatus(state: string | undefined): {
  status: A2AReceiptStatus;
  nextAction?: HandoffReceipt["nextAction"];
  message?: string;
} {
  switch (state) {
    case TASK_STATES.completed:
      return { status: "completed" };
    case TASK_STATES.failed:
      return { status: "failed", nextAction: "escalate", message: "remote task failed" };
    case TASK_STATES.rejected:
      return {
        status: "failed",
        nextAction: "escalate",
        message: "remote agent rejected the task",
      };
    case TASK_STATES.canceled:
      return { status: "cancelled", nextAction: "retry", message: "remote task was cancelled" };
    case TASK_STATES.inputRequired:
      return {
        status: "needs-input",
        nextAction: "human",
        message: "remote agent requires additional input (not auto-answered)",
      };
    case TASK_STATES.authRequired:
      return {
        status: "needs-auth",
        nextAction: "human",
        message: "remote agent requires authentication (not bypassed)",
      };
    case TASK_STATES.submitted:
    case TASK_STATES.working:
      return { status: "failed", message: `task still non-terminal (${state})` };
    default:
      return {
        status: "failed",
        nextAction: "escalate",
        message: `unknown task state ${state ?? "(none)"}`,
      };
  }
}

export function isTerminalTaskState(state: string): boolean {
  return A2A_TERMINAL_STATES.has(state);
}

export function isInterruptedTaskState(state: string): boolean {
  return A2A_INTERRUPTED_STATES.has(state);
}

export interface MapA2AResultInput {
  task?: A2ATask;
  message?: A2AMessage;
  /** Raw final status if only statusUpdate events were received. */
  stateOverride?: string;
  statusMessage?: A2AMessage;
  /** Extension payload echoed back by the remote agent, when present. */
  contractEcho?: { found: boolean; payload?: Record<string, unknown> };
  /** Fallback error message from client layer. */
  error?: string;
  /** Extra artifacts already landed locally (labels/refs). */
  landedArtifacts?: Array<{
    label: string;
    path?: string;
    sha256?: string;
    bytes?: number;
    mediaType?: string;
    skippedReason?: string;
  }>;
  /** Persisted external result file ref (evidence). */
  resultRef?: string;
  taskId?: string;
}

export interface MappedA2AResult {
  status: A2AReceiptStatus;
  stopReason: string;
  state?: string;
  nextAction?: HandoffReceipt["nextAction"];
  artifacts: Array<{ label: string; ref?: string; summary?: string }>;
  evidence: HandoffEvidence[];
  claimedResult?: string;
  error?: string;
  contractEcho: boolean;
  /** True when the extension carried a remote self-reported receipt. */
  remoteReceipt?: Record<string, unknown>;
  finalMessageText: string;
}

function collectArtifacts(
  task: A2ATask | undefined,
  landed:
    | Array<{
        label: string;
        path?: string;
        sha256?: string;
        bytes?: number;
        mediaType?: string;
        skippedReason?: string;
      }>
    | undefined,
): Array<{ label: string; ref?: string; summary?: string }> {
  const out: Array<{ label: string; ref?: string; summary?: string }> = [];
  for (const landedArtifact of landed ?? []) {
    out.push({
      label: landedArtifact.label,
      ...(landedArtifact.path ? { ref: landedArtifact.path } : {}),
      summary: [
        landedArtifact.mediaType,
        landedArtifact.bytes !== undefined ? `${landedArtifact.bytes}B` : undefined,
        landedArtifact.sha256 ? `sha256=${landedArtifact.sha256}` : undefined,
        landedArtifact.skippedReason ? `skipped: ${landedArtifact.skippedReason}` : undefined,
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  const covered = new Set((landed ?? []).map((a) => a.label));
  for (const artifact of task?.artifacts ?? []) {
    const label = artifact.name ?? artifact.artifactId ?? "artifact";
    if (covered.has(label)) continue;
    const summary = artifact.description
      ? truncate(redactHandoffSecrets(artifact.description), 200)
      : `remote artifact (${artifact.parts.length} part(s))`;
    out.push({ label, summary });
  }
  return out;
}

/**
 * Map a final A2A Task/Message (+ echoed extension payload) into receipt
 * fields. A remote `TASK_STATE_COMPLETED` only maps to `completed` (receiver
 * claim); local verification still decides success downstream.
 */
export function mapA2AResult(input: MapA2AResultInput): MappedA2AResult {
  const state = input.task?.status.state ?? input.stateOverride;
  const finalMessage = input.task?.status.message ?? input.statusMessage ?? input.message;
  const finalMessageText = extractMessageText(finalMessage);
  const taskId = input.task?.id ?? input.taskId;

  let echo = input.contractEcho;
  if (!echo) {
    const fromMessage = extractHandoffExtensionData(finalMessage);
    if (fromMessage.found)
      echo = { found: true, ...(fromMessage.payload ? { payload: fromMessage.payload } : {}) };
  }
  const remoteReceiptCandidate =
    echo?.payload && isRecord(echo.payload.receipt)
      ? (echo.payload.receipt as Record<string, unknown>)
      : undefined;

  let status: A2AReceiptStatus;
  let nextAction: HandoffReceipt["nextAction"] | undefined;
  let errorMessage: string | undefined;
  let stopReason: string;

  if (state) {
    const mapped = mapTaskStateToReceiptStatus(state);
    status = mapped.status;
    nextAction = mapped.nextAction;
    stopReason = state;
    if (mapped.status !== "completed") {
      errorMessage = mapped.message;
    }
  } else if (input.message) {
    // Direct Message response without a Task: treat as a receiver claim.
    status = "completed";
    stopReason = "message";
  } else {
    status = "failed";
    nextAction = "escalate";
    stopReason = "error";
    errorMessage = "A2A response contained neither Task nor Message";
  }
  if (input.error) errorMessage = input.error;

  const artifacts = collectArtifacts(input.task, input.landedArtifacts);
  const evidence: HandoffEvidence[] = [];
  if (input.resultRef) {
    evidence.push({
      kind: "artifact",
      label: "a2a-result",
      ref: input.resultRef,
      summary: truncate(
        [
          `taskId=${taskId ?? "(none)"}`,
          `state=${state ?? "(none)"}`,
          `echo=${echo?.payload?.uri ?? "none"}`,
        ].join(" "),
        240,
      ),
      ...(status === "completed" ? {} : { pass: false }),
    });
  }
  if (finalMessageText.trim().length > 0) {
    evidence.push({
      kind: "note",
      label: "remote-message",
      ...(input.resultRef ? { ref: input.resultRef } : {}),
      summary: truncate(redactHandoffSecrets(finalMessageText.trim()), 400),
    });
  }
  if (state === TASK_STATES.inputRequired) {
    evidence.push({
      kind: "note",
      label: "needs-input",
      summary: truncate(
        redactHandoffSecrets(
          finalMessageText.trim() || "remote agent is waiting for additional input",
        ),
        500,
      ),
      pass: false,
    });
  }
  if (state === TASK_STATES.authRequired) {
    evidence.push({
      kind: "note",
      label: "needs-auth",
      summary: truncate(
        redactHandoffSecrets(finalMessageText.trim() || "remote agent requires authentication"),
        500,
      ),
      pass: false,
    });
  }
  if (errorMessage && status !== "completed") {
    evidence.push({
      kind: "error",
      label: "a2a-error",
      summary: truncate(errorMessage, 400),
      pass: false,
    });
  }
  if (remoteReceiptCandidate) {
    evidence.push({
      kind: "note",
      label: "remote-receipt",
      summary: truncate(
        JSON.stringify({
          status: remoteReceiptCandidate.status,
          claimedResult: remoteReceiptCandidate.claimedResult,
        }),
        400,
      ),
    });
  }

  return {
    status,
    stopReason,
    ...(state ? { state } : {}),
    ...(nextAction ? { nextAction } : {}),
    artifacts,
    evidence,
    ...(finalMessageText.trim().length > 0
      ? { claimedResult: truncate(redactHandoffSecrets(finalMessageText.trim()), 1000) }
      : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
    contractEcho: echo?.found === true,
    ...(remoteReceiptCandidate ? { remoteReceipt: remoteReceiptCandidate } : {}),
    finalMessageText,
  };
}

/** Deterministic message id helper (reused across retries for idempotency). */
export function handoffMessageId(handoffId: string): string {
  return `lw-handoff-${handoffId}`;
}

/** Fresh random id (used by tests/helpers that need non-deterministic ids). */
export function randomA2AId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}
