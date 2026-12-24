import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureDir, nowIso, writeJsonFileAtomic } from "@likewater/core";
import { sessionsDir } from "./sessions.js";

export type BackgroundStatusValue = "running" | "completed" | "failed" | "stopped";

export interface BackgroundStatus {
  id: string;
  pid?: number;
  status: BackgroundStatusValue;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  taskId?: string;
  modelId?: string;
  harnessId?: string;
  turns: number;
  costUsd: number;
  outcome?: string;
  traceId?: string;
  error?: string;
  logFile?: string;
  resultFile?: string;
}

export interface BackgroundResultPayload {
  traceId: string;
  outcome: string;
  turns: number;
  tokens: { input: number; output: number };
  costUsd: number;
  latencyMs: number;
  estimate: unknown;
  report: unknown;
  traceFile: string;
  sessionFile?: string;
  sessionId: string;
  sessionDir: string;
}

export interface BackgroundSessionEntry {
  id: string;
  status: BackgroundStatusValue | string;
  pid?: number;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  taskId: string;
  modelId?: string;
  harnessId?: string;
  turns: number;
  costUsd: number;
  outcome?: string;
  pauseReason?: string;
  traceId?: string;
  error?: string;
  source: "status" | "metadata";
}

/** Marker env set on detached background run children. */
export const BG_JOB_ENV = "LW_BG_JOB";
/** Session id env passed from the parent to the background child. */
export const SESSION_ID_ENV = "LW_SESSION_ID";

export function isBackgroundJob(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "yes"].includes((env[BG_JOB_ENV] ?? "").trim().toLowerCase());
}

export function backgroundSessionId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `bg-${stamp}-${rand}`;
}

export function sessionDirFor(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(sessionsDir(env), id);
}

function statusPath(id: string, env: NodeJS.ProcessEnv): string {
  return path.join(sessionDirFor(id, env), "status.json");
}

function resultPath(id: string, env: NodeJS.ProcessEnv): string {
  return path.join(sessionDirFor(id, env), "result.json");
}

function metadataPath(id: string, env: NodeJS.ProcessEnv): string {
  return path.join(sessionDirFor(id, env), "metadata.json");
}

function readJsonFileSafe<T>(filePath: string): T | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function readBackgroundStatus(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): BackgroundStatus | undefined {
  return readJsonFileSafe<BackgroundStatus>(statusPath(id, env));
}

export function readBackgroundResult(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): BackgroundResultPayload | undefined {
  return readJsonFileSafe<BackgroundResultPayload>(resultPath(id, env));
}

export function writeBackgroundStatus(
  id: string,
  patch: Partial<BackgroundStatus>,
  env: NodeJS.ProcessEnv = process.env,
): BackgroundStatus {
  const dir = sessionDirFor(id, env);
  ensureDir(dir);
  const now = nowIso();
  const existing = readBackgroundStatus(id, env);
  const base: BackgroundStatus = existing ?? {
    id,
    status: "running",
    startedAt: now,
    updatedAt: now,
    turns: 0,
    costUsd: 0,
    logFile: path.join(dir, "run.log"),
    resultFile: path.join(dir, "result.json"),
  };
  const next: BackgroundStatus = {
    ...base,
    ...patch,
    id,
    updatedAt: patch.updatedAt ?? now,
  };
  writeJsonFileAtomic(statusPath(id, env), next);
  return next;
}

export function isProcessAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface StartBackgroundOptions {
  /** CLI arguments for the child run, with --bg stripped. */
  argv: string[];
  /** Path to the CLI entry script (dist/index.js). */
  cliScript: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  sessionId?: string;
}

export interface StartedBackground {
  sessionId: string;
  sessionDir: string;
  logFile: string;
  pid?: number;
}

