import fs from "node:fs";
import path from "node:path";
import {
  isRawDiagnosticsEnabled,
  readTrace,
  redactSensitiveText,
  redactSensitiveValue,
  type SessionMessage,
  type TraceEvent,
} from "@likewater/core";
import { findSession, sessionsDir } from "./sessions.js";

export interface TuiTheme {
  enabled: boolean;
}

const ANSI_PATTERN = new RegExp(`^${String.fromCharCode(27)}\\[[0-9;]*m`);

export function stripAnsi(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const rest = text.slice(i);
    const match = ANSI_PATTERN.exec(rest);
    if (match) {
      i += match[0].length;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp >= 0x0300 && cp <= 0x036f) return 0;
  if (cp < 32) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

/** Visible terminal width of a string (ignores ANSI SGR escapes; CJK chars count as 2). */
export function visibleWidth(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; ) {
    const match = ANSI_PATTERN.exec(text.slice(i));
    if (match) {
      i += match[0].length;
      continue;
    }
    const cp = text.codePointAt(i) ?? 0;
    width += codePointWidth(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return width;
}

/**
 * Truncate a line to fit within `width` visible columns, appending `…` when cut.
 * ANSI SGR escape sequences are preserved and do not count toward width.
 */
export function truncateVisible(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  if (width === 1) return "…";
  let out = "";
  let used = 0;
  const limit = width - 1;
  for (let i = 0; i < text.length; ) {
    const rest = text.slice(i);
    const match = ANSI_PATTERN.exec(rest);
    if (match) {
      out += match[0];
      i += match[0].length;
      continue;
    }
    const cp = text.codePointAt(i) ?? 0;
    const charLen = cp > 0xffff ? 2 : 1;
    const w = codePointWidth(cp);
    if (used + w > limit) break;
    out += text.slice(i, i + charLen);
    used += w;
    i += charLen;
  }
  return `${out}…`;
}

export function paint(text: string, code: string, enabled: boolean): string {
  if (!enabled) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

export function lastAssistantAnswer(
  messages: Array<Pick<SessionMessage, "role" | "content">>,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== "assistant") continue;
    const content = (message.content ?? "").trim();
    if (content.length > 0) return content;
  }
  return undefined;
}

export interface ConversationView {
  sessionId: string;
  messages: SessionMessage[];
  events: TraceEvent[];
  answer?: string;
  userMessages: string[];
}

function readSessionState(sessionId: string, env: NodeJS.ProcessEnv) {
  const metadata = findSession(sessionId, env);
  const dir = metadata
    ? path.dirname(metadata.sessionFile)
    : path.join(sessionsDir(env), sessionId);
  const candidates = [
    metadata?.sessionFile,
    path.join(dir, "session.json"),
    path.join(dir, "messages.json"),
  ].filter((c): c is string => typeof c === "string" && c.length > 0);
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
        messages?: SessionMessage[];
      };
      if (Array.isArray(parsed.messages)) return parsed.messages;
    } catch {
      // Try the next candidate.
    }
  }
  return [] as SessionMessage[];
}

function readSessionEvents(sessionId: string, env: NodeJS.ProcessEnv): TraceEvent[] {
  const metadata = findSession(sessionId, env);
  const traceFile = metadata?.traceFile;
  const dir = path.join(sessionsDir(env), sessionId, "trace.jsonl");
  for (const candidate of [traceFile, dir]) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    try {
      return readTrace(candidate);
    } catch {
      // Try the next candidate.
    }
  }
  return [];
}

export function readConversation(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): ConversationView {
  const rawMessages = readSessionState(sessionId, env);
  const rawEvents = readSessionEvents(sessionId, env);
  const raw = isRawDiagnosticsEnabled(env);
  // Legacy/raw session diagnostics may still contain credentials: redact the
  // diagnostic views without rewriting user prompts.
  const messages = raw
    ? rawMessages
    : rawMessages.map((message) =>
        message.role === "tool"
          ? { ...message, content: redactSensitiveText(message.content ?? "") }
          : message,
      );
  const events = raw ? rawEvents : redactSensitiveValue(rawEvents);
  const userMessages = messages
    .filter((m) => m.role === "user")
    .map((m) => (m.content ?? "").trim())
    .filter((text) => text.length > 0);
  const answer = lastAssistantAnswer(messages);
  return {
    sessionId,
    messages,
    events,
    answer: answer !== undefined && !raw ? redactSensitiveText(answer) : answer,
    userMessages,
  };
}

