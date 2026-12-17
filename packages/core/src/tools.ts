import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type CustomToolDefinition, customToolToDefinition } from "./custom-tools.js";
import type { ToolDefinition } from "./model.js";
import { truncate } from "./util.js";

export const ALL_TOOL_NAMES = [
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "glob",
  "grep",
  "run_command",
] as const;

export const MAX_GLOB_RESULTS = 200;
export const MAX_GREP_MATCHES = 100;
export type ToolName = (typeof ALL_TOOL_NAMES)[number];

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
}

export interface ToolResult {
  ok: boolean;
  output: string;
  error?: string;
  latencyMs?: number;
  meta?: Record<string, unknown>;
}

export interface ShellResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  latencyMs: number;
}

function cleanEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "USER", "SHELL"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keep) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function truncateBuffer(buffer: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (buffer.length <= maxBytes) return { text: buffer.toString("utf8"), truncated: false };
  return { text: buffer.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

/** Run a shell command with cwd, timeout, output truncation and a scrubbed environment. */
export function runShellCommand(
  cmd: string,
  cwd: string,
  options: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    env?: Record<string, string>;
  } = {},
): Promise<ShellResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxOutputBytes = options.maxOutputBytes ?? 8192;
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", cmd], {
      cwd,
      env: { ...cleanEnv(), ...(options.env ?? {}) },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let killedByCap = false;
    let timedOut = false;
    let settled = false;

    const appendChunk = (chunks: Buffer[], chunk: Buffer): void => {
      const remaining = maxOutputBytes - totalBytes;
      if (remaining <= 0) {
        killedByCap = true;
        return;
      }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes = maxOutputBytes;
        killedByCap = true;
      } else {
        chunks.push(chunk);
        totalBytes += chunk.length;
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      appendChunk(stdoutChunks, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      appendChunk(stderrChunks, chunk);
    });

    const killTree = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // fall back below
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const maxBytes = maxOutputBytes;
      const outInfo = truncateBuffer(Buffer.concat(stdoutChunks), maxBytes);
      const errInfo = truncateBuffer(Buffer.concat(stderrChunks), maxBytes);
      const truncated = outInfo.truncated || errInfo.truncated || killedByCap;
      const ok = !timedOut && exitCode === 0;
      resolve({
        ok,
        exitCode,
        signal,
        stdout: outInfo.text,
        stderr: errInfo.text,
        truncated,
        timedOut,
        latencyMs: Date.now() - started,
      });
    };

    child.on("error", (error) => {
      stderrChunks.push(Buffer.from(String(error.message)));
      finalize(null, null);
    });
    child.on("close", (code, signal) => finalize(code, signal));
  });
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

const SAFE_ABSOLUTE_PATHS = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"]);

