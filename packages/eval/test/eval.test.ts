import fs from "node:fs";
import path from "node:path";
import { Pipeline } from "@likewater/meta";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { loadTaskset, renderMatrixMarkdown, runMatrix, summarizeRows } from "../src/index.js";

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