export interface ToolTimelineEntry {
  index: number;
  name: string;
  args: string;
  ok: boolean;
  rejected?: boolean;
  reason?: string;
  error?: string;
  latencyMs: number;
}

export function extractToolTimeline(events: TraceEvent[]): ToolTimelineEntry[] {
  const entries: ToolTimelineEntry[] = [];
  for (const event of events) {
    if (event.type === "tool.called") {
      entries.push({
        index: entries.length,
        name: event.name,
        args: event.args,
        ok: event.ok,
        ...(event.error !== undefined ? { error: event.error } : {}),
        latencyMs: event.latencyMs,
      });
    } else if (event.type === "tool.rejected") {
      entries.push({
        index: entries.length,
        name: event.name,
        args: event.args ?? "",
        ok: false,
        rejected: true,
        reason: event.reason,
        latencyMs: 0,
      });
    }
  }
  return entries;
}

function parseArgsObject(argsString: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(argsString) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed (or truncated) args JSON.
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/\r?\n/);
}

/**
 * Render a short unified-style diff for edit_file/write_file tool calls.
 * Returns undefined for other tools or unparseable args. Limited to maxLines.
 */
export function renderToolDiff(
  name: string,
  argsString: string,
  maxLines = 40,
): string | undefined {
  const args = parseArgsObject(argsString);
  if (!args) return undefined;
  if (name === "write_file") {
    const content = asString(args.content);
    if (content === undefined) return undefined;
    const rel = asString(args.path) ?? asString(args.file) ?? "(file)";
    const lines = splitLines(content);
    const body: string[] = [`--- /dev/null`, `+++ b/${rel}`];
    for (const line of lines) body.push(`+${line}`);
    return clampLines(body, maxLines);
  }
  if (name === "edit_file") {
    const oldString = asString(args.old_string);
    const newString = asString(args.new_string);
    if (oldString === undefined || newString === undefined) return undefined;
    const rel = asString(args.path) ?? asString(args.file) ?? "(file)";
    const body: string[] = [`--- a/${rel}`, `+++ b/${rel}`];
    for (const line of splitLines(oldString)) body.push(`-${line}`);
    for (const line of splitLines(newString)) body.push(`+${line}`);
    return clampLines(body, maxLines);
  }
  return undefined;
}

function clampLines(lines: string[], maxLines: number): string {
  if (lines.length <= maxLines) return lines.join("\n");
  const kept = lines.slice(0, Math.max(0, maxLines - 1));
  kept.push(`... (${lines.length - kept.length} more lines)`);
  return kept.join("\n");
}

function summarizeArgsBrief(entry: ToolTimelineEntry): string {
  const args = parseArgsObject(entry.args);
  if (args) {
    const target =
      asString(args.path) ?? asString(args.file) ?? asString(args.command) ?? asString(args.paths);
    if (target) return target;
  }
  const raw = entry.args.trim();
  if (!raw) return "";
  return raw.length > 40 ? `${raw.slice(0, 40)}…` : raw;
}

export interface RenderTimelineOptions {
  color?: boolean;
  width?: number;
  maxDiffLines?: number;
  /** Tool result outputs (from session messages) in call order, optional. */
  toolOutputs?: string[];
}

