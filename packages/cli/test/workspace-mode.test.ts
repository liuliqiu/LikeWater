import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;
let lwHome: string;

function ensureBuilt(): void {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete cleanEnv.LW_CASSETTE;
  delete cleanEnv.LW_CASSETTE_FILE;
  delete cleanEnv.LW_FAKE_MODEL;
  delete cleanEnv.LW_BASE_URL;
  delete cleanEnv.LW_API_KEY;
  cleanEnv.LW_HOME = lwHome;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete cleanEnv[key];
    else cleanEnv[key] = value;
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 60000,
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-ws-mode-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("likewater --workspace-mode worktree and provenance", () => {
  it("runs a text task against a detached git worktree and records provenance", () => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "origin\n", "utf8");
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@example.com"]);
    git(repo, ["config", "user.name", "T"]);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "init"]);
    const head = git(repo, ["rev-parse", "HEAD"]);

    const res = runCli(
      [
        "run",
        "--root",
        root,
        "--text",
        "say hi",
        "--workspace-mode",
        "worktree",
        "--workspace",
        repo,
        "--json",
      ],
      { LW_FAKE_MODEL: "1" },
    );
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    const runDir = path.join(root, "runs", payload.traceId);
    const session = JSON.parse(fs.readFileSync(path.join(runDir, "session.json"), "utf8"));
    expect(session.workspaceOrigin.mode).toBe("worktree");
    expect(session.workspaceOrigin.baseCommit).toBe(head);
    expect(session.workspaceOrigin.sourceWorkspaceDir).toBe(path.resolve(repo));
    // Source repo untouched and worktree metadata cleaned/valid.
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(head);
    const worktrees = git(repo, ["worktree", "list", "--porcelain"]);
    expect(worktrees).toContain(path.join(runDir, "workspace"));

    // Persisted session metadata/summary include provenance.
    const sessionDir = path.join(lwHome, "sessions", payload.sessionId);
    const persisted = JSON.parse(fs.readFileSync(path.join(sessionDir, "session.json"), "utf8"));
    expect(persisted.workspaceOrigin.mode).toBe("worktree");
    expect(persisted.workspaceOrigin.originWorkspaceDir).toBe(path.resolve(repo));
    const metadata = JSON.parse(fs.readFileSync(path.join(sessionDir, "metadata.json"), "utf8"));
    expect(metadata.workspaceOrigin.baseCommit).toBe(head);
    const show = runCli(["sessions", "show", payload.sessionId]);
    expect(show.status, show.stderr).toBe(0);
    expect(show.stdout).toContain("workspaceMode: worktree");
    expect(show.stdout).toContain(`baseCommit: ${head}`);
  }, 60000);

  it("copy mode records fixture provenance and help documents worktree mode", () => {
    const res = runCli(["run", "--root", root, "--text", "say hi", "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    const runDir = path.join(root, "runs", payload.traceId);
    const session = JSON.parse(fs.readFileSync(path.join(runDir, "session.json"), "utf8"));
    expect(session.workspaceOrigin.mode).toBe("copy");
    expect(session.workspaceOrigin.sourceWorkspaceDir).toBeTruthy();
    expect(session.workspaceOrigin.originWorkspaceDir).toBeTruthy();
    expect(payload.report?.workspaceOrigin?.sourceWorkspaceDir).toBeTruthy();
    expect(payload.report?.workspaceDiff?.available).toBe(false);

    const help = runCli(["run", "--help"]);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("--workspace-mode copy|worktree|in-place");
  }, 60000);

  it("rejects invalid --workspace-mode values naming the expected modes", () => {
    const res = runCli(["run", "--root", root, "--text", "say hi", "--workspace-mode", "bogus"], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Invalid --workspace-mode: bogus");
    expect(res.stderr).toContain("copy|worktree|in-place");
  });
});
