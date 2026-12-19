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
  for (const key of [
    "LW_CASSETTE",
    "LW_CASSETTE_FILE",
    "LW_FAKE_MODEL",
    "LW_BASE_URL",
    "LW_API_KEY",
    "ALIYUN_TP_BASE_URL",
    "ALIYUN_TP_API_KEY",
    "DEEPSEEK_BASE_URL",
    "DEEPSEEK_API_KEY",
  ]) {
    delete cleanEnv[key];
  }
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
  root = createTempRoot("lw-cli-stats-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

interface TraceFixture {
  id: string;
  at: string;
  day: string;
  model: string;
  kind: string;
  outcome: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  latencyMs: number;
}

function writeTrace(fixture: TraceFixture): void {
  const dir = path.join(root, "traces", fixture.day);
  fs.mkdirSync(dir, { recursive: true });
  const base = { traceId: fixture.id, at: fixture.at };
  const events = [
    { ...base, seq: 0, type: "run.started", taskId: `task-${fixture.id}`, taskKind: fixture.kind },
    {
      ...base,
      seq: 1,
      type: "dispatch.decided",
      decision: {
        modelId: fixture.model,
        harnessId: "execute-medium@1",
        delegate: false,
        utility: 0.5,
        reasons: [],
      },
    },
    {
      ...base,
      seq: 2,
      type: "model.called",
      modelId: fixture.model,
      tokens: { input: fixture.tokensIn, output: fixture.tokensOut },
      costUsd: fixture.costUsd,
      latencyMs: 100,
      finishReason: "stop",
    },
    {
      ...base,
      seq: 3,
      type: "run.finished",
      outcome: fixture.outcome,
      costUsd: fixture.costUsd,
      latencyMs: fixture.latencyMs,
    },
  ];
  fs.writeFileSync(
    path.join(dir, `${fixture.id}.jsonl`),
    `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
    "utf8",
  );
}

const RECENT_DAY = new Date().toISOString().slice(0, 10);

function seedTraces(): void {
  writeTrace({
    id: "r1",
    at: `${RECENT_DAY}T10:00:00.000Z`,
    day: RECENT_DAY,
    model: "strong-a",
    kind: "code-fix",
    outcome: "success",
    tokensIn: 1000,
    tokensOut: 200,
    costUsd: 0.01,
    latencyMs: 1000,
  });
  writeTrace({
    id: "r2",
    at: `${RECENT_DAY}T11:00:00.000Z`,
    day: RECENT_DAY,
    model: "strong-a",
    kind: "code-fix",
    outcome: "failed",
    tokensIn: 2000,
    tokensOut: 400,
    costUsd: 0.02,
    latencyMs: 3000,
  });
  writeTrace({
    id: "r3",
    at: "2020-01-01T09:00:00.000Z",
    day: "2020-01-01",
    model: "cheap-b",
    kind: "data-extract",
    outcome: "aborted",
    tokensIn: 500,
    tokensOut: 100,
    costUsd: 0.005,
    latencyMs: 500,
  });
}

describe("likewater stats", () => {
  it("prints a friendly message when there are no traces", () => {
    const res = runCli(["stats", "--root", root]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("No runs found");
  });

  it("--json outputs pure parseable JSON with correct totals", () => {
    seedTraces();
    const res = runCli(["stats", "--root", root, "--json"]);
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    expect(res.stderr.trim()).toBe("");
    expect(payload.totals.runs).toBe(3);
    expect(payload.totals.success).toBe(1);
    expect(payload.totals.failed).toBe(1);
    expect(payload.totals.aborted).toBe(1);
    expect(payload.totals.successRate).toBeCloseTo(1 / 3, 5);
    expect(payload.totals.tokens).toEqual({ input: 3500, output: 700 });
    expect(payload.totals.costUsd).toBeCloseTo(0.035, 6);
    expect(payload.totals.latencyAvgMs).toBe(1500);
    expect(payload.totals.latencyP95Ms).toBe(3000);
  });

  it("groups by model (default), kind, and day", () => {
    seedTraces();
    const byModel = JSON.parse(runCli(["stats", "--root", root, "--json"]).stdout);
    expect(byModel.by).toBe("model");
    const modelGroups = Object.fromEntries(byModel.groups.map((g: any) => [g.key, g]));
    expect(modelGroups["strong-a"].runs).toBe(2);
    expect(modelGroups["strong-a"].success).toBe(1);
    expect(modelGroups["strong-a"].failed).toBe(1);
    expect(modelGroups["strong-a"].costUsd).toBeCloseTo(0.03, 6);
    expect(modelGroups["cheap-b"].runs).toBe(1);
    expect(modelGroups["cheap-b"].aborted).toBe(1);

    const byKind = JSON.parse(runCli(["stats", "--root", root, "--by", "kind", "--json"]).stdout);
    const kindGroups = Object.fromEntries(byKind.groups.map((g: any) => [g.key, g]));
    expect(kindGroups["code-fix"].runs).toBe(2);
    expect(kindGroups["data-extract"].runs).toBe(1);
    expect(kindGroups["data-extract"].tokens.input).toBe(500);

    const byDay = JSON.parse(runCli(["stats", "--root", root, "--by", "day", "--json"]).stdout);
    const dayGroups = Object.fromEntries(byDay.groups.map((g: any) => [g.key, g]));
    expect(dayGroups[RECENT_DAY].runs).toBe(2);
    expect(dayGroups["2020-01-01"].runs).toBe(1);
  });

  it("--since filters by relative duration and ISO date", () => {
    seedTraces();
    const recent = JSON.parse(runCli(["stats", "--root", root, "--since", "7d", "--json"]).stdout);
    expect(recent.totals.runs).toBe(2);
    expect(recent.groups.every((g: any) => g.key !== "cheap-b")).toBe(true);

    const iso = JSON.parse(
      runCli(["stats", "--root", root, "--since", "2020-01-01T00:00:00Z", "--json"]).stdout,
    );
    expect(iso.totals.runs).toBe(3);
  });

  it("rejects an invalid --since with a clear error", () => {
    seedTraces();
    const res = runCli(["stats", "--root", root, "--since", "bogus"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Invalid --since value");
  });

  it("renders aligned human-readable table and lists stats in --help", () => {
    seedTraces();
    const res = runCli(["stats", "--root", root]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Runs: 3");
    expect(res.stdout).toContain("model");
    expect(res.stdout).toContain("strong-a");
    expect(res.stdout).toContain("cheap-b");
    expect(res.stdout).toContain("33.3%");

    const help = runCli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("likewater stats");
  });
});
