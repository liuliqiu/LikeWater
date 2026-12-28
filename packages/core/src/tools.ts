import fs from "node:fs";
import path from "node:path";
import { type CustomToolDefinition, customToolToDefinition } from "./custom-tools.js";
import {
  commandTimeoutMsFromEnv,
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
  resolveCommandTimeoutMs,
  runProcess,
  runShellCommand,
  type ShellResult,
} from "./exec.js";
import {
  buildDockerArgs,
  type EffectiveIsolation,
  type IsolationConfig,
  makeContainerName,
  mergeIsolationConfig,
  type ProcessRunner,
  probeDocker,
} from "./isolation.js";
import type { ToolDefinition } from "./model.js";
import type { SessionSearchService } from "./session-search/service.js";
import { parseSessionReadArgs, parseSessionSearchArgs } from "./session-search/tool-helpers.js";
import {
  SESSION_READ_INCLUDES,
  SESSION_SEARCH_FIELDS,
  type SessionQueryScope,
  SessionSearchError,
} from "./session-search/types.js";
import {
  assertShellCommandAllowedWith as assertShellAllowed,
  rewriteShellCommandPaths,
  type ShellPathMapping,
} from "./shell-guard.js";

export { runShellCommand, type ShellResult } from "./exec.js";

export const SESSION_SEARCH_TOOL_NAMES = ["session_search", "session_read"] as const;

export const ALL_TOOL_NAMES = [
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "glob",
  "grep",
  "run_command",
  "session_search",
  "session_read",
] as const;

export const MAX_GLOB_RESULTS = 200;
export const MAX_GREP_MATCHES = 100;
/** Per-line cap applied to grep matches and read_file lines (chars). */
export const MAX_TOOL_LINE_CHARS = 1000;
/** Files larger than this are skipped by grep instead of being read/returned. */
export const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
/** Default total output cap for grep/read_file (chars), overridable by option/env. */
export const DEFAULT_MAX_OUTPUT_CHARS = 64_000;
/** Hard upper bound on bytes read by read_file to avoid loading huge files fully. */
export const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
export type ToolName = (typeof ALL_TOOL_NAMES)[number];

interface CappedOutput {
  output: string;
  truncated: boolean;
  originalSize: number;
  shownSize: number;
}

function formatTruncationNotice(
  label: string,
  originalSize: number,
  originalUnit: "chars" | "bytes",
  shownSize: number,
  limit: number,
): string {
  return `\n[${label} truncated: original ${originalSize} ${originalUnit}, shown ${shownSize} chars, limit ${limit} chars]`;
}

function capOutputText(
  text: string,
  maxChars: number,
  options: {
    label: string;
    force?: boolean;
    originalSize?: number;
    originalUnit?: "chars" | "bytes";
  },
): CappedOutput {
  const originalSize = options.originalSize ?? text.length;
  const originalUnit = options.originalUnit ?? "chars";
  if (!options.force && text.length <= maxChars) {
    return { output: text, truncated: false, originalSize, shownSize: text.length };
  }
  const notice = (shown: number): string =>
    formatTruncationNotice(options.label, originalSize, originalUnit, shown, maxChars);
  let budget = Math.max(0, maxChars);
  for (let i = 0; i < 6; i += 1) {
    const next = Math.max(0, maxChars - notice(budget).length);
    if (next === budget) break;
    budget = next;
  }
  let prefix = text.slice(0, Math.min(budget, text.length));
  const lastNewline = prefix.lastIndexOf("\n");
  if (lastNewline > 0 && lastNewline >= Math.floor(prefix.length * 0.5)) {
    prefix = prefix.slice(0, lastNewline);
  }
  let suffix = notice(prefix.length);
  while (prefix.length + suffix.length > maxChars && prefix.length > 0) {
    prefix = prefix.slice(
      0,
      Math.max(0, prefix.length - (prefix.length + suffix.length - maxChars)),
    );
    suffix = notice(prefix.length);
  }
  if (suffix.length > maxChars) {
    const hardSuffix = `[${options.label} truncated]`;
    if (hardSuffix.length >= maxChars) {
      const shown = Math.max(0, maxChars);
      return { output: text.slice(0, shown), truncated: true, originalSize, shownSize: shown };
    }
    const output = text.slice(0, maxChars - hardSuffix.length) + hardSuffix;
    return { output, truncated: true, originalSize, shownSize: output.length };
  }
  const output = prefix + suffix;
  return { output, truncated: true, originalSize, shownSize: output.length };
}

function truncateLine(
  line: string,
  maxChars = MAX_TOOL_LINE_CHARS,
): { text: string; truncated: boolean } {
  if (line.length <= maxChars) return { text: line, truncated: false };
  const marker = `…[line truncated: ${line.length} chars]`;
  const keep = Math.max(0, maxChars - marker.length);
  return { text: `${line.slice(0, keep)}${marker}`, truncated: true };
}

export class ToolRejectedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "ToolRejectedError";
    this.reason = reason;
  }
}

