import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanEnv } from "./exec.js";
import type { TaskSpec, WorkspaceDiff, WorkspaceMode, WorkspaceOrigin } from "./schema.js";

/** Map an absolute path prefix (an origin/source workspace) to the run workspace. */
export interface PathMapping {
  from: string;
  to: string;
}

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "LikeWater",
  GIT_AUTHOR_EMAIL: "likewater@local",
  GIT_COMMITTER_NAME: "LikeWater",
  GIT_COMMITTER_EMAIL: "likewater@local",
};

export interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
}

/** Run git synchronously with a scrubbed environment (never prompts). */
export function git(cwd: string, args: string[], env: Record<string, string> = {}): GitRunResult {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...cleanEnv(), ...GIT_ENV, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return {
    ok: result.status === 0 && !result.error,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? String(result.error.message) : ""),
    status: result.status,
  };
}

/** Resolve the git repository root containing `dir`, or undefined when not a git repo. */
export function gitToplevel(dir: string): string | undefined {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs)) return undefined;
  // Guard against inheriting an unrelated parent repository: git rev-parse would
  // happily discover a parent repo, so require the toplevel to be the dir itself
  // unless the dir has its own .git entry. Callers that accept a subdirectory use
  // gitToplevelFor explicitly.
  const res = git(abs, ["rev-parse", "--show-toplevel"]);
  if (!res.ok) return undefined;
  const top = res.stdout.trim();
  return top.length > 0 ? path.resolve(top) : undefined;
}

/** True when `dir` itself contains a `.git` file or directory. */
export function hasOwnGit(dir: string): boolean {
  return fs.existsSync(path.join(path.resolve(dir), ".git"));
}

/** Current HEAD commit of a git repo, or undefined when unavailable. */
export function gitHeadCommit(dir: string): string | undefined {
  const res = git(dir, ["rev-parse", "HEAD"]);
  if (!res.ok) return undefined;
  const sha = res.stdout.trim();
  return sha.length > 0 ? sha : undefined;
}

/** True when `git status --porcelain` reports any change in the repo. */
export function gitIsDirty(dir: string): boolean {
  const res = git(dir, ["status", "--porcelain"]);
  return res.ok && res.stdout.trim().length > 0;
}

/**
 * Create a snapshot commit from the repo's current working tree without
 * modifying the repository's index, refs or working tree: uses a temporary
 * GIT_INDEX_FILE with `git add -A` + `write-tree` + `commit-tree -p HEAD`.
 */
