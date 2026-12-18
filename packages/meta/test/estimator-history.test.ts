import fs from "node:fs";
import path from "node:path";
import { HarnessLibrary } from "@likewater/harness";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { Estimator, loadTaskFile, Pipeline, ruleEstimate } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-estimator-history-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

function harness(): ReturnType<HarnessLibrary["load"]> {
  return new HarnessLibrary({ dir: path.join(root, "harnesses") }).load("estimate-tight@1");
}

function record(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    taskId: "t",
    kind: "code-fix",
    difficulty: 3,
    expectedTurns: 5,
    expectedCostUsd: 0.01,
    expectedLatencyMs: 1000,
    actualDifficulty: 3,
    actualTurns: 5,
    actualCostUsd: 0.01,
    actualLatencyMs: 1000,
    difficultyError: 0,
    costRatio: 1,
    latencyRatio: 1,
    outcome: "success",
    needsThoroughReview: false,
    reasons: [],
    ...overrides,
  });
}

function writeEstimates(lines: string[]): string {
  const file = path.join(root, "data", "estimates.jsonl");
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

describe("Estimator fast mode history", () => {
  it("averages matching kind records from estimates.jsonl", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const file = writeEstimates([
      record({ actualDifficulty: 2, actualTurns: 4, actualCostUsd: 0.02, actualLatencyMs: 1000 }),
      record({ actualDifficulty: 5, actualTurns: 7, actualCostUsd: 0.06, actualLatencyMs: 3000 }),
      record({
        kind: "refactor",
        actualDifficulty: 1,
        actualTurns: 100,
        actualCostUsd: 9,
        actualLatencyMs: 99999,
      }),
    ]);
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: () => {
        throw new Error("adapter must not be called in fast mode");
      },
    });
    const estimator = new Estimator({
      adapter,
      harness: harness(),
      mode: "fast",
      estimatesFile: file,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    const expectedBase = ruleEstimate(loaded.task);
    expect(estimate.source).toBe("rules");
    expect(estimate.difficulty).toBe(4); // round((2+5)/2) = 4
    expect(estimate.expectedTurns).toBe(6); // round((4+7)/2) = 6
    expect(estimate.expectedCostUsd).toBeCloseTo(0.04, 10);
    expect(estimate.expectedLatencyMs).toBe(2000);
    expect(estimate.risk).toBe(expectedBase.risk);
    expect(estimate.verifiability).toBe(expectedBase.verifiability);
    expect(estimate.neededCapabilities).toEqual(expectedBase.neededCapabilities);
    expect(estimate.confidence).toBe(0.6);
    expect(estimate.reasons).toContain("history:code-fix:n=2");
  });

  it("clamps difficulty to 1..5", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const file = writeEstimates([
      record({ actualDifficulty: 5, actualTurns: 3, actualCostUsd: 0.01, actualLatencyMs: 500 }),
      record({ actualDifficulty: 5, actualTurns: 3, actualCostUsd: 0.01, actualLatencyMs: 500 }),
    ]);
    const estimator = new Estimator({
      adapter: new FakeAdapter({ id: "cheap-b", script: [] }),
      harness: harness(),
      mode: "fast",
      estimatesFile: file,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect([1, 2, 3, 4, 5]).toContain(estimate.difficulty);
  });

  it("falls back to ruleEstimate when file is missing", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const estimator = new Estimator({
      adapter: new FakeAdapter({ id: "cheap-b", script: [] }),
      harness: harness(),
      mode: "fast",
      estimatesFile: path.join(root, "data", "does-not-exist.jsonl"),
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(estimate).toEqual(ruleEstimate(loaded.task));
  });

  it("falls back to ruleEstimate when no kind matches", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const file = writeEstimates([record({ kind: "something-else", actualDifficulty: 1 })]);
    const estimator = new Estimator({
      adapter: new FakeAdapter({ id: "cheap-b", script: [] }),
      harness: harness(),
      mode: "fast",
      estimatesFile: file,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(estimate).toEqual(ruleEstimate(loaded.task));
  });

  it("mixes legacy nested, new flat, and corrupt lines and calibrates from same-kind new records", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const task = { ...loaded.task, kind: "feature" };
    const legacy = (difficulty: number, turns: number, cost: number) =>
      JSON.stringify({
        taskId: "legacy",
        taskClass: "feature",
        estimate: {
          difficulty,
          expectedTurns: turns,
          expectedCostUsd: cost,
          expectedLatencyMs: 99999,
        },
        observedDifficulty: difficulty,
        calibration: { difficultyError: 0, costRatio: 1, latencyRatio: 1 },
      });
    const file = writeEstimates([
      legacy(5, 30, 1),
      legacy(4, 25, 0.8),
      record({
        kind: "feature",
        actualDifficulty: 2,
        actualTurns: 4,
        actualCostUsd: 0.02,
        actualLatencyMs: 1000,
      }),
      record({
        kind: "feature",
        actualDifficulty: 4,
        actualTurns: 6,
        actualCostUsd: 0.04,
        actualLatencyMs: 3000,
      }),
      record({
        kind: "feature",
        actualDifficulty: 4,
        actualTurns: 8,
        actualCostUsd: 0.06,
        actualLatencyMs: 5000,
      }),
      "{broken json",
    ]);
    const estimator = new Estimator({
      adapter: new FakeAdapter({ id: "cheap-b", script: [] }),
      harness: harness(),
      mode: "fast",
      estimatesFile: file,
    });
    const estimate = await estimator.estimate({ task, taskDir: loaded.taskDir });
    const rule = ruleEstimate(task);
    expect(estimate.source).toBe("rules");
    expect(estimate.difficulty).toBe(3); // round(mean(2,4,4)) = 3
    expect(estimate.expectedTurns).toBe(6); // median(4,6,8)
    expect(estimate.expectedCostUsd).toBeCloseTo(0.04, 10); // median(0.02,0.04,0.06)
    expect(estimate.expectedLatencyMs).toBe(3000); // median(1000,3000,5000)
    expect(estimate.expectedCostUsd).not.toBe(rule.expectedCostUsd);
    expect(estimate.expectedLatencyMs).not.toBe(rule.expectedLatencyMs);
    expect(estimate.confidence).toBeCloseTo(0.65, 10); // min(0.8, 0.5 + 0.05*3)
    expect(estimate.reasons).toContain("history:feature:n=3");
    expect(estimate.reasons.some((r) => r.startsWith("median("))).toBe(true);
    expect(estimate.ranges).toBeDefined();
    expect(estimate.ranges?.turns).toEqual([5, 7]);
    expect(estimate.ranges?.costUsd?.[0]).toBeCloseTo(0.03, 10);
    expect(estimate.ranges?.costUsd?.[1]).toBeCloseTo(0.05, 10);
    expect(estimate.ranges?.latencyMs).toEqual([2000, 4000]);
  });

  it("falls back to ruleEstimate when only legacy records without actual metrics and bad lines exist", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const file = writeEstimates([
      JSON.stringify({
        taskId: "legacy",
        taskClass: loaded.task.kind,
        estimate: { difficulty: 1, expectedTurns: 1, expectedCostUsd: 9, expectedLatencyMs: 99999 },
      }),
      "{broken json",
      JSON.stringify({ kind: loaded.task.kind }),
    ]);
    const estimator = new Estimator({
      adapter: new FakeAdapter({ id: "cheap-b", script: [] }),
      harness: harness(),
      mode: "fast",
      estimatesFile: file,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(estimate).toEqual(ruleEstimate(loaded.task));
  });

  it("skips malformed/invalid lines instead of failing the whole file", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const file = writeEstimates([
      record({ actualDifficulty: 4 }),
      "{not valid json",
      record({ kind: "code-fix", actualDifficulty: "bad" }),
    ]);
    const estimator = new Estimator({
      adapter: new FakeAdapter({ id: "cheap-b", script: [] }),
      harness: harness(),
      mode: "fast",
      estimatesFile: file,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(estimate.source).toBe("rules");
    expect(estimate.difficulty).toBe(4);
    expect(estimate.reasons).toContain("history:code-fix:n=1");
    expect(estimate.ranges).toBeUndefined();
    expect(estimate.expectedCostUsd).toBe(0.01);
  });
});

describe("Pipeline fast mode uses history", () => {
  it("source is rules and difficulty comes from history", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    writeEstimates([
      record({ kind: loaded.task.kind, actualDifficulty: 5, actualTurns: 7 }),
      record({ kind: loaded.task.kind, actualDifficulty: 5, actualTurns: 7 }),
    ]);
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const estimate = await pipeline.estimateTask(loaded.task, loaded.taskDir);
    expect(estimate.source).toBe("rules");
    expect(estimate.difficulty).toBe(5);
    expect(estimate.confidence).toBe(0.6);
    expect(estimate.reasons).toContain(`history:${loaded.task.kind}:n=2`);
  });
});
