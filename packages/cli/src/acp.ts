import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverRootDirUpwards,
  ensureDir,
  normalizeRootDir,
  type RunResult,
  SessionStateSchema,
  type TraceEvent,
  writeJsonFileAtomic,
} from "@likewater/core";
import { loadTaskFile, Pipeline, type PipelineRunOptions } from "@likewater/meta";
import { loadEffectiveEnv, resolvePersonalConfigDir } from "./config.js";
import { findSession, persistSession, type SessionMetadata, sessionsDir } from "./sessions.js";
import { createTextTaskDir, persistTextTaskDir } from "./text-task.js";
import { lastAssistantAnswer } from "./tui.js";

type JsonObject = Record<string, unknown>;
type JsonRpcId = string | number | null;

export type AcpSideEffect = "none" | "reversible" | "irreversible";

export interface AcpPipeline {
  run(options: PipelineRunOptions): Promise<RunResult>;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface AcpSessionInfo {
  id: string;
  cwd: string;
  createdAt: string;
  workspaceDir?: string;
  sessionFile?: string;
}

export interface AcpPromptRunContext {
  text: string;
  sessionId: string;
  session: AcpSessionInfo;
  sideEffect: AcpSideEffect;
  allowIrreversible: boolean;
  signal: AbortSignal;
  onEvent: (event: TraceEvent) => void;
}

export interface AcpPromptRunResult {
  answer?: string;
  stopReason?: string;
}

export interface AcpServerOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  version?: string;
  rootDir?: string;
  configPath?: string;
  /** Override session id generation (tests). */
  generateSessionId?: () => string;
  /** Override pipeline construction (tests). */
  pipelineFactory?: (rootDir: string, env: NodeJS.ProcessEnv) => AcpPipeline;
  /** Override prompt execution (tests: slow tasks / cancellation). */
  runPrompt?: (context: AcpPromptRunContext) => Promise<AcpPromptRunResult>;
  /** Sink for outgoing JSON-RPC messages. runAcp wires this to stdout. */
  send?: (message: JsonObject) => void;
  /** Diagnostic log sink (stderr in runAcp; never stdout). */
  log?: (line: string) => void;
}

export interface AcpOptions extends Omit<AcpServerOptions, "send" | "log"> {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
}

interface AcpSessionRecord extends AcpSessionInfo {
  pendingResumeFile?: string;
  active?: {
    controller: AbortController;
    cancelled: boolean;
  };
}

export class AcpRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function timestampStamp(date = new Date()): string {
  return date
    .toISOString()
    .replace(/\.\d+Z$/, "")
    .replace(/[-:TZ]/g, "");
}

function isLikewaterRoot(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, "models", "models.yaml")) ||
    fs.existsSync(path.join(dir, "pnpm-workspace.yaml")) ||
    fs.existsSync(path.join(dir, ".likewater", "models", "models.yaml"))
  );
}

/** Directory of the installed LikeWater package repository (dist/ or src/ -> repo root). */
function packageRepoRoot(): string {
  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(moduleDir, "..", "..", "..");
  } catch {
    return process.cwd();
  }
}

export interface ResolveAcpRootOptions {
  /** Explicit --root flag value (highest priority). */
  root?: string;
  /** ACP server process cwd (not the session/new target cwd). */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Override the installed package repository root (tests). */
  installDir?: string;
}

/**
 * Resolve the LikeWater config root for `likewater acp`.
 *
 * ACP clients commonly launch the agent from an arbitrary target repository cwd,
 * which must not be mistaken for the LikeWater config root. Priority:
 *   --root > LW_ROOT > cwd upward discovery
 *   > installed package repo > personal config dir (~/.config/likewater) > cwd
 *
 * The ACP `session/new` cwd is only the target workspace (in-place), never used
 * to locate LikeWater models/scoring/harness unless explicitly passed as root.
 */
