import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type HandoffDecision,
  HandoffDecisionSchema,
  type HarnessSpec,
  type TaskEstimate,
  type TaskSpec,
} from "@likewater/core";
import type { ModelConfig } from "@likewater/models";
import { describe, expect, it } from "vitest";
import {
  buildTargetRegistry,
  type HandoffConfig,
  HandoffConfigSchema,
  type HandoffHistoryState,
  HandoffPolicyError,
  internalTargetId,
  loadHandoffConfig,
  parseHandoffConfig,
  restartTargetId,
  routeTaskWithHandoff,
} from "../src/index.js";

const ROUTER = {
  qualityFloor: 0.8,
  qualityTolerance: 0.05,
  timeWeight: 0.01,
  contextTokensPerTurn: 2000,
  outputTokensPerTurn: 500,
  toolLatencyMs: 2000,
  utilityCostWeight: 2,
  utilityLatencyWeight: 0.005,
};

const TASK: TaskSpec = {
  id: "task-1",
  kind: "code-fix",
  input: "Fix the failing sum parser in src/sum.ts",
  sideEffect: "reversible",
  tools: ["read_file", "write_file"],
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
    tools: { allow: ["read_file", "write_file"] },
    maxTurns: 5,
    createdBy: "hand",
    ...overrides,
  };
}

