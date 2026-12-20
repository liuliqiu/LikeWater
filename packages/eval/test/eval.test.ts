import fs from "node:fs";
import path from "node:path";
import { Pipeline, ruleEstimate } from "@likewater/meta";
import { loadModelsConfig } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  loadMatrix,
  loadTaskset,
  renderMatrixMarkdown,
  runMatrix,
  summarizeRows,
} from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-eval-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("taskset core-v0", () => {
  it("has 12 tasks across 3 kinds with workspaces, hidden tests and solutions", () => {
    const taskset = loadTaskset(root, "core-v0");
    expect(taskset.tasks).toHaveLength(12);
    const counts: Record<string, number> = {};
    for (const entry of taskset.tasks) {
      counts[entry.task.kind] = (counts[entry.task.kind] ?? 0) + 1;
      expect(entry.task.verifiers.length).toBeGreaterThan(0);
      for (const v of entry.task.verifiers)
        expect(["command", "json_schema", "equals"]).toContain(v.type);
      expect(entry.task.difficulty).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(path.join(entry.taskDir, "workspace"))).toBe(true);
      expect(fs.existsSync(path.join(entry.taskDir, "verifiers", "hidden.test.js"))).toBe(true);
      expect(fs.existsSync(path.join(entry.taskDir, "solution"))).toBe(true);
    }
    expect(counts["code-fix"]).toBe(5);
    expect(counts["data-extract"]).toBe(4);
    expect(counts.refactor).toBe(3);
    expect(new Set(taskset.tasks.map((t) => t.task.id)).size).toBe(12);
  });

  it("loads a filtered subset and rejects unknown task ids", () => {
    const subset = loadTaskset(root, "core-v0", {
      tasks: ["cf-sum-range", "de-invoice", "rf-extract-helper"],
    });
    expect(subset.tasks.map((t) => t.task.id)).toEqual([
      "cf-sum-range",
      "de-invoice",
      "rf-extract-helper",
    ]);
    expect(() => loadTaskset(root, "core-v0", { tasks: ["missing"] })).toThrow(/not found/);
  });

  it("all 12 reference solutions pass under FakeModel", async () => {
    const taskset = loadTaskset(root, "core-v0");
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    for (const entry of taskset.tasks) {
      const result = await pipeline.run({
        task: entry.task,
        taskDir: entry.taskDir,
        reporterMode: "deterministic",
        recompute: false,
      });
      expect(result.outcome, `${entry.task.id} should succeed`).toBe("success");
    }
  }, 120000);
});

