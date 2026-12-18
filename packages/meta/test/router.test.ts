import type { HarnessSpec, TaskEstimate, TaskSpec } from "@likewater/core";
import type { ModelConfig } from "@likewater/models";
import { describe, expect, it } from "vitest";
import { harnessLevelFit, RouterError, routeTask } from "../src/index.js";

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

function model(overrides: Partial<ModelConfig> & { id: string }): ModelConfig {
  return {
    provider: "openai-compatible",
    baseUrlEnv: "LW_BASE_URL",
    apiKeyEnv: "LW_API_KEY",
    model: overrides.id,
    contextWindow: 128000,
    costPerMTok: { in: 0.1, out: 0.2 },
    capabilities: { tools: true, structuredOutput: true },
    latencyP95Ms: 1000,
    ...overrides,
  };
}

function harness(
  id: string,
  level: HarnessSpec["level"],
  overrides: Partial<HarnessSpec> = {},
): HarnessSpec {
  return {
    id,
    version: 1,
    level,
    systemTemplate: "{{input}} {{acceptance}}",
    tools: { allow: ["read_file"] },
    maxTurns: 5,
    createdBy: "hand",
    ...overrides,
  };
}

const STRONG = model({
  id: "strong",
  tier: "strong",
  costPerMTok: { in: 2, out: 8 },
  latencyP95Ms: 10000,
});
const CHEAP = model({
  id: "cheap",
  tier: "cheap",
  costPerMTok: { in: 0.1, out: 0.2 },
  latencyP95Ms: 1000,
});
const MEDIUM = harness("execute-medium", "medium");
const LOOSE = harness("execute-loose", "loose");
const TIGHT = harness("execute-tight", "tight");

function scores(strongScore: number, cheapScore: number): Record<string, Record<string, number>> {
  return {
    strong: { "code-fix": strongScore },
    cheap: { "code-fix": cheapScore },
  };
}

describe("harnessLevelFit", () => {
  it("matches loose for easy strong tasks, medium for difficulty 3, tight for hard/weak", () => {
    expect(harnessLevelFit("loose", 2, true, "objective")).toBe(1.0);
    expect(harnessLevelFit("loose", 2, false, "objective")).toBeLessThan(1.0);
    expect(harnessLevelFit("medium", 3, false, "objective")).toBe(1.0);
    expect(harnessLevelFit("tight", 4, true, "objective")).toBe(1.0);
    expect(harnessLevelFit("tight", 2, true, "weak")).toBe(1.0);
    expect(harnessLevelFit("loose", 4, true, "objective")).toBeLessThan(0.9);
  });
});

