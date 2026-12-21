import { spawn } from "node:child_process";

export interface ShellResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  /** True when the process was killed because the caller aborted the signal. */
  aborted?: boolean;
  latencyMs: number;
}

const ENV_KEEP = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "USER", "SHELL"];

export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_KEEP) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function truncateBuffer(buffer: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (buffer.length <= maxBytes) return { text: buffer.toString("utf8"), truncated: false };
  return { text: buffer.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

export interface RunProcessOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Abort signal: kills the process tree and resolves with ok=false. */
  signal?: AbortSignal;
}

/**
 * Spawn a process without a shell, capturing stdout/stderr with a timeout,
 * output truncation and a scrubbed environment.
 */
export function runProcess(
  file: string,
  args: string[],
  options: RunProcessOptions,
): Promise<ShellResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxOutputBytes = options.maxOutputBytes ?? 8192;
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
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

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killTree();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) {
        aborted = true;
        killTree();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const outInfo = truncateBuffer(Buffer.concat(stdoutChunks), maxOutputBytes);
      const errInfo = truncateBuffer(Buffer.concat(stderrChunks), maxOutputBytes);
      const truncated = outInfo.truncated || errInfo.truncated || killedByCap;
      const ok = !timedOut && !aborted && exitCode === 0;
      resolve({
        ok,
        exitCode,
        signal,
        stdout: outInfo.text,
        stderr: errInfo.text,
        truncated,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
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

/** Run a shell command with cwd, timeout, output truncation and a scrubbed environment. */
export function runShellCommand(
  cmd: string,
  cwd: string,
  options: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    env?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<ShellResult> {
  return runProcess("sh", ["-c", cmd], {
    cwd,
    ...(options.env ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