function hasPathTraversal(cmd: string): boolean {
  if (cmd.includes("../") || cmd.includes("..\\")) return true;
  return /(?:^|[\s"'`=:(;|&<>/\\])\.\.(?:$|[\s"'`;|&<>),/\\])/.test(cmd);
}

/**
 * Best-effort guard for model-issued shell commands: reject path traversal and
 * absolute paths that point outside the workspace. This is NOT a security
 * sandbox; shell obfuscation can bypass it.
 */
export function assertShellCommandAllowed(cmd: string, workspaceDir: string): void {
  if (hasPathTraversal(cmd)) {
    throw new ToolRejectedError("shell command traversal (../ or ..\\) is not allowed");
  }
  const workspaceAbs = path.resolve(workspaceDir);
  let workspaceReal = workspaceAbs;
  try {
    if (fs.existsSync(workspaceAbs)) workspaceReal = fs.realpathSync(workspaceAbs);
  } catch {
    // fall back to lexical path
  }
  const absPathPattern = /(?:^|[\s"'`=:(<>|;&])(\/[^\s"'`<>|;&()]*)/g;
  for (const match of cmd.matchAll(absPathPattern)) {
    const token = match[1];
    if (!token) continue;
    if (SAFE_ABSOLUTE_PATHS.has(token)) continue;
    const resolved = path.resolve(token);
    if (!isInside(workspaceAbs, resolved) && !isInside(workspaceReal, resolved)) {
      throw new ToolRejectedError(`absolute path outside workspace is not allowed: ${token}`);
    }
  }
  if (/(?:^|[\s"'`=:(<>|;&])~(?:[/\s"'`;|&<>),]|$)/.test(cmd)) {
    throw new ToolRejectedError("home-directory paths are not allowed in shell commands");
  }
}

/**
 * Resolve a model-supplied path inside the workspace. Rejects absolute paths,
 * traversal and symlink escapes.
 */
export function resolveInsideWorkspace(workspaceDir: string, relPath: string): string {
  const workspaceAbs = path.resolve(workspaceDir);
  if (!fs.existsSync(workspaceAbs)) {
    throw new ToolRejectedError(`workspace does not exist: ${workspaceAbs}`);
  }
  const workspaceReal = fs.realpathSync(workspaceAbs);
  if (!relPath || relPath.includes("\0")) {
    throw new ToolRejectedError("empty or invalid path");
  }
  if (path.isAbsolute(relPath)) {
    throw new ToolRejectedError(`absolute paths are not allowed: ${relPath}`);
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

  constructor(options: { commandTimeoutMs?: number; maxOutputBytes?: number } = {}) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? 60_000;
    this.maxOutputBytes = options.maxOutputBytes ?? 8192;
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

  private registerDefaults(): void {
    this.register(
      {
        name: "read_file",
        description: "Read a UTF-8 text file inside the workspace.",
        parameters: {
          type: "object",
          properties: { path: { type: "string", description: "Relative path in workspace" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const rel = String(args.path ?? "");
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, rel);
        if (!fs.existsSync(resolved)) return { ok: false, output: `ERROR: file not found: ${rel}` };
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) return { ok: false, output: `ERROR: is a directory: ${rel}` };
        const content = fs.readFileSync(resolved, "utf8");
        return { ok: true, output: truncate(content, 60_000) };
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
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, rel);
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
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, rel);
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
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, rel);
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
        const resolvedDir = resolveInsideWorkspace(ctx.workspaceDir, relDir);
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
          "Search UTF-8 files inside the workspace with a regular expression. Returns file:line: content lines.",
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
        const resolved = resolveInsideWorkspace(ctx.workspaceDir, relPath);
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
        let matched = 0;
        let truncated = false;
        for (const file of files) {
          if (globFilter && !matchesGlob(file.relBase, globFilter)) continue;
          const buffer = fs.readFileSync(file.abs);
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
            outputLines.push(`${file.relWorkspace}:${i + 1}: ${line}`);
          }
          if (truncated) break;
        }
        if (truncated) outputLines.push(`[results truncated to ${MAX_GREP_MATCHES}]`);
        return {
          ok: true,
          output: outputLines.join("\n"),
          meta: { matches: Math.min(matched, MAX_GREP_MATCHES), truncated },
        };
      },
    );

    this.register(
      {
        name: "run_command",
        description:
          "Run a shell command in the workspace. 60s timeout; output truncated to 8KB; nonzero exit is a failure.",
        parameters: {
          type: "object",
          properties: { cmd: { type: "string", description: "Shell command to run in workspace" } },
          required: ["cmd"],
          additionalProperties: false,
        },
      },
      async (args, ctx) => {
        const cmd = String(args.cmd ?? "");
        if (!cmd.trim()) return { ok: false, output: "ERROR: empty command" };
        assertShellCommandAllowed(cmd, ctx.workspaceDir);
        const result = await runShellCommand(cmd, ctx.workspaceDir, {
          timeoutMs: this.commandTimeoutMs,
          maxOutputBytes: this.maxOutputBytes,
        });
        const parts: string[] = [];
        if (result.stdout) parts.push(result.stdout);
        if (result.stderr) parts.push(`[stderr]\n${result.stderr}`);
        if (result.timedOut) parts.push(`[timed out after ${this.commandTimeoutMs}ms]`);
        if (result.exitCode !== null) parts.push(`[exit code ${result.exitCode}]`);
        if (result.truncated) parts.push(`[output truncated to ${this.maxOutputBytes} bytes]`);
        return {
          ok: result.ok,
          output: parts.join("\n"),
          error: result.ok ? undefined : result.timedOut ? "timeout" : `exit ${result.exitCode}`,
          latencyMs: result.latencyMs,
          meta: {
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            truncated: result.truncated,
          },
        };
      },
    );
  }
}
