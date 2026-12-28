import fs from "node:fs";
import path from "node:path";
import { gitToplevel } from "../workspace.js";
import type { SessionQueryScope, SessionSearchScopeMode } from "./types.js";

const gitRootCache = new Map<string, string | undefined>();
const MAX_GIT_CACHE = 512;

function cachedGitToplevel(dir: string): string | undefined {
  if (gitRootCache.has(dir)) return gitRootCache.get(dir);
  let found: string | undefined;
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      found = gitToplevel(dir);
    }
  } catch {
    found = undefined;
  }
  if (gitRootCache.size >= MAX_GIT_CACHE) gitRootCache.clear();
  gitRootCache.set(dir, found);
  return found;
}

/** Resolve a path to a normalized absolute path (undefined for blank input). */
export function normalizeAbsPath(
  value: string | undefined | null,
  base: string = process.cwd(),
): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("\0")) return undefined;
  return path.resolve(base, trimmed);
}

/** Deduplicate + normalize a list of workspace path candidates. */
export function normalizeWorkspacePaths(
  candidates: Array<string | undefined | null>,
  base: string = process.cwd(),
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = normalizeAbsPath(candidate, base);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

/** Whether two normalized paths have a non-empty intersection. */
export function workspacePathsIntersect(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const set = new Set(a);
  return b.some((p) => set.has(p));
}

export interface ProjectKeyInput {
  /** Explicit project label from task.project / CLI --project / metadata.project. */
  explicitProject?: string;
  /** Main workspace directory (origin > source > run workspace > cwd). */
  mainWorkspace?: string;
}

/**
 * Resolve the project key for a session or run:
 * 1) explicit project label, 2) git repository root of the main workspace,
 * 3) the main workspace path itself.
 */
export function resolveProjectKey(input: ProjectKeyInput): string | undefined {
  const explicit = input.explicitProject?.trim();
  if (explicit) return `project:${explicit}`;
  const main = normalizeAbsPath(input.mainWorkspace);
  if (!main) return undefined;
  const gitRoot = cachedGitToplevel(main);
  if (gitRoot) return `git:${gitRoot}`;
  return `path:${main}`;
}

export interface BuildScopeInput {
  mode?: SessionSearchScopeMode | string;
  workspacePaths?: Array<string | undefined | null>;
  explicitProject?: string;
  mainWorkspace?: string;
  cwd?: string;
}

/** Build the effective query scope for a run/CLI call. */
export function buildSessionQueryScope(input: BuildScopeInput): SessionQueryScope {
  const base = input.cwd ?? process.cwd();
  const candidates = [...(input.workspacePaths ?? [])];
  if (input.cwd) candidates.push(input.cwd);
  if (input.mainWorkspace) candidates.push(input.mainWorkspace);
  const workspacePaths = normalizeWorkspacePaths(candidates, base);
  const mainWorkspace = normalizeAbsPath(input.mainWorkspace, base) ?? workspacePaths[0];
  const projectKey = resolveProjectKey({
    ...(input.explicitProject ? { explicitProject: input.explicitProject } : {}),
    ...(mainWorkspace ? { mainWorkspace } : {}),
  });
  const mode: SessionSearchScopeMode = input.mode === "all" ? "all" : "workspace";
  return {
    mode,
    workspacePaths,
    ...(projectKey ? { projectKey } : {}),
    ...(input.explicitProject?.trim() ? { project: input.explicitProject.trim() } : {}),
  };
}

/**
 * Authorize access to a target session:
 * - scope "all" allows everything,
 * - otherwise workspace path intersection OR equal projectKey is required.
 */
export function isSessionAuthorized(
  target: { workspacePaths: string[]; projectKey?: string },
  scope: SessionQueryScope,
): boolean {
  if (scope.mode === "all") return true;
  if (workspacePathsIntersect(scope.workspacePaths, target.workspacePaths)) return true;
  if (scope.projectKey && target.projectKey && scope.projectKey === target.projectKey) {
    return true;
  }
  return false;
}