export function createSnapshotCommit(repoDir: string): string {
  const baseCommit = gitHeadCommit(repoDir);
  if (!baseCommit) {
    throw new Error(`cannot snapshot ${repoDir}: repository has no HEAD commit`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-snapshot-"));
  const indexFile = path.join(tmpDir, "index");
  try {
    const env = { GIT_INDEX_FILE: indexFile };
    const readTree = git(repoDir, ["read-tree", baseCommit], env);
    if (!readTree.ok) {
      throw new Error(`git read-tree failed: ${readTree.stderr.trim() || "unknown error"}`);
    }
    const add = git(repoDir, ["add", "-A"], env);
    if (!add.ok) {
      throw new Error(`git add -A failed: ${add.stderr.trim() || "unknown error"}`);
    }
    const writeTree = git(repoDir, ["write-tree"], env);
    if (!writeTree.ok) {
      throw new Error(`git write-tree failed: ${writeTree.stderr.trim() || "unknown error"}`);
    }
    const tree = writeTree.stdout.trim();
    const commit = git(repoDir, [
      "commit-tree",
      tree,
      "-p",
      baseCommit,
      "-m",
      "likewater workspace snapshot",
    ]);
    if (!commit.ok) {
      throw new Error(`git commit-tree failed: ${commit.stderr.trim() || "unknown error"}`);
    }
    const sha = commit.stdout.trim();
    if (!sha) throw new Error("git commit-tree returned an empty commit id");
    return sha;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface CreatedWorktree {
  workspaceDir: string;
  origin: WorkspaceOrigin;
}

/**
 * Create a detached git worktree for a task workspace fixture. When the source
 * repo has uncommitted changes, a snapshot commit (temporary index, no ref
 * updates, no source index/worktree mutations) is created and checked out.
 */
export function createWorktreeWorkspace(input: {
  sourceDir: string;
  worktreeDir: string;
  originWorkspaceDir?: string;
}): CreatedWorktree {
  const sourceDir = path.resolve(input.sourceDir);
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new Error(
      `workspaceMode "worktree" requires an existing workspace directory: ${sourceDir}`,
    );
  }
  if (!hasOwnGit(sourceDir)) {
    throw new Error(
      `workspaceMode "worktree" requires a git repository fixture at ${sourceDir} (no .git found); use copy mode for non-git fixtures`,
    );
  }
  const top = gitToplevel(sourceDir);
  if (!top || top !== sourceDir) {
    throw new Error(
      `workspaceMode "worktree" requires the workspace fixture to be the git repository root: ${sourceDir}${top ? ` (repository root is ${top})` : ""}`,
    );
  }
  const baseCommit = gitHeadCommit(sourceDir);
  if (!baseCommit) {
    throw new Error(
      `workspaceMode "worktree" requires a git repository with at least one commit: ${sourceDir}`,
    );
  }
  const sourceDirty = gitIsDirty(sourceDir);
  let baseSnapshot: string | undefined;
  let checkoutTarget = baseCommit;
  if (sourceDirty) {
    baseSnapshot = createSnapshotCommit(sourceDir);
    checkoutTarget = baseSnapshot;
  }
  const worktreeDir = path.resolve(input.worktreeDir);
  const existed = fs.existsSync(worktreeDir);
  const add = git(sourceDir, ["worktree", "add", "--detach", worktreeDir, checkoutTarget]);
  if (!add.ok) {
    if (existed && fs.existsSync(worktreeDir) && fs.readdirSync(worktreeDir).length === 0) {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    }
    throw new Error(`git worktree add failed: ${add.stderr.trim() || "unknown error"}`);
  }
  const origin: WorkspaceOrigin = {
    mode: "worktree",
    workspaceDir: worktreeDir,
    sourceWorkspaceDir: sourceDir,
    originWorkspaceDir: input.originWorkspaceDir
      ? path.resolve(input.originWorkspaceDir)
      : sourceDir,
    baseCommit,
    ...(baseSnapshot ? { baseSnapshot } : {}),
    sourceDirty,
  };
  return { workspaceDir: worktreeDir, origin };
}

/**
 * Remove git worktree metadata for a workspace directory (best effort). Safe to
 * call on non-worktree directories (returns false when no worktree metadata is
 * found).
 */
export function removeWorktreeMetadata(worktreeDir: string, originRepoDir?: string): boolean {
  const abs = path.resolve(worktreeDir);
  if (!fs.existsSync(abs)) return false;
  let repoDir = originRepoDir ? path.resolve(originRepoDir) : undefined;
  const dotGit = path.join(abs, ".git");
  if (!repoDir && fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
    try {
      const content = fs.readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(content);
      if (match?.[1]) {
        // <common>/.git/worktrees/<name> -> <common>/.git -> <common>
        const gitDir = path.resolve(abs, match[1].trim());
        const worktreesDir = path.dirname(gitDir);
        if (path.basename(worktreesDir) === "worktrees") {
          const commonGitDir = path.dirname(worktreesDir);
          repoDir =
            path.basename(commonGitDir) === ".git" ? path.dirname(commonGitDir) : commonGitDir;
        }
      }
    } catch {
      // Best effort; fall back to explicit repo removal/prune below.
    }
  }
  let removed = false;
  if (repoDir && fs.existsSync(repoDir)) {
    const res = git(repoDir, ["worktree", "remove", "--force", abs]);
    removed = res.ok;
    git(repoDir, ["worktree", "prune"]);
  } else if (fs.existsSync(dotGit)) {
    // Unknown repo location: drop the worktree gitdir pointer and prune later.
    removed = true;
  }
  if (removed && fs.existsSync(abs)) {
    fs.rmSync(abs, { recursive: true, force: true });
  }
  return removed;
}

/** Resolve the source fixture directory for a task (absolute or taskDir-relative). */
export function resolveTaskWorkspaceSource(task: TaskSpec, taskDir: string): string {
  if (task.workspace) {
    return path.resolve(taskDir, task.workspace);
  }
  const taskDirAbs = path.resolve(taskDir);
  if (hasOwnGit(taskDirAbs) || hasOwnGit(path.join(taskDirAbs, "workspace"))) {
    const nested = path.join(taskDirAbs, "workspace");
    if (hasOwnGit(nested)) return nested;
    return taskDirAbs;
  }
  return path.join(taskDirAbs, "workspace");
}

/** Resolve an optional task.workspaceOrigin path relative to the task directory. */
export function resolveTaskWorkspaceOrigin(task: TaskSpec, taskDir: string): string | undefined {
  if (!task.workspaceOrigin) return undefined;
  return path.resolve(taskDir, task.workspaceOrigin);
}

/** Build path mappings from origin/source workspace roots to the run workspace. */
export function buildCopyPathMappings(
  workspaceDir: string,
  sourceWorkspaceDir?: string,
  originWorkspaceDir?: string,
): PathMapping[] {
  const target = path.resolve(workspaceDir);
  const roots = new Set<string>();
  for (const root of [sourceWorkspaceDir, originWorkspaceDir]) {
    if (!root) continue;
    const abs = path.resolve(root);
    if (abs !== target) roots.add(abs);
  }
  return [...roots].map((from) => ({ from, to: target }));
}

/** Create copy-mode provenance (records git baseline when the fixture is a repo). */
export function buildCopyWorkspaceOrigin(input: {
  workspaceDir: string;
  sourceWorkspaceDir: string;
  originWorkspaceDir?: string;
}): WorkspaceOrigin {
  const source = path.resolve(input.sourceWorkspaceDir);
  const top = hasOwnGit(source) ? gitToplevel(source) : undefined;
  const baseCommit = top ? gitHeadCommit(top) : undefined;
  const sourceDirty = top ? gitIsDirty(top) : undefined;
  return {
    mode: "copy",
    workspaceDir: path.resolve(input.workspaceDir),
    sourceWorkspaceDir: source,
    originWorkspaceDir: path.resolve(input.originWorkspaceDir ?? source),
    ...(baseCommit ? { baseCommit } : {}),
    ...(sourceDirty !== undefined ? { sourceDirty } : {}),
  };
}

const DEFAULT_DIFF_LIMIT = 20_000;

/**
 * Summarize changes in a run workspace with `git status --short` / `git diff`.
 * Returns available=false with a note for non-git workspaces.
 */
export function collectWorkspaceDiff(
  workspaceDir: string,
  origin: WorkspaceOrigin | undefined,
  options: { diffLimit?: number } = {},
): WorkspaceDiff {
  const abs = path.resolve(workspaceDir);
  if (!fs.existsSync(abs)) {
    return { available: false, note: "workspace directory does not exist" };
  }
  const top = gitToplevel(abs);
  if (!top) {
    return { available: false, note: "workspace is not a git repository" };
  }
  const inside = path.relative(top, abs);
  const gitPath = inside ? [inside.split(path.sep).join("/")] : [];
  const status = git(top, ["status", "--short", ...gitPath]);
  if (!status.ok) {
    return { available: false, note: `git status failed: ${status.stderr.trim()}` };
  }
  const statusShort = status.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  const changedFiles = statusShort
    .map((line) => line.slice(3).trim())
    .filter((line) => line.length > 0)
    .map((file) => file.replace(/^.* -> /, ""));
  const diffBase = origin?.baseSnapshot ?? origin?.baseCommit;
  const diffArgs = diffBase
    ? ["diff", "--stat", diffBase, "--", ...gitPath]
    : ["diff", "--stat", "--", ...gitPath];
  const diffStat = git(top, diffArgs);
  const fullDiffArgs = diffBase ? ["diff", diffBase, "--", ...gitPath] : ["diff", "--", ...gitPath];
  const fullDiff = git(top, fullDiffArgs);
  const limit = options.diffLimit ?? DEFAULT_DIFF_LIMIT;
  let diffText = fullDiff.ok ? fullDiff.stdout : undefined;
  let truncated = false;
  if (diffText !== undefined && diffText.length > limit) {
    diffText = diffText.slice(0, limit);
    truncated = true;
  }
  return {
    available: true,
    ...(origin?.baseCommit ? { baseCommit: origin.baseCommit } : {}),
    ...(origin?.baseSnapshot ? { baseSnapshot: origin.baseSnapshot } : {}),
    changedFiles,
    statusShort,
    ...(diffStat.ok && diffStat.stdout.trim().length > 0
      ? { diffStat: diffStat.stdout.trimEnd() }
      : {}),
    ...(diffText !== undefined && diffText.trim().length > 0 ? { diff: diffText } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

/** Normalize a workspace mode value (accept "in-place" alias). */
export function normalizeWorkspaceMode(value: string | undefined): WorkspaceMode | undefined {
  if (value === undefined) return undefined;
  if (value === "in-place") return "inPlace";
  if (value === "copy" || value === "worktree" || value === "inPlace") return value;
  return undefined;
}
