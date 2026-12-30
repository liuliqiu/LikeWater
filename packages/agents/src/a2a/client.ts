import { type A2AMessage, type A2ATask, parseA2AResponse, parseMessage } from "./mapping.js";
import {
  A2A_METHODS,
  A2A_PROTOCOL_VERSION,
  A2A_VERSION_HEADER,
  asString,
  isRecord,
  normalizeTaskState,
} from "./types.js";

type JsonRpcId = string | number;

export type A2AErrorKind =
  "http" | "auth" | "protocol" | "rpc" | "timeout" | "cancelled" | "network" | "unsupported";

export class A2AClientError extends Error {
  readonly kind: A2AErrorKind;
  /** Google RPC status details / A2A reason strings (e.g. TASK_NOT_FOUND). */
  readonly reason?: string;
  readonly code?: number;
  readonly httpStatus?: number;
  /** True when the error is safe to retry with the same idempotency key. */
  readonly retryable: boolean;
  constructor(
    kind: A2AErrorKind,
    message: string,
    options: { reason?: string; code?: number; httpStatus?: number; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "A2AClientError";
    this.kind = kind;
    if (options.reason !== undefined) this.reason = options.reason;
    if (options.code !== undefined) this.code = options.code;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    this.retryable = options.retryable ?? false;
  }
}

export interface A2AClientOptions {
  endpoint: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Max retries for idempotent/retryable call failures (default 1). */
  maxRetries?: number;
  /** SSE streaming timeout (defaults to timeoutMs). */
  streamTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Redaction hook applied to any error/log text. */
  redact?: (text: string) => string;
  /** Diagnostics sink (never receives credentials). */
  log?: (line: string) => void;
}

export interface SendMessageParamsInput {
  message: A2AMessage;
  configuration?: {
    acceptedOutputModes?: string[];
    historyLength?: number;
    returnImmediately?: boolean;
  };
  metadata?: Record<string, unknown>;
}

export interface A2ACallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface JsonRpcErrorShape {
  code?: number;
  message?: string;
  data?: unknown;
}

function extractErrorReason(error: JsonRpcErrorShape): string | undefined {
  const data = isRecord(error.data) ? error.data : undefined;
  if (!data) return undefined;
  const direct = asString(data.reason) ?? asString(data.status);
  if (direct) return direct;
  const details = Array.isArray(data.details) ? data.details : [];
  for (const detail of details) {
    if (!isRecord(detail)) continue;
    const reason = asString(detail.reason);
    if (reason) return reason;
    const metadata = isRecord(detail.metadata) ? detail.metadata : undefined;
    const metaReason = metadata ? asString(metadata.reason) : undefined;
    if (metaReason) return metaReason;
  }
  return undefined;
}

const A2A_REASON_MESSAGES: Record<string, string> = {
  TASK_NOT_FOUND: "task not found on remote agent",
  TASK_NOT_CANCELABLE: "task cannot be cancelled in its current state",
  UNSUPPORTED_OPERATION: "remote agent does not support this operation",
  CONTENT_TYPE_NOT_SUPPORTED: "content type not supported by remote agent",
  INVALID_AGENT_RESPONSE: "remote agent returned an invalid response",
  PUSH_NOTIFICATION_NOT_SUPPORTED:
    "push notifications not supported (not implemented by LikeWater)",
  EXTENSION_SUPPORT_REQUIRED: "remote agent requires an extension LikeWater does not support",
};

export function describeA2AReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  return A2A_REASON_MESSAGES[reason] ?? reason;
}

interface RpcFailure {
  reason?: string;
  message?: string;
  code?: number;
}

function classifyRpcError(
  method: string,
  error: JsonRpcErrorShape,
  redact: (text: string) => string,
): A2AClientError {
  const code = typeof error.code === "number" ? error.code : undefined;
  const reason = extractErrorReason(error);
  const described = describeA2AReason(reason);
  const rawMessage = typeof error.message === "string" ? error.message : "unknown JSON-RPC error";
  const message = redact(rawMessage);
  const retryable =
    reason === "UNAVAILABLE" ||
    reason === "DEADLINE_EXCEEDED" ||
    /unavailable|temporarily|try again/i.test(rawMessage);
  const unsupported =
    reason === "UNSUPPORTED_OPERATION" ||
    code === -32601 ||
    /method not found|unsupported/i.test(rawMessage);
  const suffix = reason ? ` (reason=${reason})` : code !== undefined ? ` (code=${code})` : "";
  return new A2AClientError(
    unsupported ? "unsupported" : "rpc",
    `${method} failed: ${described ?? message}${suffix}`,
    {
      ...(reason !== undefined ? { reason } : {}),
      ...(code !== undefined ? { code } : {}),
      retryable,
    },
  );
}