describe("eval matrix runner", () => {
  it("runs a 3-task subset across model×harness and writes report.md/json", async () => {
    const matrix = {
      taskset: "core-v0",
      models: ["strong-a", "cheap-b"],
      harnesses: ["execute-loose@1", "execute-medium@1"],
      repeats: 1,
      reporter: "deterministic" as const,
      tasks: ["cf-sum-range", "de-invoice", "rf-extract-helper"],
    };
    const outDir = path.join(root, "results", "subset");
    const result = await runMatrix({ rootDir: root, matrix, outDir, fake: true, env: {} });
    expect(result.report.mode).toBe("fake");
    expect(result.report.rows).toHaveLength(12);
    expect(result.report.summary).toHaveLength(4);
    for (const row of result.report.rows) {
      expect(row.success).toBe(true);
      expect(row.traceId).toMatch(/^run-/);
    }
    for (const summary of result.report.summary) {
      expect(summary.successRate).toBe(1);
      expect(summary.firstPassRate).toBe(1);
      expect(summary.runs).toBe(3);
    }
    expect(fs.existsSync(result.reportMdPath)).toBe(true);
    expect(fs.existsSync(result.reportJsonPath)).toBe(true);
    const md = fs.readFileSync(result.reportMdPath, "utf8");
    expect(md).toContain("FakeModel offline data");
    expect(md).toContain("| Model | Harness | Context Mode | Runs | Success Rate |");
    expect(md).toContain("strong-a");
    expect(md).toContain("cheap-b");
    const parsed = JSON.parse(fs.readFileSync(result.reportJsonPath, "utf8"));
    expect(parsed.rows).toHaveLength(12);
    expect(parsed.summary[0].runs).toBe(3);
    // recompute ran at the end of the matrix
    expect(fs.existsSync(path.join(root, "data", "scores", "models.json"))).toBe(true);
    expect(renderMatrixMarkdown(result.report)).toContain("## Summary");
    expect(summarizeRows(result.report.rows, matrix).length).toBe(4);
  }, 120000);

  it("doubles rows for contextModes [off, on] and separates summaries per context mode", async () => {
    const matrix = {
      taskset: "core-v0",
      models: ["strong-a"],
      harnesses: ["execute-medium@1"],
      repeats: 1,
      reporter: "deterministic" as const,
      tasks: ["cf-sum-range", "de-invoice"],
      contextModes: ["off", "on"] as ("off" | "on")[],
    };
    const outDir = path.join(root, "results", "context-modes");
    const result = await runMatrix({ rootDir: root, matrix, outDir, fake: true, env: {} });
    expect(result.report.rows).toHaveLength(4);
    expect(new Set(result.report.rows.map((r) => r.contextMode))).toEqual(new Set(["off", "on"]));
    expect(result.report.summary).toHaveLength(2);
    expect(result.report.summary.map((s) => s.contextMode).sort()).toEqual(["off", "on"]);
    for (const summary of result.report.summary) {
      expect(summary.runs).toBe(2);
    }
    const md = fs.readFileSync(result.reportMdPath, "utf8");
    expect(md).toContain("| Model | Harness | Context Mode | Runs |");
    expect(md).toContain("| strong-a | execute-medium@1 | off |");
    expect(md).toContain("| strong-a | execute-medium@1 | on |");
    const parsed = JSON.parse(fs.readFileSync(result.reportJsonPath, "utf8"));
    expect(parsed.rows).toHaveLength(4);
    expect(parsed.rows.every((r: { contextMode?: string }) => r.contextMode !== undefined)).toBe(
      true,
    );
    expect(parsed.summary.map((s: { contextMode: string }) => s.contextMode)).toEqual([
      "off",
      "on",
    ]);
    expect(summarizeRows(result.report.rows, matrix)).toHaveLength(2);
  }, 120000);

  it("defaults contextModes to [off] when omitted", async () => {
    const matrix = {
      taskset: "core-v0",
      models: ["strong-a"],
      harnesses: ["execute-medium@1"],
      repeats: 1,
      reporter: "deterministic" as const,
      tasks: ["cf-sum-range"],
    };
    const outDir = path.join(root, "results", "context-default");
    const result = await runMatrix({ rootDir: root, matrix, outDir, fake: true, env: {} });
    expect(result.report.rows).toHaveLength(1);
    expect(result.report.rows[0]?.contextMode).toBe("off");
    expect(result.report.summary).toHaveLength(1);
    expect(result.report.summary[0]?.contextMode).toBe("off");
  }, 60000);
});