export function resolveAcpRootDir(options: ResolveAcpRootOptions = {}): string {
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const explicit = options.root?.trim();
  if (explicit) return normalizeRootDir(path.resolve(cwd, explicit));
  const envRoot = env.LW_ROOT?.trim();
  if (envRoot) return normalizeRootDir(path.resolve(cwd, envRoot));
  const discovered = discoverRootDirUpwards(cwd);
  if (discovered) return normalizeRootDir(discovered);
  const installDir = options.installDir ?? packageRepoRoot();
  if (isLikewaterRoot(installDir)) return normalizeRootDir(installDir);
  const personalDir = resolvePersonalConfigDir(env);
  if (isLikewaterRoot(personalDir)) return normalizeRootDir(personalDir);
  if (fs.existsSync(installDir)) return normalizeRootDir(installDir);
  return personalDir;
}

export function generateAcpSessionId(now = new Date()): string {
  return `acp-${timestampStamp(now)}-${randomBytes(3).toString("hex")}`;
}

/**
 * Incremental parser for ACP JSON-RPC frames.
 * Accepts newline-delimited JSON (the ACP standard) and also tolerates
 * LSP-style `Content-Length: N\r\n\r\n<body>` framing on input.
 */
export class JsonRpcFrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer | string): string[] {
    const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (incoming.length === 0) return [];
    this.buffer =
      this.buffer.length === 0 ? Buffer.from(incoming) : Buffer.concat([this.buffer, incoming]);
    return this.drain(false);
  }

  end(): string[] {
    return this.drain(true);
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    const headerPrefix = "content-length:";
    while (this.buffer.length > 0) {
      // Ignore inter-frame whitespace/newlines.
      let leading = 0;
      while (leading < this.buffer.length) {
        const byte = this.buffer[leading];
        if (byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09) leading += 1;
        else break;
      }
      if (leading > 0) this.buffer = this.buffer.subarray(leading);
      if (this.buffer.length === 0) break;

      const headText = this.buffer.subarray(0, Math.min(this.buffer.length, 64)).toString("utf8");
      const lowerHead = headText.toLowerCase();
      if (headerPrefix.startsWith(lowerHead) && lowerHead.length < headerPrefix.length) {
        if (!final) break;
        const rest = this.buffer.toString("utf8").trim();
        this.buffer = Buffer.alloc(0);
        if (rest) out.push(rest);
        break;
      }
      if (lowerHead.startsWith(headerPrefix)) {
        const crlfIndex = this.buffer.indexOf("\r\n\r\n");
        const lfIndex = this.buffer.indexOf("\n\n");
        let bodyStart = -1;
        let headerEnd = -1;
        if (crlfIndex >= 0 && (lfIndex < 0 || crlfIndex <= lfIndex)) {
          headerEnd = crlfIndex;
          bodyStart = crlfIndex + 4;
        } else if (lfIndex >= 0) {
          headerEnd = lfIndex;
          bodyStart = lfIndex + 2;
        }
        if (bodyStart < 0) {
          if (final) {
            const rest = this.buffer.toString("utf8").trim();
            this.buffer = Buffer.alloc(0);
            if (rest) out.push(rest);
          }
          break;
        }
        const headerText = this.buffer.subarray(0, headerEnd).toString("utf8");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          // Malformed header: skip it and continue scanning.
          this.buffer = this.buffer.subarray(bodyStart);
          continue;
        }
        const length = Number(match[1]);
        if (this.buffer.length < bodyStart + length) {
          if (final) this.buffer = Buffer.alloc(0);
          break;
        }
        const body = this.buffer
          .subarray(bodyStart, bodyStart + length)
          .toString("utf8")
          .trim();
        this.buffer = this.buffer.subarray(bodyStart + length);
        if (body.length > 0) out.push(body);
        continue;
      }

      const newlineIndex = this.buffer.indexOf(0x0a);
      if (newlineIndex < 0) {
        if (final) {
          const rest = this.buffer.toString("utf8").trim();
          this.buffer = Buffer.alloc(0);
          if (rest) out.push(rest);
        }
        break;
      }
      const line = this.buffer.subarray(0, newlineIndex).toString("utf8").replace(/\r$/, "").trim();
      this.buffer = this.buffer.subarray(newlineIndex + 1);
      if (line.length > 0) out.push(line);
    }
    return out;
  }
}

