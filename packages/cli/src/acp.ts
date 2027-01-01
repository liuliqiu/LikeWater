import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcFrameParser, parseAcpFrames } from "@likewater/agents";
// Re-exported below for backward compatibility with existing CLI imports.
import {
  discoverRootDirUpwards,
  ensureDir,
  normalizeRootDir,
  type RunResult,
  redactSensitiveText,
  SessionStateSchema,
  type ToolApprovalHandler,
  type TraceEvent,
  writeJsonFileAtomic,
} from "@likewater/core";
import { loadTaskFile, Pipeline, type PipelineRunOptions } from "@likewater/meta";
import { loadModelsConfigWithOverrides } from "@likewater/models";
import { loadEffectiveEnv, resolvePersonalConfigDir } from "./config.js";
import {
  findSession,
  listSessionMetadata,
  persistSession,
  type SessionMetadata,
  sessionsDir,
} from "./sessions.js";
import { createTextTaskDir, persistTextTaskDir } from "./text-task.js";
import { lastAssistantAnswer } from "./tui.js";

export { JsonRpcFrameParser, parseAcpFrames };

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
  /** User prompt text (original, without merged workspace instructions). */
  text: string;
  /** Task input sent to the pipeline (workspace/client instructions merged with text). */
  inputText: string;
  /** Merged AGENTS.md / client-provided instructions, if any. */
  instructions?: string;
  sessionId: string;
  session: AcpSessionInfo;
  sideEffect: AcpSideEffect;
  allowIrreversible: boolean;
  signal: AbortSignal;
  onEvent: (event: TraceEvent) => void;
  /** Per-tool approval handler (wired when the session is in "ask" mode). */
  onToolApproval?: ToolApprovalHandler;
}

export interface AcpPromptRunResult {
  answer?: string;
  /** Per-assistant-turn answer chunks (preferred over a single answer). */
  answers?: string[];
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
  /** How long to wait for session/request_permission before treating it as denied. */
  permissionTimeoutMs?: number;
}

/** Maximum characters of AGENTS.md / injected instructions merged into task input. */
export const MAX_ACP_INSTRUCTIONS_CHARS = 24 * 1024;
const DEFAULT_PERMISSION_TIMEOUT_MS = 120_000;

export interface AcpOptions extends Omit<AcpServerOptions, "send" | "log"> {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
}

interface AcpSessionRecord extends AcpSessionInfo {
  pendingResumeFile?: string;
  title?: string;
  /** Instructions injected by the ACP client at session/new. */
  instructions?: string;
  /** Model override set via session/set_model for subsequent prompts. */
  modelId?: string;
  /** Canonical mode id ("default"/"ask"/"auto"/"plan"). */
  mode?: string;
  /** Raw mode config-option value last selected (one of ACP_MODE_CONFIG_OPTIONS). */
  modeOptionValue?: string;
  /** Auto-approve mutating tools + irreversible tasks (set_mode auto). */
  autoApprove?: boolean;
  /** Ask session/request_permission before each mutating tool call. */
  toolApproval?: boolean;
  /** Read-only/plan mode: reject mutating tools without applying them. */
  denyMutating?: boolean;
  /** Client selected allow_always during this session. */
  alwaysAllow?: boolean;
  /** Client selected reject_always during this session. */
  alwaysReject?: boolean;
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

function commandSummaryFor(args: Record<string, unknown> | undefined, fallback: string): string {
  const cmd =
    args && typeof args.cmd === "string"
      ? args.cmd
      : args && typeof args.command === "string"
        ? args.command
        : fallback;
  return `$ ${cmd}`;
}

function truncateText(text: string, max = 4000): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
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
    const command = commandSummaryFor(args, event.args);
    const output = event.output ? `\n${truncateText(event.output)}` : "";
    return [{ type: "text", text: `${command}${output}` }];
  }
  if (name === "read_file" || name === "list_dir" || name === "glob" || name === "grep") {
    const summary = event.output ? truncateText(event.output) : `${name} completed`;
    return [{ type: "text", text: summary }];
  }
  return [{ type: "text", text: event.output ? truncateText(event.output) : `${name} completed` }];
}

function toolRawOutputForCalled(event: Extract<TraceEvent, { type: "tool.called" }>): unknown {
  if (event.output !== undefined) return { ok: event.ok, output: event.output };
  if (event.ok) return { ok: true };
  return { ok: false, error: event.error ?? "failed" };
}

/**
 * Convert a LikeWater trace event into ACP `session/update` payloads.
 * `tool.called` yields a `tool_call` (in_progress) followed by `tool_call_update`
 * (completed/failed) with diff/text content; `tool.rejected` yields a failed tool call.
 */