export interface A2AStreamEvent {
  kind: "statusUpdate" | "artifactUpdate" | "task" | "message" | "unknown";
  task?: A2ATask;
  message?: A2AMessage;
  status?: { state: string; message?: A2AMessage; timestamp?: string };
  artifact?: Record<string, unknown>;
  raw: unknown;
}

export interface A2AStreamResult {
  task?: A2ATask;
  message?: A2AMessage;
  events: A2AStreamEvent[];
}

function interpretStreamEvent(parsed: unknown): A2AStreamEvent {
  if (!isRecord(parsed)) return { kind: "unknown", raw: parsed };
  const statusUpdate = isRecord(parsed.statusUpdate) ? parsed.statusUpdate : undefined;
  if (statusUpdate) {
    const status = isRecord(statusUpdate.status) ? statusUpdate.status : statusUpdate;
    const state = normalizeTaskState(status.state);
    if (!state) return { kind: "statusUpdate", raw: parsed };
    const message = status.message ? parseMessage(status.message) : undefined;
    const taskId = asString(statusUpdate.taskId) ?? asString(statusUpdate.id);
    const contextId = asString(statusUpdate.contextId) ?? "";
    return {
      kind: "statusUpdate",
      status: {
        state,
        ...(message ? { message } : {}),
        ...(asString(status.timestamp) ? { timestamp: asString(status.timestamp) } : {}),
      },
      ...(taskId
        ? {
            task: {
              id: taskId,
              contextId,
              status: { state, ...(message ? { message } : {}) },
            },
          }
        : {}),
      raw: parsed,
    };
  }
  const artifactUpdate = isRecord(parsed.artifactUpdate) ? parsed.artifactUpdate : undefined;
  if (artifactUpdate) {
    return { kind: "artifactUpdate", artifact: artifactUpdate, raw: parsed };
  }
  if (parsed.task) {
    const envelope = parseA2AResponse({ task: parsed.task });
    if (envelope?.task) return { kind: "task", task: envelope.task, raw: parsed };
  }
  if (parsed.message) {
    const message = parseMessage(parsed.message);
    if (message) return { kind: "message", message, raw: parsed };
  }
  const kind = asString(parsed.kind);
  if ((kind === "statusUpdate" || kind === "artifactUpdate") && isRecord(parsed.data)) {
    return interpretStreamEvent({ [kind]: parsed.data });
  }
  const envelope = parseA2AResponse(parsed);
  if (envelope?.task) return { kind: "task", task: envelope.task, raw: parsed };
  if (envelope?.message) return { kind: "message", message: envelope.message, raw: parsed };
  return { kind: "unknown", raw: parsed };
}

/** Minimal A2A v1.0 JSON-RPC binding client (no gRPC/HTTP+JSON, no push methods). */
export class A2AClient {
  readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly streamTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly redact: (text: string) => string;
  private readonly log?: (line: string) => void;
  private nextId = 1;

  constructor(options: A2AClientOptions) {
    this.endpoint = options.endpoint;
    this.headers = options.headers ?? {};
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 1;
    this.streamTimeoutMs = options.streamTimeoutMs ?? this.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.redact = options.redact ?? ((text) => text);
    this.log = options.log;
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json",
      [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION,
      ...this.headers,
      ...extra,
    };
  }