const STRONG = model({
  id: "strong",
  tier: "strong",
  costPerMTok: { in: 2, out: 8 },
  latencyP95Ms: 10_000,
});
const MEDIUM_MODEL = model({
  id: "medium",
  tier: "medium",
  costPerMTok: { in: 0.5, out: 1.5 },
  latencyP95Ms: 2000,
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

function scores(
  strong: number,
  cheap: number,
  medium = 0.8,
): Record<string, Record<string, number>> {
  return {
    strong: { "code-fix": strong },
    cheap: { "code-fix": cheap },
    medium: { "code-fix": medium },
  };
}

function handoffConfig(overrides: Record<string, unknown> = {}): HandoffConfig {
  return HandoffConfigSchema.parse({
    handoff: {
      enabled: true,
      policy: {
        maxHops: 2,
        cooldownMs: 30_000,
        restartCandidate: true,
        allowDowngradeWithoutVerification: true,
        irreversibleRequires: "human-or-strong",
        triggers: { maxToolFailures: 3, contextRatio: 0.85, costRatio: 1.5, latencyRatio: 2 },
      },
      targets: [],
      ...overrides,
    },
  });
}

function acpTarget(overrides: Record<string, unknown> = {}) {
  return {
    id: "acp-agent",
    kind: "acp",
    label: "External ACP agent",
    capabilities: {
      tools: true,
      workspaceWrite: true,
      structuredOutput: true,
      taskKinds: ["code-fix", "refactor"],
    },
    costModel: { unit: "time", perSecondUsd: 0.001 },
    permissions: { approvalPolicy: "ask", allowIrreversible: false },
    trust: 0.9,
    estLatencyMs: 1000,
    ...overrides,
  };
}

const ctx = (
  config: HandoffConfig,
  overrides: Partial<Parameters<typeof routeTaskWithHandoff>[0]> = {},
) => ({
  task: TASK,
  estimate: ESTIMATE,
  models: [STRONG, MEDIUM_MODEL, CHEAP],
  harnesses: [MEDIUM, LOOSE, TIGHT],
  modelScores: scores(0.9, 0.87, 0.8),
  routerConfig: ROUTER,
  config,
  env: { PATH: "" },
  commandExists: () => false,
  nowMs: 1_000_000,
  ...overrides,
});

describe("handoff routing: disabled compatibility", () => {
  it("missing config / disabled leaves routeTask output identical", () => {
    const config = HandoffConfigSchema.parse({});
    expect(config.handoff.enabled).toBe(false);
    const decision = routeTaskWithHandoff(ctx(config));
    expect(decision.handoff).toBeUndefined();
    expect(decision.delegate).toBe(false);
    expect(decision.modelId).toBe("cheap");
    expect(decision.harnessId).toBe("execute-medium@1");
    expect(decision.fallback?.modelId).toBe("strong");
  });

  it("DispatchDecisionSchema stays backward compatible and accepts optional handoff block", () => {
    const decision = routeTaskWithHandoff(
      ctx(handoffConfig({ targets: [acpTarget()] }), {
        triggers: [{ code: "verification-failed", detail: "tests failed" }],
      }),
    );
    expect(decision.handoff).toBeDefined();
    const parsed = HandoffDecisionSchema.parse(decision.handoff);
    expect(parsed.action).toBe("handoff");
    expect(parsed.selected.targetId).toBe("acp-agent");
    expect(parsed.triggers[0]?.code).toBe("verification-failed");
    expect(decision.modelId).toBe("cheap");
    expect(decision.harnessId).toBe("execute-medium@1");
  });
});

describe("handoff routing: decision matrix", () => {
  it("local: execute-local when handoff ACΡ target is more expensive and no restart beats it", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          costModel: { unit: "call", fixedUsd: 5 },
          trust: 0.7,
        }),
      ],
    });
    // Make internal cheap model strong enough to satisfy floor; handoff fixed $5 is not worth it.
    const decision = routeTaskWithHandoff(
      ctx(config, {
        modelScores: scores(0.95, 0.9, 0.8),
        task: { ...TASK, budget: { maxUsd: 20 } },
      }),
    );
    const h = decision.handoff!;
    expect(h.action).toBe("execute-local");
    expect(h.reasons.join(" ")).toContain("action=execute-local");
    const acpEval = h.candidates.find((c) => c.targetId === "acp-agent");
    expect(acpEval?.eliminatedReason).toContain("below-quality-gate");
    expect(decision.modelId).toBe("cheap");
  });

  it("handoff: selects configured ACP target within quality/cost and records transfer cost", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-strong",
          trust: 0.95,
          costModel: { unit: "call", fixedUsd: 0.05 },
          estLatencyMs: 1000,
        }),
      ],
    });
    const decision = routeTaskWithHandoff(
      ctx(config, {
        modelScores: scores(0.95, 0.86, 0.8),
        triggers: [{ code: "verification-failed", detail: "tests failed" }],
      }),
    );
    const h = decision.handoff!;
    expect(h.action).toBe("handoff");
    expect(h.selected.targetId).toBe("acp-strong");
    expect(h.direction).toBe("escalate");
    expect(h.briefProfile).toBe("weak-to-strong");
    expect(h.fallback?.modelId ?? h.fallback?.targetId).toBeTruthy();
    const acpEval = h.candidates.find((c) => c.targetId === "acp-strong")!;
    expect(acpEval.passedQualityGate).toBe(true);
    expect(acpEval.transferCostUsd).toBeGreaterThan(0);
    expect(acpEval.costEstUsd).toBeGreaterThan(acpEval.transferCostUsd ?? 0);
    expect(acpEval.scoreSource).toBe("cold-start");
    expect(h.candidates.find((c) => c.kind === "internal")?.eliminatedReason ?? "").not.toBe(
      "unknown",
    );
  });

  it("restart: restart-stronger wins over expensive handoff transfer", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-expensive",
          trust: 0.93,
          costModel: { unit: "call", fixedUsd: 0.2 },
          estLatencyMs: 5000,
        }),
      ],
      transferEvidenceChars: 200_000,
      policy: {
        maxHops: 2,
        cooldownMs: 30_000,
        restartCandidate: true,
        allowDowngradeWithoutVerification: true,
        irreversibleRequires: "human-or-strong",
        maxTransferBudgetRatio: 2,
        verificationCostRatio: 0.15,
        transferUsdPer1kChars: 0.01,
        transferCharsPer1kTokens: 4,
        triggers: { maxToolFailures: 3, contextRatio: 0.85, costRatio: 1.5, latencyRatio: 2 },
      },
    });
    const decision = routeTaskWithHandoff(
      ctx(config, {
        modelScores: scores(0.94, 0.9, 0.8),
        triggers: [{ code: "verification-failed", detail: "tests failed" }],
      }),
    );
    const h = decision.handoff!;
    expect(h.action).toBe("restart-stronger");
    expect(h.selected.kind).toBe("restart");
    expect(h.selected.modelId).toBe("strong");
    expect(h.fallback?.modelId ?? h.fallback?.targetId).toBeTruthy();
    const acpEval = h.candidates.find((c) => c.targetId === "acp-expensive")!;
    const restartEval = h.candidates.find((c) => c.kind === "restart")!;
    expect(acpEval.transferCostUsd).toBeGreaterThan(restartEval.costEstUsd);
    expect(restartEval.composite).toBeLessThan(acpEval.composite);
    expect(h.direction).toBe("escalate");
  });

  it("human: irreversible task routes to human when policy requires human", () => {
    const config = handoffConfig({
      policy: {
        maxHops: 2,
        cooldownMs: 30_000,
        restartCandidate: true,
        allowDowngradeWithoutVerification: true,
        irreversibleRequires: "human",
        maxTransferBudgetRatio: 0.5,
        verificationCostRatio: 0.15,
        transferUsdPer1kChars: 0.002,
        transferCharsPer1kTokens: 4,
        triggers: { maxToolFailures: 3, contextRatio: 0.85, costRatio: 1.5, latencyRatio: 2 },
      },
      targets: [
        acpTarget({ permissions: { approvalPolicy: "human-required", allowIrreversible: true } }),
      ],
    });
    const irreversible: TaskSpec = { ...TASK, sideEffect: "irreversible" };
    const decision = routeTaskWithHandoff(
      ctx(config, {
        task: irreversible,
        estimate: { ...ESTIMATE, risk: "high" },
        triggers: [{ code: "preflight-risk", detail: "irreversible" }],
      }),
    );
    const h = decision.handoff!;
    expect(h.action).toBe("human");
    expect(h.selected.kind).toBe("human");
    const fromInternal = h.candidates.find((c) => c.targetId === h.from.targetId);
    expect(fromInternal?.eliminatedReason).toContain("irreversible-requires-human");
  });

  it("human: human-requested trigger forces human take-over", () => {
    const config = handoffConfig({ targets: [acpTarget()] });
    const decision = routeTaskWithHandoff(
      ctx(config, {
        triggers: [{ code: "human-requested", detail: "operator asked" }],
      }),
    );
    const h = decision.handoff!;
    expect(h.action).toBe("human");
    expect(h.candidates.filter((c) => c.kind !== "human").every((c) => c.eliminatedReason)).toBe(
      true,
    );
  });
});