describe("Router v0 lexicographic selection", () => {
  it("quality gate first, then cheapest composite within tolerance; sets stronger fallback", () => {
    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM, LOOSE],
        modelScores: scores(0.9, 0.87),
      },
      ROUTER,
    );
    // cheap P=.87, strong P=.9, diff .03 <= tolerance .05 -> both pass; cheap is cheaper
    expect(decision.modelId).toBe("cheap");
    expect(decision.harnessId).toBe("execute-medium@1");
    expect(decision.fallback?.modelId).toBe("strong");
    const strongEval = decision.candidates?.find(
      (c) => c.modelId === "strong" && c.harnessId === "execute-medium@1",
    );
    const cheapEval = decision.candidates?.find(
      (c) => c.modelId === "cheap" && c.harnessId === "execute-medium@1",
    );
    expect(strongEval?.passedQualityGate).toBe(true);
    expect(cheapEval?.passedQualityGate).toBe(true);
    expect(cheapEval?.composite).toBeLessThan(strongEval!.composite);
    // utility = pSuccess - 2*costEstUsd - 0.005*(latencyEstMs/1000)
    expect(cheapEval?.utility).toBeCloseTo(0.87 - 2 * 0.0012 - 0.005 * 6, 6);
    expect(strongEval?.utility).toBeCloseTo(0.9 - 2 * 0.032 - 0.005 * 42, 6);
    expect(decision.utility).toBe(cheapEval?.utility);
    expect(decision.reasons.join(" ")).toContain("selected cheap");
    expect(decision.reasons.join(" ")).toContain("fallback model set to strong");
  });

  it("eliminates candidates below the qualityTolerance window (never trades completion for cost)", () => {
    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM],
        modelScores: scores(0.9, 0.84),
      },
      ROUTER,
    );
    expect(decision.modelId).toBe("strong");
    const cheapEval = decision.candidates?.find((c) => c.modelId === "cheap");
    expect(cheapEval?.passedQualityGate).toBe(false);
    expect(cheapEval?.eliminatedReason).toContain("qualityTolerance");
  });

  it("picks highest P_success when nobody meets qualityFloor and marks fallback", () => {
    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM],
        modelScores: scores(0.78, 0.79),
      },
      ROUTER,
    );
    expect(decision.modelId).toBe("cheap");
    expect(decision.fallback?.modelId).toBe("strong");
    expect(decision.reasons.join(" ")).toContain("no candidate met qualityFloor=0.8");
  });

  it("breaks composite ties by higher P_success", () => {
    const sameCost = model({ id: "same-cost", tier: "medium", costPerMTok: { in: 0.1, out: 0.2 } });
    const cheaperButLowerP = model({
      id: "cheap",
      tier: "cheap",
      costPerMTok: { in: 0.1, out: 0.2 },
    });
    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [sameCost, cheaperButLowerP],
        harnesses: [MEDIUM],
        modelScores: { "same-cost": { "code-fix": 0.88 }, cheap: { "code-fix": 0.84 } },
      },
      { ...ROUTER, qualityFloor: 0.5, qualityTolerance: 0.05 },
    );
    expect(decision.modelId).toBe("same-cost");
  });

  it("applies hard constraints: irreversible requires strong model + medium/tight harness", () => {
    const irreversibleTask: TaskSpec = { ...TASK, sideEffect: "irreversible" };
    const decision = routeTask(
      {
        task: irreversibleTask,
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM, LOOSE, TIGHT],
        modelScores: scores(0.9, 0.95),
      },
      ROUTER,
    );
    expect(decision.modelId).toBe("strong");
    expect(decision.harnessId).not.toBe("execute-loose@1");
    const cheapLoose = decision.candidates?.find(
      (c) => c.modelId === "cheap" && c.harnessId === "execute-loose@1",
    );
    expect(cheapLoose?.eliminatedReason).toContain("irreversible");
    const strongLoose = decision.candidates?.find(
      (c) => c.modelId === "strong" && c.harnessId === "execute-loose@1",
    );
    expect(strongLoose?.eliminatedReason).toContain("irreversible");
    expect(() =>
      routeTask(
        {
          task: irreversibleTask,
          estimate: ESTIMATE,
          models: [CHEAP],
          harnesses: [MEDIUM],
          modelScores: scores(0, 0.9),
        },
        ROUTER,
      ),
    ).toThrow(RouterError);
  });

  it("applies hard constraints: tool support and budget", () => {
    const noTools = model({
      id: "no-tools",
      capabilities: { tools: false, structuredOutput: true },
    });
    expect(() =>
      routeTask(
        {
          task: TASK,
          estimate: ESTIMATE,
          models: [noTools],
          harnesses: [MEDIUM],
          modelScores: { "no-tools": { "code-fix": 0.95 } },
        },
        ROUTER,
      ),
    ).toThrow(/does not support tools/);
    const decision = routeTask(
      {
        task: { ...TASK, budget: { maxUsd: 0.01 } },
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM],
        modelScores: scores(0.9, 0.87),
      },
      ROUTER,
    );
    // strong cost_est = $0.032 > $0.01; cheap is $0.0012
    expect(decision.modelId).toBe("cheap");
    const strongEval = decision.candidates?.find((c) => c.modelId === "strong");
    expect(strongEval?.eliminatedReason).toContain("exceeds budget");
  });

  it("honors explicit model and harness overrides", () => {
    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM, LOOSE],
        modelScores: scores(0.9, 0.87),
        modelOverride: "cheap",
        harnessOverride: "execute-loose@1",
      },
      ROUTER,
    );
    expect(decision.modelId).toBe("cheap");
    expect(decision.harnessId).toBe("execute-loose@1");
    expect(decision.fallback?.modelId).toBe("strong");
    expect(decision.reasons.join(" ")).toContain("overridden");
  });

  it("records candidate details whenever a harness has a higher level fit", () => {
    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [STRONG],
        harnesses: [MEDIUM, LOOSE],
        modelScores: { strong: { "code-fix": 0.9 } },
      },
      ROUTER,
    );
    // loose fit at difficulty 3 is 0.9 → P=.81; medium P=.9 → medium wins
    expect(decision.harnessId).toBe("execute-medium@1");
    expect(decision.candidates).toHaveLength(2);
  });
});