export function sessionUpdatesForTraceEvent(event: TraceEvent): JsonObject[] {
  if (event.type === "tool.called") {
    const toolCallId = event.toolCallId ?? `tool-${event.seq}`;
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
        rawOutput: toolRawOutputForCalled(event),
      },
    ];
  }
  if (event.type === "tool.rejected") {
    const toolCallId = event.toolCallId ?? `tool-${event.seq}`;
    const args = event.args ? toolArgObject(event.args) : undefined;
    return [
      {
        sessionUpdate: "tool_call",
        toolCallId,
        title: toolTitle(event.name, args, event.args ?? ""),
        kind: toolKind(event.name),
        status: "pending",
        ...((args ?? event.args) ? { rawInput: args ?? event.args } : {}),
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        content: [{ type: "text", text: `Tool rejected: ${event.reason}` }],
        rawOutput: { ok: false, rejected: true, reason: event.reason },
      },
    ];
  }
  return [];
}

export const PERMISSION_OPTIONS: AcpPermissionOption[] = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
];

/**
 * ACP config option shapes compatible with Orca 1.4.308's client schema
 * (see `session/new`, `session/load` and `session/set_config_option`).
 */
export interface AcpConfigOptionChoice {
  value: string;
  name: string;
  description?: string | null;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: "select";
  currentValue: string;
  options: AcpConfigOptionChoice[];
}

export const ACP_MODE_CONFIG_ID = "mode";
export const ACP_MODEL_CONFIG_ID = "model";

/**
 * Mode option values Orca (Kimi slot) and other ACP clients send:
 * - `default`: normal permissions (ask before irreversible tasks)
 * - `yolo`: auto-approve tools/irreversible tasks
 * - `auto`: full access (auto-approve tools/irreversible tasks)
 * - `plan`: read-only, mutating tools rejected
 * - `ask`: per-tool `session/request_permission`
 */
export const ACP_MODE_CONFIG_OPTIONS: AcpConfigOptionChoice[] = [
  {
    value: "default",
    name: "Ask",
    description: "Normal permissions: prompt before irreversible tasks",
  },
  {
    value: "yolo",
    name: "Auto",
    description: "Auto-approve tool calls and irreversible tasks",
  },
  {
    value: "auto",
    name: "Full access",
    description: "Auto-approve all tool calls (full access)",
  },
  {
    value: "plan",
    name: "Plan",
    description: "Read-only plan mode; mutating tools are rejected",
  },
  {
    value: "ask",
    name: "Ask per tool",
    description: "Prompt for permission before each mutating tool call",
  },
];

export interface AcpPermissionDecision {
  allowed: boolean;
  optionId?: string;
  cancelled: boolean;
  /** True when the selected option is allow_always / reject_always. */
  always?: boolean;
  /** True when the client response was malformed/unknown/timeout. */
  unknown?: boolean;
}

/**
 * Interpret a `session/request_permission` response from the client.
 * Accepts both the ACP shape `{ outcome: { outcome: "selected", optionId } }` /
 * `{ outcome: { outcome: "cancelled" } }` and the legacy `{ outcome: "selected", optionId }`.
 * Unknown option ids or malformed responses are treated as denied (never auto-allow).
 */
export function parsePermissionOutcome(
  result: unknown,
  options: Array<{ optionId: string; kind?: string }> = PERMISSION_OPTIONS,
): AcpPermissionDecision {
  if (!isRecord(result)) return { allowed: false, cancelled: false, unknown: true };
  const outcome = result.outcome;
  let optionId: string | undefined;
  let cancelled = false;
  if (isRecord(outcome)) {
    if (outcome.outcome === "cancelled") cancelled = true;
    else if (outcome.outcome === "selected" && typeof outcome.optionId === "string") {
      optionId = outcome.optionId;
    } else return { allowed: false, cancelled: false, unknown: true };
  } else if (outcome === "cancelled") {
    cancelled = true;
  } else if (outcome === "selected" && typeof result.optionId === "string") {
    optionId = result.optionId;
  } else if (typeof result.optionId === "string") {
    optionId = result.optionId;
  } else if (outcome === "selected") {
    return { allowed: false, cancelled: false, unknown: true };
  }
  if (cancelled) return { allowed: false, cancelled: true };
  if (!optionId) return { allowed: false, cancelled: false, unknown: true };
  const known = options.find((option) => option.optionId === optionId);
  if (options.length > 0 && !known) {
    // Unknown option ids are treated as a denial rather than silently allowed.
    return { allowed: false, optionId, cancelled: false, unknown: true };
  }
  const kind = known?.kind;
  const normalized = optionId.toLowerCase();
  if (kind === "reject_once" || kind === "reject_always") {
    return {
      allowed: false,
      optionId,
      cancelled: false,
      always: kind === "reject_always" ? true : undefined,
    };
  }
  if (kind === "allow_once" || kind === "allow_always") {
    return {
      allowed: true,
      optionId,
      cancelled: false,
      always: kind === "allow_always" ? true : undefined,
    };
  }
  if (normalized.includes("reject") || normalized.includes("deny")) {
    return {
      allowed: false,
      optionId,
      cancelled: false,
      ...(normalized.includes("always") ? { always: true } : {}),
    };
  }
  if (normalized.includes("allow") || normalized.includes("approve")) {
    return {
      allowed: true,
      optionId,
      cancelled: false,
      ...(normalized.includes("always") ? { always: true } : {}),
    };
  }
  return { allowed: false, optionId, cancelled: false, unknown: true };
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

/** Extract free-form instructions injected by an ACP client (Orca / editors). */
function extractSessionInstructions(params: JsonObject): string | undefined {
  const candidates: unknown[] = [
    params.instructions,
    params.systemPrompt,
    params.system_prompt,
    params.context,
    isRecord(params._meta) ? params._meta.instructions : undefined,
    isRecord(params.meta) ? params.meta.instructions : undefined,
  ];
  const parts: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      parts.push(candidate.trim());
    } else if (Array.isArray(candidate)) {
      for (const item of candidate) {
        if (typeof item === "string" && item.trim().length > 0) parts.push(item.trim());
        else if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
          if (item.text.trim().length > 0) parts.push(item.text.trim());
        }
      }
    } else if (isRecord(candidate)) {
      for (const key of ["instructions", "systemPrompt", "system_prompt", "text"]) {
        const nested = candidate[key];
        if (typeof nested === "string" && nested.trim().length > 0) {
          parts.push(nested.trim());
          break;
        }
      }
    }
  }
  if (parts.length === 0) return undefined;
  return truncateInstructions(parts.join("\n\n"));
}