describe("eval matrix cost guard and live smoke", () => {
  const smallMatrix = {
    taskset: "core-v0",
    models: ["strong-a", "cheap-b"],
    harnesses: ["execute-medium@1"],
    repeats: 1,
    reporter: "deterministic" as const,
    tasks: ["cf-sum-range", "de-invoice"],
  };

  it("reports source=fake and cost guard fields when under budget", async () => {
    const outDir = path.join(root, "results", "cost-ok");
    const result = await runMatrix({
      rootDir: root,
      matrix: smallMatrix,
      outDir,
      fake: true,
      env: {},
      maxUsd: 100,
    });
    expect(result.report.source).toBe("fake");
    expect(result.report.costGuard.maxUsd).toBe(100);
    expect(result.report.costGuard.budgetExceeded).toBe(false);
    expect(result.report.costGuard.truncated).toBe(false);
    expect(result.report.costGuard.skippedRuns).toBe(0);
    expect(result.report.rows).toHaveLength(4);
    expect(result.report.costGuard.spentUsd).toBeLessThanOrEqual(100);
    const md = fs.readFileSync(result.reportMdPath, "utf8");
    expect(md).toContain("- Source: fake");
    expect(md).toContain("Cost guard: maxUsd=$100");
    const parsed = JSON.parse(fs.readFileSync(result.reportJsonPath, "utf8"));
    expect(parsed.source).toBe("fake");
    expect(parsed.costGuard.maxUsd).toBe(100);
    expect(parsed.costGuard.budgetExceeded).toBe(false);
  }, 120000);

  it("refuses to start and executes no runs when maxUsd is below the first estimate", async () => {
    const outDir = path.join(root, "results", "cost-zero");
    const result = await runMatrix({
      rootDir: root,
      matrix: smallMatrix,
      outDir,
      fake: true,
      env: {},
      maxUsd: 0,
    });
    expect(result.report.rows).toHaveLength(0);
    expect(result.report.costGuard.maxUsd).toBe(0);
    expect(result.report.costGuard.spentUsd).toBe(0);
    expect(result.report.costGuard.budgetExceeded).toBe(true);
    expect(result.report.costGuard.truncated).toBe(true);
    expect(result.report.costGuard.skippedRuns).toBe(4);
    expect(result.report.costGuard.reason).toMatch(/budget/i);
    expect(result.report.source).toBe("fake");
    const parsed = JSON.parse(fs.readFileSync(result.reportJsonPath, "utf8"));
    expect(parsed.rows).toHaveLength(0);
    expect(parsed.costGuard.budgetExceeded).toBe(true);
    const md = fs.readFileSync(result.reportMdPath, "utf8");
    expect(md).toContain("- Cost guard: maxUsd=$0");
    expect(md).toContain("budgetExceeded=true");
  }, 60000);

  it("truncates remaining runs when the cap is reached and total cost stays <= cap", async () => {
    // Put cheap-b first; a cap equal to its rule estimate allows the first run,
    // but the next (strong-a) estimate no longer fits and truncates the rest.
    const truncMatrix = {
      taskset: "core-v0",
      models: ["cheap-b", "strong-a"],
      harnesses: ["execute-medium@1"],
      repeats: 1,
      reporter: "deterministic" as const,
      tasks: ["cf-sum-range", "de-invoice"],
    };
    const taskset = loadTaskset(root, "core-v0", { tasks: ["cf-sum-range"] });
    const models = loadModelsConfig(path.join(root, "models", "models.yaml"));
    const cheapConfig = models.models.find((m) => m.id === "cheap-b");
    expect(cheapConfig).toBeDefined();
    const cap = ruleEstimate(taskset.tasks[0]!.task, {
      ...(cheapConfig ? { modelConfig: cheapConfig } : {}),
    }).expectedCostUsd;
    expect(cap).toBeGreaterThan(0);
    const outDir = path.join(root, "results", "cost-truncated");
    const result = await runMatrix({
      rootDir: root,
      matrix: truncMatrix,
      outDir,
      fake: true,
      env: {},
      maxUsd: cap,
    });
    expect(result.report.costGuard.budgetExceeded).toBe(true);
    expect(result.report.costGuard.truncated).toBe(true);
    expect(result.report.costGuard.skippedRuns).toBeGreaterThan(0);
    expect(result.report.rows.length).toBeGreaterThan(0);
    expect(result.report.rows.length).toBeLessThan(4);
    expect(result.report.costGuard.spentUsd).toBeLessThanOrEqual(cap);
    expect(result.report.costGuard.estimatedNextRunUsd).toBeGreaterThan(0);
    const md = fs.readFileSync(result.reportMdPath, "utf8");
    expect(md).toContain(`- Cost guard: maxUsd=$${cap}`);
    expect(md).toContain("budgetExceeded=true");
  }, 120000);

  it("rejects an invalid maxUsd value", async () => {
    await expect(
      runMatrix({
        rootDir: root,
        matrix: smallMatrix,
        outDir: path.join(root, "results", "bad"),
        fake: true,
        env: {},
        maxUsd: -1,
      }),
    ).rejects.toThrow(/Invalid maxUsd/);
    await expect(
      runMatrix({
        rootDir: root,
        matrix: smallMatrix,
        outDir: path.join(root, "results", "bad"),
        fake: true,
        env: {},
        maxUsd: Number.NaN,
      }),
    ).rejects.toThrow(/Invalid maxUsd/);
  });

  it("loads the repository root matrix-smoke-live.yaml", () => {
    const smokePath = path.join(REPO_ROOT, "matrix-smoke-live.yaml");
    const matrix = loadMatrix(smokePath);
    expect(matrix.taskset).toBe("core-v0");
    expect(matrix.models).toEqual(["strong-a", "cheap-b"]);
    expect(matrix.harnesses).toEqual(["execute-opencode@2"]);
    expect(matrix.repeats).toBe(1);
    expect(matrix.reporter).toBe("deterministic");
    expect(matrix.tasks).toHaveLength(3);
    expect(matrix.contextModes).toEqual(["off"]);
    const taskset = loadTaskset(root, matrix.taskset, {
      tasks: matrix.tasks,
      taskKinds: matrix.taskKinds,
    });
    expect(taskset.tasks).toHaveLength(3);
  });
});