/** Convenience helper: parse all complete frames from a complete input blob. */
export function parseAcpFrames(input: string | Buffer): string[] {
  const parser = new JsonRpcFrameParser();
  return [...parser.push(input), ...parser.end()];
}

function tryParseArgs(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function toolKind(name: string): string {
  switch (name) {
    case "read_file":
      return "read";
    case "write_file":
    case "edit_file":
      return "edit";
    case "list_dir":
    case "glob":
    case "grep":
      return "search";
    case "run_command":
      return "execute";
    default:
      return "other";
  }
}

function toolArgObject(rawArgs: string): Record<string, unknown> | undefined {
  return tryParseArgs(rawArgs);
}

function toolTitle(
  name: string,
  args: Record<string, unknown> | undefined,
  rawArgs: string,
): string {
  const filePath = args && typeof args.path === "string" ? args.path : undefined;
  const pattern = args && typeof args.pattern === "string" ? args.pattern : undefined;
  const cmd =
    args && typeof args.cmd === "string"
      ? args.cmd
      : args && typeof args.command === "string"
        ? args.command
        : undefined;
  switch (name) {
    case "write_file":
      return `Write ${filePath ?? "file"}`;
    case "edit_file":
      return `Edit ${filePath ?? "file"}`;
    case "read_file":
      return `Read ${filePath ?? "file"}`;
    case "list_dir":
      return `List ${filePath ?? "."}`;
    case "glob":
    case "grep":
      return `${name} ${pattern ?? filePath ?? ""}`.trim();
    case "run_command":
      return `Run ${(cmd ?? rawArgs).slice(0, 120)}`;
    default:
      return name;
  }
}

function toolContentForCalled(
  event: Extract<TraceEvent, { type: "tool.called" }>,
  args: Record<string, unknown> | undefined,
): JsonObject[] {
  const name = event.name;
  if (!event.ok) {
    const detail = event.error ? `: ${event.error}` : "";
    return [{ type: "text", text: `${name} failed${detail}` }];
  }
  if (name === "write_file" && args && typeof args.path === "string") {
    return [
      {
        type: "diff",
        path: args.path,
        oldText: "",
        newText: typeof args.content === "string" ? args.content : "",
      },
    ];
  }
  if (name === "edit_file" && args && typeof args.path === "string") {
    return [
      {
        type: "diff",
        path: args.path,
        oldText: typeof args.old_string === "string" ? args.old_string : "",
        newText: typeof args.new_string === "string" ? args.new_string : "",
      },
    ];
  }
  if (name === "run_command") {
    const cmd =
      args && typeof args.cmd === "string"
        ? args.cmd
        : args && typeof args.command === "string"
          ? args.command
          : event.args;
    return [{ type: "text", text: `$ ${cmd}` }];
  }
  return [{ type: "text", text: `${name} completed` }];
}

/**
 * Convert a LikeWater trace event into ACP `session/update` payloads.
 * `tool.called` yields a `tool_call` (in_progress) followed by `tool_call_update`
 * (completed/failed) with diff/text content; `tool.rejected` yields a failed tool call.
 */
export function sessionUpdatesForTraceEvent(event: TraceEvent): JsonObject[] {
  if (event.type === "tool.called") {
    const toolCallId = `tool-${event.seq}`;
    const args = toolArgObject(event.args);
    const title = toolTitle(event.name, args, event.args);
    const kind = toolKind(event.name);
    const rawInput = args ?? (event.args.length > 0 ? event.args : undefined);
    return [
      {
        sessionUpdate: "tool_call",
        toolCallId,
        title,
        kind,
        status: "in_progress",
        ...(rawInput !== undefined ? { rawInput } : {}),
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: event.ok ? "completed" : "failed",
        content: toolContentForCalled(event, args),
      },
    ];
  }
  if (event.type === "tool.rejected") {
    const toolCallId = `tool-rejected-${event.seq}`;
    const args = event.args ? toolArgObject(event.args) : undefined;
    return [
      {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `Rejected ${event.name}`,
        kind: toolKind(event.name),
        status: "pending",
        ...((args ?? event.args) ? { rawInput: args ?? event.args } : {}),
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        content: [{ type: "text", text: `Tool rejected: ${event.reason}` }],
      },
    ];
  }
  return [];
}

const PERMISSION_OPTIONS: AcpPermissionOption[] = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
];