describe("Router P2-2 utility rules", () => {
  it("records every model×harness candidate with utility details and gate status", () => {
    const decision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM, LOOSE],
        modelScores: scores(0.9, 0.87),
      },
      ROUTER,
    );
    // 2 models × 2 harnesses = 4 candidates, all recorded
    expect(decision.candidates).toHaveLength(4);
    for (const candidate of decision.candidates ?? []) {
      expect(candidate.costEstUsd).toBe(candidate.costEst);
      expect(candidate.latencyEstMs).toBe(candidate.latencyEst);
      expect(candidate.utility).toBeCloseTo(
        candidate.pSuccess - 2 * candidate.costEstUsd! - 0.005 * (candidate.latencyEstMs! / 1000),
        6,
      );
    }
    // Selected candidate must pass the quality gate.
    const selected = decision.candidates?.find(
      (c) => c.modelId === decision.modelId && c.harnessId === decision.harnessId,
    );
    expect(selected?.passedQualityGate).toBe(true);
    expect(selected?.eliminatedReason).toBeUndefined();
    // Loose harness on cheap: P=.87*.9=.783 < floor .8 -> below-quality-gate.
    const cheapLoose = decision.candidates?.find(
      (c) => c.modelId === "cheap" && c.harnessId === "execute-loose@1",
    );
    expect(cheapLoose?.passedQualityGate).toBe(false);
    expect(cheapLoose?.eliminatedReason).toContain("below-quality-gate");
    // Reasons record the selected utility.
    expect(decision.reasons.join(" ")).toContain(`utility=${selected?.utility}`);
  });

  it("uses configured utility weights and defaults when omitted", () => {
    const withWeights = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [CHEAP],
        harnesses: [MEDIUM],
        modelScores: { cheap: { "code-fix": 0.87 } },
      },
      { ...ROUTER, utilityCostWeight: 10, utilityLatencyWeight: 0.1 },
    );
    const candidate = withWeights.candidates?.[0];
    expect(candidate?.utility).toBeCloseTo(0.87 - 10 * 0.0012 - 0.1 * 6, 6);
    expect(withWeights.utility).toBe(candidate?.utility);

    const withDefaults = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [CHEAP],
        harnesses: [MEDIUM],
        modelScores: { cheap: { "code-fix": 0.87 } },
      },
      ROUTER,
    );
    expect(withDefaults.candidates?.[0]?.utility).toBeCloseTo(0.87 - 2 * 0.0012 - 0.005 * 6, 6);
  });

  it("marks eliminated budget and quality-tolerance candidates with reasons", () => {
    const budgetDecision = routeTask(
      {
        task: { ...TASK, budget: { maxUsd: 0.01 } },
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM],
        modelScores: scores(0.9, 0.87),
      },
      ROUTER,
    );
    const strongBudget = budgetDecision.candidates?.find((c) => c.modelId === "strong");
    expect(strongBudget?.passedQualityGate).toBe(false);
    expect(strongBudget?.eliminatedReason).toContain("budget-exceeded");

    const toleranceDecision = routeTask(
      {
        task: TASK,
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM],
        modelScores: scores(0.9, 0.84),
      },
      ROUTER,
    );
    const cheapTolerance = toleranceDecision.candidates?.find((c) => c.modelId === "cheap");
    expect(cheapTolerance?.passedQualityGate).toBe(false);
    expect(cheapTolerance?.eliminatedReason).toContain("dominated-quality-tolerance");
    const selected = toleranceDecision.candidates?.find(
      (c) => c.modelId === toleranceDecision.modelId && c.harnessId === toleranceDecision.harnessId,
    );
    expect(selected?.passedQualityGate).toBe(true);
    expect(selected?.pSuccess).toBeGreaterThanOrEqual(ROUTER.qualityFloor);
  });

  it("labels irreversible eliminations with a machine-readable reason", () => {
    const decision = routeTask(
      {
        task: { ...TASK, sideEffect: "irreversible" },
        estimate: ESTIMATE,
        models: [STRONG, CHEAP],
        harnesses: [MEDIUM, LOOSE],
        modelScores: scores(0.9, 0.95),
      },
      ROUTER,
    );
    const cheapLoose = decision.candidates?.find(
      (c) => c.modelId === "cheap" && c.harnessId === "execute-loose@1",
    );
    expect(cheapLoose?.eliminatedReason).toContain("irreversible-requires-strong");
  });
});
