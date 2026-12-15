import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "./model.js";
import { truncate } from "./util.js";

export const ALL_TOOL_NAMES = ["read_file", "write_file", "list_dir", "run_command"] as const;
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
  options: { timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<ShellResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxOutputBytes = options.maxOutputBytes ?? 8192;
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", cmd], {
      cwd,
      env: cleanEnv(),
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