export interface ToolContext {
  workspaceDir: string;
  allowedTools: string[];
  /**
   * Copy-mode path mappings (origin/source workspace root -> run workspace).
   * Absolute paths under a mapped origin are remapped into the workspace copy;
   * other external absolute paths are still rejected.
   */
  workspaceMappings?: ShellPathMapping[];
  /** Resolved run_command isolation config (defaults to registry config / mode none). */
  isolation?: IsolationConfig;
  /** Default run_command timeout (ms) resolved for this run (task/harness default). */
  commandTimeoutMs?: number;
  /** Cancellation signal propagated to long-running commands. */
  signal?: AbortSignal;
  /** Optional read-only local session search service (runtime-injected). */
  sessionSearch?: SessionSearchService;
  /** Authorization scope for session_search/session_read (runtime-derived, never model-controlled). */
  sessionScope?: SessionQueryScope;
  /** Current session id, always excluded from cross-session search. */
  currentSessionId?: string;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  error?: string;
  latencyMs?: number;
  meta?: Record<string, unknown>;
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/**
 * Best-effort guard for model-issued shell commands: quote-aware parsing that
 * rejects path traversal escaping the workspace, home-directory paths and
 * absolute paths outside the workspace. Temp directories (/tmp, $TMPDIR) and
 * relative paths that stay inside the workspace are allowed.
 */
export function assertShellCommandAllowed(
  cmd: string,
  workspaceDir: string,
  mappings: ShellPathMapping[] = [],
): void {
  assertShellAllowed(cmd, workspaceDir, ToolRejectedError, { mappings });
}

/** Rewrite mapped origin paths in a shell command and record whether it changed. */
export function rewriteShellCommand(
  cmd: string,
  workspaceDir: string,
  mappings: ShellPathMapping[] = [],
): { command: string; rewritten: boolean } {
  const result = rewriteShellCommandPaths(cmd, workspaceDir, mappings, ToolRejectedError);
  return { command: result.command, rewritten: result.rewritten };
}

/**
 * Map an absolute path under a copied workspace origin/source to the matching
 * path inside the run workspace copy. Returns undefined when not mapped.
 */
export function mapWorkspacePath(
  workspaceDir: string,
  absPath: string,
  mappings: ShellPathMapping[] = [],
): string | undefined {
  if (!path.isAbsolute(absPath)) return undefined;
  void workspaceDir;
  const resolved = path.resolve(absPath);
  for (const mapping of mappings) {
    const from = path.resolve(mapping.from);
    const to = path.resolve(mapping.to);
    if (resolved === from) return to;
    if (resolved.startsWith(from + path.sep)) {
      return path.join(to, path.relative(from, resolved));
    }
  }
  return undefined;
}

/**
 * Resolve a model-supplied path inside the workspace. Rejects absolute paths,
 * traversal and symlink escapes. Absolute paths under a mapped copy origin
 * (originWorkspaceDir/sourceWorkspaceDir) are remapped into the workspace copy.
 */
export function resolveInsideWorkspace(
  workspaceDir: string,
  relPath: string,
  options: { mappings?: ShellPathMapping[] } = {},
): string {
  const workspaceAbs = path.resolve(workspaceDir);
  if (!fs.existsSync(workspaceAbs)) {
    throw new ToolRejectedError(`workspace does not exist: ${workspaceAbs}`);
  }
  const workspaceReal = fs.realpathSync(workspaceAbs);
  if (!relPath || relPath.includes("\0")) {
    throw new ToolRejectedError("empty or invalid path");
  }
  if (path.isAbsolute(relPath)) {
    const mapped = mapWorkspacePath(workspaceAbs, relPath, options.mappings ?? []);
    if (mapped === undefined) {
      const origins = (options.mappings ?? []).map((m) => `${m.from} -> ${m.to}`).join(", ");
      throw new ToolRejectedError(
        `absolute paths are not allowed: ${relPath}${origins ? ` (mapped origins: ${origins})` : ""}`,
      );
    }
    relPath = path.relative(workspaceAbs, mapped) || ".";
  }
  const resolved = path.resolve(workspaceAbs, relPath);
  if (!isInside(workspaceAbs, resolved)) {
    throw new ToolRejectedError(`path escapes workspace: ${relPath}`);
  }
  // Walk up to the nearest existing ancestor and check realpath (symlink safety).
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const probeReal = fs.realpathSync(probe);
    if (!isInside(workspaceReal, probeReal)) {
      throw new ToolRejectedError(`path escapes workspace via symlink: ${relPath}`);
    }
  }
  return resolved;
}

function formatEntries(dir: string): string {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).join("\n");
}

function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  let depth = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [pattern];
  const inner = pattern.slice(open + 1, close);
  const options = inner.split(",");
  if (options.length < 2) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  return options.flatMap((option) => expandBraces(`${prefix}${option}${suffix}`));
}

