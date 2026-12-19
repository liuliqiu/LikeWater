import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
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

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-fork-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = (id: string) => path.join(root, "tasksets", "core-v0", id, "task.yaml");

function sessionsRoot(): string {
  return path.join(lwHome, "sessions");
}

function snapshotDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        out[`${path.relative(dir, full)}/`] = "dir";
        walk(full);
      } else {
        out[path.relative(dir, full)] = crypto
          .createHash("sha256")
          .update(fs.readFileSync(full))
          .digest("hex");
      }
    }
  };
  walk(dir);
  return out;
}

/** Baseline fork snapshot written at fork creation time (before the resumed run). */
function readForkBaseline(sessionId: string) {
  return JSON.parse(fs.readFileSync(path.join(sessionsRoot(), sessionId, "fork.json"), "utf8")) as {
    traceId: string;
    turns: number;
    messages: unknown[];
    modelId: string;
    status: string;
  };
}

function readSession(sessionId: string) {
  return JSON.parse(
    fs.readFileSync(path.join(sessionsRoot(), sessionId, "session.json"), "utf8"),
  ) as {
    traceId: string;
    turns: number;
    messages: unknown[];
    modelId: string;
    status: string;
    outcome?: string;
    decision?: { modelId: string };
  };
}

describe("likewater fork", () => {
  it("forks at a turn, runs the new session to success, and leaves the source untouched", () => {
    const run = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range"), "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(run.status, run.stderr).toBe(0);
    const payload = JSON.parse(run.stdout);
    const sourceId: string = payload.sessionId ?? payload.traceId;
    const source = readSession(sourceId);
    const sourceTraceId = source.traceId;
    expect(source.messages.length).toBeGreaterThan(3);
    expect(source.turns).toBeGreaterThan(1);
    const sourceSnapshot = snapshotDir(path.join(sessionsRoot(), sourceId));

    const fork = runCli(["fork", sourceId, "--root", root, "--at", "1", "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(fork.status, fork.stderr).toBe(0);
    const forkPayload = JSON.parse(fork.stdout);
    const forkId: string = forkPayload.sessionId;
    expect(forkId).toBeTruthy();
    expect(forkId).not.toBe(sourceId);
    expect(fs.existsSync(path.join(sessionsRoot(), forkId))).toBe(true);
    expect(fs.existsSync(path.join(sessionsRoot(), forkId, "metadata.json"))).toBe(true);

    const baseline = readForkBaseline(forkId);
    expect(baseline.traceId).not.toBe(sourceTraceId);
    expect(baseline.turns).toBe(1);
    expect(baseline.messages.length).toBeLessThan(source.messages.length);
    expect(baseline.status).toBe("running");
    const forked = readSession(forkId);
    expect(forked.traceId).not.toBe(sourceTraceId);
    expect(forkPayload.traceId).toBe(forked.traceId);
    expect(forked.status).toBe("finished");
    expect(forked.outcome).toBe("success");
    expect(fs.existsSync(path.join(sessionsRoot(), forkId, "workspace", "sum.js"))).toBe(true);

    // Source session directory must be byte-for-byte untouched.
    expect(snapshotDir(path.join(sessionsRoot(), sourceId))).toEqual(sourceSnapshot);
    expect(readSession(sourceId).traceId).toBe(sourceTraceId);
  }, 60000);

  it("clamps --at beyond the available turns and warns", () => {
    const run = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range"), "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(run.status, run.stderr).toBe(0);
    const sourceId: string = JSON.parse(run.stdout).sessionId;
    const source = readSession(sourceId);

    const fork = runCli(["fork", sourceId, "--root", root, "--at", "999", "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(fork.status, fork.stderr).toBe(0);
    expect(fork.stderr).toContain("clamped");
    const forkId: string = JSON.parse(fork.stdout).sessionId;
    const baseline = readForkBaseline(forkId);
    expect(baseline.turns).toBe(source.turns);
    expect(readSession(forkId).outcome).toBe("success");
  }, 60000);

  it("overrides the model in the forked session and emits fork summary", () => {
    const run = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range"), "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(run.status, run.stderr).toBe(0);
    const sourceId: string = JSON.parse(run.stdout).sessionId;

    const fork = runCli(["fork", sourceId, "--root", root, "--at", "2", "--model", "cheap-b"], {
      LW_FAKE_MODEL: "1",
    });
    expect(fork.status, fork.stderr).toBe(0);
    expect(fork.stdout).toContain("outcome: success");
    const idMatch = /^sessionId:\s+(.+)$/m.exec(fork.stdout);
    const forkId = idMatch?.[1]?.trim();
    expect(forkId).toBeTruthy();
    const baseline = readForkBaseline(forkId!);
    expect(baseline.modelId).toBe("cheap-b");
    const forked = readSession(forkId!);
    expect(forked.modelId).toBe("cheap-b");
    expect(forked.decision?.modelId).toBe("cheap-b");
    expect(forked.outcome).toBe("success");
    expect(fork.stdout).toContain(`forkedFrom: ${sourceId}`);
  }, 60000);

  it("replaces the task input with --text without touching the source task", () => {
    const run = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range"), "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(run.status, run.stderr).toBe(0);
    const sourceId: string = JSON.parse(run.stdout).sessionId;
    const originalTaskFile = path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");
    const beforeTask = fs.readFileSync(originalTaskFile, "utf8");

    const fork = runCli(
      ["fork", sourceId, "--root", root, "--at", "1", "--text", "fixed task input", "--json"],
      { LW_FAKE_MODEL: "1" },
    );
    expect(fork.status, fork.stderr).toBe(0);
    const forkId: string = JSON.parse(fork.stdout).sessionId;
    const forkSession = JSON.parse(
      fs.readFileSync(path.join(sessionsRoot(), forkId, "session.json"), "utf8"),
    ) as { taskDir: string };
    expect(forkSession.taskDir).not.toBe(path.dirname(originalTaskFile));
    const forkedTaskYaml = fs.readFileSync(path.join(forkSession.taskDir, "task.yaml"), "utf8");
    expect(forkedTaskYaml).toContain("fixed task input");
    expect(fs.readFileSync(originalTaskFile, "utf8")).toBe(beforeTask);
  }, 60000);
});
