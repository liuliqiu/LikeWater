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

function cleanEnv(env: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  out.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  out.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete out.LW_CASSETTE;
  delete out.LW_CASSETTE_FILE;
  delete out.LW_FAKE_MODEL;
  delete out.LW_BASE_URL;
  delete out.LW_API_KEY;
  delete out.LW_BG_JOB;
  delete out.LW_SESSION_ID;
  out.LW_HOME = lwHome;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv(env),
    encoding: "utf8",
    timeout: 60000,
  });
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-bg-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = (id: string) => path.join(root, "tasksets", "core-v0", id, "task.yaml");

function sessionsRoot(): string {
  return path.join(lwHome, "sessions");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCompleted(id: string, timeoutMs = 10000): Promise<void> {
  const dir = path.join(sessionsRoot(), id);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const statusFile = path.join(dir, "status.json");
    const resultFile = path.join(dir, "result.json");
    if (fs.existsSync(statusFile) && fs.existsSync(resultFile)) {
      try {
        const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
        if (status.status === "completed") return;
        if (status.status === "failed") return;
      } catch {
        // File may be mid-write; retry.
      }
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for background session ${id} to complete`);
}

describe("likewater background runs", () => {
  it("runs --bg, then ps/status/attach/stop work end-to-end", async () => {
    const started = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range"), "--bg"], {
      LW_FAKE_MODEL: "1",
    });
    expect(started.status, started.stderr).toBe(0);
    const match = /started background session (\S+)/.exec(started.stdout);
    expect(match?.[1]).toBeTruthy();
    const sessionId = match![1]!;
    expect(sessionId.startsWith("bg-")).toBe(true);

    const dir = path.join(sessionsRoot(), sessionId);
    expect(fs.existsSync(path.join(dir, "status.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "run.log"))).toBe(true);

    await waitForCompleted(sessionId);

    const status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
    expect(status.id).toBe(sessionId);
    expect(status.status).toBe("completed");
    expect(status.outcome).toBe("success");
    expect(status.taskId).toBe("cf-sum-range");
    expect(typeof status.pid).toBe("number");
    expect(typeof status.startedAt).toBe("string");
    expect(typeof status.updatedAt).toBe("string");
    expect(typeof status.turns).toBe("number");
    expect(status.turns).toBeGreaterThan(0);
    expect(typeof status.costUsd).toBe("number");
    expect(status.traceId).toMatch(/^run-/);

    const result = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
    expect(result.sessionId).toBe(sessionId);
    expect(result.outcome).toBe("success");
    expect(result.tokens).toEqual({
      input: expect.any(Number),
      output: expect.any(Number),
    });
    expect(result.estimate).toBeTruthy();
    expect(result.report).not.toBeNull();
    expect(typeof result.costUsd).toBe("number");
    expect(typeof result.turns).toBe("number");
    expect(typeof result.latencyMs).toBe("number");

    const ps = runCli(["ps"]);
    expect(ps.status, ps.stderr).toBe(0);
    expect(ps.stdout).toContain(sessionId);
    expect(ps.stdout).toContain("cf-sum-range");
    expect(ps.stdout).toContain("completed");
    expect(ps.stdout).toContain("success");

    const statusCmd = runCli(["status", sessionId]);
    expect(statusCmd.status, statusCmd.stderr).toBe(0);
    expect(statusCmd.stdout).toContain(`id: ${sessionId}`);
    expect(statusCmd.stdout).toContain("status: completed");
    expect(statusCmd.stdout).toContain("outcome: success");

    const attach = runCli(["attach", sessionId]);
    expect(attach.status, attach.stderr).toBe(0);
    expect(attach.stdout).toContain("outcome: success");
    expect(attach.stdout).toContain(sessionId);

    const stop = runCli(["stop", sessionId]);
    expect(`${stop.stdout}${stop.stderr}`).toContain("not running");
    expect(stop.status).toBe(0);
  }, 60000);

  it("ps prints a hint when no background sessions exist", () => {
    const res = runCli(["ps"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("No background sessions");
  });

  it("status and attach report missing sessions clearly", () => {
    const status = runCli(["status", "bg-does-not-exist"]);
    expect(status.status).not.toBe(0);
    expect(`${status.stdout}${status.stderr}`).toContain("Session not found");
    const attach = runCli(["attach", "bg-does-not-exist"]);
    expect(attach.status).not.toBe(0);
    expect(`${attach.stdout}${attach.stderr}`).toContain("Session not found");
    const stop = runCli(["stop", "bg-does-not-exist"]);
    expect(stop.status).not.toBe(0);
    expect(`${stop.stdout}${stop.stderr}`).toContain("Session not found");
  });

  it("attach follows a running session until completion", async () => {
    const started = runCli(
      ["run", "--root", root, "--task", taskPath("cf-sum-range"), "--bg", "--json"],
      { LW_FAKE_MODEL: "1" },
    );
    expect(started.status, started.stderr).toBe(0);
    const sessionId = /started background session (\S+)/.exec(started.stdout)![1]!;
    const attach = runCli(["attach", sessionId]);
    expect(attach.status, attach.stderr).toBe(0);
    expect(attach.stdout).toContain(sessionId);
    expect(attach.stdout).toContain("outcome: success");
    const dir = path.join(sessionsRoot(), sessionId);
    const status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
    expect(status.status).toBe("completed");
  }, 60000);

  it("stop reports a friendly message for a stopped/unknown state", () => {
    const dir = path.join(sessionsRoot(), "bg-manual");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "status.json"),
      `${JSON.stringify({
        id: "bg-manual",
        status: "completed",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        turns: 1,
        costUsd: 0,
        outcome: "success",
      })}\n`,
      "utf8",
    );
    const stop = runCli(["stop", "bg-manual"]);
    expect(`${stop.stdout}${stop.stderr}`).toContain("not running");
  });
});