  private nextRequestId(): JsonRpcId {
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  /** Low-level JSON-RPC call with bounded retry for retryable errors. */
  async rpc(
    method: string,
    params: Record<string, unknown>,
    options: A2ACallOptions = {},
  ): Promise<unknown> {
    const attempts = this.maxRetries + 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.rpcOnce(method, params, options);
      } catch (error) {
        lastError = error;
        const retryable =
          error instanceof A2AClientError && error.retryable && !options.signal?.aborted;
        if (!retryable || attempt >= attempts - 1) throw error;
        const delayMs = 40 * (attempt + 1);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastError;
  }

  private async rpcOnce(
    method: string,
    params: Record<string, unknown>,
    options: A2ACallOptions,
  ): Promise<unknown> {
    const id = this.nextRequestId();
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.signal?.aborted) {
        throw new A2AClientError("cancelled", `${method} cancelled by caller`);
      }
      if (controller.signal.aborted) {
        throw new A2AClientError("timeout", `${method} timed out after ${timeoutMs}ms`);
      }
      throw new A2AClientError(
        "network",
        `${method} request failed: ${this.redact(error instanceof Error ? error.message : String(error))}`,
        { retryable: true },
      );
    }
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);

    if (response.status === 401 || response.status === 403) {
      throw new A2AClientError(
        "auth",
        `${method} authentication failed (HTTP ${response.status})`,
        {
          httpStatus: response.status,
        },
      );
    }
    if (response.status === 429 || response.status === 503 || response.status === 502) {
      throw new A2AClientError("http", `${method} failed (HTTP ${response.status})`, {
        httpStatus: response.status,
        retryable: true,
      });
    }
    if (!response.ok) {
      throw new A2AClientError("http", `${method} failed (HTTP ${response.status})`, {
        httpStatus: response.status,
      });
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new A2AClientError("protocol", `${method} returned invalid JSON`);
    }
    return this.unwrapRpc(method, body);
  }

  private unwrapRpc(method: string, body: unknown): unknown {
    if (!isRecord(body)) {
      throw new A2AClientError("protocol", `${method} returned a non-object JSON-RPC response`);
    }
    if (body.error !== undefined) {
      throw classifyRpcError(
        method,
        isRecord(body.error) ? (body.error as JsonRpcErrorShape) : {},
        this.redact,
      );
    }
    return body.result;
  }

  async sendMessage(
    params: SendMessageParamsInput,
    options: A2ACallOptions = {},
  ): Promise<{ task?: A2ATask; message?: A2AMessage; raw: Record<string, unknown> }> {
    const result = await this.rpc(
      A2A_METHODS.sendMessage,
      params as unknown as Record<string, unknown>,
      options,
    );
    const parsed = parseA2AResponse(result);
    if (!parsed) {
      throw new A2AClientError(
        "protocol",
        "SendMessage response contained neither Task nor Message",
      );
    }
    return parsed;
  }

  async sendStreamingMessage(
    params: SendMessageParamsInput,
    handlers: {
      onEvent?: (event: A2AStreamEvent) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<A2AStreamResult> {
    return this.streamRpc(
      A2A_METHODS.sendStreamingMessage,
      params as unknown as Record<string, unknown>,
      handlers,
    );
  }

  async subscribeToTask(
    params: { id: string; historyLength?: number },
    handlers: {
      onEvent?: (event: A2AStreamEvent) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<A2AStreamResult> {
    return this.streamRpc(A2A_METHODS.subscribeToTask, params, handlers);
  }

  private async streamRpc(
    method: string,
    params: Record<string, unknown>,
    handlers: {
      onEvent?: (event: A2AStreamEvent) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<A2AStreamResult> {
    const id = this.nextRequestId();
    const controller = new AbortController();
    const timeoutMs = handlers.timeoutMs ?? this.streamTimeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (handlers.signal) {
      if (handlers.signal.aborted) controller.abort();
      else handlers.signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = () => {
      clearTimeout(timer);
      handlers.signal?.removeEventListener("abort", onAbort);
    };
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: this.buildHeaders({ Accept: "text/event-stream" }),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });
    } catch (error) {
      cleanup();
      if (handlers.signal?.aborted) {
        throw new A2AClientError("cancelled", `${method} cancelled by caller`);
      }
      if (controller.signal.aborted) {
        throw new A2AClientError("timeout", `${method} timed out after ${timeoutMs}ms`);
      }
      throw new A2AClientError(
        "network",
        `${method} request failed: ${this.redact(error instanceof Error ? error.message : String(error))}`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      cleanup();
      throw new A2AClientError(
        "auth",
        `${method} authentication failed (HTTP ${response.status})`,
        {
          httpStatus: response.status,
        },
      );
    }
    if (!response.ok) {
      cleanup();
      throw new A2AClientError("http", `${method} failed (HTTP ${response.status})`, {
        httpStatus: response.status,
      });
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      // Plain JSON-RPC response (server-side sync fallback).
      cleanup();
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new A2AClientError("protocol", `${method} stream response was not SSE or JSON`);
      }
      const result = this.unwrapRpc(method, body);
      const parsed = parseA2AResponse(result);
      if (!parsed) {
        throw new A2AClientError(
          "protocol",
          `${method} response contained neither Task nor Message`,
        );
      }
      return {
        ...(parsed.task ? { task: parsed.task } : {}),
        ...(parsed.message ? { message: parsed.message } : {}),
        events: [],
      };
    }
    const events: A2AStreamEvent[] = [];
    let finalTask: A2ATask | undefined;
    let finalMessage: A2AMessage | undefined;
    let streamError: RpcFailure | undefined;
    try {
      const streamOutcome = await this.consumeSse(response, {
        timeoutMs,
        controller,
        onEvent: (event) => {
          events.push(event);
          handlers.onEvent?.(event);
          if (event.task) finalTask = event.task;
          if (event.message && !event.task) finalMessage = event.message;
        },
        onError: (failure) => {
          streamError = failure;
        },
      });
      if (!streamOutcome.completed) {
        throw new A2AClientError("timeout", `${method} stream timed out before terminal state`);
      }
    } finally {
      cleanup();
      try {
        controller.abort();
      } catch {
        // ignore abort errors on cleanup
      }
    }
    if (streamError) {
      const failure: RpcFailure = streamError;
      const described = describeA2AReason(failure.reason);
      const unsupported =
        failure.reason === "UNSUPPORTED_OPERATION" ||
        failure.code === -32601 ||
        /method not found|unsupported/i.test(failure.message ?? "");
      throw new A2AClientError(
        unsupported ? "unsupported" : "rpc",
        `${method} stream error: ${described ?? this.redact(failure.message ?? "unknown")}${failure.reason ? ` (reason=${failure.reason})` : ""}`,
        {
          ...(failure.reason !== undefined ? { reason: failure.reason } : {}),
          ...(failure.code !== undefined ? { code: failure.code } : {}),
        },
      );
    }
    return {
      ...(finalTask ? { task: finalTask } : {}),
      ...(finalMessage ? { message: finalMessage } : {}),
      events,
    };
  }

  private async consumeSse(
    response: Response,
    options: {
      timeoutMs: number;
      controller: AbortController;
      onEvent: (event: A2AStreamEvent) => void;
      onError: (failure: RpcFailure) => void;
    },
  ): Promise<{ completed: boolean }> {
    const body = response.body;
    if (!body) return { completed: true };
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let completed = false;
    const idleTimer = setTimeout(() => {
      try {
        options.controller.abort();
      } catch {
        // ignore
      }
    }, options.timeoutMs);

    const handlePayload = (payloadText: string): void => {
      const trimmed = payloadText.trim();
      if (trimmed.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (isRecord(parsed) && parsed.error !== undefined) {
        const err = isRecord(parsed.error) ? (parsed.error as JsonRpcErrorShape) : {};
        const failure: RpcFailure = {
          ...(typeof err.code === "number" ? { code: err.code } : {}),
          ...(typeof err.message === "string" ? { message: err.message } : {}),
          ...(extractErrorReason(err) ? { reason: extractErrorReason(err) } : {}),
        };
        options.onError(failure);
        return;
      }
      if (isRecord(parsed) && "result" in parsed && parsed.result !== undefined) {
        const envelope = parseA2AResponse(parsed.result);
        if (envelope) {
          if (envelope.task) {
            completed = true;
            options.onEvent({ kind: "task", task: envelope.task, raw: parsed });
          } else if (envelope.message) {
            completed = true;
            options.onEvent({ kind: "message", message: envelope.message, raw: parsed });
          }
          return;
        }
      }
      const event = interpretStreamEvent(parsed);
      if (event.kind === "task" || event.kind === "message") completed = true;
      options.onEvent(event);
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          if (buffer.trim().length > 0) handlePayload(buffer);
          break;
        }
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLines: string[] = [];
          for (const line of chunk.split("\n")) {
            if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
          if (dataLines.length > 0) handlePayload(dataLines.join("\n"));
          boundary = buffer.indexOf("\n\n");
        }
      }
      return { completed: true };
    } catch (error) {
      if (options.controller.signal.aborted) {
        return { completed: false };
      }
      throw new A2AClientError(
        "network",
        `stream read failed: ${this.redact(error instanceof Error ? error.message : String(error))}`,
      );
    } finally {
      clearTimeout(idleTimer);
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
  }

  async getTask(
    params: { id: string; historyLength?: number },
    options: A2ACallOptions = {},
  ): Promise<A2ATask> {
    const result = await this.rpc(A2A_METHODS.getTask, params, options);
    const parsed = parseA2AResponse(result);
    if (parsed?.task) return parsed.task;
    const direct = parseA2AResponse({ task: result });
    if (direct?.task) return direct.task;
    throw new A2AClientError("protocol", "GetTask response did not contain a Task");
  }

  async cancelTask(
    params: { id: string; metadata?: Record<string, unknown> },
    options: A2ACallOptions = {},
  ): Promise<A2ATask | undefined> {
    const result = await this.rpc(A2A_METHODS.cancelTask, params, options);
    const parsed = parseA2AResponse(result);
    return parsed?.task;
  }
}

export { A2A_METHODS, A2A_PROTOCOL_VERSION, A2A_VERSION_HEADER };
