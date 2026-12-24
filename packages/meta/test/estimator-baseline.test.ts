import path from "node:path";
import {
  buildDeterministicReport,
  evaluateThoroughReview,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type StructuredResult,
  type TaskEstimate,
  TaskEstimateSchema,
  type TaskSpec,
} from "@likewater/core";
import { HarnessLibrary } from "@likewater/harness";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { Estimator, loadTaskFile, ruleEstimate } from "../src/index.js";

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

  it("estimator requests a provider-compatible schema and parses ranged estimates", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    let capturedSchema: unknown;
    const modelEstimate: TaskEstimate = TaskEstimateSchema.parse({
      difficulty: 4,
      risk: "medium",
      verifiability: "objective",
      expectedTurns: 5,
      neededCapabilities: ["code", "tools"],
      expectedCostUsd: 0.012,
      expectedLatencyMs: 3000,
      confidence: 0.7,
      reasons: ["model estimate"],
      ranges: {
        costUsd: [0.006, 0.02],
        turns: [3, 7],
        latencyMs: [1500, 4500],
      },
    });
    const adapter: ModelAdapter = {
      id: "schema-check",
      capabilities: { tools: true, structuredOutput: true, contextWindow: 128000 },
      async call(_req: ModelRequest): Promise<ModelResponse> {
        throw new Error("text call should not be used for structured estimates");
      },
      async generateObject<T>(
        _req: ModelRequest,
        schema: z.ZodType<T>,
      ): Promise<StructuredResult<T>> {
        capturedSchema = z.toJSONSchema(schema);
        return {
          object: schema.parse(modelEstimate),
          response: {
            text: JSON.stringify(modelEstimate),
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.0001 },
            latencyMs: 1,
            finishReason: "stop",
          },
        };
      },
    };
    const estimator = new Estimator({
      adapter,
      harness: new HarnessLibrary({ dir: path.join(root, "harnesses") }).load("estimate-tight@1"),
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(estimate.source).toBe("model");
    expect(estimate.expectedCostUsd).toBe(0.012);
    expect(estimate.ranges?.costUsd).toEqual([0.006, 0.02]);
    expect(estimate.ranges?.turns).toEqual([3, 7]);

    // OpenAI-compatible providers reject tuple JSON schemas where items is an array.
    const assertCompatible = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const entry of node) assertCompatible(entry);
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const record = node as Record<string, unknown>;
      if ("items" in record) expect(Array.isArray(record.items)).toBe(false);
      expect(record.prefixItems).toBeUndefined();
      for (const value of Object.values(record)) assertCompatible(value);
    };
    expect(capturedSchema).toBeTypeOf("object");
    assertCompatible(capturedSchema);
  });

  it("estimator fallback keeps rule-baseline cost/latency and marks fallback quality", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    let calls = 0;
    const adapter: ModelAdapter = {
      id: "always-fails",
      capabilities: { tools: true, structuredOutput: true, contextWindow: 128000 },
      async call(): Promise<ModelResponse> {
        calls += 1;
        throw new Error("provider 400");
      },
    };
    const estimator = new Estimator({
      adapter,
      harness: new HarnessLibrary({ dir: path.join(root, "harnesses") }).load("estimate-tight@1"),
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(calls).toBe(2);
    expect(estimate.source).toBe("fallback");
    expect(estimate.confidence).toBe(0.2);
    expect(estimate.expectedCostUsd).toBeGreaterThan(0);
    expect(estimate.expectedLatencyMs).toBeGreaterThan(0);
    expect(estimate.reasons).toContain("rule-baseline:code-fix");
    expect(estimate.reasons.join(" ")).toContain("estimator-error: provider 400");
  });
});