function promptPermissionOutcome(result: unknown): boolean {
  if (!isRecord(result)) return false;
  const outcome = result.outcome;
  let optionId: string | undefined;
  if (isRecord(outcome)) {
    if (outcome.outcome === "cancelled") return false;
    if (outcome.outcome === "selected" && typeof outcome.optionId === "string") {
      optionId = outcome.optionId;
    }
  } else if (outcome === "selected" && typeof result.optionId === "string") {
    optionId = result.optionId;
  } else if (typeof result.optionId === "string") {
    optionId = result.optionId;
  }
  if (!optionId) return false;
  const normalized = optionId.toLowerCase();
  if (normalized.includes("reject") || normalized.includes("deny")) return false;
  return normalized.includes("allow") || normalized.includes("approve");
}

function promptSideEffectFromParams(params: JsonObject): AcpSideEffect | undefined {
  const meta = isRecord(params._meta)
    ? params._meta
    : isRecord(params.meta)
      ? params.meta
      : undefined;
  const raw = meta && typeof meta.sideEffect === "string" ? meta.sideEffect : undefined;
  if (raw === "irreversible" || raw === "reversible" || raw === "none") return raw;
  return undefined;
}

function extractPromptText(params: JsonObject): string {
  if (!Array.isArray(params.prompt)) {
    throw new AcpRpcError(-32602, "session/prompt requires a prompt array");
  }
  const parts: string[] = [];
  for (const block of params.prompt) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  const text = parts.join("\n");
  if (text.trim().length === 0) {
    throw new AcpRpcError(-32602, "session/prompt requires non-empty text prompt content");
  }
  return text;
}

export class AcpServer {
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  private readonly version: string;
  private readonly rootDir: string;
  private readonly configPath?: string;
  private readonly generateSessionId: () => string;
  private readonly sessions = new Map<string, AcpSessionRecord>();
  private readonly pendingRequests = new Map<string, (message: JsonObject) => void>();
  private readonly inflight = new Set<Promise<void>>();
  private serverRequestSeq = 0;
  private pipeline?: AcpPipeline;

  constructor(private readonly options: AcpServerOptions = {}) {
    this.env = options.env ?? process.env;
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.version = options.version ?? "0.1.0";
    this.rootDir = path.resolve(
      options.rootDir ?? resolveAcpRootDir({ env: this.env, cwd: this.cwd }),
    );
    this.configPath = options.configPath;
    this.generateSessionId = options.generateSessionId ?? (() => generateAcpSessionId());
  }

