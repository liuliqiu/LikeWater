import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TaskEstimate, WorkspaceOrigin } from "./schema.js";

const EXCLUDED_DIRS = new Set(["node_modules", "dist", ".git"]);

export interface SessionMetadata {
  id: string;
  traceId: string;
  taskId: string;
  createdAt: string;
  updatedAt: string;
  status: string;
  outcome?: string;
  pauseReason?: string;
  modelId: string;
  harnessId: string;
  turns: number;
  costUsd: number;
  estimate?: TaskEstimate;
  actual?: { turns: number; costUsd: number; latencyMs: number };
  traceFile: string;
  sessionFile: string;
  workspaceDir: string;
  /** Workspace provenance (mode, origin, git baseline) for the run. */
  workspaceOrigin?: WorkspaceOrigin;
  reportFile?: string;
  summaryFile: string;
  /** Working directory recorded by ACP session/new (optional). */
  cwd?: string;
  /** Optional session title set via ACP session/title. */
  title?: string;
  /** Optional explicit project label (task.yaml `project`, CLI `--project`). */
  project?: string;
}

/** Root home directory for persisted sessions (`LW_HOME` or `~/.likewater`). */
export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.LW_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".likewater");
}

export function sessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHomeDir(env), "sessions");
}

function isExcludedPath(rootDir: string, src: string): boolean {
  const rel = path.relative(rootDir, src);
  if (!rel) return false;
  return rel.split(path.sep).some((segment) => EXCLUDED_DIRS.has(segment));
}

/** Copy a directory tree, skipping node_modules and dist anywhere beneath it. */
export function copyWorkspaceSnapshot(src: string, dest: string): void {
  const resolvedSrc = path.resolve(src);
  const resolvedDest = path.resolve(dest);
  if (resolvedSrc === resolvedDest) return;
  fs.rmSync(resolvedDest, { recursive: true, force: true });
  if (!fs.existsSync(resolvedSrc)) {
    fs.mkdirSync(resolvedDest, { recursive: true });
    return;
  }
  fs.cpSync(resolvedSrc, resolvedDest, {
    recursive: true,
    filter: (source) => !isExcludedPath(resolvedSrc, source),
  });
}

/** Human-readable status label: paused sessions show their pause reason. */
export function formatSessionStatus(status: string, pauseReason?: string): string {
  if (status === "paused") return pauseReason ? `paused(${pauseReason})` : "paused";
  return status;
}

export function listSessionMetadata(env: NodeJS.ProcessEnv = process.env): SessionMetadata[] {
  const root = sessionsDir(env);
  if (!fs.existsSync(root)) return [];
  const entries: SessionMetadata[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const metadataPath = path.join(root, entry.name, "metadata.json");
    if (!fs.existsSync(metadataPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as SessionMetadata;
      entries.push({ ...parsed, id: parsed.id ?? entry.name });
    } catch {
      // Skip malformed metadata files.
    }
  }
  return entries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export function findSession(
  idRef: string,
  env: NodeJS.ProcessEnv = process.env,
): SessionMetadata | undefined {
  const root = sessionsDir(env);
  const direct = path.join(root, idRef, "metadata.json");
  if (fs.existsSync(direct)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(direct, "utf8")) as SessionMetadata;
      return { ...parsed, id: parsed.id ?? idRef };
    } catch {
      // Fall through to scan.
    }
  }
  return listSessionMetadata(env).find((entry) => entry.id === idRef || entry.traceId === idRef);
}
