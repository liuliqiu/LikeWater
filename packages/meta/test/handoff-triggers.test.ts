import type { TaskEstimate, TaskSpec } from "@likewater/core";
import { describe, expect, it } from "vitest";
import { evaluateHandoffTriggers, type HandoffPolicy, HandoffPolicySchema } from "../src/index.js";

const POLICY: HandoffPolicy = HandoffPolicySchema.parse({
  triggers: { maxToolFailures: 3, contextRatio: 0.85, costRatio: 1.5, latencyRatio: 2 },
});

const TASK: TaskSpec = {
  id: "t",
  kind: "code-fix",
  input: "fix",
  sideEffect: "reversible",
  tools: ["read_file", "write_file"],
  budget: { maxUsd: 1 },
  verifiers: [],
};

const ESTIMATE: TaskEstimate = {
  difficulty: 3,
  risk: "medium",
  verifiability: "objective",
  expectedTurns: 4,
  neededCapabilities: ["tools"],
  expectedCostUsd: 0.1,
  expectedLatencyMs: 1000,
  confidence: 0.5,
  reasons: ["test"],
};

const HEALTHY_CURRENT = {
  targetId: "internal:cheap::execute-medium@1",
  kind: "internal" as const,
  capabilities: { tools: true, structuredOutput: true, workspaceWrite: true, contextWindow: 10000 },
  permissions: { tools: ["read_file", "write_file"], approvalPolicy: "ask" as const },
  available: true,
};

describe("evaluateHandoffTriggers: healthy", () => {
  it("returns no triggers for a healthy task", () => {
    const result = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: {
        verifierFailures: 0,
        consecutiveToolFailures: 0,
        turnsUsed: 1,
        maxTurns: 10,
        contextTokens: 1000,
        contextWindow: 10000,
        costUsd: 0.05,
        latencyMs: 500,
      },
    });
    expect(result.triggers).toEqual([]);
    expect(result.shouldRedecide).toBe(false);
    expect(result.suggestedAction).toBeUndefined();
  });
});

describe("evaluateHandoffTriggers: preflight codes", () => {
  it("preflight-capability-mismatch for structured output / taskKinds / write", () => {
    const noStructured = evaluateHandoffTriggers({
      task: TASK,
      estimate: { ...ESTIMATE, neededCapabilities: ["structured-output"] },
      policy: POLICY,
      current: {
        ...HEALTHY_CURRENT,
        capabilities: { ...HEALTHY_CURRENT.capabilities, structuredOutput: false },
      },
    });
    expect(noStructured.triggers.map((t) => t.code)).toContain("preflight-capability-mismatch");

    const wrongKind = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: {
        ...HEALTHY_CURRENT,
        capabilities: { ...HEALTHY_CURRENT.capabilities, taskKinds: ["refactor"] },
      },
    });
    expect(wrongKind.triggers.map((t) => t.code)).toContain("preflight-capability-mismatch");

    const noWrite = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: {
        ...HEALTHY_CURRENT,
        capabilities: { ...HEALTHY_CURRENT.capabilities, workspaceWrite: false },
      },
    });
    expect(noWrite.triggers.map((t) => t.code)).toContain("preflight-capability-mismatch");
  });

  it("preflight-context-limit when context exceeds window", () => {
    const result = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: {
        ...HEALTHY_CURRENT,
        capabilities: { ...HEALTHY_CURRENT.capabilities, contextWindow: 1000 },
      },
      state: { contextTokens: 1500 },
    });
    expect(result.triggers.map((t) => t.code)).toContain("preflight-context-limit");
  });

  it("preflight-tools-missing when tools unsupported or not permitted", () => {
    const noTools = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: {
        ...HEALTHY_CURRENT,
        capabilities: { ...HEALTHY_CURRENT.capabilities, tools: false },
      },
    });
    expect(noTools.triggers.map((t) => t.code)).toContain("preflight-tools-missing");

    const notPermitted = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: {
        ...HEALTHY_CURRENT,
        permissions: { tools: ["read_file"], approvalPolicy: "ask" },
      },
    });
    expect(notPermitted.triggers.map((t) => t.code)).toContain("preflight-tools-missing");
    expect(notPermitted.triggers[0]?.detail).toContain("write_file");
  });

  it("preflight-risk for irreversible tasks unless human or allowed", () => {
    const risky = evaluateHandoffTriggers({
      task: { ...TASK, sideEffect: "irreversible" },
      estimate: { ...ESTIMATE, risk: "high" },
      policy: POLICY,
      current: { ...HEALTHY_CURRENT, kind: "internal" },
    });
    expect(risky.triggers.map((t) => t.code)).toContain("preflight-risk");
    expect(risky.suggestedAction).toBe("handoff");

    const allowed = evaluateHandoffTriggers({
      task: { ...TASK, sideEffect: "irreversible" },
      estimate: { ...ESTIMATE, risk: "high" },
      policy: POLICY,
      current: {
        ...HEALTHY_CURRENT,
        permissions: { ...HEALTHY_CURRENT.permissions, allowIrreversible: true },
      },
    });
    expect(allowed.triggers.map((t) => t.code)).not.toContain("preflight-risk");
  });

  it("preflight-budget when projected cost exceeds budget and suggests human", () => {
    const result = evaluateHandoffTriggers({
      task: TASK,
      estimate: { ...ESTIMATE, expectedCostUsd: 0.9 },
      policy: POLICY,
      current: HEALTHY_CURRENT,
      handoffCostEstUsd: 0.5,
    });
    expect(result.triggers.map((t) => t.code)).toContain("preflight-budget");
    expect(result.suggestedAction).toBe("human");
  });

  it("preflight-unavailable when current target is unavailable", () => {
    const result = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: { ...HEALTHY_CURRENT, available: false, availabilityReason: "missing env X" },
    });
    const trigger = result.triggers.find((t) => t.code === "preflight-unavailable");
    expect(trigger?.detail).toContain("missing env X");
  });
});

