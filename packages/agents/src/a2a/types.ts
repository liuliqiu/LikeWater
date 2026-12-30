/**
 * A2A v1.0 protocol constants and wire-shape helpers (issue #37).
 *
 * Only the JSON-RPC protocol binding is implemented. Enums use the v1.0
 * shapes (`TASK_STATE_*`, `ROLE_*`, unified `Part`), not the v0.3 shapes.
 */

export const A2A_PROTOCOL_VERSION = "1.0";
export const A2A_VERSION_HEADER = "A2A-Version";
export const A2A_JSONRPC_BINDING = "JSONRPC";

/** Versioned extension URI carrying LikeWater handoff semantics on A2A. */
export const HANDOFF_EXTENSION_URI = "urn:likewater:handoff:v1";

/** JSON-RPC method names used by the A2A v1.0 JSON-RPC binding. */
export const A2A_METHODS = {
  sendMessage: "SendMessage",
  sendStreamingMessage: "SendStreamingMessage",
  getTask: "GetTask",
  cancelTask: "CancelTask",
  subscribeToTask: "SubscribeToTask",
} as const;

export const TASK_STATES = {
  unspecified: "TASK_STATE_UNSPECIFIED",
  submitted: "TASK_STATE_SUBMITTED",
  working: "TASK_STATE_WORKING",
  inputRequired: "TASK_STATE_INPUT_REQUIRED",
  authRequired: "TASK_STATE_AUTH_REQUIRED",
  completed: "TASK_STATE_COMPLETED",
  failed: "TASK_STATE_FAILED",
  canceled: "TASK_STATE_CANCELED",
  rejected: "TASK_STATE_REJECTED",
} as const;

export type A2ATaskState = (typeof TASK_STATES)[keyof typeof TASK_STATES];

export const A2A_TERMINAL_STATES: ReadonlySet<string> = new Set([
  TASK_STATES.completed,
  TASK_STATES.failed,
  TASK_STATES.canceled,
  TASK_STATES.rejected,
]);

/**
 * Interrupted states that must be surfaced to the parent flow / human instead
 * of guessing a follow-up message (needs-input / needs-auth).
 */
export const A2A_INTERRUPTED_STATES: ReadonlySet<string> = new Set([
  TASK_STATES.inputRequired,
  TASK_STATES.authRequired,
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Normalize the state enum (accepts v1.0 `TASK_STATE_*` only; legacy values rejected). */
export function normalizeTaskState(state: unknown): string | undefined {
  const raw = asString(state);
  if (!raw) return undefined;
  const upper = raw.toUpperCase();
  if (upper.startsWith("TASK_STATE_")) return upper;
  // Tolerate lower camel payloads some JSON serializers emit, but never v0.3
  // hyphenated values like "input-required" / "completed" without prefix.
  const camel = raw
    .replace(/[A-Z]/g, (c) => `_${c}`)
    .toUpperCase()
    .replace(/^_/, "");
  if (camel.startsWith("TASK_STATE_")) return camel;
  return raw;
}

export interface A2APartNormalized {
  text?: string;
  data?: unknown;
  url?: string;
  rawBase64?: string;
  mediaType?: string;
  filename?: string;
}

/**
 * Normalize an A2A Part. v1.0 uses a unified Part (`text` | `raw` | `url` |
 * `data` + `mediaType`/`filename`). We also defensively accept typed v0.3-like
 * parts when a peer sends them, without ever emitting them ourselves.
 */
export function normalizeA2APart(part: unknown): A2APartNormalized {
  if (!isRecord(part)) return {};
  const mediaType = asString(part.mediaType) ?? asString(part.mimeType);
  const filename = asString(part.filename) ?? asString(part.name);
  const text = asString(part.text);
  if (text !== undefined)
    return { text, ...(filename ? { filename } : {}), ...(mediaType ? { mediaType } : {}) };
  if ("data" in part && part.data !== undefined) {
    return {
      data: part.data,
      ...(mediaType ? { mediaType } : {}),
      ...(filename ? { filename } : {}),
    };
  }
  const url = asString(part.url) ?? asString(part.uri);
  if (url !== undefined) {
    return {
      url,
      ...(mediaType ? { mediaType } : {}),
      ...(filename ? { filename } : {}),
    };
  }
  const raw = asString(part.raw) ?? asString(part.bytes);
  if (raw !== undefined) return { rawBase64: raw, ...(filename ? { filename } : {}) };
  if (part.type === "text" && typeof part.text === "string") return { text: part.text };
  if (part.type === "data" && "data" in part) return { data: part.data };
  if (part.type === "file" && isRecord(part.file)) {
    const fileUrl = asString(part.file.uri) ?? asString(part.file.url);
    const fileRaw = asString(part.file.bytes);
    const fileMime = asString(part.file.mimeType) ?? mediaType;
    const fileName = asString(part.file.name) ?? filename;
    return {
      ...(fileUrl ? { url: fileUrl } : {}),
      ...(fileRaw ? { rawBase64: fileRaw } : {}),
      ...(fileMime ? { mediaType: fileMime } : {}),
      ...(fileName ? { filename: fileName } : {}),
    };
  }
  return {};
}

export function extractMessageText(message: unknown): string {
  if (!isRecord(message)) return "";
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts
    .map((part) => normalizeA2APart(part).text ?? "")
    .filter((text) => text.length > 0)
    .join("\n");
}

/** Extract the LikeWater handoff extension payload from a message if present. */
export function extractHandoffExtensionData(message: unknown): {
  payload?: Record<string, unknown>;
  found: boolean;
} {
  if (!isRecord(message)) return { found: false };
  const parts = Array.isArray(message.parts) ? message.parts : [];
  for (const part of parts) {
    const data = normalizeA2APart(part).data;
    if (!isRecord(data)) continue;
    if (data.uri === HANDOFF_EXTENSION_URI || isRecord(data.handoff) || isRecord(data.receipt)) {
      return { payload: data, found: true };
    }
  }
  return { found: false };
}
