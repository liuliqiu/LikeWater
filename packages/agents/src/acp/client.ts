import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  buildDeterministicReport,
  ensureDir,
  fallbackEstimate,
  generateTraceId,
  type Outcome,
  redactSensitiveText,
  redactSensitiveValue,
  type TaskEstimate,
  TraceWriter,
  writeJsonFileAtomic,
} from "@likewater/core";
import { JsonRpcFrameParser } from "./framing.js";
import { buildAcpTextTask } from "./text-task.js";

type JsonObject = Record<string, unknown>;
type JsonRpcId = string | number | null;

export const DEFAULT_ACP_TIMEOUT_MS = 120_000;
const CANCEL_GRACE_MS = 1_000;
const CLOSE_GRACE_MS = 500;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function truncate(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max)}…`;
}

/**
 * Split an ACP command string into argv, honoring single/double quotes and
 * backslash escapes. If the raw string is an existing path (possibly with
 * spaces) it is treated as a single executable argument.
 */
export function splitAcpCommand(input: string): string[] {
  const raw = input.trim();
  if (raw.length === 0) return [];
  if (fs.existsSync(raw)) return [raw];
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let hasToken = false;
  const push = (): void => {
    if (hasToken) {
      args.push(current);
      current = "";
      hasToken = false;
    }
  };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        i += 1;
        current += raw[i] as string;
        hasToken = true;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      i += 1;
      current += raw[i] as string;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) throw new AcpClientError(`Unterminated quote in ACP command: ${input}`);
  push();
  return args;
}

export class AcpClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpClientError";
  }
}

export interface AcpClientOptions {
  /** Command argv (first element is executable). */
  argv: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  version?: string;
  /** Deny all permission requests instead of selecting allow_once. */
  denyPermission?: boolean;
  timeoutMs?: number;
  /** Diagnostics / agent stderr sink. */
  log?: (line: string) => void;
  /** Callback for each session/update payload. */
  onUpdate?: (update: JsonObject) => void;
  /** Callback for permission decisions. */
  onPermission?: (decision: AcpPermissionDecision) => void;
  /** Optional policy-aware permission handler (overrides denyPermission default). */
  permissionHandler?: AcpPermissionHandler;
}

export interface AcpPermissionDecision {
  toolCallId?: string;
  allowed: boolean;
  optionId?: string;
  options?: string[];
  /** Why this decision was made (mapped into trace/receipt for replay). */
  reason?: string;
}

export interface AcpPermissionOptionInfo {
  optionId: string;
  kind?: string;
  name?: string;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCallId?: string;
  toolCall?: JsonObject;
  title?: string;
  kind?: string;
  options: AcpPermissionOptionInfo[];
}

/**
 * Optional policy-aware permission handler. When provided, it decides whether
 * the requested tool/action is allowed; the client maps `allowed` to the ACP
 * allow_once/reject_once option (never allow_always for automated handoffs).
 */
export type AcpPermissionHandler = (
  request: AcpPermissionRequest,
) => Promise<AcpPermissionDecision> | AcpPermissionDecision;

export interface AcpInitializeInfo {
  protocolVersion: number;
  agentCapabilities: JsonObject;
  agentInfo?: { name?: string; version?: string } & JsonObject;
  raw: JsonObject;
}

export interface AcpPromptResponse {
  stopReason: string;
  raw: JsonObject;
}

interface PendingRequest {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((item) => contentText(item)).join("");
  }
  if (!isRecord(value)) return "";
  if (value.type === "text" && typeof value.text === "string") return value.text;
  if (value.type === "content" && "content" in value) return contentText(value.content);
  return "";
}

function extractPermissionOptions(params: JsonObject): Array<{ optionId: string; kind?: string }> {
  const raw = Array.isArray(params.options) ? params.options : [];
  const options: Array<{ optionId: string; kind?: string }> = [];
  for (const option of raw) {
    if (!isRecord(option)) continue;
    const optionId = asString(option.optionId);
    if (!optionId) continue;
    options.push({ optionId, ...(asString(option.kind) ? { kind: asString(option.kind) } : {}) });
  }
  return options;
}

function choosePermissionOption(
  options: Array<{ optionId: string; kind?: string }>,
  deny: boolean,
): string | undefined {
  if (deny) {
    for (const preferred of ["reject_once", "reject_always"]) {
      const match = options.find((option) => option.kind === preferred);
      if (match) return match.optionId;
    }
    const match = options.find((option) => /reject|deny/i.test(option.optionId));
    return match?.optionId;
  }
  for (const preferred of ["allow_once", "allow_always"]) {
    const match = options.find((option) => option.kind === preferred);
    if (match) return match.optionId;
  }
  const match = options.find((option) => /allow|approve/i.test(option.optionId));
  if (match) return match.optionId;
  return options[0]?.optionId;
}

/**
 * Minimal ACP client that drives an external ACP agent subprocess over stdio
 * using newline-delimited JSON-RPC 2.0 (same framing as Phase A).
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly parser = new JsonRpcFrameParser();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly timeoutMs: number;
  private readonly denyPermission: boolean;
  private readonly log: (line: string) => void;
  private readonly onUpdate?: (update: JsonObject) => void;
  private readonly onPermission?: (decision: AcpPermissionDecision) => void;
  private readonly permissionHandler?: AcpPermissionHandler;
  private readonly version: string;
  private nextId = 1;
  private stderrText = "";
  private fatalError?: AcpClientError;
  private closed = false;
  private exited = false;
  private exitInfo?: { code: number | null; signal: NodeJS.Signals | null };
  private exitWaiters: Array<() => void> = [];
  private readonly closePromise: Promise<void>;
  private resolveClose?: () => void;

  constructor(options: AcpClientOptions) {
    const [command, ...args] = options.argv;
    if (!command) throw new AcpClientError("ACP command is empty");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS;
    this.denyPermission = options.denyPermission ?? false;
    const rawLog = options.log ?? (() => {});
    // ACP agent stderr/errors are diagnostics: route through the shared redactor.
    this.log = (line: string) => rawLog(redactSensitiveText(line));
    this.onUpdate = options.onUpdate;
    this.onPermission = options.onPermission;
    this.permissionHandler = options.permissionHandler;
    this.version = options.version ?? "0.1.0";
    this.closePromise = new Promise<void>((resolve) => {
      this.resolveClose = resolve;
    });
    this.child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      for (const frame of this.parser.push(chunk)) this.handleFrame(frame);
    });
    this.child.stdout.on("end", () => {
      for (const frame of this.parser.end()) this.handleFrame(frame);
    });
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText += chunk;
      if (this.stderrText.length > 16_000) this.stderrText = this.stderrText.slice(-16_000);
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim().length > 0) this.log(`[acp-agent] ${line}`);
      }
    });
    this.child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits early; pending requests report the real error.
    });
    this.child.on("error", (error) => {
      const message = `Failed to start ACP agent "${options.argv.join(" ")}": ${error.message}`;
      this.fatalError = new AcpClientError(message);
      this.failAll(this.fatalError);
      this.markExited();
    });
    this.child.on("close", (code, signal) => {
      this.exitInfo = { code, signal };
      this.markExited();
      if (this.closed) return;
      const suffix = this.stderrTail();
      this.failAll(
        new AcpClientError(
          `ACP agent exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
        ),
      );
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get stderr(): string {
    return this.stderrText;
  }

  private stderrTail(): string {
    const lines = this.stderrText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) return "";
    return `; stderr: ${truncate(lines.slice(-5).join(" | "), 400)}`;
  }

  private markExited(): void {
    if (this.exited) return;
    this.exited = true;
    for (const waiter of this.exitWaiters.splice(0)) waiter();
    this.resolveClose?.();
  }

  private writeMessage(message: JsonObject): void {
    if (this.closed || this.exited) {
      throw new AcpClientError("ACP agent is not running");
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      throw new AcpClientError(
        `Failed to write to ACP agent: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private sendNotification(method: string, params: JsonObject): void {
    if (this.closed || this.exited) return;
    try {
      this.writeMessage({ jsonrpc: "2.0", method, params });
    } catch {
      // Best-effort notifications (e.g. session/cancel during shutdown).
    }
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    try {
      this.writeMessage({ jsonrpc: "2.0", id, result });
    } catch (error) {
      this.log(`[acp-client] failed to reply to agent request: ${(error as Error).message}`);
    }
  }

  private sendError(id: JsonRpcId, code: number, message: string): void {
    try {
      this.writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
    } catch (error) {
      this.log(`[acp-client] failed to reply to agent request: ${(error as Error).message}`);
    }
  }

  private failAll(error: Error): void {
    for (const [key, pending] of this.pending) {
      this.pending.delete(key);
      pending.cleanup();
      pending.reject(error);
    }
  }

  private handleFrame(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const error = new AcpClientError(`Invalid JSON from ACP agent: ${truncate(raw, 200)}`);
      this.fatalError = error;
      this.failAll(error);
      this.killChild("SIGTERM");
      return;
    }
    this.handleMessage(parsed);
  }

  private handleMessage(message: unknown): void {
    if (!isRecord(message)) {
      this.log("[acp-client] ignoring non-object JSON-RPC message");
      return;
    }
    const hasMethod = typeof message.method === "string";
    const id = message.id;
    if (!hasMethod) {
      if (id !== undefined && id !== null && ("result" in message || "error" in message)) {
        const key = String(id);
        const pending = this.pending.get(key);
        if (!pending) return;
        this.pending.delete(key);
        pending.cleanup();
        if ("error" in message && message.error !== undefined) {
          const err = isRecord(message.error) ? message.error : {};
          const code = typeof err.code === "number" ? err.code : -32603;
          const text = asString(err.message) ?? "unknown error";
          pending.reject(new AcpClientError(`ACP ${pending.method} failed (${code}): ${text}`));
        } else {
          pending.resolve(message.result);
        }
      }
      return;
    }
    const method = message.method as string;
    const params = isRecord(message.params) ? message.params : {};
    if (id === undefined || id === null) {
      this.handleNotification(method, params);
      return;
    }
    void this.handleAgentRequest(id as JsonRpcId, method, params).catch((error: unknown) => {
      this.log(
        `[acp-client] request handler error: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.sendError(id as JsonRpcId, -32603, "Internal error handling agent request");
    });
  }

  private handleNotification(method: string, params: JsonObject): void {
    if (method === "session/update") {
      const update = isRecord(params.update) ? params.update : undefined;
      if (update) this.onUpdate?.(update);
      return;
    }
    // Unknown notifications are ignored per JSON-RPC 2.0.
  }

  private async handleAgentRequest(
    id: JsonRpcId,
    method: string,
    params: JsonObject,
  ): Promise<void> {
    if (method === "session/request_permission") {
      const options = extractPermissionOptions(params);
      const toolCall = isRecord(params.toolCall) ? params.toolCall : undefined;
      const toolCallId = toolCall ? asString(toolCall.toolCallId) : undefined;
      let allowed: boolean;
      let reason: string | undefined;
      let requestedOptionId: string | undefined;
      if (this.permissionHandler) {
        const infoOptions: AcpPermissionOptionInfo[] = [];
        for (const raw of Array.isArray(params.options) ? params.options : []) {
          if (!isRecord(raw)) continue;
          const optionId = asString(raw.optionId);
          if (!optionId) continue;
          infoOptions.push({
            optionId,
            ...(asString(raw.kind) ? { kind: asString(raw.kind) } : {}),
            ...(asString(raw.name) ? { name: asString(raw.name) } : {}),
          });
        }
        let handled: AcpPermissionDecision;
        try {
          handled = await this.permissionHandler({
            ...(asString(params.sessionId) ? { sessionId: asString(params.sessionId) } : {}),
            ...(toolCallId ? { toolCallId } : {}),
            ...(toolCall ? { toolCall } : {}),
            ...(toolCall && asString(toolCall.title) ? { title: asString(toolCall.title) } : {}),
            ...(toolCall && asString(toolCall.kind) ? { kind: asString(toolCall.kind) } : {}),
            options: infoOptions,
          });
        } catch (error) {
          handled = {
            allowed: false,
            reason: `permission handler error: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        allowed = handled.allowed;
        reason = handled.reason;
        requestedOptionId = handled.optionId;
        if (!allowed && handled.optionId === undefined) {
          requestedOptionId = choosePermissionOption(options, true);
        }
      } else {
        const optionId = choosePermissionOption(options, this.denyPermission);
        allowed = optionId !== undefined && !this.denyPermission;
        requestedOptionId = optionId;
        reason = this.denyPermission ? "denyPermission enabled" : "default allow_once policy";
      }
      let optionId = requestedOptionId;
      if (allowed) {
        // Only allow_once/allow_always options are valid; prefer the handler's
        // explicit option if present, else allow_once.
        const explicit = optionId
          ? options.find((option) => option.optionId === optionId)
          : undefined;
        optionId = explicit ? explicit.optionId : choosePermissionOption(options, false);
        if (optionId === undefined) allowed = false;
      }
      const decision: AcpPermissionDecision = {
        ...(toolCallId ? { toolCallId } : {}),
        allowed,
        ...(optionId ? { optionId } : {}),
        options: options.map((option) => option.optionId),
        ...(reason ? { reason } : {}),
      };
      this.onPermission?.(decision);
      if (optionId !== undefined) {
        this.sendResult(id, { outcome: { outcome: "selected", optionId } });
      } else {
        this.sendResult(id, { outcome: { outcome: "cancelled" } });
      }
      return;
    }
    this.sendError(id, -32601, `Method not found: ${method}`);
  }

  request(
    method: string,
    params: JsonObject,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (this.fatalError) return Promise.reject(this.fatalError);
    if (this.closed || this.exited) {
      const code = this.exitInfo?.code ?? "null";
      return Promise.reject(
        new AcpClientError(`ACP agent is not running (code=${code})${this.stderrTail()}`),
      );
    }
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const id = this.nextId;
    this.nextId += 1;
    const key = String(id);
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const finishResolve = (value: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = (): void => {
        this.pending.delete(key);
        finishReject(new AcpClientError(`ACP ${method} cancelled`));
      };
      const timer = setTimeout(() => {
        this.pending.delete(key);
        finishReject(new AcpClientError(`ACP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (options.signal?.aborted) {
        finishReject(new AcpClientError(`ACP ${method} cancelled`));
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(key, {
        method,
        resolve: finishResolve,
        reject: finishReject,
        cleanup: () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
        },
      });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(key);
        finishReject(error instanceof Error ? error : new AcpClientError(String(error)));
      }
    });
  }

  async initialize(options: { signal?: AbortSignal } = {}): Promise<AcpInitializeInfo> {
    const result = await this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "likewater", title: "LikeWater", version: this.version },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
      { signal: options.signal },
    );
    if (!isRecord(result)) {
      throw new AcpClientError("ACP initialize returned an invalid result");
    }
    if (typeof result.protocolVersion !== "number" || !Number.isFinite(result.protocolVersion)) {
      throw new AcpClientError("ACP initialize response is missing numeric protocolVersion");
    }
    if (result.protocolVersion !== 1) {
      throw new AcpClientError(
        `Unsupported ACP protocolVersion: ${result.protocolVersion} (expected 1)`,
      );
    }
    if (!isRecord(result.agentCapabilities)) {
      throw new AcpClientError("ACP initialize response is missing agentCapabilities");
    }
    const agentInfoRaw = isRecord(result.agentInfo) ? result.agentInfo : undefined;
    const agentInfo = agentInfoRaw
      ? {
          ...agentInfoRaw,
          ...(asString(agentInfoRaw.name) ? { name: asString(agentInfoRaw.name) } : {}),
          ...(asString(agentInfoRaw.version) ? { version: asString(agentInfoRaw.version) } : {}),
        }
      : undefined;
    return {
      protocolVersion: result.protocolVersion,
      agentCapabilities: result.agentCapabilities,
      ...(agentInfo ? { agentInfo } : {}),
      raw: result,
    };
  }

  async createSession(cwd: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    const result = await this.request(
      "session/new",
      { cwd: path.resolve(cwd), mcpServers: [] },
      { signal: options.signal },
    );
    if (!isRecord(result)) {
      throw new AcpClientError("ACP session/new returned an invalid result");
    }
    const sessionId = asString(result.sessionId);
    if (!sessionId) {
      throw new AcpClientError("ACP session/new response is missing sessionId");
    }
    return sessionId;
  }

  prompt(
    sessionId: string,
    text: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpPromptResponse> {
    if (this.fatalError) return Promise.reject(this.fatalError);
    if (this.closed || this.exited) {
      return Promise.reject(
        new AcpClientError(`ACP agent is not running (code=${this.exitInfo?.code ?? "null"})`),
      );
    }
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const id = this.nextId;
    this.nextId += 1;
    const key = String(id);
    return new Promise<AcpPromptResponse>((resolve, reject) => {
      let settled = false;
      let graceTimer: NodeJS.Timeout | undefined;
      let timer: NodeJS.Timeout | undefined;
      let aborted = false;
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const finishResolve = (value: AcpPromptResponse): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = (): void => {
        if (settled || aborted) return;
        aborted = true;
        this.sendNotification("session/cancel", { sessionId });
        if (timer) clearTimeout(timer);
        graceTimer = setTimeout(() => {
          this.pending.delete(key);
          finishReject(new AcpClientError("ACP prompt cancelled"));
        }, CANCEL_GRACE_MS);
      };
      timer = setTimeout(() => {
        this.sendNotification("session/cancel", { sessionId });
        this.pending.delete(key);
        finishReject(new AcpClientError(`ACP session/prompt timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (options.signal?.aborted) {
        finishReject(new AcpClientError("ACP prompt cancelled"));
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(key, {
        method: "session/prompt",
        resolve: (value) => {
          if (settled) return;
          if (!isRecord(value)) {
            finishReject(new AcpClientError("ACP session/prompt returned an invalid result"));
            return;
          }
          const stopReason = asString(value.stopReason);
          if (!stopReason) {
            finishReject(new AcpClientError("ACP session/prompt response is missing stopReason"));
            return;
          }
          finishResolve({ stopReason, raw: value });
        },
        reject: finishReject,
        cleanup: () => {
          if (timer) clearTimeout(timer);
          if (graceTimer) clearTimeout(graceTimer);
          options.signal?.removeEventListener("abort", onAbort);
        },
      });
      try {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text }] },
        });
      } catch (error) {
        this.pending.delete(key);
        finishReject(error instanceof Error ? error : new AcpClientError(String(error)));
      }
    });
  }

  private killChild(signal: NodeJS.Signals): void {
    if (this.exited) return;
    try {
      this.child.kill(signal);
    } catch {
      // Process may have already exited.
    }
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, timeoutMs);
      this.exitWaiters.push(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.closePromise;
      return;
    }
    this.closed = true;
    this.failAll(new AcpClientError("ACP client closed"));
    if (!this.exited) {
      try {
        this.child.stdin.end();
      } catch {
        // Ignore stdin close errors.
      }
      const exitedGracefully = await this.waitForExit(CLOSE_GRACE_MS);
      if (!exitedGracefully) {
        this.killChild("SIGTERM");
        const exitedAfterTerm = await this.waitForExit(CLOSE_GRACE_MS);
        if (!exitedAfterTerm) {
          this.killChild("SIGKILL");
          await this.waitForExit(CLOSE_GRACE_MS);
        }
      }
    }
    // Ensure closePromise resolves even if the child never emitted close.
    this.resolveClose?.();
  }
}

export interface AcpDelegateToolCall {
  toolCallId: string;
  title: string;
  kind?: string;
  status: string;
  rawInput?: unknown;
  diff?: { path?: string; oldText?: string; newText?: string };
  text?: string;
}

export interface AcpDelegateResult {
  outcome: Outcome;
  stopReason: string;
  answer: string;
  traceId: string;
  traceFile: string;
  resultFile: string;
  report: ReturnType<typeof buildDeterministicReport>;
  costUsd: number;
  latencyMs: number;
  turns: number;
  toolCalls: AcpDelegateToolCall[];
  permissions: AcpPermissionDecision[];
  externalAgent: {
    command: string;
    pid?: number;
    sessionId?: string;
    name?: string;
    version?: string;
    protocolVersion?: number;
    agentCapabilities?: JsonObject;
  };
  error?: string;
}

export interface AcpDelegateOptions {
  command: string;
  text: string;
  cwd: string;
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  version?: string;
  kind?: string;
  denyPermission?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStatus?: (line: string) => void;
  log?: (line: string) => void;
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

function toolEventArgs(record: AcpDelegateToolCall): string {
  const payload: JsonObject = {
    title: record.title,
    status: record.status,
  };
  if (record.kind) payload.kind = record.kind;
  if (record.rawInput !== undefined) payload.rawInput = record.rawInput as JsonObject;
  if (record.diff) payload.diff = record.diff;
  if (record.text) payload.text = record.text;
  return JSON.stringify(payload);
}

function describeDiff(diff: AcpDelegateToolCall["diff"]): string {
  if (!diff) return "";
  const target = diff.path ?? "file";
  const oldLines = diff.oldText ? diff.oldText.split("\n").length : 0;
  const newLines = diff.newText ? diff.newText.split("\n").length : 0;
  return ` diff ${target} (-${oldLines}/+${newLines})`;
}

/**
 * Run a delegated task on an external ACP agent and map the result back into
 * LikeWater artifacts: a standard trace (stats-compatible), an ExecutionReport
 * event, and runs/<traceId>/result.json.
 */
export async function runAcpDelegate(options: AcpDelegateOptions): Promise<AcpDelegateResult> {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const rootDir = path.resolve(options.rootDir);
  const cwd = path.resolve(options.cwd);
  const task = buildAcpTextTask({ text: options.text, kind: options.kind ?? "acp" });
  const traceId = generateTraceId("acp");
  const trace = new TraceWriter({ traceId, rootDir });
  trace.emit({
    type: "run.started",
    taskId: task.id,
    taskKind: task.kind,
    sideEffect: task.sideEffect,
  });

  const toolCalls = new Map<string, AcpDelegateToolCall>();
  const permissions: AcpPermissionDecision[] = [];
  let answer = "";
  let stopReason = "error";
  let outcome: Outcome = "failed";
  let errorMessage: string | undefined;
  let client: AcpClient | undefined;
  let externalAgent: AcpDelegateResult["externalAgent"] = { command: options.command };

  const onStatus = options.onStatus ?? (() => {});
  const emitToolEvent = (record: AcpDelegateToolCall): void => {
    trace.emit({
      type: "tool.called",
      name: record.title,
      args: toolEventArgs(record),
      ok: record.status !== "failed",
      latencyMs: 0,
      toolCallId: record.toolCallId,
      ...(record.status === "failed" ? { error: record.text ?? "tool failed" } : {}),
    });
  };

  const handleUpdate = (update: JsonObject): void => {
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
      emitToolEvent(record);
      onStatus(`[acp] tool ${record.kind ?? "other"} ${record.title} (${record.status})`);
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
      emitToolEvent(record);
      const suffix = [
        describeDiff(record.diff),
        record.text ? ` ${truncate(record.text, 120)}` : "",
      ].join("");
      onStatus(`[acp] tool ${record.title} -> ${record.status}${suffix}`);
      return;
    }
    if (kind === "plan") {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      onStatus(`[acp] plan (${entries.length} steps)`);
      return;
    }
    // Unknown update types are ignored (forward-compatible with new ACP agents).
  };

  try {
    const argv = splitAcpCommand(options.command);
    if (argv.length === 0) throw new AcpClientError("ACP command is empty");
    const timeoutMs = options.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS;
    client = new AcpClient({
      argv,
      cwd,
      env,
      version: options.version,
      denyPermission: options.denyPermission,
      timeoutMs,
      log: options.log,
      onUpdate: handleUpdate,
      onPermission: (decision) => {
        permissions.push(decision);
        onStatus(
          `[acp] permission ${decision.allowed ? "allowed" : "denied"}${
            decision.optionId ? ` (${decision.optionId})` : ""
          }`,
        );
      },
    });
    externalAgent = { ...externalAgent, pid: client.pid };

    const info = await client.initialize({ signal: options.signal });
    externalAgent = {
      ...externalAgent,
      ...(info.agentInfo?.name ? { name: info.agentInfo.name } : {}),
      ...(info.agentInfo?.version ? { version: info.agentInfo.version } : {}),
      protocolVersion: info.protocolVersion,
      agentCapabilities: info.agentCapabilities,
    };
    const sessionId = await client.createSession(cwd, { signal: options.signal });
    externalAgent = { ...externalAgent, sessionId };
    const response = await client.prompt(sessionId, options.text, {
      signal: options.signal,
      timeoutMs,
    });
    stopReason = response.stopReason;
    if (stopReason === "end_turn") {
      outcome = "success";
    } else if (stopReason === "cancelled") {
      outcome = "aborted";
      errorMessage = "ACP prompt was cancelled";
    } else {
      outcome = "failed";
      errorMessage = `ACP agent stopped with stopReason ${stopReason}`;
    }
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
    if (errorMessage.startsWith("Invalid JSON from ACP agent")) {
      stopReason = "protocol_error";
    } else if (options.signal?.aborted) {
      stopReason = "cancelled";
    }
    outcome = options.signal?.aborted && stopReason === "cancelled" ? "aborted" : "failed";
  } finally {
    if (client) await client.close();
  }

  const latencyMs = Date.now() - startedAt;
  const toolList = [...toolCalls.values()];
  const turns = 1;
  const estimate: TaskEstimate = fallbackEstimate(
    task,
    ["acp-client", options.command],
    "fallback",
  );
  const actual = {
    turns,
    toolCalls: toolList.length,
    toolFailures: toolList.filter((tool) => tool.status === "failed").length,
    verificationsPassed: 0,
    verificationsFailed: 0,
    escalations: 0,
    costUsd: 0,
    latencyMs,
  };
  const report = buildDeterministicReport({
    traceId,
    task,
    modelId: "acp-client",
    harnessId: "acp",
    outcome,
    estimate,
    actual,
    maxTurns: turns,
    events: trace.events,
    error: errorMessage,
  });
  trace.emit({ type: "report.produced", report });
  trace.emit({
    type: "run.finished",
    outcome,
    costUsd: 0,
    latencyMs,
    turns,
  });

  const runDir = path.join(rootDir, "runs", traceId);
  ensureDir(runDir);
  const resultFile = path.join(runDir, "result.json");
  const result: AcpDelegateResult = {
    outcome,
    stopReason,
    answer,
    traceId,
    traceFile: trace.filePath,
    resultFile,
    report,
    costUsd: 0,
    latencyMs,
    turns,
    toolCalls: toolList,
    permissions,
    externalAgent,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
  writeJsonFileAtomic(resultFile, redactSensitiveValue(result));
  return result;
}