describe("handoff routing: hard constraints", () => {
  it("eliminates unavailable targets with explicit reason and never selects them", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-missing-env",
          trust: 0.99,
          costModel: { unit: "call", fixedUsd: 0.001 },
          requirements: { env: ["MISSING_TOKEN_XYZ"] },
        }),
      ],
    });
    const decision = routeTaskWithHandoff(
      ctx(config, {
        env: {},
        commandExists: () => true,
        triggers: [{ code: "verification-failed", detail: "failed" }],
      }),
    );
    const h = decision.handoff!;
    expect(h.selected.targetId).not.toBe("acp-missing-env");
    const evalTarget = h.candidates.find((c) => c.targetId === "acp-missing-env")!;
    expect(evalTarget.eliminatedReason).toContain("unavailable");
    expect(evalTarget.eliminatedReason).toContain("MISSING_TOKEN_XYZ");
  });

  it("eliminates missing command targets", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-missing-cmd",
          trust: 0.99,
          costModel: { unit: "call", fixedUsd: 0.001 },
          requirements: { command: "no-such-acp-binary" },
        }),
      ],
    });
    const decision = routeTaskWithHandoff(
      ctx(config, {
        commandExists: () => false,
        triggers: [{ code: "verification-failed", detail: "x" }],
      }),
    );
    const evalTarget = decision.handoff!.candidates.find((c) => c.targetId === "acp-missing-cmd")!;
    expect(evalTarget.eliminatedReason).toContain("missing command no-such-acp-binary");
  });

  it("eliminates capability mismatch (taskKinds / tools / structured output)", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-no-kinds",
          trust: 0.99,
          capabilities: { tools: true, workspaceWrite: true, taskKinds: ["refactor"] },
          costModel: { unit: "call", fixedUsd: 0.001 },
        }),
        acpTarget({
          id: "acp-no-tools",
          trust: 0.99,
          capabilities: { tools: false, workspaceWrite: true },
          costModel: { unit: "call", fixedUsd: 0.001 },
        }),
        acpTarget({
          id: "acp-no-write",
          trust: 0.99,
          capabilities: { tools: true, workspaceWrite: false },
          costModel: { unit: "call", fixedUsd: 0.001 },
        }),
      ],
    });
    const decision = routeTaskWithHandoff(ctx(config));
    const byId = new Map(decision.handoff!.candidates.map((c) => [c.targetId, c]));
    expect(byId.get("acp-no-kinds")?.eliminatedReason).toContain("taskKinds");
    expect(byId.get("acp-no-tools")?.eliminatedReason).toContain("does not support tools");
    expect(byId.get("acp-no-write")?.eliminatedReason).toContain("cannot write to workspace");
  });

  it("eliminates targets whose permissions do not cover required tools", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-readonly",
          trust: 0.99,
          permissions: { tools: ["read_file"], approvalPolicy: "ask" },
          costModel: { unit: "call", fixedUsd: 0.001 },
        }),
      ],
    });
    const decision = routeTaskWithHandoff(ctx(config));
    const evalTarget = decision.handoff!.candidates.find((c) => c.targetId === "acp-readonly")!;
    expect(evalTarget.eliminatedReason).toContain("permission-denied");
    expect(evalTarget.eliminatedReason).toContain("write_file");
  });

  it("eliminates over-budget targets and respects transfer budget ratio", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-too-expensive",
          trust: 0.99,
          costModel: { unit: "call", fixedUsd: 5 },
        }),
      ],
    });
    const decision = routeTaskWithHandoff(
      ctx(config, { task: { ...TASK, budget: { maxUsd: 1 } } }),
    );
    const evalTarget = decision.handoff!.candidates.find(
      (c) => c.targetId === "acp-too-expensive",
    )!;
    expect(evalTarget.eliminatedReason).toContain("budget-exceeded");
  });

  it("enforces maxHops, cooldown, visited targets, and ping-pong blocking", () => {
    const config = handoffConfig({ targets: [acpTarget({ id: "acp-a", trust: 0.99 })] });
    const maxHops: HandoffHistoryState = { hops: 2, visitedTargetIds: [] };
    const d1 = routeTaskWithHandoff(ctx(config, { history: maxHops }));
    expect(d1.handoff!.candidates.find((c) => c.targetId === "acp-a")?.eliminatedReason).toContain(
      "max-hops-reached",
    );

    const cooldown: HandoffHistoryState = {
      hops: 1,
      visitedTargetIds: [],
      lastHandoffAtMs: 990_000,
    };
    const d2 = routeTaskWithHandoff(ctx(config, { history: cooldown, nowMs: 1_000_000 }));
    expect(d2.handoff!.candidates.find((c) => c.targetId === "acp-a")?.eliminatedReason).toContain(
      "cooldown-active",
    );

    const visited: HandoffHistoryState = { hops: 1, visitedTargetIds: ["acp-a"] };
    const d3 = routeTaskWithHandoff(ctx(config, { history: visited }));
    expect(d3.handoff!.candidates.find((c) => c.targetId === "acp-a")?.eliminatedReason).toContain(
      "visited-target",
    );

    const pingPong: HandoffHistoryState = {
      hops: 1,
      visitedTargetIds: [],
      lastFailureTargetId: "acp-a",
    };
    const d4 = routeTaskWithHandoff(ctx(config, { history: pingPong }));
    expect(d4.handoff!.candidates.find((c) => c.targetId === "acp-a")?.eliminatedReason).toContain(
      "ping-pong-blocked",
    );
  });

  it("blocks downgrade without verification evidence when policy forbids it", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-weak",
          trust: 0.5,
          costModel: { unit: "call", fixedUsd: 0.001 },
        }),
      ],
      policy: {
        maxHops: 2,
        cooldownMs: 30_000,
        restartCandidate: true,
        allowDowngradeWithoutVerification: false,
        irreversibleRequires: "human-or-strong",
        maxTransferBudgetRatio: 0.5,
        verificationCostRatio: 0.15,
        transferUsdPer1kChars: 0.002,
        transferCharsPer1kTokens: 4,
        triggers: { maxToolFailures: 3, contextRatio: 0.85, costRatio: 1.5, latencyRatio: 2 },
      },
    });
    // No verification triggers: weak target should be blocked.
    const noVerify = routeTaskWithHandoff(ctx(config));
    expect(
      noVerify.handoff!.candidates.find((c) => c.targetId === "acp-weak")?.eliminatedReason,
    ).toContain("downgrade-without-verification");
    // With verification evidence the target is no longer blocked by that rule.
    const verified = routeTaskWithHandoff(
      ctx(config, { triggers: [{ code: "verification-failed", detail: "tests failed" }] }),
    );
    const reason =
      verified.handoff!.candidates.find((c) => c.targetId === "acp-weak")?.eliminatedReason ?? "";
    expect(reason).not.toContain("downgrade-without-verification");
  });

  it("irreversible task rejects weak external targets and accepts human-or-strong", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({
          id: "acp-weak-irreversible",
          trust: 0.9, // cold-start below 0.8? use allowIrreversible false -> rejected
          permissions: { approvalPolicy: "ask", allowIrreversible: false },
          costModel: { unit: "call", fixedUsd: 0.001 },
        }),
        acpTarget({
          id: "acp-strong-irreversible",
          trust: 0.95,
          permissions: { approvalPolicy: "ask", allowIrreversible: true },
          costModel: { unit: "call", fixedUsd: 0.001 },
        }),
      ],
    });
    const decision = routeTaskWithHandoff(
      ctx(config, { task: { ...TASK, sideEffect: "irreversible" } }),
    );
    const h = decision.handoff!;
    const weak = h.candidates.find((c) => c.targetId === "acp-weak-irreversible")!;
    expect(weak.eliminatedReason).toContain("irreversible-requires-strong");
    expect(h.action).toBe("handoff");
    expect(h.selected.targetId).toBe("acp-strong-irreversible");
  });

  it("throws with candidate reasons when no candidate satisfies hard constraints", () => {
    // A declared human target with tools=false replaces the generated human
    // fallback and is itself eliminated by the capability gate, leaving zero
    // survivors.
    const config = handoffConfig({
      targets: [
        {
          id: "human-no-tools",
          kind: "human",
          capabilities: { tools: false, workspaceWrite: false },
          costModel: { unit: "none" },
        },
      ],
    });
    let error: unknown;
    try {
      routeTaskWithHandoff(
        ctx(config, { triggers: [{ code: "human-requested", detail: "operator take-over" }] }),
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HandoffPolicyError);
    expect((error as Error).message).toContain("No candidate satisfies hard constraints");
    expect((error as Error).message).toContain("human-no-tools: capability-mismatch");
  });

  it("human fallback when no non-human candidate survives hard constraints", () => {
    const config = handoffConfig({
      policy: {
        maxHops: 0,
        cooldownMs: 30_000,
        restartCandidate: false,
        allowDowngradeWithoutVerification: false,
        irreversibleRequires: "human-or-strong",
        maxTransferBudgetRatio: 0.5,
        verificationCostRatio: 0.15,
        transferUsdPer1kChars: 0.002,
        transferCharsPer1kTokens: 4,
        triggers: { maxToolFailures: 3, contextRatio: 0.85, costRatio: 1.5, latencyRatio: 2 },
      },
      targets: [acpTarget({ id: "acp-a", trust: 0.99 })],
    });
    const decision = routeTaskWithHandoff(
      ctx(config, {
        triggers: [{ code: "verification-failed", detail: "tests failed" }],
      }),
    );
    const h = decision.handoff!;
    // maxHops=0 blocks acp-a and restart is disabled; local is unhealthy due to trigger -> human.
    expect(h.action).toBe("human");
    expect(h.selected.kind).toBe("human");
    expect(h.reasons.join(" ")).toContain("falling back to human");
  });

  it("supports a2a targets and measured AgentScore in routing", () => {
    const config = handoffConfig({
      targets: [
        {
          id: "remote-a2a",
          kind: "a2a",
          label: "Remote A2A agent",
          capabilities: { tools: true, workspaceWrite: true, structuredOutput: true },
          costModel: { unit: "call", fixedUsd: 0.02 },
          permissions: { approvalPolicy: "ask", allowIrreversible: false },
          trust: 0.5, // cold-start prior
          estLatencyMs: 1000,
        },
      ],
    });
    // Measured AgentScore overrides the low trust prior (0.94 >= floor and >= best - tolerance).
    const agentScores = new Map([
      [
        "remote-a2a::code-fix",
        {
          targetId: "remote-a2a",
          taskClass: "code-fix",
          samples: 25,
          successRate: 0.94,
          source: "measured" as const,
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      ],
    ]);
    const decision = routeTaskWithHandoff(
      ctx(config, {
        modelScores: scores(0.94, 0.9, 0.8),
        agentScores,
        triggers: [{ code: "verification-failed", detail: "tests failed" }],
      }),
    );
    const h = decision.handoff!;
    const evalTarget = h.candidates.find((c) => c.targetId === "remote-a2a")!;
    expect(evalTarget.scoreSource).toBe("measured");
    expect(evalTarget.pSuccess).toBe(0.94);
    expect(h.action).toBe("handoff");
    expect(h.selected.kind).toBe("a2a");
    expect(h.direction).toBe("escalate");
  });
});

