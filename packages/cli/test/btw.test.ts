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
  root = createTempRoot("lw-cli-btw-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

function sessionsRoot(): string {
  return path.join(lwHome, "sessions");
}

function sha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function readBtwLines(sessionId: string) {
  const file = path.join(sessionsRoot(), sessionId, "btw.jsonl");
  const lines = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  return lines.map((line) => JSON.parse(line)) as Array<{
    id: string;
    at: string;
    question: string;
    answer: string;
    modelId: string;
    tokens: { input: number; output: number };
    costUsd: number;
    latencyMs: number;
  }>;
}

describe("likewater btw", () => {
  it("answers a side question without touching the main trace or session", () => {
    const run = runCli(
      [
        "run",
        "--root",
        root,
        "--task",
        path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml"),
        "--json",
      ],
      { LW_FAKE_MODEL: "1" },
    );
    expect(run.status, run.stderr).toBe(0);
    const sessionId: string = JSON.parse(run.stdout).sessionId;
    const sessionDir = path.join(sessionsRoot(), sessionId);
    const tracePath = path.join(sessionDir, "trace.jsonl");
    const sessionPath = path.join(sessionDir, "session.json");
    const metadataPath = path.join(sessionDir, "metadata.json");
    const traceHash = sha256(tracePath);
    const sessionHash = sha256(sessionPath);
    const metadataHash = sha256(metadataPath);

    const first = runCli(["btw", sessionId, "这个任务的目标是什么？", "--root", root], {
      LW_FAKE_MODEL: "1",
    });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout.trim().length).toBeGreaterThan(0);

    const records = readBtwLines(sessionId);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.question).toBe("这个任务的目标是什么？");
    expect(record.answer.length).toBeGreaterThan(0);
    expect(record.modelId).toBeTruthy();
    expect(record.tokens.input).toBeGreaterThanOrEqual(0);
    expect(record.tokens.output).toBeGreaterThanOrEqual(0);
    expect(typeof record.costUsd).toBe("number");
    expect(typeof record.latencyMs).toBe("number");
    expect(Number.isNaN(Date.parse(record.at))).toBe(false);
    expect(record.id).toBeTruthy();
    expect(first.stdout).toContain(record.answer);

    const second = runCli(["btw", sessionId, "再问一次", "--root", root, "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(second.status, second.stderr).toBe(0);
    const secondPayload = JSON.parse(second.stdout) as { question: string; answer: string };
    expect(secondPayload.question).toBe("再问一次");
    expect(secondPayload.answer.length).toBeGreaterThan(0);

    expect(readBtwLines(sessionId)).toHaveLength(2);
    expect(sha256(tracePath)).toBe(traceHash);
    expect(sha256(sessionPath)).toBe(sessionHash);
    expect(sha256(metadataPath)).toBe(metadataHash);
  }, 60000);

  it("fails with a clear error for a missing session", () => {
    const result = runCli(["btw", "no-such-session", "question", "--root", root], {
      LW_FAKE_MODEL: "1",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Session not found");
  });
});
