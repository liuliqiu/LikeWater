import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;
let lwHome: string;
const TASK = path.join(REPO_ROOT, "tasksets", "core-v0", "cf-sum-range", "task.yaml");
const SOLUTION = path.join(REPO_ROOT, "tasksets", "core-v0", "cf-sum-range", "solution", "sum.js");
const MOCK_AGENT = path.join(
  REPO_ROOT,
  "packages",
  "agents",
  "test",
  "fixtures",
  "mock-acp-agent.mjs",
);

function ensureBuilt(): void {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  env.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete env.LW_CASSETTE;
  delete env.LW_CASSETTE_FILE;
  delete env.LW_BASE_URL;
  delete env.LW_API_KEY;
  delete env.LW_ACP_COMMAND;
  delete env.LW_NO_HANDOFF;
  env.LW_HOME = lwHome;
  env.LW_FAKE_MODEL = "1";
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function mockCommand(mode: string): string {
  return `"${process.execPath}" "${MOCK_AGENT}" ${mode}`;
}

function writeHandoffConfig(mode = "write-fix"): void {
  fs.writeFileSync(
    path.join(root, "handoff.yaml"),
    `handoff:
  enabled: true
  policy:
    maxHops: 2
    cooldownMs: 0
    restartCandidate: true
    allowDowngradeWithoutVerification: true
    irreversibleRequires: "human-or-strong"
    triggers: { maxToolFailures: 3, contextRatio: 0.85, costRatio: 1.5, latencyRatio: 2.0 }
  targets:
    - id: external-acp
      kind: acp
      label: "Fake ACP agent"
      command: '${mockCommand(mode)}'
      envAllowlist: ["PATH", "HOME", "MOCK_WRITE_FILE", "MOCK_WRITE_CONTENT"]
      timeoutMs: 10000
      capabilities: { tools: true, workspaceWrite: true, taskKinds: ["code-fix", "refactor", "task"] }
      costModel: { unit: "call", fixedUsd: 0.02 }
      permissions:
        approvalPolicy: "none"
        tools: ["read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "run_command"]
        allowIrreversible: false
      trust: 0.95
      estLatencyMs: 1000
`,
    "utf8",
  );
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-acp-handoff-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("likewater run automatic ACP handoff (issue #36)", () => {
  it("runs configured ACP target with --handoff-target, verifies and writes agents score", () => {
    writeHandoffConfig("write-fix");
    const solution = fs.readFileSync(SOLUTION, "utf8");
    const res = spawnSync(
      process.execPath,
      [
        cliPath,
        "run",
        "--root",
        root,
        "--task",
        TASK,
        "--handoff-target",
        "external-acp",
        "--json",
      ],
      {
        cwd: root,
        env: cleanEnv({
          MOCK_WRITE_FILE: "sum.js",
          MOCK_WRITE_CONTENT: solution,
        }),
        encoding: "utf8",
        timeout: 60000,
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout) as {
      outcome: string;
      report: { handoff?: { verifiedPassed: number; targets: string[] } };
      traceFile: string;
    };
    expect(payload.outcome).toBe("success");
    expect(payload.report.handoff?.verifiedPassed).toBeGreaterThanOrEqual(1);
    expect(payload.report.handoff?.targets).toContain("external-acp");
    const events = fs
      .readFileSync(payload.traceFile, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { type: string });
    const types = events.map((event) => event.type);
    for (const required of [
      "handoff.decided",
      "handoff.sent",
      "handoff.received",
      "handoff.verified",
    ]) {
      expect(types).toContain(required);
    }
    expect(fs.existsSync(path.join(root, "data", "scores", "agents.json"))).toBe(true);
    // Manual delegate path is unaffected: no handoff events when --acp is used.
    const manual = spawnSync(
      process.execPath,
      [
        cliPath,
        "delegate",
        "--root",
        root,
        "--text",
        "manual task",
        "--acp",
        mockCommand("standard"),
        "--json",
      ],
      { cwd: root, env: cleanEnv(), encoding: "utf8", timeout: 60000 },
    );
    expect(manual.status, manual.stderr).toBe(0);
    const manualPayload = JSON.parse(manual.stdout) as { outcome: string; traceFile: string };
    expect(manualPayload.outcome).toBe("success");
    const manualTypes = fs
      .readFileSync(manualPayload.traceFile, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(manualTypes.some((type) => type.startsWith("handoff."))).toBe(false);
  }, 60000);

  it("--no-handoff disables automatic handoff for the run", () => {
    writeHandoffConfig("write-fix");
    const solution = fs.readFileSync(SOLUTION, "utf8");
    const res = spawnSync(
      process.execPath,
      [
        cliPath,
        "run",
        "--root",
        root,
        "--task",
        TASK,
        "--handoff-target",
        "external-acp",
        "--no-handoff",
        "--json",
      ],
      {
        cwd: root,
        env: cleanEnv({
          MOCK_WRITE_FILE: "sum.js",
          MOCK_WRITE_CONTENT: solution,
        }),
        encoding: "utf8",
        timeout: 60000,
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout) as {
      outcome: string;
      report: { handoff?: unknown };
      traceFile: string;
    };
    expect(payload.outcome).toBe("success");
    expect(payload.report.handoff).toBeUndefined();
    const types = fs
      .readFileSync(payload.traceFile, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types.some((type) => type.startsWith("handoff."))).toBe(false);
  }, 60000);
});