describe("handoff routing: quality gate and tie-break", () => {
  it("never trades reliability for cost: highest P_success wins when nobody reaches floor", () => {
    // Floor 0.95 so only the internal strong model can pass (0.95*fit) or none.
    const config = handoffConfig({
      targets: [
        acpTarget({ id: "acp-low", trust: 0.6, costModel: { unit: "call", fixedUsd: 0.001 } }),
      ],
    });
    const decision = routeTaskWithHandoff(
      ctx(config, {
        routerConfig: { ...ROUTER, qualityFloor: 0.95, qualityTolerance: 0.01 },
        modelScores: scores(0.7, 0.65, 0.6),
      }),
    );
    const h = decision.handoff!;
    expect(h.reasons.join(" ")).toContain("no handoff candidate met qualityFloor=0.95");
    expect(h.candidates.find((c) => c.targetId === "acp-low")?.passedQualityGate).toBe(false);
    expect(h.selected.targetId).not.toBe("acp-low");
  });

  it("qualityTolerance trims slightly-worse candidates and marks them", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({ id: "acp-best", trust: 0.97, costModel: { unit: "call", fixedUsd: 0.02 } }),
        acpTarget({
          id: "acp-cheaper-worse",
          trust: 0.91,
          costModel: { unit: "call", fixedUsd: 0.001 },
        }),
      ],
    });
    const decision = routeTaskWithHandoff(
      ctx(config, { triggers: [{ code: "verification-failed", detail: "x" }] }),
    );
    const h = decision.handoff!;
    const cheaper = h.candidates.find((c) => c.targetId === "acp-cheaper-worse")!;
    expect(cheaper.passedQualityGate).toBe(false);
    expect(cheaper.eliminatedReason).toContain("dominated-quality-tolerance");
    expect(h.reasons.join(" ")).toContain("qualityTolerance");
  });

  it("deterministic tie-break by targetId on identical composite", () => {
    const config = handoffConfig({
      targets: [
        acpTarget({ id: "acp-b", trust: 0.95, costModel: { unit: "call", fixedUsd: 0.01 } }),
        acpTarget({ id: "acp-a", trust: 0.95, costModel: { unit: "call", fixedUsd: 0.01 } }),
      ],
    });
    const first = routeTaskWithHandoff(
      ctx(config, { triggers: [{ code: "verification-failed", detail: "x" }] }),
    );
    const second = routeTaskWithHandoff(
      ctx(config, { triggers: [{ code: "verification-failed", detail: "x" }] }),
    );
    expect(first.handoff!.selected.targetId).toBe("acp-a");
    expect(second.handoff!.selected.targetId).toBe("acp-a");
    expect(first.handoff!.reasons.join(" ")).toContain("tie-break");
  });
});