function globToRegExp(pattern: string): RegExp {
  let body = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          body += "(?:.*/)?";
        } else {
          body += ".*";
        }
      } else {
        body += "[^/]*";
      }
    } else if (ch === "?") {
      body += "[^/]";
    } else if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close === -1) {
        body += "\\[";
      } else {
        let content = pattern.slice(i + 1, close);
        if (content.startsWith("!")) content = `^${content.slice(1)}`;
        body += `[${content.replace(/\\/g, "\\\\")}]`;
        i = close;
      }
    } else {
      body += ch.replace(/[.+^${}()|\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${body}$`);
}

function compileGlobPatterns(rawPattern: string): RegExp[] {
  const normalized = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return expandBraces(normalized).map((pattern) => globToRegExp(pattern));
}

function normalizePattern(pattern: string): string {
  return pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function matchesGlob(relPath: string, rawPattern: string): boolean {
  const pattern = normalizePattern(rawPattern);
  if (!pattern) return false;
  const target = pattern.includes("/") ? relPath : (relPath.split("/").pop() ?? relPath);
  return compileGlobPatterns(pattern).some((regex) => regex.test(target));
}

interface WorkspaceFile {
  abs: string;
  relWorkspace: string;
  relBase: string;
}

function collectWorkspaceFiles(workspaceDir: string, baseDir: string): WorkspaceFile[] {
  const workspaceAbs = path.resolve(workspaceDir);
  const baseAbs = path.resolve(baseDir);
  const files: WorkspaceFile[] = [];
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push({
          abs: full,
          relWorkspace: path.relative(workspaceAbs, full).split(path.sep).join("/"),
          relBase: path.relative(baseAbs, full).split(path.sep).join("/"),
        });
      }
    }
  };
  walk(baseAbs);
  return files;
}

function isBinaryContent(buffer: Buffer): boolean {
  const probe = buffer.subarray(0, 4096);
  return probe.includes(0);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

export class ToolRegistry {
  private readonly handlers = new Map<
    string,
    {
      definition: ToolDefinition;
      execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
    }
  >();
  readonly commandTimeoutMs: number;
  readonly maxOutputBytes: number;
  /** Total output cap (chars) for grep/read_file results. */
  readonly maxOutputChars: number;
  /** Per-line cap (chars) for grep matches / read_file lines. */
  readonly maxLineChars: number;
  readonly isolationConfig: IsolationConfig;
  private readonly runner: ProcessRunner;

  constructor(
    options: {
      commandTimeoutMs?: number;
      maxOutputBytes?: number;
      maxOutputChars?: number;
      maxLineChars?: number;
      isolation?: Partial<IsolationConfig>;
      /** Injectable process runner (defaults to the real spawner; used by tests). */
      runProcess?: ProcessRunner;
    } = {},
  ) {
    const configuredTimeout =
      options.commandTimeoutMs ??
      commandTimeoutMsFromEnv(process.env) ??
      DEFAULT_COMMAND_TIMEOUT_MS;
    this.commandTimeoutMs = resolveCommandTimeoutMs({ override: configuredTimeout });
    this.maxOutputBytes = options.maxOutputBytes ?? 8192;
    const envMaxOutputChars = Number(process.env.LW_MAX_TOOL_OUTPUT_CHARS);
    this.maxOutputChars =
      options.maxOutputChars ??
      (Number.isFinite(envMaxOutputChars) && envMaxOutputChars > 0
        ? Math.floor(envMaxOutputChars)
        : DEFAULT_MAX_OUTPUT_CHARS);
    this.maxLineChars = options.maxLineChars ?? MAX_TOOL_LINE_CHARS;
    this.isolationConfig = mergeIsolationConfig(options.isolation ?? {}, {});
    this.runner = options.runProcess ?? runProcess;
    this.registerDefaults();
  }

  register(
    definition: ToolDefinition,
    execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>,
  ): void {
    this.handlers.set(definition.name, { definition, execute });
  }

  /**
   * Register a custom tool defined in `<rootDir>/tools/*.yaml|json`. The tool
   * runs its shell command in the workspace with `LW_TOOL_ARGS` set to the JSON
   * encoded arguments.
   */
  registerCustomTool(def: CustomToolDefinition): void {
    this.register(customToolToDefinition(def), async (args, ctx) => {
      const env = { LW_TOOL_ARGS: JSON.stringify(args ?? {}) };
      const result = await runShellCommand(def.command, ctx.workspaceDir, {
        timeoutMs: def.timeoutMs,
        maxOutputBytes: def.maxOutputBytes,
        env,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      if (result.ok) {
        const parts: string[] = [];
        const stdout = result.stdout.trimEnd();
        if (stdout) parts.push(stdout);
        if (result.truncated) parts.push(`[output truncated to ${def.maxOutputBytes} bytes]`);
        return {
          ok: true,
          output: parts.join("\n"),
          latencyMs: result.latencyMs,
          meta: {
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            truncated: result.truncated,
          },
        };
      }
      const parts: string[] = [];
      if (result.stdout) parts.push(result.stdout.trimEnd());
      if (result.stderr) parts.push(`[stderr]\n${result.stderr.trimEnd()}`);
      if (result.timedOut) parts.push(`[timed out after ${def.timeoutMs}ms]`);
      if (result.exitCode !== null) parts.push(`[exit code ${result.exitCode}]`);
      if (result.truncated) parts.push(`[output truncated to ${def.maxOutputBytes} bytes]`);
      return {
        ok: false,
        output: parts.join("\n") || `ERROR: custom tool ${def.name} failed`,
        error: result.timedOut ? "timeout" : `exit ${result.exitCode}`,
        latencyMs: result.latencyMs,
        meta: {
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          truncated: result.truncated,
        },
      };
    });
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  getDefinitions(allowedTools?: string[]): ToolDefinition[] {
    const allow = allowedTools ? new Set(allowedTools) : null;
    return [...this.handlers.values()]
      .filter((h) => (allow ? allow.has(h.definition.name) : true))
      .map((h) => h.definition);
  }

  async execute(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.allowedTools.includes(name)) {
      throw new ToolRejectedError(`tool not allowed by harness/task: ${name}`);
    }
    const handler = this.handlers.get(name);
    if (!handler) {
      throw new ToolRejectedError(`unknown tool: ${name}`);
    }
    let args: Record<string, unknown>;
    if (rawArgs === undefined || rawArgs === null) {
      args = {};
    } else if (typeof rawArgs === "string") {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, output: "ERROR: tool arguments must be a JSON object" };
        }
        args = parsed as Record<string, unknown>;
      } catch (error) {
        return {
          ok: false,
          output: `ERROR: invalid JSON tool arguments: ${(error as Error).message}`,
        };
      }
    } else if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      args = rawArgs as Record<string, unknown>;
    } else {
      return { ok: false, output: "ERROR: tool arguments must be an object" };
    }
    return handler.execute(args, ctx);
  }

  private formatCommandResult(
    result: ShellResult,
    isolation: EffectiveIsolation,
    timeoutMs: number,
    fallbackReason?: string,
  ): ToolResult {
    const parts: string[] = [];
    if (fallbackReason) parts.push(`[isolation fallback to local: ${fallbackReason}]`);
    if (result.stdout) parts.push(result.stdout);
    if (result.stderr) parts.push(`[stderr]\n${result.stderr}`);
    if (result.aborted) parts.push("[aborted]");
    if (result.timedOut) parts.push(`[timed out after ${timeoutMs}ms]`);
    if (result.exitCode !== null) parts.push(`[exit code ${result.exitCode}]`);
    if (result.truncated) parts.push(`[output truncated to ${this.maxOutputBytes} bytes]`);
    return {
      ok: result.ok,
      output: parts.join("\n"),
      error: result.ok
        ? undefined
        : result.aborted
          ? "aborted"
          : result.timedOut
            ? "timeout"
            : `exit ${result.exitCode}`,
      latencyMs: result.latencyMs,
      meta: {
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        truncated: result.truncated,
        isolation,
        ...(fallbackReason ? { isolationReason: fallbackReason } : {}),
      },
    };
  }

  private registerDefaults(): void {
    this.register(
      {
        name: "read_file",
        description:
          "Read a UTF-8 text file inside the workspace. Output is capped (64K chars by default) and long lines are truncated.",
        parameters: {
          type: "object",
          properties: { path: { type: "string", description: "Relative path in workspace" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const rel = String(args.path ?? "");
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, rel, {
          mappings: ctx.workspaceMappings ?? [],
        });
        if (!fs.existsSync(resolved)) return { ok: false, output: `ERROR: file not found: ${rel}` };
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) return { ok: false, output: `ERROR: is a directory: ${rel}` };
        const originalBytes = stat.size;
        let content: string;
        // Bound how many bytes are read: enough for the output cap (UTF-8 up to
        // 4 bytes/char), so huge files are never loaded fully into memory.
        const readLimit = Math.min(originalBytes, this.maxOutputChars * 4 + 4_096);
        if (readLimit < originalBytes) {
          const fd = fs.openSync(resolved, "r");
          try {
            const buffer = Buffer.allocUnsafe(readLimit);
            const bytesRead = fs.readSync(fd, buffer, 0, readLimit, 0);
            content = buffer.subarray(0, bytesRead).toString("utf8");
          } finally {
            fs.closeSync(fd);
          }
        } else {
          content = fs.readFileSync(resolved, "utf8");
        }
        const rawLines = content.split(/\r?\n/);
        let linesTruncated = false;
        const cappedLines = rawLines.map((line) => {
          const capped = truncateLine(line, this.maxLineChars);
          if (capped.truncated) linesTruncated = true;
          return capped.text;
        });
        const lineCapped = linesTruncated ? cappedLines.join("\n") : content;
        const lineNotice = `\n[read_file lines truncated: original ${originalBytes} bytes, line limit ${this.maxLineChars} chars]`;
        if (lineCapped.length + (linesTruncated ? lineNotice.length : 0) <= this.maxOutputChars) {
          const output = linesTruncated ? `${lineCapped}${lineNotice}` : lineCapped;
          return {
            ok: true,
            output,
            meta: {
              truncated: linesTruncated,
              originalSize: originalBytes,
              shownSize: output.length,
              ...(linesTruncated ? { lineTruncated: true } : {}),
            },
          };
        }
        const capped = capOutputText(lineCapped, this.maxOutputChars, {
          label: "read_file output",
          originalSize: originalBytes,
          originalUnit: "bytes",
        });
        return {
          ok: true,
          output: capped.output,
          meta: {
            truncated: true,
            originalSize: originalBytes,
            shownSize: capped.shownSize,
            ...(linesTruncated ? { lineTruncated: true } : {}),
          },
        };
      },
    );

    this.register(
      {
        name: "write_file",
        description: "Create or overwrite a UTF-8 text file inside the workspace.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative path in workspace" },
            content: { type: "string", description: "Full file content" },
          },
          required: ["path", "content"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const rel = String(args.path ?? "");
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, rel, {
          mappings: ctx.workspaceMappings ?? [],
        });
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, String(args.content ?? ""), "utf8");
        return { ok: true, output: `wrote ${rel}` };
      },
    );

    this.register(
      {
        name: "edit_file",
        description:
          "Replace an exact string in a UTF-8 text file inside the workspace. old_string must match exactly once.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative path in workspace" },
            old_string: { type: "string", description: "Exact text to find (must be unique)" },
            new_string: { type: "string", description: "Replacement text" },
          },
          required: ["path", "old_string", "new_string"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const rel = String(args.path ?? "");
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, rel, {
          mappings: ctx.workspaceMappings ?? [],
        });
        if (!fs.existsSync(resolved)) return { ok: false, output: `ERROR: file not found: ${rel}` };
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) return { ok: false, output: `ERROR: is a directory: ${rel}` };
        const oldString = args.old_string;
        const newString = args.new_string;
        if (typeof oldString !== "string" || typeof newString !== "string") {
          return { ok: false, output: "ERROR: old_string and new_string must be strings" };
        }
        if (oldString.length === 0) {
          return { ok: false, output: "ERROR: old_string must not be empty" };
        }
        const content = fs.readFileSync(resolved, "utf8");
        const occurrences = countOccurrences(content, oldString);
        if (occurrences === 0) {
          return {
            ok: false,
            output: `ERROR: old_string not found in ${rel}`,
            error: "old_string not found",
          };
        }
        if (occurrences > 1) {
          return {
            ok: false,
            output: `ERROR: old_string occurs ${occurrences} times in ${rel}; it must match exactly once`,
            error: "old_string not unique",
          };
        }
        const updated = content.replace(oldString, () => newString);
        fs.writeFileSync(resolved, updated, "utf8");
        return {
          ok: true,
          output: `edited ${rel} (1 replacement)`,
          meta: { replacements: 1 },
        };
      },
    );

    this.register(
      {
        name: "list_dir",
        description: "List files and directories inside a workspace directory.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative directory path (default '.')" },
          },
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const rel = String(args.path ?? ".");
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, rel, {
          mappings: ctx.workspaceMappings ?? [],
        });
        if (!fs.existsSync(resolved))
          return { ok: false, output: `ERROR: directory not found: ${rel}` };
        if (!fs.statSync(resolved).isDirectory()) {
          return { ok: false, output: `ERROR: not a directory: ${rel}` };
        }
        return { ok: true, output: formatEntries(resolved) };
      },
    );

    this.register(
      {
        name: "glob",
        description:
          "Find files inside the workspace matching a glob pattern (e.g. **/*.js). Returns sorted relative paths.",
        parameters: {
          type: "object",
          properties: {
            pattern: {
              type: "string",
              description: "Glob pattern relative to the search directory",
            },
            path: { type: "string", description: "Optional subdirectory to search (default '.')" },
          },
          required: ["pattern"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const pattern = String(args.pattern ?? "").trim();
        if (!pattern) return { ok: false, output: "ERROR: empty glob pattern" };
        const relDir = String(args.path ?? ".");
        const resolvedDir = resolveInsideWorkspace(ctx.workspaceDir, relDir, {
          mappings: ctx.workspaceMappings ?? [],
        });
        if (!fs.existsSync(resolvedDir)) {
          return { ok: false, output: `ERROR: directory not found: ${relDir}` };
        }
        if (!fs.statSync(resolvedDir).isDirectory()) {
          return { ok: false, output: `ERROR: not a directory: ${relDir}` };
        }
        const regexes = compileGlobPatterns(pattern);
        const files = collectWorkspaceFiles(ctx.workspaceDir, resolvedDir);
        const matched = files
          .filter((file) => regexes.some((regex) => regex.test(file.relBase)))
          .map((file) => file.relWorkspace)
          .sort((a, b) => a.localeCompare(b));
        const truncated = matched.length > MAX_GLOB_RESULTS;
        const shown = matched.slice(0, MAX_GLOB_RESULTS);
        const output = truncated
          ? `${shown.join("\n")}\n[results truncated to ${MAX_GLOB_RESULTS}]`
          : shown.join("\n");
        return {
          ok: true,
          output,
          meta: { count: shown.length, truncated },
        };
      },
    );

    this.register(
      {
        name: "grep",
        description:
          "Search UTF-8 files inside the workspace with a regular expression. Returns file:line: content lines. Results are capped (100 matches, 64K chars total, 1000 chars per line); oversized files are skipped and reported.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Regular expression to search for" },
            path: { type: "string", description: "Optional file or directory path (default '.')" },
            glob: { type: "string", description: "Optional glob filter for files, e.g. *.js" },
          },
          required: ["pattern"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const pattern = String(args.pattern ?? "");
        if (!pattern) return { ok: false, output: "ERROR: empty grep pattern" };
        let regex: RegExp;
        try {
          regex = new RegExp(pattern);
        } catch (error) {
          return { ok: false, output: `ERROR: invalid regex: ${(error as Error).message}` };
        }
        const relPath = String(args.path ?? ".");
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, relPath, {
          mappings: ctx.workspaceMappings ?? [],
        });
        if (!fs.existsSync(resolved)) {
          return { ok: false, output: `ERROR: path not found: ${relPath}` };
        }
        const globFilter =
          typeof args.glob === "string" && args.glob.trim() ? args.glob : undefined;
        const stat = fs.statSync(resolved);
        let files: WorkspaceFile[];
        if (stat.isDirectory()) {
          files = collectWorkspaceFiles(ctx.workspaceDir, resolved);
        } else if (stat.isFile()) {
          const workspaceAbs = path.resolve(ctx.workspaceDir);
          files = [
            {
              abs: resolved,
              relWorkspace: path.relative(workspaceAbs, resolved).split(path.sep).join("/"),
              relBase: path.basename(resolved),
            },
          ];
        } else {
          return { ok: false, output: `ERROR: not a file or directory: ${relPath}` };
        }
        const outputLines: string[] = [];
        const skippedFiles: Array<{ path: string; reason: string; sizeBytes?: number }> = [];
        let matched = 0;
        let truncated = false;
        let lineTruncated = false;
        let outputTruncated = false;
        let originalSize = 0;
        let rawOriginalSize = 0;
        let shownSize = 0;
        for (const file of files) {
          if (globFilter && !matchesGlob(file.relBase, globFilter)) continue;
          const fileStat = fs.statSync(file.abs);
          if (fileStat.size > MAX_GREP_FILE_BYTES) {
            skippedFiles.push({
              path: file.relWorkspace,
              reason: "size-limit",
              sizeBytes: fileStat.size,
            });
            continue;
          }
          let buffer: Buffer;
          try {
            buffer = fs.readFileSync(file.abs);
          } catch {
            skippedFiles.push({ path: file.relWorkspace, reason: "unreadable" });
            continue;
          }
          if (isBinaryContent(buffer)) continue;
          const lines = buffer.toString("utf8").split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? "";
            if (!regex.test(line)) continue;
            if (matched >= MAX_GREP_MATCHES) {
              truncated = true;
              break;
            }
            matched += 1;
            const capped = truncateLine(line, this.maxLineChars);
            if (capped.truncated) lineTruncated = true;
            const entry = `${file.relWorkspace}:${i + 1}: ${capped.text}`;
            const rawEntryLen = `${file.relWorkspace}:${i + 1}: ${line}`.length;
            const entryLen = entry.length + (outputLines.length > 0 ? 1 : 0);
            rawOriginalSize += rawEntryLen + (outputLines.length > 0 ? 1 : 0);
            if (shownSize + entryLen > this.maxOutputChars) {
              outputTruncated = true;
              break;
            }
            originalSize += entry.length;
            shownSize += entryLen;
            outputLines.push(entry);
          }
          if (truncated || outputTruncated) break;
        }
        const notices: string[] = [];
        if (truncated) notices.push(`[results truncated to ${MAX_GREP_MATCHES}]`);
        if (outputTruncated) {
          notices.push(
            `[output truncated: limit ${this.maxOutputChars} chars, shown ${shownSize} chars]`,
          );
        }
        if (skippedFiles.length > 0) {
          const shownSkips = skippedFiles.slice(0, 20);
          const summary = shownSkips
            .map((f) =>
              f.sizeBytes !== undefined
                ? `${f.path} (${f.reason}, ${f.sizeBytes} bytes)`
                : `${f.path} (${f.reason})`,
            )
            .join(", ");
          const more =
            skippedFiles.length > shownSkips.length
              ? `, …and ${skippedFiles.length - shownSkips.length} more`
              : "";
          notices.push(`[skipped ${skippedFiles.length} file(s): ${summary}${more}]`);
        }
        if (lineTruncated) {
          notices.push(`[long lines truncated to ${this.maxLineChars} chars]`);
        }
        const body = outputLines.join("\n");
        const fullBodySize = originalSize;
        const output = notices.length > 0 ? `${body}\n${notices.join("\n")}` : body;
        // Ensure notice lines never push the result past the hard cap.
        const finalOutput = capOutputText(output, this.maxOutputChars, {
          label: "grep output",
          force: outputTruncated,
          originalSize: outputTruncated ? Math.max(fullBodySize, output.length) : output.length,
          originalUnit: "chars",
        });
        const finalTruncated =
          truncated || outputTruncated || finalOutput.truncated || lineTruncated;
        return {
          ok: true,
          output: finalOutput.output,
          meta: {
            matches: Math.min(matched, MAX_GREP_MATCHES),
            truncated: finalTruncated,
            ...(finalTruncated
              ? {
                  originalSize: Math.max(rawOriginalSize, fullBodySize),
                  shownSize: finalOutput.output.length,
                }
              : {}),
            ...(lineTruncated ? { lineTruncated: true } : {}),
            ...(skippedFiles.length > 0 ? { skippedFiles: skippedFiles.slice(0, 20) } : {}),
          },
        };
      },
    );

    this.register(
      {
        name: "run_command",
        description: `Run a shell command in the workspace. Default timeout 60s (configurable: per-call timeoutMs up to ${MAX_COMMAND_TIMEOUT_MS}ms, or task/harness/CLI/LW_COMMAND_TIMEOUT_MS defaults; per-call > config > 60s); output truncated to 8KB; nonzero exit is a failure. On timeout the process tree is killed and the error reports the timeoutMs used.`,
        parameters: {
          type: "object",
          properties: {
            cmd: { type: "string", description: "Shell command to run in workspace" },
            timeoutMs: {
              type: "integer",
              minimum: 1,
              maximum: MAX_COMMAND_TIMEOUT_MS,
              description: `Optional timeout in milliseconds for this call (positive integer, max ${MAX_COMMAND_TIMEOUT_MS}). Overrides configured defaults; default is 60s.`,
            },
          },
          required: ["cmd"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const cmd = String(args.cmd ?? "");
        if (!cmd.trim()) return { ok: false, output: "ERROR: empty command" };
        let timeoutMs: number;
        try {
          timeoutMs = resolveCommandTimeoutMs({
            perCall: args.timeoutMs as number | undefined,
            override: ctx.commandTimeoutMs,
            fallback: this.commandTimeoutMs,
          });
        } catch (error) {
          throw new ToolRejectedError((error as Error).message);
        }
        const mappings = ctx.workspaceMappings ?? [];
        const { command: effectiveCmd, rewritten } =
          mappings.length > 0
            ? rewriteShellCommand(cmd, ctx.workspaceDir, mappings)
            : (() => {
                assertShellCommandAllowed(cmd, ctx.workspaceDir);
                return { command: cmd, rewritten: false };
              })();
        const isolation = ctx.isolation ?? this.isolationConfig;

        const runLocal = async (effective: EffectiveIsolation, reason?: string) => {
          const result = await runShellCommand(effectiveCmd, ctx.workspaceDir, {
            timeoutMs,
            maxOutputBytes: this.maxOutputBytes,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
          const formatted = this.formatCommandResult(result, effective, timeoutMs, reason);
          if (rewritten) {
            formatted.meta = { ...(formatted.meta ?? {}), pathRemapped: true };
            formatted.output = `${formatted.output}${formatted.output ? "\n" : ""}[path remapped to workspace copy]`;
          }
          return formatted;
        };

        if (isolation.mode !== "container") {
          return runLocal("none");
        }

        const probe = await probeDocker(isolation, this.runner, ctx.workspaceDir);
        if (!probe.ok) {
          const reason = probe.reason ?? "docker unavailable";
          if (isolation.fallback === "local") {
            return runLocal("fallback", reason);
          }
          return {
            ok: false,
            output: `ERROR: container isolation unavailable: ${reason}`,
            error: `isolation unavailable: ${reason}`,
            latencyMs: 0,
            meta: {
              isolation: "unavailable",
              isolationReason: reason,
              exitCode: null,
              signal: null,
              timedOut: false,
              truncated: false,
            },
          };
        }

        const containerName = makeContainerName();
        const argv = buildDockerArgs(isolation, ctx.workspaceDir, effectiveCmd, containerName);
        const result = await this.runner("docker", argv, {
          cwd: ctx.workspaceDir,
          timeoutMs,
          maxOutputBytes: this.maxOutputBytes,
        });
        if (result.timedOut) {
          // The docker CLI was killed; make sure the named container is removed too.
          await this.runner("docker", ["rm", "-f", containerName], {
            cwd: ctx.workspaceDir,
            timeoutMs: 5000,
            maxOutputBytes: 4096,
          });
        }
        return this.formatCommandResult(result, "container", timeoutMs);
      },
    );

    this.register(
      {
        name: "session_search",
        description:
          "Search local historical sessions (task prompts, assistant responses, tool calls, reports) within the authorized workspace/project scope. Read-only, local, no network. Multi-word queries are AND; quoted phrases match literally. Returns ranked sessions with snippets. Use session_read to inspect a hit.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Search query: multiple terms AND, quoted phrases for exact match",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 20,
              description: "Maximum number of sessions to return (default 5, max 20)",
            },
            fields: {
              type: "array",
              items: { type: "string", enum: [...SESSION_SEARCH_FIELDS] },
              description: "Restrict matching to specific fields",
            },
            since: {
              type: "string",
              description: "Only sessions updated at/after this date (ISO)",
            },
            until: {
              type: "string",
              description: "Only sessions updated at/before this date (ISO)",
            },
            outcome: { type: "string", description: "Filter by session outcome" },
            status: { type: "string", description: "Filter by session status" },
            model: { type: "string", description: "Filter by modelId" },
            harness: { type: "string", description: "Filter by harnessId" },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        let parsed: ReturnType<typeof parseSessionSearchArgs>;
        try {
          parsed = parseSessionSearchArgs(args);
        } catch (error) {
          const message = (error as Error).message;
          return {
            ok: false,
            output: `ERROR: session_search failed: ${message}`,
            error: message,
          };
        }
        const service = ctx.sessionSearch;
        if (!service) {
          return {
            ok: false,
            output:
              "ERROR: session search is unavailable (no local session index service for this run)",
            error: "session search unavailable",
          };
        }
        const unavailable = service.unavailableReason;
        if (unavailable) {
          return {
            ok: false,
            output: `ERROR: session search is unavailable: ${unavailable}`,
            error: "session search unavailable",
          };
        }
        const scope: SessionQueryScope = ctx.sessionScope ?? {
          mode: "workspace",
          workspacePaths: [path.resolve(ctx.workspaceDir)],
          projectKey: `path:${path.resolve(ctx.workspaceDir)}`,
        };
        const startedAt = Date.now();
        try {
          const response = await service.search({
            query: parsed.query,
            ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
            ...(parsed.fields ? { fields: parsed.fields } : {}),
            ...(parsed.since ? { since: parsed.since } : {}),
            ...(parsed.until ? { until: parsed.until } : {}),
            ...(parsed.outcome ? { outcome: parsed.outcome } : {}),
            ...(parsed.status ? { status: parsed.status } : {}),
            ...(parsed.model ? { model: parsed.model } : {}),
            ...(parsed.harness ? { harness: parsed.harness } : {}),
            scope,
            ...(ctx.currentSessionId ? { excludeSessionId: ctx.currentSessionId } : {}),
          });
          const payload: Record<string, unknown> = {
            query: response.query,
            results: response.results,
            totalMatches: response.totalMatches,
            hasMore: response.hasMore,
            complete: response.complete,
            progress: response.progress,
            scope: response.scope,
            ...(response.note ? { note: response.note } : {}),
          };
          const output = JSON.stringify(payload, null, 2);
          const capped = capOutputText(output, this.maxOutputChars, {
            label: "session_search output",
          });
          return {
            ok: true,
            output: capped.output,
            latencyMs: Date.now() - startedAt,
            meta: {
              matches: response.results.length,
              hasMore: response.hasMore,
              complete: response.complete,
              truncated: capped.truncated,
              ...(capped.truncated
                ? { originalSize: output.length, shownSize: capped.output.length }
                : {}),
            },
          };
        } catch (error) {
          if (error instanceof SessionSearchError) {
            return {
              ok: false,
              output: `ERROR: session_search failed: ${error.message}`,
              error: error.message,
              latencyMs: Date.now() - startedAt,
            };
          }
          return {
            ok: false,
            output: `ERROR: session_search failed: ${(error as Error).message}`,
            error: (error as Error).message,
            latencyMs: Date.now() - startedAt,
          };
        }
      },
    );

    this.register(
      {
        name: "session_read",
        description:
          "Read a previously found session (metadata, report/summary, condensed messages, trace) by session_id. Only authorized sessions in the current workspace/project are readable; otherwise returns not found. Use include to choose sections, turnFrom/turnTo or seqFrom/seqTo to limit ranges, and includeToolOutputs only when needed.",
        parameters: {
          type: "object",
          properties: {
            session_id: {
              type: "string",
              description: "Session id returned by session_search (never a path)",
            },
            include: {
              type: "array",
              items: { type: "string", enum: [...SESSION_READ_INCLUDES] },
              description: "Sections to include (default metadata, summary, messages)",
            },
            turnFrom: { type: "integer", minimum: 1, description: "First user turn to include" },
            turnTo: { type: "integer", minimum: 1, description: "Last user turn to include" },
            seqFrom: { type: "integer", minimum: 0, description: "First message/event seq" },
            seqTo: { type: "integer", minimum: 0, description: "Last message/event seq" },
            includeToolOutputs: {
              type: "boolean",
              description: "Include tool result outputs (default false)",
            },
          },
          required: ["session_id"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        let parsed: ReturnType<typeof parseSessionReadArgs>;
        try {
          parsed = parseSessionReadArgs(args);
        } catch (error) {
          const message = (error as Error).message;
          return {
            ok: false,
            output: `ERROR: session_read failed: ${message}`,
            error: message,
          };
        }
        const service = ctx.sessionSearch;
        if (!service) {
          return {
            ok: false,
            output:
              "ERROR: session search is unavailable (no local session index service for this run)",
            error: "session search unavailable",
          };
        }
        if (service.unavailableReason) {
          return {
            ok: false,
            output: `ERROR: session read is unavailable: ${service.unavailableReason}`,
            error: "session search unavailable",
          };
        }
        const scope: SessionQueryScope = ctx.sessionScope ?? {
          mode: "workspace",
          workspacePaths: [path.resolve(ctx.workspaceDir)],
          projectKey: `path:${path.resolve(ctx.workspaceDir)}`,
        };
        if (ctx.currentSessionId && parsed.sessionId === ctx.currentSessionId) {
          return {
            ok: false,
            output: `ERROR: session not found: ${parsed.sessionId}`,
            error: "not found",
          };
        }
        const startedAt = Date.now();
        try {
          // Ensure the target has been indexed (incremental slice for just this session id).
          await service.waitForIndex(service.config.queryWaitMs);
          const result = service.readSession({
            sessionId: parsed.sessionId,
            scope,
            ...(parsed.include ? { include: parsed.include } : {}),
            ...(parsed.turnFrom !== undefined ? { turnFrom: parsed.turnFrom } : {}),
            ...(parsed.turnTo !== undefined ? { turnTo: parsed.turnTo } : {}),
            ...(parsed.seqFrom !== undefined ? { seqFrom: parsed.seqFrom } : {}),
            ...(parsed.seqTo !== undefined ? { seqTo: parsed.seqTo } : {}),
            includeToolOutputs: parsed.includeToolOutputs === true,
            ...(ctx.currentSessionId ? { currentSessionId: ctx.currentSessionId } : {}),
          });
          const capped = capOutputText(result.text, this.maxOutputChars, {
            label: "session_read output",
            force: result.text.length > this.maxOutputChars,
          });
          const truncated = capped.truncated;
          const output = truncated
            ? `${capped.output}\n[session_read output truncated: limit ${this.maxOutputChars} chars; narrow include/turnFrom/turnTo/seqFrom/seqTo to see more]`
            : capped.output;
          return {
            ok: true,
            output,
            latencyMs: Date.now() - startedAt,
            meta: {
              sessionId: result.sessionId,
              truncated,
              ...(truncated
                ? { originalSize: result.text.length, shownSize: capped.output.length }
                : {}),
            },
          };
        } catch (error) {
          if (error instanceof SessionSearchError) {
            return {
              ok: false,
              output: `ERROR: session not found or not readable: ${parsed.sessionId}`,
              error: error.message,
              latencyMs: Date.now() - startedAt,
            };
          }
          return {
            ok: false,
            output: `ERROR: session_read failed: ${(error as Error).message}`,
            error: (error as Error).message,
            latencyMs: Date.now() - startedAt,
          };
        }
      },
    );
  }
}