function truncateInstructions(text: string): string {
  if (text.length <= MAX_ACP_INSTRUCTIONS_CHARS) return text;
  return `${text.slice(0, MAX_ACP_INSTRUCTIONS_CHARS)}\n…[instructions truncated]`;
}

/**
 * Read workspace instructions for an ACP prompt from (in priority order):
 * env `LW_ACP_INSTRUCTIONS`, env `LW_ACP_INSTRUCTIONS_FILE`, `<cwd>/AGENTS.md`,
 * `<cwd>/.likewater/AGENTS.md`. Combined with client-injected instructions and
 * truncated to MAX_ACP_INSTRUCTIONS_CHARS.
 */
export function loadAcpInstructions(input: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  clientInstructions?: string;
}): string | undefined {
  const parts: string[] = [];
  const env = input.env ?? process.env;
  if (input.clientInstructions && input.clientInstructions.trim().length > 0) {
    parts.push(input.clientInstructions.trim());
  }
  const envInstructions = env.LW_ACP_INSTRUCTIONS;
  if (typeof envInstructions === "string" && envInstructions.trim().length > 0) {
    parts.push(envInstructions.trim());
  }
  const envFile = env.LW_ACP_INSTRUCTIONS_FILE;
  if (typeof envFile === "string" && envFile.trim().length > 0) {
    const filePath = path.resolve(envFile.trim());
    if (fs.existsSync(filePath)) {
      try {
        const content = fs.readFileSync(filePath, "utf8").trim();
        if (content.length > 0) parts.push(`# Instructions (${filePath})\n${content}`);
      } catch {
        // Ignore unreadable instruction file.
      }
    }
  }
  if (input.cwd) {
    for (const rel of ["AGENTS.md", path.join(".likewater", "AGENTS.md")]) {
      const filePath = path.join(input.cwd, rel);
      if (!fs.existsSync(filePath)) continue;
      try {
        const content = fs.readFileSync(filePath, "utf8").trim();
        if (content.length > 0) parts.push(`# Workspace instructions (${rel})\n${content}`);
      } catch {
        // Ignore unreadable AGENTS.md.
      }
    }
  }
  if (parts.length === 0) return undefined;
  return truncateInstructions(parts.join("\n\n"));
}

/** Merge workspace instructions into the task input without dropping the user task. */
export function buildAcpTaskInput(text: string, instructions?: string): string {
  if (!instructions || instructions.trim().length === 0) return text;
  const capped = truncateInstructions(instructions.trim());
  return `<instructions>\n${capped}\n</instructions>\n\n${text}`;
}

/**
 * Resolve a client-supplied mode string into the canonical LikeWater mode
 * ("default" | "ask" | "auto" | "plan") and the stable config-option value
 * reported back in `configOptions` currentValue.
 *
 * Mapping (Orca Kimi slot + ACP clients):
 * - default / normal   -> normal permissions (prompt only for irreversible tasks)
 * - ask                -> per-tool session/request_permission
 * - yolo / auto / bypass -> auto-approve tools + irreversible tasks
 * - plan / read-only   -> read-only, mutating tools rejected
 */
export function resolveModeSelection(
  raw: string,
): { mode: string; optionValue: string } | undefined {
  const value = raw.trim().toLowerCase();
  if (value === "default" || value === "normal") return { mode: "default", optionValue: "default" };
  if (value === "ask" || value === "approval" || value === "interactive") {
    return { mode: "ask", optionValue: "ask" };
  }
  if (value === "yolo") return { mode: "auto", optionValue: "yolo" };
  if (value === "auto" || value === "bypass") return { mode: "auto", optionValue: "auto" };
  if (value === "plan" || value === "read-only" || value === "readonly") {
    return { mode: "plan", optionValue: "plan" };
  }
  return undefined;
}