/** Spawn a detached background run and return immediately. */
export function startBackgroundRun(options: StartBackgroundOptions): StartedBackground {
  const env = options.env ?? process.env;
  const sessionId = options.sessionId ?? backgroundSessionId();
  const dir = sessionDirFor(sessionId, env);
  ensureDir(dir);
  const logFile = path.join(dir, "run.log");
  const startedAt = nowIso();
  writeBackgroundStatus(
    sessionId,
    {
      status: "running",
      startedAt,
      updatedAt: startedAt,
      turns: 0,
      costUsd: 0,
      logFile,
      resultFile: resultPath(sessionId, env),
    },
    env,
  );
  const logFd = fs.openSync(logFile, "a");
  let pid: number | undefined;
  try {
    const child = spawn(process.execPath, [options.cliScript, ...options.argv], {
      cwd: options.cwd ?? process.cwd(),
      env: {
        ...env,
        [SESSION_ID_ENV]: sessionId,
        [BG_JOB_ENV]: "1",
      },
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    pid = child.pid;
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }
  const current = readBackgroundStatus(sessionId, env);
  if (current && current.pid === undefined && pid !== undefined) {
    writeBackgroundStatus(sessionId, { pid }, env);
  }
  return { sessionId, sessionDir: dir, logFile, pid };
}

export function listBackgroundSessions(
  env: NodeJS.ProcessEnv = process.env,
): BackgroundSessionEntry[] {
  const root = sessionsDir(env);
  if (!fs.existsSync(root)) return [];
  const entries: BackgroundSessionEntry[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const status = readJsonFileSafe<BackgroundStatus>(path.join(root, id, "status.json"));
    if (status) {
      entries.push({
        id: status.id ?? id,
        status: status.status,
        pid: status.pid,
        startedAt: status.startedAt,
        updatedAt: status.updatedAt,
        endedAt: status.endedAt,
        taskId: status.taskId ?? "-",
        modelId: status.modelId,
        harnessId: status.harnessId,
        turns: status.turns ?? 0,
        costUsd: status.costUsd ?? 0,
        outcome: status.outcome,
        traceId: status.traceId,
        error: status.error,
        source: "status",
      });
      continue;
    }
    const metadata = readJsonFileSafe<Record<string, unknown>>(
      path.join(root, id, "metadata.json"),
    );
    if (!metadata) continue;
    entries.push({
      id: typeof metadata.id === "string" ? metadata.id : id,
      status: typeof metadata.status === "string" ? metadata.status : "finished",
      startedAt:
        typeof metadata.createdAt === "string" ? metadata.createdAt : String(metadata.updatedAt),
      updatedAt: typeof metadata.updatedAt === "string" ? metadata.updatedAt : "",
      taskId: typeof metadata.taskId === "string" ? metadata.taskId : "-",
      modelId: typeof metadata.modelId === "string" ? metadata.modelId : undefined,
      harnessId: typeof metadata.harnessId === "string" ? metadata.harnessId : undefined,
      turns: typeof metadata.turns === "number" ? metadata.turns : 0,
      costUsd: typeof metadata.costUsd === "number" ? metadata.costUsd : 0,
      outcome: typeof metadata.outcome === "string" ? metadata.outcome : undefined,
      pauseReason: typeof metadata.pauseReason === "string" ? metadata.pauseReason : undefined,
      traceId: typeof metadata.traceId === "string" ? metadata.traceId : undefined,
      source: "metadata",
    });
  }
  return entries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export function findBackgroundSession(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): BackgroundSessionEntry | undefined {
  const status = readBackgroundStatus(id, env);
  if (status) {
    return {
      id: status.id ?? id,
      status: status.status,
      pid: status.pid,
      startedAt: status.startedAt,
      updatedAt: status.updatedAt,
      endedAt: status.endedAt,
      taskId: status.taskId ?? "-",
      modelId: status.modelId,
      harnessId: status.harnessId,
      turns: status.turns ?? 0,
      costUsd: status.costUsd ?? 0,
      outcome: status.outcome,
      traceId: status.traceId,
      error: status.error,
      source: "status",
    };
  }
  const metadata = readJsonFileSafe<Record<string, unknown>>(metadataPath(id, env));
  if (metadata) {
    return {
      id: typeof metadata.id === "string" ? metadata.id : id,
      status: typeof metadata.status === "string" ? metadata.status : "finished",
      startedAt:
        typeof metadata.createdAt === "string" ? metadata.createdAt : String(metadata.updatedAt),
      updatedAt: typeof metadata.updatedAt === "string" ? metadata.updatedAt : "",
      taskId: typeof metadata.taskId === "string" ? metadata.taskId : "-",
      turns: typeof metadata.turns === "number" ? metadata.turns : 0,
      costUsd: typeof metadata.costUsd === "number" ? metadata.costUsd : 0,
      outcome: typeof metadata.outcome === "string" ? metadata.outcome : undefined,
      pauseReason: typeof metadata.pauseReason === "string" ? metadata.pauseReason : undefined,
      source: "metadata",
    };
  }
  return undefined;
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0)
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function elapsedMsFor(entry: {
  startedAt?: string;
  endedAt?: string;
  updatedAt?: string;
  status?: string;
}): number {
  const start = entry.startedAt ? Date.parse(entry.startedAt) : Number.NaN;
  if (!Number.isFinite(start)) return 0;
  const ended = entry.endedAt
    ? Date.parse(entry.endedAt)
    : entry.status === "completed" || entry.status === "failed" || entry.status === "stopped"
      ? Date.parse(entry.updatedAt ?? "")
      : Date.now();
  const end = Number.isFinite(ended) ? ended : Date.now();
  return Math.max(0, end - start);
}

/** Stop a background session. Returns a human-readable message and whether it was signalled. */
export async function stopBackgroundSession(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
  waitMs = 3000,
): Promise<{ message: string; stopped: boolean; notRunning?: boolean }> {
  const dir = sessionDirFor(id, env);
  if (!fs.existsSync(dir)) {
    return { message: `Session not found: ${id}`, stopped: false };
  }
  const status = readBackgroundStatus(id, env);
  if (!status) {
    return {
      message: `Session ${id} has no background status (not a background run).`,
      stopped: false,
    };
  }
  if (status.status !== "running") {
    return {
      message: `Session ${id} is not running (status: ${status.status})`,
      stopped: false,
      notRunning: true,
    };
  }
  const pid = status.pid;
  if (!isProcessAlive(pid)) {
    writeBackgroundStatus(id, { status: "stopped", endedAt: nowIso() }, env);
    return {
      message: `Session ${id} was not running (process exited); marked stopped.`,
      stopped: false,
    };
  }
  try {
    process.kill(pid as number, "SIGTERM");
  } catch (error) {
    return { message: `Failed to stop session ${id}: ${(error as Error).message}`, stopped: false };
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid as number, "SIGKILL");
    } catch {
      // Process exited between checks.
    }
  }
  writeBackgroundStatus(id, { status: "stopped", endedAt: nowIso() }, env);
  return { message: `stopped background session ${id} (pid ${pid})`, stopped: true };
}

/** Tail a file from a byte offset, returning newly appended text. */
export function readLogFrom(filePath: string, offset: number): { text: string; offset: number } {
  if (!fs.existsSync(filePath)) return { text: "", offset };
  const data = fs.readFileSync(filePath);
  if (data.length <= offset) return { text: "", offset };
  return { text: data.subarray(offset).toString("utf8"), offset: data.length };
}