describe("handoff target registry and config validation", () => {
  it("registry includes internal, restart and human generated targets plus configured targets", () => {
    const config = parseHandoffConfig({
      handoff: { enabled: true, targets: [acpTarget()] },
    });
    const registry = buildTargetRegistry({
      config,
      models: [STRONG, CHEAP],
      harnesses: [MEDIUM],
      task: TASK,
      modelScores: scores(0.95, 0.87, 0.8),
    });
    const ids = registry.list().map((t) => t.id);
    expect(ids).toContain("acp-agent");
    expect(ids).toContain(internalTargetId("cheap", "execute-medium@1"));
    expect(ids).toContain(restartTargetId("strong", "execute-medium@1"));
    expect(ids).toContain("human");
    expect(registry.humanTargetId()).toBe("human");
    expect(() => registry.require("nope")).toThrow(/Unknown handoff target "nope"/);
  });

  it("rejects invalid configs with target ids in the error", () => {
    expect(() =>
      parseHandoffConfig({
        handoff: {
          enabled: true,
          targets: [
            { id: "bad-kind", kind: "nope", capabilities: {}, costModel: { unit: "none" } },
          ],
        },
      }),
    ).toThrow(/bad-kind/);

    expect(() =>
      parseHandoffConfig({
        handoff: {
          enabled: true,
          targets: [{ id: "missing-caps", kind: "acp", costModel: { unit: "none" } }],
        },
      }),
    ).toThrow(/missing-caps/);

    expect(() =>
      parseHandoffConfig({
        handoff: {
          enabled: true,
          targets: [acpTarget({ id: "dup" }), acpTarget({ id: "dup" })],
        },
      }),
    ).toThrow(/duplicate target id "dup"/);

    expect(() =>
      parseHandoffConfig({
        handoff: {
          enabled: true,
          targets: [acpTarget({ id: "manual-internal", kind: "internal" })],
        },
      }),
    ).toThrow(/manual-internal/);

    expect(() =>
      parseHandoffConfig({
        handoff: { enabled: true, targets: [], fallbackTargetId: "ghost" },
      }),
    ).toThrow(/fallbackTargetId "ghost"/);

    expect(() =>
      parseHandoffConfig({
        handoff: {
          enabled: true,
          targets: [
            acpTarget({
              id: "bad-cost",
              costModel: { unit: "time" },
            }),
          ],
        },
      }),
    ).toThrow(/bad-cost/);
  });

  it("loads handoff.yaml from a temporary root, missing file means disabled", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-handoff-"));
    try {
      const missing = loadHandoffFromRoot(root);
      expect(missing.handoff.enabled).toBe(false);
      expect(missing.handoff.targets).toEqual([]);
      fs.writeFileSync(
        path.join(root, "handoff.yaml"),
        `handoff:\n  enabled: true\n  targets:\n    - id: local-acp\n      kind: acp\n      capabilities:\n        tools: true\n        workspaceWrite: true\n      costModel:\n        unit: time\n        perSecondUsd: 0.001\n`,
      );
      const loaded = loadHandoffFromRoot(root);
      expect(loaded.handoff.enabled).toBe(true);
      expect(loaded.handoff.targets[0]?.id).toBe("local-acp");
      fs.writeFileSync(
        path.join(root, "handoff.yaml"),
        `handoff:\n  enabled: true\n  targets:\n    - id: bad\n      kind: unknown-kind\n      capabilities: {}\n      costModel: { unit: none }\n`,
      );
      expect(() => loadHandoffFromRoot(root)).toThrow(/bad/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function loadHandoffFromRoot(root: string): HandoffConfig {
  return loadHandoffConfig(root);
}

describe("schema exports", () => {
  it("HandoffDecision schema validates a minimal decision", () => {
    const decision: HandoffDecision = {
      handoffId: "ho-1",
      taskId: "t-1",
      action: "execute-local",
      from: { targetId: internalTargetId("cheap", "execute-medium@1"), kind: "internal" },
      selected: { targetId: internalTargetId("cheap", "execute-medium@1"), kind: "internal" },
      triggers: [],
      reasons: ["ok"],
      candidates: [],
    };
    expect(HandoffDecisionSchema.parse(decision).action).toBe("execute-local");
  });
});
