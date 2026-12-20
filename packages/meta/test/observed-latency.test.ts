import fs from "node:fs";
import path from "node:path";
import type { TaskEstimate, TaskSpec } from "@likewater/core";
import type { ModelConfig } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import {
  collectObservedLatency,
  loadObservedLatency,
  MIN_OBSERVED_LATENCY_SAMPLES,
  refreshObservedLatency,
  resolveModelLatency,
  routeTask,
  ruleEstimate,
} from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-observed-latency-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

function writeTrace(day: string, name: string, lines: Array<Record<string, unknown>>): void {
  const dir = path.join(root, "traces", day);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${name}.jsonl`),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    "utf8",
  );
}

function calledEvent(modelId: string, latencyMs: number, seq = 0): Record<string, unknown> {
  return {
    traceId: "tr",
    seq,
    at: "2026-12-20T10:00:00.000Z",
    type: "model.called",
    modelId,
    tokens: { input: 10, output: 5, total: 15 },
    costUsd: 0.001,
    latencyMs,
    finishReason: "stop",
  };
}

const TASK: TaskSpec = {
  id: "t",
  kind: "code-fix",
  input: "fix",
  sideEffect: "reversible",
  tools: ["read_file"],
  verifiers: [{ type: "command", cmd: "true" }],
};

const ESTIMATE: TaskEstimate = {
  difficulty: 3,
  risk: "medium",
  verifiability: "objective",
  expectedTurns: 4,
  neededCapabilities: ["tools"],
  expectedCostUsd: 0.01,
  expectedLatencyMs: 1000,
  confidence: 0.5,
  reasons: ["test"],
};

function model(overrides: Partial<ModelConfig> & { id: string }): ModelConfig {
  return {
    provider: "openai-compatible",
    model: overrides.id,
    contextWindow: 128000,
    costPerMTok: { in: 0.1, out: 0.2 },
    capabilities: { tools: true, structuredOutput: true },
    latencyP95Ms: 1000,
    ...overrides,
  };
}

describe("observed latency backfill", () => {
  it("computes p95 per model from trace model.called events and persists it", () => {
    writeTrace("2026-12-20", "run-1", [
      calledEvent("strong-a", 100, 0),
      calledEvent("strong-a", 200, 1),
      calledEvent("strong-a", 1000, 2),
      calledEvent("cheap-b", 50, 3),
    ]);
    writeTrace("2026-12-20", "run-2", [
      {
        traceId: "tr2",
        seq: 0,
        at: "2026-12-20T11:00:00.000Z",
        type: "dispatch.decided",
        decision: {
          modelId: "fallback-run",
          harnessId: "execute-medium@1",
          delegate: false,
          utility: 0.5,
          reasons: [],
        },
      },
      {
        traceId: "tr2",
        seq: 1,
        at: "2026-12-20T11:00:01.000Z",
        type: "run.finished",
        outcome: "success",
        costUsd: 0.01,
        latencyMs: 2500,
      },
    ]);

    const collected = collectObservedLatency(root, "2026-12-20T12:00:00.000Z");
    expect(collected.models["strong-a"]).toMatchObject({
      samples: 3,
      p95LatencyMs: 1000,
      meanLatencyMs: 433.33,
      source: "traces",
    });
    expect(collected.models["cheap-b"]).toMatchObject({ samples: 1, p95LatencyMs: 50 });
    expect(collected.models["fallback-run"]).toMatchObject({ samples: 1, p95LatencyMs: 2500 });

    const refreshed = refreshObservedLatency(root, { generatedAt: "2026-12-20T12:00:00.000Z" });
    expect(refreshed.path).toBe(path.join(root, "data", "observed-latency.json"));
    expect(fs.existsSync(refreshed.path)).toBe(true);
    expect(loadObservedLatency(root)?.models["strong-a"]?.samples).toBe(3);
  });

  it("prefers observed p95 once enough samples exist and falls back to static otherwise", () => {
    const m = model({ id: "strong-a", latencyP95Ms: 12000 });
    const sparse = {
      generatedAt: "now",
      minSamples: MIN_OBSERVED_LATENCY_SAMPLES,
      models: {
        "strong-a": {
          modelId: "strong-a",
          samples: 2,
          p95LatencyMs: 500,
          meanLatencyMs: 400,
          updatedAt: "now",
          source: "traces" as const,
        },
      },
    };
    expect(resolveModelLatency(m, sparse)).toEqual({ latencyP95Ms: 12000, source: "static" });
    const enough = {
      ...sparse,
      models: {
        "strong-a": { ...sparse.models["strong-a"], samples: 3, p95LatencyMs: 500 },
      },
    };
    expect(resolveModelLatency(m, enough)).toEqual({
      latencyP95Ms: 500,
      source: "observed",
      samples: 3,
    });
  });

  it("uses observed latency in ruleEstimate and routeTask with source reasons", () => {
    const m = model({ id: "strong-a", latencyP95Ms: 12000 });
    const observed = {
      generatedAt: "now",
      minSamples: 3,
      models: {
        "strong-a": {
          modelId: "strong-a",
          samples: 4,
          p95LatencyMs: 800,
          meanLatencyMs: 500,
          updatedAt: "now",
          source: "traces" as const,
        },
      },
    };
    const estimate = ruleEstimate(TASK, { modelConfig: m, observedLatency: observed });
    expect(estimate.expectedLatencyMs).toBe(800 * estimate.expectedTurns);
    expect(estimate.reasons.some((r) => r.startsWith("latency-source:observed"))).toBe(true);

    const staticEstimate = ruleEstimate(TASK, { modelConfig: m });
    expect(staticEstimate.expectedLatencyMs).toBe(12000 * staticEstimate.expectedTurns);

    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        modelScores: { "strong-a": { "code-fix": 0.9 } },
        models: [m],
        harnesses: [
          {
            id: "execute-medium",
            version: 1,
            level: "medium",
            systemTemplate: "{{input}}",
            tools: { allow: ["read_file"] },
            maxTurns: 5,
            createdBy: "hand",
          },
        ],
        observedLatency: observed,
      },
      {
        qualityFloor: 0.8,
        qualityTolerance: 0.05,
        timeWeight: 0.01,
        contextTokensPerTurn: 2000,
        outputTokensPerTurn: 500,
        toolLatencyMs: 2000,
      },
    );
    // observed p95 800 * 4 turns + 2000 tool latency = 5200ms
    expect(decision.candidates?.[0]?.latencyEstMs).toBe(5200);
  });
});