function extractPromptInstructions(params: JsonObject): string | undefined {
  return extractSessionInstructions(params);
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
  private modelCatalogCache:
    | { choices: AcpConfigOptionChoice[]; defaultModelId?: string }
    | undefined;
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
    this.options.log?.(redactSensitiveText(line));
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
      case "session/resume":
        return this.handleSessionLoad(params);
      case "session/list":
        return this.handleSessionList(params);
      case "session/prompt":
        return this.handleSessionPrompt(params);
      case "session/cancel": {
        const sessionId = asString(params.sessionId);
        if (sessionId) this.cancelSession(sessionId);
        return null;
      }
      case "session/close":
        return this.handleSessionClose(params);
      case "session/delete":
        return this.handleSessionDelete(params);
      case "session/set_model":
      case "session/setModel":
        return this.handleSessionSetModel(params);
      case "session/set_mode":
      case "session/setMode":
        return this.handleSessionSetMode(params);
      case "session/set_config_option":
      case "session/setConfigOption":
        return this.handleSessionSetConfigOption(params);
      case "session/title":
        return this.handleSessionTitle(params);
      case "session/update":
        // Server-to-client notification; tolerate a client echo as a no-op.
        return null;
      case "session/fork":
        throw new AcpRpcError(
          -32601,
          "Method not supported: session/fork (use `likewater fork <sessionId>` instead)",
        );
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
        sessionCapabilities: {
          list: {},
          resume: {},
          close: {},
          delete: {},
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
    const instructions = extractSessionInstructions(params);
    const title = asString(params.title);
    const record: AcpSessionRecord = {
      id,
      cwd,
      createdAt: metadata.createdAt,
      workspaceDir: cwd,
      mode: "default",
      modeOptionValue: "default",
      ...(title ? { title } : {}),
      ...(instructions ? { instructions } : {}),
    };
    if (title) this.persistSessionTitle(id, title);
    this.sessions.set(id, record);
    return { sessionId: id, configOptions: this.buildConfigOptions(record) };
  }

  /**
   * Configured models for the `model` config option (empty when the root has no
   * readable models.yaml). Cached per server instance.
   */
  private modelCatalog(): { choices: AcpConfigOptionChoice[]; defaultModelId?: string } {
    if (this.modelCatalogCache !== undefined) return this.modelCatalogCache;
    const modelsPath = path.join(this.rootDir, "models", "models.yaml");
    if (!fs.existsSync(modelsPath)) {
      this.modelCatalogCache = { choices: [] };
      return this.modelCatalogCache;
    }
    try {
      const loaded = loadModelsConfigWithOverrides(modelsPath, { rootDir: this.rootDir });
      const choices = loaded.config.models.map((model) => ({
        value: model.id,
        name: model.id,
        description: model.tier ? `${model.tier} tier` : null,
      }));
      const strong = loaded.config.models.find((model) => model.tier === "strong");
      this.modelCatalogCache = {
        choices,
        ...(strong
          ? { defaultModelId: strong.id }
          : choices[0]
            ? { defaultModelId: choices[0].value }
            : {}),
      };
    } catch (error) {
      this.log(`acp configOptions: could not read models.yaml: ${(error as Error).message}`);
      this.modelCatalogCache = { choices: [] };
    }
    return this.modelCatalogCache;
  }

  private configuredModelOptions(): AcpConfigOptionChoice[] {
    return this.modelCatalog().choices;
  }

  private configuredModelIds(): string[] {
    return this.configuredModelOptions().map((option) => option.value);
  }

  /** Current effective default model: session override, else first strong model, else first model. */
  private effectiveDefaultModel(session?: AcpSessionRecord): string | undefined {
    const { choices, defaultModelId } = this.modelCatalog();
    if (choices.length === 0) return undefined;
    const ids = choices.map((option) => option.value);
    if (session?.modelId && ids.includes(session.modelId)) return session.modelId;
    return defaultModelId ?? ids[0];
  }

  /**
   * Build the ACP `configOptions` array (Orca 1.4.308 schema) for a session:
   * always a `mode` select option, plus a `model` select option when models.yaml
   * defines models. Current values reflect the session's live mode/model state.
   */
  private buildConfigOptions(session?: AcpSessionRecord): AcpConfigOption[] {
    const modeValue =
      session?.modeOptionValue ??
      (session?.mode ? (resolveModeSelection(session.mode)?.optionValue ?? "default") : "default");
    const options: AcpConfigOption[] = [
      {
        id: ACP_MODE_CONFIG_ID,
        name: "Mode",
        description: "Permission mode for tool calls (default: ask before irreversible tasks)",
        category: "mode",
        type: "select",
        currentValue: modeValue,
        options: ACP_MODE_CONFIG_OPTIONS,
      },
    ];
    const modelChoices = this.configuredModelOptions();
    if (modelChoices.length > 0) {
      const currentModel = this.effectiveDefaultModel(session) ?? modelChoices[0].value;
      options.push({
        id: ACP_MODEL_CONFIG_ID,
        name: "Model",
        description: "LikeWater model used for this session",
        category: "model",
        type: "select",
        currentValue: currentModel,
        options: modelChoices,
      });
    }
    return options;
  }

  private applySessionMode(
    session: AcpSessionRecord,
    resolved: { mode: string; optionValue: string },
  ): void {
    session.mode = resolved.mode;
    session.modeOptionValue = resolved.optionValue;
    session.autoApprove = resolved.mode === "auto";
    session.denyMutating = resolved.mode === "plan";
    session.toolApproval = resolved.mode === "ask";
    if (resolved.mode !== "auto") {
      session.alwaysAllow = false;
      session.alwaysReject = false;
    }
  }

  private emitConfigOptionsUpdate(
    sessionId: string,
    session?: AcpSessionRecord,
  ): AcpConfigOption[] {
    const configOptions = this.buildConfigOptions(session);
    if (session) {
      this.sendSessionUpdate(sessionId, {
        sessionUpdate: "config_option_update",
        configOptions,
      });
    }
    return configOptions;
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
    const workspaceDir =
      state?.workspaceDir ??
      existing?.workspaceDir ??
      (metadata?.workspaceDir && metadata.status !== "idle" && fs.existsSync(metadata.workspaceDir)
        ? metadata.workspaceDir
        : undefined);
    const cwd = metadata?.cwd ?? existing?.cwd ?? workspaceDir ?? this.cwd;
    if (workspaceDir && !fs.existsSync(workspaceDir)) {
      this.log(
        `acp session/load: workspace for ${sessionId} no longer exists (${workspaceDir}); using it as-is`,
      );
    }
    let pendingResumeFile: string | undefined;
    if (state && !(state.status === "finished" && state.outcome === "success")) {
      const taskFile = path.join(state.taskDir, "task.yaml");
      if (fs.existsSync(taskFile)) pendingResumeFile = sessionJsonPath;
    }
    const instructions = extractSessionInstructions(params) ?? existing?.instructions ?? undefined;
    const record: AcpSessionRecord = {
      id: sessionId,
      cwd,
      createdAt: metadata?.createdAt ?? existing?.createdAt ?? new Date().toISOString(),
      workspaceDir,
      sessionFile: hasSessionJson ? sessionJsonPath : metadata?.sessionFile,
      pendingResumeFile,
      mode: existing?.mode ?? "default",
      modeOptionValue: existing?.modeOptionValue ?? "default",
      ...(metadata?.title ? { title: metadata.title } : {}),
      ...(existing?.title ? { title: existing.title } : {}),
      ...(existing?.modelId ? { modelId: existing.modelId } : {}),
      ...(existing?.autoApprove !== undefined ? { autoApprove: existing.autoApprove } : {}),
      ...(existing?.toolApproval !== undefined ? { toolApproval: existing.toolApproval } : {}),
      ...(existing?.denyMutating !== undefined ? { denyMutating: existing.denyMutating } : {}),
      ...(instructions ? { instructions } : {}),
    };
    this.sessions.set(sessionId, record);
    // Replay the existing conversation as updates so clients rebuilding UI see history.
    if (state && state.messages.length > 0) {
      for (const message of state.messages) {
        if (message.role === "user" && message.content.trim().length > 0) {
          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: message.content },
          });
        } else if (message.role === "assistant" && message.content.trim().length > 0) {
          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: message.content },
          });
        }
      }
    }
    return {
      sessionId,
      loadSession: true,
      configOptions: this.buildConfigOptions(record),
      ...(metadata?.title ? { title: metadata.title } : {}),
      ...(workspaceDir ? { cwd } : {}),
    };
  }

  private handleSessionList(params: JsonObject): unknown {
    const cwdFilter = asString(params.cwd);
    const limitRaw = typeof params.limit === "number" && params.limit > 0 ? params.limit : 50;
    const limit = Math.min(limitRaw, 200);
    const entries = listSessionMetadata(this.env)
      .filter((meta) => {
        if (!cwdFilter) return true;
        const resolved = path.resolve(cwdFilter);
        return (
          (meta.cwd && path.resolve(meta.cwd) === resolved) ||
          path.resolve(meta.workspaceDir) === resolved
        );
      })
      .slice(0, limit)
      .map((meta) => ({
        sessionId: meta.id,
        id: meta.id,
        cwd: meta.cwd ?? meta.workspaceDir,
        ...(meta.title ? { title: meta.title } : {}),
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        status: meta.status,
        outcome: meta.outcome,
        ...(meta.pauseReason ? { pauseReason: meta.pauseReason } : {}),
        modelId: meta.modelId,
        harnessId: meta.harnessId,
        turns: meta.turns,
        costUsd: meta.costUsd,
      }));
    return { sessions: entries };
  }

  private requireSession(
    params: JsonObject,
    method: string,
    optional = false,
  ): AcpSessionRecord | undefined {
    const sessionId = asString(params.sessionId);
    if (!sessionId) {
      if (optional) return undefined;
      throw new AcpRpcError(-32602, `${method} requires sessionId`);
    }
    const session = this.sessions.get(sessionId);
    if (!session && !optional) {
      throw new AcpRpcError(-32002, `Session not found: ${sessionId}`);
    }
    return session;
  }

  private handleSessionClose(params: JsonObject): unknown {
    const sessionId = asString(params.sessionId);
    if (!sessionId) {
      throw new AcpRpcError(-32602, "session/close requires sessionId");
    }
    const session = this.sessions.get(sessionId);
    if (session?.active) this.cancelSession(sessionId);
    this.sessions.delete(sessionId);
    return { closed: true, sessionId };
  }

  private handleSessionDelete(params: JsonObject): unknown {
    const sessionId = asString(params.sessionId);
    if (!sessionId) {
      throw new AcpRpcError(-32602, "session/delete requires sessionId");
    }
    // Refuse path traversal-style ids before touching the filesystem.
    if (
      sessionId.includes("/") ||
      sessionId.includes("\\") ||
      sessionId === ".." ||
      sessionId === "."
    ) {
      throw new AcpRpcError(-32602, `Invalid sessionId: ${sessionId}`);
    }
    const existing = this.sessions.get(sessionId);
    if (existing?.active) this.cancelSession(sessionId);
    const dir = path.join(sessionsDir(this.env), sessionId);
    const found = findSession(sessionId, this.env);
    if (!found && !fs.existsSync(dir)) {
      throw new AcpRpcError(-32002, `Session not found: ${sessionId}`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    this.sessions.delete(sessionId);
    return { deleted: true, sessionId };
  }

  private handleSessionSetModel(params: JsonObject): unknown {
    const modelObj = isRecord(params.model) ? params.model : undefined;
    const modelId =
      asString(params.modelId) ??
      (typeof params.model === "string" ? asString(params.model) : undefined) ??
      (modelObj ? (asString(modelObj.id) ?? asString(modelObj.modelId)) : undefined) ??
      asString(params.value);
    if (!modelId) {
      throw new AcpRpcError(-32602, "session/set_model requires modelId");
    }
    const known = this.configuredModelIds();
    if (known.length > 0 && !known.includes(modelId)) {
      throw new AcpRpcError(
        -32602,
        `Unknown modelId "${modelId}". Configured models: ${known.join(", ")}`,
      );
    }
    const session = this.requireSession(params, "session/set_model", true);
    if (session) session.modelId = modelId;
    const configOptions = this.emitConfigOptionsUpdate(params.sessionId as string, session);
    return {
      modelId,
      applied: Boolean(session),
      ...(known.length > 0 ? { availableModels: known } : {}),
      configOptions,
    };
  }

  private handleSessionSetMode(params: JsonObject): unknown {
    const modeRaw = asString(params.mode) ?? asString(params.modeId) ?? asString(params.value);
    if (!modeRaw) {
      throw new AcpRpcError(-32602, "session/set_mode requires mode");
    }
    const resolved = resolveModeSelection(modeRaw);
    if (!resolved) {
      throw new AcpRpcError(
        -32602,
        `Unknown mode "${modeRaw}". Supported modes: default, ask, yolo, auto, plan`,
      );
    }
    const session = this.requireSession(params, "session/set_mode", true);
    if (session) this.applySessionMode(session, resolved);
    const configOptions = this.emitConfigOptionsUpdate(params.sessionId as string, session);
    return {
      mode: resolved.mode,
      modeOptionValue: resolved.optionValue,
      applied: Boolean(session),
      configOptions,
    };
  }

  /**
   * Handle `session/set_config_option` in the shape Orca 1.4.308 sends
   * (`{ sessionId, configId, value, type? }`), while staying compatible with
   * ACP spec (`configId`) and legacy LikeWater params (`key` / `optionId`).
   * Returns the full canonical `configOptions` array so clients can confirm
   * the updated `currentValue`.
   */
  private handleSessionSetConfigOption(params: JsonObject): unknown {
    const configId = asString(params.configId) ?? asString(params.optionId) ?? asString(params.key);
    if (!configId) {
      throw new AcpRpcError(-32602, "session/set_config_option requires configId");
    }
    const value = params.value !== undefined ? params.value : params.optionValue;
    if (value === undefined) {
      throw new AcpRpcError(-32602, "session/set_config_option requires value");
    }
    const session = this.requireSession(params, "session/set_config_option", true);
    const lower = configId.toLowerCase();
    if (lower === ACP_MODE_CONFIG_ID || lower === "permission_mode") {
      const raw = typeof value === "string" ? value : value === true ? "yolo" : "";
      const resolved = resolveModeSelection(raw);
      if (!resolved) {
        throw new AcpRpcError(
          -32602,
          `Unknown mode value "${String(value)}". Supported values: ${ACP_MODE_CONFIG_OPTIONS.map((o) => o.value).join(", ")}`,
        );
      }
      if (session) this.applySessionMode(session, resolved);
      const configOptions = this.emitConfigOptionsUpdate(params.sessionId as string, session);
      return {
        configId,
        key: configId,
        value,
        applied: Boolean(session),
        configOptions,
      };
    }
    if (lower === ACP_MODEL_CONFIG_ID || lower === "model_id") {
      const modelId = typeof value === "string" ? value.trim() : "";
      const known = this.configuredModelIds();
      if (!modelId) {
        throw new AcpRpcError(-32602, "session/set_config_option model requires a model id");
      }
      if (known.length > 0 && !known.includes(modelId)) {
        throw new AcpRpcError(
          -32602,
          `Unknown modelId "${modelId}". Configured models: ${known.join(", ")}`,
        );
      }
      if (session) session.modelId = modelId;
      const configOptions = this.emitConfigOptionsUpdate(params.sessionId as string, session);
      return {
        configId,
        key: configId,
        value,
        applied: Boolean(session),
        configOptions,
      };
    }
    if (lower === "auto_approve" || lower === "yolo") {
      const enabled = value === true || value === "true" || value === "1" || value === "auto";
      if (session) {
        this.applySessionMode(session, {
          mode: enabled ? "auto" : "default",
          optionValue: enabled ? "yolo" : "default",
        });
      }
      const configOptions = this.emitConfigOptionsUpdate(params.sessionId as string, session);
      return {
        configId,
        key: configId,
        value,
        applied: Boolean(session),
        configOptions,
      };
    }
    throw new AcpRpcError(-32602, `Unknown config option "${configId}"`);
  }

  private handleSessionTitle(params: JsonObject): unknown {
    const sessionId = asString(params.sessionId);
    if (!sessionId) {
      throw new AcpRpcError(-32602, "session/title requires sessionId");
    }
    const title = asString(params.title) ?? asString(params.name) ?? "";
    if (!title) {
      throw new AcpRpcError(-32602, "session/title requires a non-empty title");
    }
    const session = this.sessions.get(sessionId);
    if (session) session.title = title;
    const persisted = this.persistSessionTitle(sessionId, title);
    if (!session && !persisted) {
      throw new AcpRpcError(-32002, `Session not found: ${sessionId}`);
    }
    return { sessionId, title, persisted };
  }

  private persistSessionTitle(sessionId: string, title: string): boolean {
    const metadataPath = path.join(sessionsDir(this.env), sessionId, "metadata.json");
    if (!fs.existsSync(metadataPath)) return false;
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as SessionMetadata;
      metadata.title = title;
      metadata.updatedAt = new Date().toISOString();
      writeJsonFileAtomic(metadataPath, metadata);
      return true;
    } catch {
      return false;
    }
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

  private permissionTimeoutMs(): number {
    const raw = this.options.permissionTimeoutMs;
    return typeof raw === "number" && raw > 0 ? raw : DEFAULT_PERMISSION_TIMEOUT_MS;
  }

  /**
   * Send a `session/request_permission` request to the ACP client and wait for
   * its response (selected option, cancelled, malformed, timeout or abort all
   * resolve to a decision — never hangs a prompt).
   */
  private async requestPermission(input: {
    sessionId: string;
    signal: AbortSignal;
    toolCall: JsonObject;
  }): Promise<AcpPermissionDecision> {
    const { sessionId, signal, toolCall } = input;
    const requestId = `lw-${++this.serverRequestSeq}`;
    const timeoutMs = this.permissionTimeoutMs();
    const response = await new Promise<JsonObject | undefined>((resolve) => {
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        this.log(`acp permission request ${requestId} timed out after ${timeoutMs}ms; denying`);
        finish(undefined);
      }, timeoutMs);
      const finish = (value: JsonObject | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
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
    if (!response) return { allowed: false, cancelled: signal.aborted, unknown: true };
    if (!("result" in response)) {
      // Client returned a JSON-RPC error: treat as denied.
      this.log(`acp permission request ${requestId} failed: ${JSON.stringify(response.error)}`);
      return { allowed: false, cancelled: false, unknown: true };
    }
    return parsePermissionOutcome(response.result, PERMISSION_OPTIONS);
  }

  private async requestTaskPermission(
    sessionId: string,
    session: AcpSessionRecord,
    text: string,
    signal: AbortSignal,
  ): Promise<{ allowed: boolean; toolCallId: string; denied: boolean; cancelled: boolean }> {
    const toolCallId = `permission-${Date.now()}-${randomBytes(2).toString("hex")}`;
    const toolCall = {
      toolCallId,
      title: `Run irreversible task: ${text.replace(/\s+/g, " ").slice(0, 100)}`,
      kind: "execute",
      status: "pending",
      rawInput: { text, sideEffect: "irreversible" },
    };
    if (session.alwaysAllow) {
      return { allowed: true, toolCallId, denied: false, cancelled: false };
    }
    if (session.alwaysReject) {
      this.sendSessionUpdate(sessionId, { sessionUpdate: "tool_call", ...toolCall });
      return { allowed: false, toolCallId, denied: true, cancelled: false };
    }
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      ...toolCall,
    });
    const decision = await this.requestPermission({ sessionId, signal, toolCall });
    if (decision.allowed) {
      if (decision.always) session.alwaysAllow = true;
      return { allowed: true, toolCallId, denied: false, cancelled: false };
    }
    if (decision.always) session.alwaysReject = true;
    return {
      allowed: false,
      toolCallId,
      denied: !signal.aborted && !decision.cancelled,
      cancelled: signal.aborted || decision.cancelled,
    };
  }

  /**
   * Per-tool approval handler wired into the runtime when a session is in "ask"
   * mode (or when the client requires tool-level approval). Each mutating tool
   * call sends `session/request_permission` with the tool call details.
   */
  private async requestToolPermission(
    sessionId: string,
    session: AcpSessionRecord,
    request: {
      toolName: string;
      args: unknown;
      toolCallId?: string;
      sideEffect?: "none" | "reversible" | "irreversible";
    },
    signal: AbortSignal,
  ): Promise<boolean> {
    if (session.autoApprove || session.alwaysAllow) return true;
    if (session.denyMutating) return false;
    if (session.alwaysReject) return false;
    if (signal.aborted) return false;
    const toolCallId = request.toolCallId ?? `tool-${Date.now()}-${randomBytes(2).toString("hex")}`;
    const rawInput =
      typeof request.args === "object" && request.args !== null && !Array.isArray(request.args)
        ? (request.args as JsonObject)
        : request.args;
    const toolCall: JsonObject = {
      toolCallId,
      title: toolTitle(request.toolName, isRecord(rawInput) ? rawInput : undefined, ""),
      kind: toolKind(request.toolName),
      status: "pending",
      rawInput,
    };
    const decision = await this.requestPermission({ sessionId, signal, toolCall });
    if (decision.allowed) {
      if (decision.always) session.alwaysAllow = true;
      return true;
    }
    if (decision.always) session.alwaysReject = true;
    return false;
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
    const promptInstructions = extractPromptInstructions(params);
    const instructions =
      loadAcpInstructions({
        cwd: session.cwd,
        env: this.env,
        clientInstructions: promptInstructions ?? session.instructions,
      }) ?? undefined;
    const inputText = buildAcpTaskInput(text, instructions);
    const active = { controller: new AbortController(), cancelled: false };
    session.active = active;
    const signal = active.controller.signal;
    try {
      // Plan (read-only) mode rejects mutating tasks before running anything.
      if (session.denyMutating && sideEffect !== "none") {
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Plan mode is read-only: mutating tasks were not run. Switch the session mode to ask/auto to execute.",
          },
        });
        return { stopReason: "refusal" };
      }
      if (sideEffect === "irreversible" && !session.autoApprove) {
        const permission = await this.requestTaskPermission(sessionId, session, text, signal);
        if (permission.cancelled) {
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
        inputText,
        ...(instructions ? { instructions } : {}),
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
        ...(session.toolApproval || session.denyMutating
          ? {
              onToolApproval: (request) =>
                this.requestToolPermission(sessionId, session, request, signal),
            }
          : {}),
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
      const chunks =
        runResult.answers && runResult.answers.length > 0
          ? runResult.answers
          : runResult.answer && runResult.answer.trim().length > 0
            ? [runResult.answer]
            : [];
      for (const chunk of chunks) {
        if (signal.aborted) return { stopReason: "cancelled" };
        const trimmed = chunk.trim();
        if (trimmed.length === 0) continue;
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: trimmed },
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
      ...(session.modelId ? { modelId: session.modelId } : {}),
      ...(context.onToolApproval ? { onToolApproval: context.onToolApproval } : {}),
    };
    if (session.pendingResumeFile) {
      const resumePath = session.pendingResumeFile;
      result = await pipeline.run({
        ...baseOptions,
        resumePath,
        ...(session.workspaceDir ? { workspaceDir: session.workspaceDir } : {}),
      });
    } else {
      // ACP sessions run in-place against the session cwd (the target repository),
      // never copying the workspace to runs/<traceId>/workspace.
      const targetWorkspaceDir = session.workspaceDir ?? session.cwd;
      const textTask = createTextTaskDir({
        text: context.inputText,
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
      cwd: session.cwd,
      ...(session.title ? { title: session.title } : {}),
    });
    session.workspaceDir = persisted.workspaceDir;
    session.sessionFile = persisted.sessionFile;
    // Keep the resume pointer when a resumed run was cancelled/interrupted so the
    // next prompt can continue it; otherwise the session has moved on.
    if (!context.signal.aborted) session.pendingResumeFile = undefined;
    let answer: string | undefined;
    let answers: string[] = [];
    try {
      const raw = JSON.parse(fs.readFileSync(persisted.sessionFile, "utf8")) as {
        messages?: Parameters<typeof lastAssistantAnswer>[0];
      };
      if (raw.messages) {
        answer = lastAssistantAnswer(raw.messages);
        // One chunk per non-empty assistant turn, in order (no duplicates).
        const seen: string[] = [];
        for (const message of raw.messages) {
          if (message.role !== "assistant") continue;
          const content = (message.content ?? "").trim();
          if (content.length === 0) continue;
          if (seen[seen.length - 1] === content) continue;
          seen.push(content);
        }
        answers = seen;
      }
    } catch {
      // Best-effort answer extraction.
    }
    if (result.outcome === "aborted" || context.signal.aborted) {
      return {
        ...(answers.length > 0 ? { answers } : answer ? { answer } : {}),
        stopReason: "cancelled",
      };
    }
    if (answers.length === 0 && answer !== undefined) answers = [answer];
    if (answers.length === 0 && result.outcome !== "success") {
      answer = `Run finished with outcome ${result.outcome}.`;
      answers = [answer];
    }
    return {
      ...(answer !== undefined ? { answer } : {}),
      ...(answers.length > 0 ? { answers } : {}),
      stopReason: "end_turn",
    };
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
    errorOutput.write(`${redactSensitiveText(line)}\n`);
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
