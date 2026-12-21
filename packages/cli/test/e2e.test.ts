import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanupTempRoot,
  createTempRoot,
  REPO_ROOT,
  setMetaMode,
} from "../../../tests/helpers/temp-root.js";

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
  root = createTempRoot("lw-cli-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = (id: string) => path.join(root, "tasksets", "core-v0", id, "task.yaml");

describe("likewater CLI e2e (FakeModel, offline)", () => {
  it("run --task completes end-to-end and writes trace/report/scores", () => {
    const res = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range")], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("outcome: success");
    expect(res.stdout).toContain("dispatch: strong-a × execute-medium@1");
    expect(res.stdout).toContain("traceId: run-");
    const traceMatch = /^trace:\s+(.+)$/m.exec(res.stdout);
    expect(traceMatch?.[1]).toBeTruthy();
    expect(fs.existsSync(traceMatch![1]!.trim())).toBe(true);
    expect(fs.existsSync(path.join(root, "data", "reports.jsonl"))).toBe(true);
    const scoreFile = path.join(root, "data", "scores", "models.json");
    expect(fs.existsSync(scoreFile)).toBe(true);
    const scores = JSON.parse(fs.readFileSync(scoreFile, "utf8"));
    expect(scores.entries.some((e: { modelId: string }) => e.modelId === "strong-a")).toBe(true);
    expect(fs.existsSync(path.join(root, "data", "calibration.json"))).toBe(true);

    const show = runCli(["score", "show", "--root", root]);
    expect(show.status, show.stderr).toBe(0);
    expect(show.stdout).toContain("strong-a");
    expect(show.stdout).toContain("blended");
    expect(show.stdout).toContain("source");

    const calib = runCli(["calibration", "show", "--root", root]);
    expect(calib.status, calib.stderr).toBe(0);
    expect(calib.stdout).toContain("code-fix");

    const replay = runCli(["replay", "--root", root, "--trace", traceMatch![1]!.trim()]);
    expect(replay.status, replay.stderr).toBe(0);
    expect(replay.stdout).toContain("run.finished");
    expect(replay.stdout).toContain("outcome: success");
  });

  it("supports --model fake:* and estimate --json / harness commands", () => {
    setMetaMode(root, "thorough");
    const res = runCli([
      "run",
      "--root",
      root,
      "--task",
      taskPath("de-invoice"),
      "--model",
      "fake:cheap-b",
      "--reporter",
      "deterministic",
    ]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("outcome: success");
    expect(res.stdout).toContain("dispatch: cheap-b × execute-medium@1");

    const est = runCli(["estimate", "--root", root, "--task", taskPath("de-invoice"), "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(est.status, est.stderr).toBe(0);
    const estimate = JSON.parse(est.stdout);
    expect(estimate.difficulty).toBeGreaterThanOrEqual(1);
    expect(estimate.source).toBe("model");

    const list = runCli(["harness", "list", "--root", root]);
    expect(list.status).toBe(0);
    expect(list.stdout).toContain(`root: ${root}`);
    expect(list.stdout).toContain("execute-medium");
    expect(list.stdout).toContain("estimate-tight");
    for (const id of ["execute-opencode", "execute-pi", "execute-freehand"]) {
      expect(list.stdout).toContain(id);
    }
    const listLines = list.stdout.split("\n").filter((line) => line.trim().length > 0);
    expect(listLines).toHaveLength(11);
    expect(listLines[0]).toBe(`root: ${root}`);
    expect(listLines[1]).toBe(`harnesses: ${path.join(root, "harnesses")}`);
    expect(listLines[2]).toContain("id");

    const show = runCli(["harness", "show", "execute-medium@1", "--root", root]);
    expect(show.status).toBe(0);
    expect(show.stdout).toContain("id: execute-medium");
    expect(show.stdout).toContain("maxTurns: 50");
  });

  it("dry-run reports estimate and dispatch without executing", () => {
    const res = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range"), "--dry-run"], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("outcome: aborted");
    expect(res.stdout).toContain("dispatch:");
    expect(res.stdout).toContain("dry-run");
    expect(fs.existsSync(path.join(root, "data", "reports.jsonl"))).toBe(false);
  });

  it("eval run --matrix on a 3-task subset generates report.md and report.json", () => {
    const matrixPath = path.join(root, "matrix-small.yaml");
    fs.writeFileSync(
      matrixPath,
      [
        "taskset: core-v0",
        "models: [strong-a, cheap-b]",
        "harnesses: [execute-medium@1]",
        "repeats: 1",
        "reporter: deterministic",
        "tasks: [cf-sum-range, de-invoice, rf-extract-helper]",
      ].join("\n"),
    );
    const outDir = path.join(root, "results", "small");
    const res = runCli(["eval", "run", "--root", root, "--matrix", matrixPath, "--out", outDir], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("success");
    expect(res.stdout).toContain("report.md");
    const mdPath = path.join(outDir, "report.md");
    const jsonPath = path.join(outDir, "report.json");
    expect(fs.existsSync(mdPath)).toBe(true);
    expect(fs.existsSync(jsonPath)).toBe(true);
    const md = fs.readFileSync(mdPath, "utf8");
    expect(md).toContain("FakeModel offline data");
    expect(md).toContain("| Model | Harness | Context Mode | Runs |");
    const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    expect(parsed.rows).toHaveLength(6);
    expect(parsed.summary).toHaveLength(2);
  }, 60000);

  it("eval run --max-usd validates input, records source/cost guard, and can refuse/truncate", () => {
    const matrixPath = path.join(root, "matrix-cost.yaml");
    fs.writeFileSync(
      matrixPath,
      [
        "taskset: core-v0",
        "models: [strong-a, cheap-b]",
        "harnesses: [execute-medium@1]",
        "repeats: 1",
        "reporter: deterministic",
        "tasks: [cf-sum-range, de-invoice]",
      ].join("\n"),
    );

    // Invalid values are rejected with a clear error.
    const badOut = path.join(root, "results", "bad-cost");
    for (const bad of ["abc", "-1", ""]) {
      const res = runCli(
        ["eval", "run", "--root", root, "--matrix", matrixPath, "--out", badOut, "--max-usd", bad],
        { LW_FAKE_MODEL: "1" },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/Invalid --max-usd/);
    }

    // Generous cap completes and reports fake source + cost guard.
    const okOut = path.join(root, "results", "cost-ok");
    const ok = runCli(
      ["eval", "run", "--root", root, "--matrix", matrixPath, "--out", okOut, "--max-usd", "100"],
      { LW_FAKE_MODEL: "1" },
    );
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("source: fake");
    expect(ok.stdout).toContain("cost guard: within budget");
    const okParsed = JSON.parse(fs.readFileSync(path.join(okOut, "report.json"), "utf8"));
    expect(okParsed.source).toBe("fake");
    expect(okParsed.costGuard.maxUsd).toBe(100);
    expect(okParsed.costGuard.budgetExceeded).toBe(false);
    expect(okParsed.rows).toHaveLength(4);

    // Zero cap refuses to start any run.
    const zeroOut = path.join(root, "results", "cost-zero");
    const zero = runCli(
      ["eval", "run", "--root", root, "--matrix", matrixPath, "--out", zeroOut, "--max-usd", "0"],
      { LW_FAKE_MODEL: "1" },
    );
    expect(zero.status, zero.stderr).toBe(0);
    expect(zero.stdout).toContain("cost guard: budget exceeded");
    const zeroParsed = JSON.parse(fs.readFileSync(path.join(zeroOut, "report.json"), "utf8"));
    expect(zeroParsed.rows).toHaveLength(0);
    expect(zeroParsed.costGuard.budgetExceeded).toBe(true);
    expect(zeroParsed.costGuard.spentUsd).toBe(0);
    expect(zeroParsed.costGuard.skippedRuns).toBe(4);
  }, 120000);
});
