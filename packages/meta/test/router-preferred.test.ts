import type { HarnessSpec, TaskEstimate, TaskSpec } from "@likewater/core";
import type { ModelConfig } from "@likewater/models";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import { loadScoringConfig, routeTask } from "../src/index.js";

const ROUTER = {
  qualityFloor: 0.8,
  qualityTolerance: 0.05,
  timeWeight: 0.01,
  contextTokensPerTurn: 2000,
  outputTokensPerTurn: 500,
  toolLatencyMs: 2000,
};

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

function model(id: string, provider: string, overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id,
    provider,
    model: id,
    contextWindow: 128000,
    costPerMTok: { in: 0.1, out: 0.2 },
    capabilities: { tools: true, structuredOutput: true },
    latencyP95Ms: 1000,
    tier: "strong",
    ...overrides,
  };
}

const HARNESS: HarnessSpec = {
  id: "execute-medium",
  version: 1,
  level: "medium",
  systemTemplate: "{{input}} {{acceptance}}",
  tools: { allow: ["read_file"] },
  maxTurns: 5,
  createdBy: "hand",
};

describe("Router preferred provider tie-break", () => {
  it("prefers configured providers among equal-composite candidates without changing quality gate", () => {
    const competitor = model("a-competitor", "deepseek-direct");
    const preferred = model("z-preferred", "aliyun-token-plan");
    const scores = {
      "a-competitor": { "code-fix": 0.9 },
      "z-preferred": { "code-fix": 0.9 },
    };
    const withoutPreference = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [competitor, preferred],
        harnesses: [HARNESS],
        modelScores: scores,
      },
      ROUTER,
    );
    expect(withoutPreference.modelId).toBe("a-competitor");

    const withPreference = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [competitor, preferred],
        harnesses: [HARNESS],
        modelScores: scores,
      },
      { ...ROUTER, preferredProviders: ["aliyun-token-plan"] },
    );
    expect(withPreference.modelId).toBe("z-preferred");
    const preferredEval = withPreference.candidates?.find((c) => c.modelId === "z-preferred");
    const competitorEval = withPreference.candidates?.find((c) => c.modelId === "a-competitor");
    expect(preferredEval?.passedQualityGate).toBe(true);
    expect(competitorEval?.passedQualityGate).toBe(true);
    expect(preferredEval?.composite).toBe(competitorEval?.composite);
    expect(withPreference.reasons.join(" ")).toContain("preferredProviders=aliyun-token-plan");
  });

  it("never lets provider preference rescue a candidate outside the quality tolerance", () => {
    const competitor = model("a-competitor", "deepseek-direct");
    const preferred = model("z-preferred", "aliyun-token-plan", {
      costPerMTok: { in: 0.01, out: 0.02 },
    });
    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [competitor, preferred],
        harnesses: [HARNESS],
        modelScores: {
          "a-competitor": { "code-fix": 0.9 },
          "z-preferred": { "code-fix": 0.82 },
        },
      },
      { ...ROUTER, preferredProviders: ["aliyun-token-plan"] },
    );
    expect(decision.modelId).toBe("a-competitor");
    const preferredEval = decision.candidates?.find((c) => c.modelId === "z-preferred");
    expect(preferredEval?.passedQualityGate).toBe(false);
    expect(preferredEval?.eliminatedReason).toContain("qualityTolerance");
  });

  it("loads routing.preferredProviders from scoring/scoring.yaml", () => {
    const config = loadScoringConfig(REPO_ROOT);
    expect(config.router.preferredProviders).toEqual(["aliyun-token-plan"]);
    expect(config.routing.preferredProviders).toEqual(["aliyun-token-plan"]);
  });
});
