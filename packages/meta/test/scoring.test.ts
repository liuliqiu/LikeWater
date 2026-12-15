import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { loadCalibration, loadModelScores, recomputeScores } from "../src/index.js";

const ESTIMATE = {
  difficulty: 3 as const,
  risk: "medium" as const,
  verifiability: "objective" as const,
  expectedTurns: 4,
  neededCapabilities: ["tools"],
  expectedCostUsd: 0.01,
  expectedLatencyMs: 1000,
  confidence: 0.5,
  reasons: ["test"],
};

function report(overrides: {
  modelId?: string;
  taskClass?: string;
  outcome?: "success" | "escalated-success" | "failed" | "aborted" | "human";
  costUsd?: number;
  latencyMs?: number;
  escalations?: number;
  toolFailures?: number;
  difficultyError?: number;
  costRatio?: number;
  latencyRatio?: number;
  traceId?: string;
}) {
  const escalations = overrides.escalations ?? 0;
  return {
    traceId: overrides.traceId ?? `tr-${Math.random().toString(16).slice(2)}`,
    taskId: "task-1",
    taskClass: overrides.taskClass ?? "code-fix",
    modelId: overrides.modelId ?? "strong-a",
    harnessId: "execute-medium@1",
    outcome: overrides.outcome ?? "success",
    estimate: ESTIMATE,
    actual: {
      turns: 3,
      toolCalls: 2,
      toolFailures: overrides.toolFailures ?? 0,
      verificationsPassed: 1,
      verificationsFailed: 0,
      escalations,
      costUsd: overrides.costUsd ?? 0.01,
      latencyMs: overrides.latencyMs ?? 1000,
    },
    observedDifficulty: 3,
    calibration: {
      difficultyError: overrides.difficultyError ?? 0,
      costRatio: overrides.costRatio ?? 1,
      latencyRatio: overrides.latencyRatio ?? 1,
    },
    attribution: [],
    recommendations: [],
  };
}

function writeReports(root: string, rows: unknown[]): void {
  fs.writeFileSync(
    path.join(root, "data", "reports.jsonl"),
    `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
  );
}

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-scoring-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("scoring synthesis", () => {
  it("aggregates measured metrics and blends with static using w=n/(n+10)", () => {
    writeReports(root, [
      report({
        outcome: "success",
        costUsd: 0.1,
        latencyMs: 100,
        difficultyError: 1,
        costRatio: 2,
        latencyRatio: 1,
      }),
      report({
        outcome: "escalated-success",
        costUsd: 0.2,
        latencyMs: 300,
        escalations: 1,
        difficultyError: -1,
        costRatio: 3,
        latencyRatio: 2,
      }),
      report({
        modelId: "cheap-b",
        taskClass: "data-extract",
        outcome: "failed",
        costUsd: 0.05,
        latencyMs: 500,
        toolFailures: 1,
        difficultyError: 2,
        costRatio: 1.5,
        latencyRatio: 1,
      }),
    ]);
    const result = recomputeScores(root, { generatedAt: "2026-12-15T00:00:00.000Z" });
    const strong = result.scores.entries.find(
      (e) => e.modelId === "strong-a" && e.taskClass === "code-fix",
    );
    expect(strong).toBeDefined();
    expect(strong!.source).toBe("blended");
    expect(strong!.measured).toEqual({
      samples: 2,
      successRate: 1,
      firstPassRate: 0.5,
      toolFailureRate: 0,
      escalationRate: 0.5,
      costPerSuccessUsd: 0.15,
      p95LatencyMs: 300,
    });
    const w = 2 / 12;
    expect(strong!.weightMeasured).toBeCloseTo(0.1667, 4);
    expect(strong!.blended).toBeCloseTo(Math.round((w * 1 + (1 - w) * 0.88) * 10000) / 10000, 4);
    expect(strong!.static?.value).toBe(0.88);

    const cheap = result.scores.entries.find(
      (e) => e.modelId === "cheap-b" && e.taskClass === "data-extract",
    );
    expect(cheap!.source).toBe("blended");
    expect(cheap!.measured?.samples).toBe(1);
    expect(cheap!.measured?.toolFailureRate).toBe(1);
    expect(cheap!.measured?.successRate).toBe(0);

    const staticOnly = result.scores.entries.find(
      (e) => e.modelId === "strong-a" && e.taskClass === "data-extract",
    );
    expect(staticOnly!.source).toBe("static-only");
    expect(staticOnly!.measured).toBeNull();
    expect(staticOnly!.weightMeasured).toBe(0);
    expect(staticOnly!.blended).toBe(0.9);

    expect(result.calibration.kinds["code-fix"]?.samples).toBe(2);
    expect(result.calibration.kinds["code-fix"]?.meanDifficultyError).toBe(0);
    expect(result.calibration.kinds["code-fix"]?.meanCostRatio).toBe(2.5);
    expect(result.calibration.kinds["code-fix"]?.meanLatencyRatio).toBe(1.5);
    expect(result.calibration.kinds["data-extract"]?.samples).toBe(1);
    expect(result.calibration.kinds["data-extract"]?.meanDifficultyError).toBe(2);
    expect(loadModelScores(root)?.entries.length).toBe(result.scores.entries.length);
    expect(loadCalibration(root)?.kinds["code-fix"]?.samples).toBe(2);
  });

  it("uses w = 0.5 at n = 10", () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      report({ modelId: "strong-a", taskClass: "data-extract", traceId: `tr-${i}` }),
    );
    writeReports(root, rows);
    const result = recomputeScores(root);
    const entry = result.scores.entries.find(
      (e) => e.modelId === "strong-a" && e.taskClass === "data-extract",
    );
    expect(entry!.measured?.samples).toBe(10);
    expect(entry!.weightMeasured).toBe(0.5);
    // static 0.90, measured 1.0 -> 0.95
    expect(entry!.blended).toBe(0.95);
  });

  it("is static-only without reports and skips human/unassigned reports", () => {
    const empty = recomputeScores(root);
    expect(empty.scores.entries.length).toBeGreaterThan(0);
    expect(empty.scores.entries.every((e) => e.source === "static-only")).toBe(true);
    expect(empty.calibration.kinds).toEqual({});

    writeReports(root, [
      report({ modelId: "unassigned", outcome: "human" }),
      report({ modelId: "strong-a", taskClass: "code-fix", traceId: "tr-real" }),
    ]);
    const result = recomputeScores(root);
    const strong = result.scores.entries.find(
      (e) => e.modelId === "strong-a" && e.taskClass === "code-fix",
    );
    expect(strong!.measured?.samples).toBe(1);
    expect(result.scores.entries.some((e) => e.modelId === "unassigned")).toBe(false);
  });
});