describe("evaluateHandoffTriggers: runtime codes and boundaries", () => {
  it("verification-failed carries detail and evidenceRef", () => {
    const result = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: {
        verifierFailures: 1,
        verifierDetail: "tests failed",
        verifierEvidenceRef: "runs/r/verification.log",
      },
    });
    const trigger = result.triggers.find((t) => t.code === "verification-failed");
    expect(trigger?.detail).toBe("tests failed");
    expect(trigger?.evidenceRef).toBe("runs/r/verification.log");
    expect(result.shouldRedecide).toBe(true);
  });

  it("tool-failures threshold boundary (3 triggers, 2 does not)", () => {
    const at2 = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { consecutiveToolFailures: 2 },
    });
    expect(at2.triggers).toEqual([]);
    const at3 = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { consecutiveToolFailures: 3 },
    });
    expect(at3.triggers.map((t) => t.code)).toEqual(["tool-failures"]);
  });

  it("turns-near-limit boundary at contextRatio (0.85)", () => {
    const below = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { turnsUsed: 8, maxTurns: 10 },
    });
    expect(below.triggers).toEqual([]);
    const at = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { turnsUsed: 9, maxTurns: 10 },
    });
    expect(at.triggers.map((t) => t.code)).toEqual(["turns-near-limit"]);
  });

  it("context-near-limit boundary at contextRatio", () => {
    const below = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { contextTokens: 84, contextWindow: 100 },
    });
    expect(below.triggers).toEqual([]);
    const at = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { contextTokens: 85, contextWindow: 100, contextEvidenceRef: "ctx.log" },
    });
    expect(at.triggers.map((t) => t.code)).toEqual(["context-near-limit"]);
    expect(at.triggers[0]?.evidenceRef).toBe("ctx.log");
  });

  it("cost-over-threshold and latency-over-threshold boundaries (1.5x / 2.0x)", () => {
    const costBelow = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { costUsd: 0.149 },
    });
    expect(costBelow.triggers).toEqual([]);
    const costAt = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { costUsd: 0.15 },
    });
    expect(costAt.triggers.map((t) => t.code)).toEqual(["cost-over-threshold"]);

    const latencyBelow = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { latencyMs: 1999 },
    });
    expect(latencyBelow.triggers).toEqual([]);
    const latencyAt = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { latencyMs: 2000 },
    });
    expect(latencyAt.triggers.map((t) => t.code)).toEqual(["latency-over-threshold"]);
  });

  it("scope-changed, agent-requested, human-requested", () => {
    const result = evaluateHandoffTriggers({
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: {
        scopeChanged: true,
        scopeDetail: "new requirement added",
        agentRequested: true,
        agentRequestDetail: "needs escalation",
        humanRequested: true,
        humanRequestDetail: "take over",
      },
    });
    const codes = result.triggers.map((t) => t.code);
    expect(codes).toEqual(["scope-changed", "agent-requested", "human-requested"]);
    expect(result.suggestedAction).toBe("human");
  });

  it("is deterministic and stable for repeated identical input", () => {
    const input = {
      task: TASK,
      estimate: ESTIMATE,
      policy: POLICY,
      current: HEALTHY_CURRENT,
      state: { verifierFailures: 1, consecutiveToolFailures: 3 },
    };
    expect(evaluateHandoffTriggers(input)).toEqual(evaluateHandoffTriggers(input));
  });
});
