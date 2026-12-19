import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;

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

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-status-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = (id: string) => path.join(root, "tasksets", "core-v0", id, "task.yaml");

describe("likewater run status and --json output", () => {
  it("--json prints a single parseable JSON object on stdout with no status lines", () => {
    const res = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range"), "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    expect(payload.traceId).toMatch(/^run-/);
    expect(payload.outcome).toBe("success");
    expect(typeof payload.turns).toBe("number");
    expect(payload.turns).toBeGreaterThan(0);
    expect(typeof payload.costUsd).toBe("number");
    expect(typeof payload.latencyMs).toBe("number");
    expect(payload.tokens).toEqual({
      input: expect.any(Number),
      output: expect.any(Number),
    });
    expect(payload.tokens.input).toBeGreaterThan(0);
    expect(payload.tokens.output).toBeGreaterThan(0);
    expect(payload.estimate.difficulty).toBeGreaterThanOrEqual(1);
    expect(payload.report).not.toBeNull();
    expect(payload.report.outcome).toBe("success");
    expect(fs.existsSync(payload.traceFile)).toBe(true);
    expect(payload.sessionFile).toBeTruthy();
    expect(fs.existsSync(payload.sessionFile)).toBe(true);
    expect(res.stderr).not.toContain("[turn");
    expect(res.stdout).not.toContain("traceId:");
  }, 60000);

  it("non --json prints status lines to stderr and estimate-vs-actual summary to stdout", () => {
    const res = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range")], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain("[turn");
    expect(res.stderr).toContain("model ");
    expect(res.stderr).toContain("budget 剩余 $");
    expect(res.stderr).toContain("→ "); // tool.called ok line
    expect(res.stdout).toContain("outcome: success");
    expect(res.stdout).toContain("预估 vs 实际");
    expect(res.stdout).toContain("difficulty");
    expect(res.stdout).toContain("tokens: input=");
    expect(res.stdout).toContain("session:");
    expect(res.stdout).toContain("attribution:");
    expect(res.stdout).toContain("recommendations:");
  }, 60000);

  it("shows budget remaining and context ratio when enabled", () => {
    const res = runCli(
      ["run", "--root", root, "--task", taskPath("cf-sum-range"), "--context-mode", "on"],
      { LW_FAKE_MODEL: "1" },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain("context.checked ratio=");
    expect(res.stderr).toContain("context ");
    expect(res.stdout).toContain("预估 vs 实际");
  }, 60000);
});
