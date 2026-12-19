import path from "node:path";
import { buildDeterministicReport, evaluateThoroughReview, type TaskSpec } from "@likewater/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { loadTaskFile, ruleEstimate } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-estimator-baseline-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

describe("ruleEstimate cost/latency baseline fallback", () => {
  it("uses non-zero kind baseline when modelConfig is omitted and marks unknown model", () => {
    const loaded = loadTaskFile(TASK_PATH());
    const estimate = ruleEstimate(loaded.task);
    expect(estimate.expectedCostUsd).toBeGreaterThan(0);
    expect(estimate.expectedLatencyMs).toBeGreaterThan(0);
    expect(estimate.reasons.some((r) => r.startsWith("model:unknown"))).toBe(true);
    expect(estimate.source).toBe("rules");
  });

  it("keeps the exact modelConfig-based formula when modelConfig is provided", () => {
    const loaded = loadTaskFile(TASK_PATH());
    const modelConfig = {
      id: "strong-a",
      provider: "aliyun-token-plan",
      model: "m",
      contextWindow: 1000,
      costPerMTok: { in: 0.283, out: 1.131 },
      capabilities: { tools: true, structuredOutput: true },
      latencyP95Ms: 12000,
    };
    const routerConfig = {
      qualityFloor: 0.8,
      qualityTolerance: 0.05,
      timeWeight: 0.01,
      contextTokensPerTurn: 2000,
      outputTokensPerTurn: 500,
      toolLatencyMs: 2000,
      utilityCostWeight: 2,
      utilityLatencyWeight: 0.005,
    };
    const estimate = ruleEstimate(loaded.task, { modelConfig, routerConfig });
    const perTurn =
      (routerConfig.contextTokensPerTurn / 1_000_000) * modelConfig.costPerMTok.in +
      (routerConfig.outputTokensPerTurn / 1_000_000) * modelConfig.costPerMTok.out;
    expect(estimate.expectedCostUsd).toBe(Number((perTurn * estimate.expectedTurns).toFixed(6)));
    expect(estimate.expectedLatencyMs).toBe(12000 * estimate.expectedTurns);
    expect(estimate.reasons.some((r) => r.startsWith("model:unknown"))).toBe(false);
  });

  it("does not report a misleading $0 or Infinity/NaN ratio for zero expected cost", () => {
    const task: TaskSpec = {
      id: "t-zero",
      kind: "code-fix",
      input: "do it",
      sideEffect: "none",
      verifiers: [],
    };
    const estimate = {
      ...ruleEstimate(task),
      expectedCostUsd: 0,
      expectedLatencyMs: 0,
    };
    const actual = {
      turns: 2,
      toolCalls: 1,
      toolFailures: 0,
      verificationsPassed: 0,
      verificationsFailed: 0,
      escalations: 0,
      costUsd: 0.02,
      latencyMs: 5000,
    };
    const review = evaluateThoroughReview({
      outcome: "success",
      calibration: { difficultyError: 0 },
      actual,
      estimate,
    });
    expect(review.costRatio).toBeUndefined();
    expect(review.latencyRatio).toBeUndefined();
    expect(review.reasons.some((r) => r.startsWith("costRatio:"))).toBe(false);
    expect(review.reasons.some((r) => r.startsWith("latencyRatio:"))).toBe(false);

    const report = buildDeterministicReport({
      traceId: "tr",
      task,
      modelId: "m",
      harnessId: "h",
      outcome: "success",
      estimate,
      actual,
      maxTurns: 8,
      events: [],
    });
    expect(report.calibration.costRatio).toBeUndefined();
    expect(report.calibration.latencyRatio).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("999");
  });
});