  private send(message: JsonObject): void {
    this.options.send?.(message);
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  sendError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    this.send({
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    });
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  private sendSessionUpdate(sessionId: string, update: JsonObject): void {
    this.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  }

  async handleMessage(message: unknown): Promise<void> {
    const promise = this.processMessage(message);
    this.inflight.add(promise);
    try {
      await promise;
    } finally {
      this.inflight.delete(promise);
    }
  }

  private async processMessage(message: unknown): Promise<void> {
    if (!isRecord(message)) {
      this.sendError(null, -32600, "Invalid Request");
      return;
    }
    const hasMethod = typeof message.method === "string";
    if (!hasMethod) {
      // Response to a server-initiated request (session/request_permission).
      if (message.id !== undefined && ("result" in message || "error" in message)) {
        const key = String(message.id);
        const resolver = this.pendingRequests.get(key);
        if (resolver) {
          this.pendingRequests.delete(key);
          resolver(message);
        }
        return;
      }
      this.sendError(
        message.id !== undefined ? (message.id as JsonRpcId) : null,
        -32600,
        "Invalid Request",
      );
      return;
    }
    const method = message.method as string;
    const params = isRecord(message.params) ? message.params : {};
    const id = message.id;
    if (id === undefined || id === null) {
      await this.handleNotification(method, params);
      return;
    }
    try {
      const result = await this.handleRequest(method, params);
      this.sendResult(id as JsonRpcId, result);
    } catch (error) {
      if (error instanceof AcpRpcError) {
        this.sendError(id as JsonRpcId, error.code, error.message);
      } else {
        const messageText = error instanceof Error ? error.message : String(error);
        this.log(`acp internal error: ${messageText}`);
        this.sendError(id as JsonRpcId, -32603, messageText);
      }
    }
  }

  private async handleNotification(method: string, params: JsonObject): Promise<void> {
    if (method === "session/cancel") {
      const sessionId = asString(params.sessionId);
      if (sessionId) this.cancelSession(sessionId);
    }
    // Unknown notifications are ignored per JSON-RPC 2.0.
  }

  private cancelSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session?.active) return;
    session.active.cancelled = true;
    session.active.controller.abort();
  }

  private async handleRequest(method: string, params: JsonObject): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.handleInitialize(params);
      case "session/new":
        return this.handleSessionNew(params);
      case "session/load":
        return this.handleSessionLoad(params);
      case "session/prompt":
        return this.handleSessionPrompt(params);
      case "session/cancel": {
        const sessionId = asString(params.sessionId);
        if (sessionId) this.cancelSession(sessionId);
        return null;
      }
      default:
        throw new AcpRpcError(-32601, `Method not found: ${method}`);
    }
  }

  private handleInitialize(params: JsonObject): unknown {
    const requested = typeof params.protocolVersion === "number" ? params.protocolVersion : 1;
    return {
      protocolVersion: requested,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: false,
          text: true,
        },
      },
      agentInfo: {
        name: "likewater",
        title: "LikeWater",
        version: this.version,
      },
      authMethods: [],
    };
  }

  private createInitialMetadata(id: string, cwd: string): SessionMetadata {
    // (workspaceDir is the ACP session cwd; runs use it in-place.)
    const sessionDir = path.join(sessionsDir(this.env), id);
    const now = new Date().toISOString();
    const metadata: SessionMetadata = {
      id,
      traceId: "",
      taskId: "acp",
      createdAt: now,
      updatedAt: now,
      status: "idle",
      modelId: "unassigned",
      harnessId: "unassigned",
      turns: 0,
      costUsd: 0,
      traceFile: path.join(sessionDir, "trace.jsonl"),
      sessionFile: path.join(sessionDir, "session.json"),
      workspaceDir: cwd,
      summaryFile: path.join(sessionDir, "summary.md"),
      cwd,
    };
    ensureDir(sessionDir);
    writeJsonFileAtomic(path.join(sessionDir, "metadata.json"), metadata);
    fs.writeFileSync(
      metadata.summaryFile,
      `# Session Summary: ${id}\n\n- cwd: ${cwd}\n- status: idle\n- (no run yet)\n`,
      "utf8",
    );
    return metadata;
  }

  private handleSessionNew(params: JsonObject): unknown {
    const cwd = path.resolve(asString(params.cwd) ?? this.cwd);
    let id = this.generateSessionId();
    for (let attempt = 0; attempt < 5 && this.sessions.has(id); attempt += 1) {
      id = this.generateSessionId();
    }
    const metadata = this.createInitialMetadata(id, cwd);
    const record: AcpSessionRecord = {
      id,
      cwd,
      createdAt: metadata.createdAt,
      workspaceDir: cwd,
    };
    this.sessions.set(id, record);
    return { sessionId: id };
  }

  private handleSessionLoad(params: JsonObject): unknown {
    const sessionId = asString(params.sessionId);
    if (!sessionId) {
      throw new AcpRpcError(-32602, "session/load requires sessionId");
    }
    const sessionDir = path.join(sessionsDir(this.env), sessionId);
    const metadata = findSession(sessionId, this.env);
    const sessionJsonPath = path.join(sessionDir, "session.json");
    const hasSessionJson = fs.existsSync(sessionJsonPath);
    if (!metadata && !hasSessionJson) {
      throw new AcpRpcError(-32002, `Session not found: ${sessionId}`);
    }
    let state: ReturnType<typeof SessionStateSchema.parse> | undefined;
    if (hasSessionJson) {
      try {
        state = SessionStateSchema.parse(JSON.parse(fs.readFileSync(sessionJsonPath, "utf8")));
      } catch (error) {
        throw new AcpRpcError(
          -32002,
          `Session ${sessionId} is invalid: ${(error as Error).message}`,
        );
      }
    }
    const existing = this.sessions.get(sessionId);
    const cwd = metadata?.cwd ?? existing?.cwd ?? this.cwd;
    const workspaceDir =
      state?.workspaceDir ??
      existing?.workspaceDir ??
      (metadata?.workspaceDir && metadata.status !== "idle" && fs.existsSync(metadata.workspaceDir)
        ? metadata.workspaceDir
        : undefined);
    let pendingResumeFile: string | undefined;
    if (state && !(state.status === "finished" && state.outcome === "success")) {
      const taskFile = path.join(state.taskDir, "task.yaml");
      if (fs.existsSync(taskFile)) pendingResumeFile = sessionJsonPath;
    }
    const record: AcpSessionRecord = {
      id: sessionId,
      cwd,
      createdAt: metadata?.createdAt ?? existing?.createdAt ?? new Date().toISOString(),
      workspaceDir,
      sessionFile: hasSessionJson ? sessionJsonPath : metadata?.sessionFile,
      pendingResumeFile,
    };
    this.sessions.set(sessionId, record);
    return {
      sessionId,
      loadSession: true,
    };
  }

  private sideEffectForPrompt(session: AcpSessionRecord, params: JsonObject): AcpSideEffect {
    const fromParams = promptSideEffectFromParams(params);
    if (fromParams) return fromParams;
    if (session.pendingResumeFile) {
      try {
        const state = SessionStateSchema.parse(
          JSON.parse(fs.readFileSync(session.pendingResumeFile, "utf8")),
        );
        const taskFile = path.join(state.taskDir, "task.yaml");
        if (fs.existsSync(taskFile)) {
          const loaded = loadTaskFile(taskFile);
          if (loaded.task.sideEffect === "irreversible") return "irreversible";
          if (loaded.task.sideEffect === "none") return "none";
        }
      } catch {
        // Best-effort side-effect detection; defaults to reversible.
      }
    }
    return "reversible";
  }

  private async requestPermission(
    sessionId: string,
    session: AcpSessionRecord,
    text: string,
    signal: AbortSignal,
  ): Promise<{ allowed: boolean; toolCallId: string }> {
    const toolCallId = `permission-${Date.now()}-${randomBytes(2).toString("hex")}`;
    const toolCall = {
      toolCallId,
      title: `Run irreversible task: ${text.replace(/\s+/g, " ").slice(0, 100)}`,
      kind: "execute",
      status: "pending",
      rawInput: { text, sideEffect: "irreversible" },
    };
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      ...toolCall,
    });
    const requestId = `lw-${++this.serverRequestSeq}`;
    const response = await new Promise<JsonObject | undefined>((resolve) => {
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      let settled = false;
      const finish = (value: JsonObject | undefined) => {
        if (settled) return;
        settled = true;
        this.pendingRequests.delete(requestId);
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => finish(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingRequests.set(requestId, (message) => finish(message));
      this.send({
        jsonrpc: "2.0",
        id: requestId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall,
          options: PERMISSION_OPTIONS,
        },
      });
    });
    void session;
    if (!response || !("result" in response)) return { allowed: false, toolCallId };
    return { allowed: promptPermissionOutcome(response.result), toolCallId };
  }

  private markSessionRejected(sessionId: string): void {
    const metadataPath = path.join(sessionsDir(this.env), sessionId, "metadata.json");
    if (!fs.existsSync(metadataPath)) return;
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as SessionMetadata;
      metadata.status = "rejected";
      metadata.outcome = "rejected";
      metadata.updatedAt = new Date().toISOString();
      writeJsonFileAtomic(metadataPath, metadata);
    } catch {
      // Best-effort metadata update.
    }
  }

  private async handleSessionPrompt(params: JsonObject): Promise<unknown> {
    const sessionId = asString(params.sessionId);
    if (!sessionId) {
      throw new AcpRpcError(-32602, "session/prompt requires sessionId");
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new AcpRpcError(-32002, `Session not found: ${sessionId}`);
    }
    if (session.active) {
      throw new AcpRpcError(-32003, `Session ${sessionId} already has a running prompt`);
    }
    const text = extractPromptText(params);
    const sideEffect = this.sideEffectForPrompt(session, params);
    const active = { controller: new AbortController(), cancelled: false };
    session.active = active;
    const signal = active.controller.signal;
    try {
      if (sideEffect === "irreversible") {
        const permission = await this.requestPermission(sessionId, session, text, signal);
        if (signal.aborted) {
          return { stopReason: "cancelled" };
        }
        if (!permission.allowed) {
          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: permission.toolCallId,
            status: "failed",
            content: [{ type: "text", text: "Permission rejected" }],
          });
          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "Permission denied: the irreversible task was not run.",
            },
          });
          this.markSessionRejected(sessionId);
          return { stopReason: "refusal" };
        }
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: permission.toolCallId,
          status: "completed",
          content: [{ type: "text", text: "Approved" }],
        });
      }

      const context: AcpPromptRunContext = {
        text,
        sessionId,
        session: {
          id: session.id,
          cwd: session.cwd,
          createdAt: session.createdAt,
          workspaceDir: session.workspaceDir,
          sessionFile: session.sessionFile,
        },
        sideEffect,
        allowIrreversible: sideEffect === "irreversible",
        signal,
        onEvent: (event) => {
          if (signal.aborted) return;
          for (const update of sessionUpdatesForTraceEvent(event)) {
            if (signal.aborted) return;
            this.sendSessionUpdate(sessionId, update);
          }
        },
      };

      let runResult: AcpPromptRunResult;
      try {
        runResult =
          this.options.runPrompt !== undefined
            ? await this.options.runPrompt(context)
            : await this.executeDefaultPrompt(context);
      } catch (error) {
        if (signal.aborted) return { stopReason: "cancelled" };
        throw error;
      }
      if (signal.aborted) return { stopReason: "cancelled" };
      if (runResult.answer && runResult.answer.trim().length > 0) {
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: runResult.answer },
        });
      }
      return { stopReason: runResult.stopReason ?? "end_turn" };
    } finally {
      if (session.active === active) session.active = undefined;
    }
  }

  private getPipeline(): AcpPipeline {
    if (this.options.pipelineFactory) {
      return this.options.pipelineFactory(this.rootDir, this.env);
    }
    if (this.pipeline) return this.pipeline;
    const { env } = loadEffectiveEnv({
      rootDir: this.rootDir,
      env: this.env,
      configPath: this.configPath,
    });
    const fakeEnv = ["1", "true", "yes"].includes((env.LW_FAKE_MODEL ?? "").trim().toLowerCase());
    this.pipeline = new Pipeline({ rootDir: this.rootDir, env, fake: fakeEnv });
    return this.pipeline;
  }

  private async executeDefaultPrompt(context: AcpPromptRunContext): Promise<AcpPromptRunResult> {
    const pipeline = this.getPipeline();
    const session = this.sessions.get(context.sessionId) ?? {
      id: context.sessionId,
      cwd: context.session.cwd,
      createdAt: context.session.createdAt,
      workspaceDir: context.session.workspaceDir,
      sessionFile: context.session.sessionFile,
    };
    let result: RunResult | undefined;
    const baseOptions: PipelineRunOptions = {
      signal: context.signal,
      allowIrreversible: context.allowIrreversible,
      onEvent: context.onEvent,
    };
    if (session.pendingResumeFile) {
      const resumePath = session.pendingResumeFile;
      session.pendingResumeFile = undefined;
      result = await pipeline.run({
        ...baseOptions,
        resumePath,
        ...(session.workspaceDir ? { workspaceDir: session.workspaceDir } : {}),
      });
    } else {
      // ACP sessions run in-place against the session cwd (the target repository),
      // never copying the workspace to runs/<traceId>/workspace.
      const targetWorkspaceDir = session.cwd ?? session.workspaceDir;
      const textTask = createTextTaskDir({
        text: context.text,
        sideEffect: context.sideEffect,
      });
      // ACP working directories may carry an offline `solution/` fixture used by
      // the fake model (mirrors tasksets/<task>/solution); copy it next to task.yaml.
      if (session.cwd) {
        const solutionDir = path.join(session.cwd, "solution");
        if (fs.existsSync(solutionDir) && !fs.existsSync(path.join(textTask.taskDir, "solution"))) {
          fs.cpSync(solutionDir, path.join(textTask.taskDir, "solution"), { recursive: true });
        }
      }
      try {
        result = await pipeline.run({
          ...baseOptions,
          task: textTask.task,
          taskDir: textTask.taskDir,
          workspaceMode: "inPlace",
          ...(targetWorkspaceDir ? { workspaceDir: targetWorkspaceDir } : {}),
        });
      } finally {
        if (result) persistTextTaskDir(textTask.taskDir, result.runDir);
        fs.rmSync(textTask.taskDir, { recursive: true, force: true });
      }
    }
    if (!result) throw new Error("run failed without producing a result");
    const persisted = persistSession({
      result,
      env: this.env,
      sessionId: session.id,
    });
    session.workspaceDir = persisted.workspaceDir;
    session.sessionFile = persisted.sessionFile;
    session.pendingResumeFile = undefined;
    let answer: string | undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(persisted.sessionFile, "utf8")) as {
        messages?: Parameters<typeof lastAssistantAnswer>[0];
      };
      if (raw.messages) answer = lastAssistantAnswer(raw.messages);
    } catch {
      // Best-effort answer extraction.
    }
    if (answer === undefined && result.outcome !== "success") {
      answer = `Run finished with outcome ${result.outcome}.`;
    }
    return { answer, stopReason: "end_turn" };
  }

  async shutdown(): Promise<void> {
    for (const session of this.sessions.values()) {
      if (session.active) {
        session.active.cancelled = true;
        session.active.controller.abort();
      }
    }
    for (const [key, resolve] of this.pendingRequests) {
      this.pendingRequests.delete(key);
      resolve({ jsonrpc: "2.0", id: key, error: { code: -32800, message: "Cancelled" } });
    }
    await Promise.allSettled([...this.inflight]);
  }
}

export async function runAcp(options: AcpOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const parser = new JsonRpcFrameParser();
  const send = (message: JsonObject): void => {
    output.write(`${JSON.stringify(message)}\n`);
  };
  const log = (line: string): void => {
    errorOutput.write(`${line}\n`);
  };
  const server = new AcpServer({ ...options, send, log });

  const processRaw = (raw: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      server.sendError(null, -32700, "Parse error");
      return;
    }
    void server.handleMessage(parsed).catch((error: unknown) => {
      log(`acp message handler error: ${error instanceof Error ? error.message : String(error)}`);
    });
  };

  const onData = (chunk: Buffer | string): void => {
    for (const raw of parser.push(chunk)) processRaw(raw);
  };

  await new Promise<void>((resolve) => {
    let finished = false;
    const finish = async (): Promise<void> => {
      if (finished) return;
      finished = true;
      input.off("data", onData);
      for (const raw of parser.end()) processRaw(raw);
      await server.shutdown();
      resolve();
    };
    input.on("data", onData);
    input.on("end", () => {
      void finish();
    });
    input.on("error", (error) => {
      log(`acp stdin error: ${error.message}`);
      void finish();
    });
  });
}