export function renderToolTimeline(
  events: TraceEvent[],
  options: RenderTimelineOptions = {},
): string {
  const color = options.color ?? false;
  const width = options.width ?? 80;
  const maxDiffLines = options.maxDiffLines ?? 40;
  const entries = extractToolTimeline(events);
  const lines: string[] = [];
  for (const entry of entries) {
    const detail = summarizeArgsBrief(entry);
    const target = detail ? ` ${detail}` : "";
    if (entry.rejected) {
      lines.push(
        paint(`  ✗ ${entry.name}${target} rejected: ${entry.reason ?? "rejected"}`, "31", color),
      );
      continue;
    }
    if (entry.ok) {
      lines.push(
        paint(`  ✓ ${entry.name}${target} ok (${Math.round(entry.latencyMs)}ms)`, "32", color),
      );
    } else {
      lines.push(
        paint(
          `  ✗ ${entry.name}${target} failed: ${entry.error ?? "error"} (${Math.round(entry.latencyMs)}ms)`,
          "31",
          color,
        ),
      );
    }
    if (entry.name === "write_file" || entry.name === "edit_file") {
      const diff = renderToolDiff(entry.name, entry.args, maxDiffLines);
      if (diff) {
        for (const line of diff.split("\n")) {
          const clipped = width > 0 ? truncateVisible(line, width) : line;
          const code = line.startsWith("+") ? "32" : line.startsWith("-") ? "31" : "2";
          lines.push(`    ${paint(clipped, code, color)}`);
        }
      }
    } else if (entry.name === "run_command") {
      const args = parseArgsObject(entry.args);
      const command = args ? asString(args.command) : undefined;
      if (command) {
        lines.push(
          paint(
            `    $ ${width > 0 ? truncateVisible(command, Math.max(1, width - 6)) : command}`,
            "36",
            color,
          ),
        );
      }
      const output = options.toolOutputs?.[entry.index]?.trim();
      if (output) {
        const firstLine = output.split(/\r?\n/)[0] ?? "";
        const clipped = width > 8 ? truncateVisible(firstLine, width - 6) : firstLine;
        lines.push(paint(`    output: ${clipped}`, "2", color));
      }
    }
  }
  return lines.join("\n");
}

export interface StatusLineInfo {
  sessionId?: string;
  outcome?: string;
  turns?: number;
  tokens?: { input: number; output: number };
  costUsd?: number;
  contextPct?: number;
}

export function formatStatusLine(info: StatusLineInfo): string {
  if (!info.sessionId) return "[status | no active session]";
  const totalTokens = (info.tokens?.input ?? 0) + (info.tokens?.output ?? 0);
  const cost = info.costUsd ?? 0;
  const contextPct = info.contextPct ?? 0;
  return `[status | session ${info.sessionId} | outcome ${info.outcome ?? "-"} | turns ${info.turns ?? 0} | tokens ${totalTokens} | cost $${cost.toFixed(3)} | context ${contextPct}%]`;
}

export const TUI_COMMANDS = [
  "/help",
  "/status",
  "/report",
  "/sessions",
  "/model",
  "/harness",
  "/btw",
  "/bg",
  "/fork",
  "/theme",
  "/queue",
  "/quit",
] as const;

export function matchCommands(prefix: string): string[] {
  const trimmed = prefix.trim();
  if (!trimmed.startsWith("/")) return [];
  if (trimmed === "/") return [...TUI_COMMANDS];
  return TUI_COMMANDS.filter((cmd) => cmd.startsWith(trimmed));
}

const ASCII_FALLBACK_MAP: Array<[string, string]> = [
  ["…", "..."],
  ["·", "|"],
  ["×", "x"],
  ["→", "->"],
  ["✓", "ok"],
  ["✗", "x"],
  ["✕", "x"],
  ["─", "-"],
  ["│", "|"],
  ["┃", "|"],
  ["█", "#"],
  ["↑", "^"],
  ["↓", "v"],
  ["→ ", "-> "],
  ["→", "->"],
  ["•", "*"],
  ["±", "+-"],
  ["–", "-"],
  ["—", "-"],
];

/** Replace non-ASCII glyphs with ASCII equivalents for TERM=dumb / LW_ASCII fallback. */
export function toAscii(text: string): string {
  let out = text;
  for (const [glyph, replacement] of ASCII_FALLBACK_MAP) {
    if (out.includes(glyph)) out = out.split(glyph).join(replacement);
  }
  return out;
}

/** True when output should avoid non-ASCII glyphs (LW_ASCII=1 or TERM=dumb). */
export function envWantsAscii(env: NodeJS.ProcessEnv = process.env): boolean {
  if (["1", "true", "yes"].includes((env.LW_ASCII ?? "").trim().toLowerCase())) return true;
  const term = (env.TERM ?? "").trim().toLowerCase();
  return term === "dumb" || term === "ascii";
}

/** Simple shell-like tokenizer supporting single/double quotes for /fork args. */
export function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let hasToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}
