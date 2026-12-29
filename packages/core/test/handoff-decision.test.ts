import { describe, expect, it } from "vitest";
import {
  AgentScoreEntrySchema,
  AgentScoresFileSchema,
  AgentTargetDescriptorSchema,
  createHandoffContract,
  createHandoffReceipt,
  DispatchDecisionSchema,
  HandoffDecisionSchema,
  HandoffTriggerCodeSchema,
  HandoffTriggerSchema,
  TraceEventSchema,
} from "../src/index.js";

const baseDecision = {
  modelId: "cheap-b",
  harnessId: "execute-medium@1",
  delegate: false as const,
  utility: 0.83,
  reasons: ["ok"],
};

const handoffDecision = {
  handoffId: "ho-1",
  taskId: "task-1",
  action: "restart-stronger" as const,
  direction: "escalate" as const,
  briefProfile: "weak-to-strong" as const,
  from: {
    targetId: "internal:cheap-b::execute-medium@1",
    kind: "internal" as const,
    modelId: "cheap-b",
  },
  selected: {
    targetId: "restart:strong-a::execute-medium@1",
    kind: "restart" as const,
    modelId: "strong-a",
  },
  modelId: "strong-a",
  harnessId: "execute-medium@1",
  triggers: [{ code: "verification-failed" as const, detail: "tests failed" }],
  reasons: ["restart cheaper than handoff transfer"],
  candidates: [
    {
      targetId: "internal:cheap-b::execute-medium@1",
      kind: "internal" as const,
      modelId: "cheap-b",
      harnessId: "execute-medium@1",
      pSuccess: 0.86,
      costEstUsd: 0.0012,
      latencyEstMs: 6000,
      composite: 0.0612,
      utility: 0.8,
      passedQualityGate: false,
      eliminatedReason:
        "current-target-unhealthy: trigger verification-failed requires re-decision",
      scoreSource: "static" as const,
    },
    {
      targetId: "restart:strong-a::execute-medium@1",
      kind: "restart" as const,
      pSuccess: 0.95,
      costEstUsd: 0.032,
      latencyEstMs: 42000,
      composite: 0.452,
      utility: 0.676,
      passedQualityGate: true,
      scoreSource: "static" as const,
    },
  ],
  fallback: { modelId: "strong-a", reason: "local fallback" },
  policyVersion: "handoff-policy-v1",
};

describe("AgentTargetDescriptor schema", () => {
  it("accepts internal/external/human targets and validates config", () => {
    const acp = AgentTargetDescriptorSchema.parse({
      id: "local-acp",
      kind: "acp",
      label: "External ACP agent",
      capabilities: { tools: true, workspaceWrite: true, taskKinds: ["code-fix"] },
      costModel: { unit: "time", perSecondUsd: 0.001 },
      permissions: { approvalPolicy: "ask" },
      trust: 0.6,
    });
    expect(acp.kind).toBe("acp");
    expect(() =>
      AgentTargetDescriptorSchema.parse({
        id: "bad",
        kind: "unknown",
        capabilities: { tools: true, workspaceWrite: true },
        costModel: { unit: "none" },
      }),
    ).toThrow();
    expect(() =>
      AgentTargetDescriptorSchema.parse({
        id: "missing-capabilities",
        kind: "acp",
        costModel: { unit: "none" },
      }),
    ).toThrow();
    expect(() =>
      AgentTargetDescriptorSchema.parse({
        id: "token-without-pricing",
        kind: "acp",
        capabilities: { tools: true, workspaceWrite: true },
        costModel: { unit: "token" },
      }),
    ).toThrow(/costPerMTok/);
    expect(() =>
      AgentTargetDescriptorSchema.parse({
        id: "bad-trust",
        kind: "human",
        capabilities: { tools: true, workspaceWrite: true },
        costModel: { unit: "none" },
        trust: 1.5,
      }),
    ).toThrow();
  });
});

describe("HandoffDecision schema", () => {
  it("validates a full handoff decision and all trigger codes", () => {
    const parsed = HandoffDecisionSchema.parse(handoffDecision);
    expect(parsed.action).toBe("restart-stronger");
    expect(parsed.candidates[1]?.eliminatedReason).toBeUndefined();
    expect(parsed.triggers[0]?.code).toBe("verification-failed");

    const codes = HandoffTriggerCodeSchema.options;
    expect(codes).toHaveLength(15);
    for (const code of codes) {
      expect(HandoffTriggerSchema.parse({ code, detail: "x" }).code).toBe(code);
    }
  });

  it("rejects invalid actions and empty handoff ids", () => {
    expect(() => HandoffDecisionSchema.parse({ ...handoffDecision, action: "delegate" })).toThrow();
    expect(() => HandoffDecisionSchema.parse({ ...handoffDecision, handoffId: "" })).toThrow();
  });

  it("embeds as an optional block on DispatchDecision without breaking legacy decisions", () => {
    const legacy = DispatchDecisionSchema.parse(baseDecision);
    expect(legacy.handoff).toBeUndefined();
    expect(legacy.delegate).toBe(false);

    const withHandoff = DispatchDecisionSchema.parse({
      ...baseDecision,
      handoff: handoffDecision,
    });
    expect(withHandoff.handoff?.action).toBe("restart-stronger");
    expect(withHandoff.modelId).toBe("cheap-b");
    expect(withHandoff.harnessId).toBe("execute-medium@1");

    // dispatch.decided trace events with and without the handoff block parse.
    const legacyEvent = TraceEventSchema.parse({
      traceId: "tr",
      seq: 1,
      at: "2026-12-29T00:00:00.000Z",
      type: "dispatch.decided",
      decision: legacy,
    });
    expect(legacyEvent.type).toBe("dispatch.decided");
    const handoffEvent = TraceEventSchema.parse({
      traceId: "tr",
      seq: 2,
      at: "2026-12-29T00:00:00.000Z",
      type: "dispatch.decided",
      decision: withHandoff,
    });
    if (handoffEvent.type === "dispatch.decided") {
      expect(handoffEvent.decision.handoff?.selected.kind).toBe("restart");
    }
    // delegate stays literal(false) for backward compatibility.
    expect(() => DispatchDecisionSchema.parse({ ...baseDecision, delegate: true })).toThrow();
  });
});

describe("AgentScore schema", () => {
  it("accepts measured and cold-start entries", () => {
    const entry = AgentScoreEntrySchema.parse({
      targetId: "acp-agent",
      taskClass: "code-fix",
      samples: 5,
      successRate: 0.9,
      firstPassRate: 0.8,
      reworkRate: 0.1,
      escalationRate: 0.2,
      costPerSuccessUsd: 0.05,
      p95LatencyMs: 3000,
      source: "measured",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    expect(entry.source).toBe("measured");
    const file = AgentScoresFileSchema.parse({
      generatedAt: "2026-12-29T00:00:00.000Z",
      entries: [entry],
    });
    expect(file.entries).toHaveLength(1);
    expect(() => AgentScoreEntrySchema.parse({ ...entry, successRate: 1.2 })).toThrow();
    expect(() => AgentScoreEntrySchema.parse({ ...entry, source: "guessed" })).toThrow();
  });
});

describe("Runtime handoff interfaces (types only)", () => {
  it("accepts an injected HandoffExecutor test double and validates contract/receipt", async () => {
    const contract = createHandoffContract({
      schemaVersion: 1,
      handoffId: "ho-9",
      taskId: "task-9",
      createdAt: "2026-12-29T00:00:00.000Z",
      direction: "escalate",
      briefProfile: "weak-to-strong",
      from: { targetId: "internal:cheap::execute-medium@1", kind: "internal" },
      to: { targetId: "acp-agent", kind: "acp" },
      objective: "fix tests",
      originalConstraints: [],
      acceptanceCriteria: ["tests pass"],
      state: {
        workspace: { dir: "/tmp/ws" },
        artifacts: [],
        evidence: [{ kind: "test", label: "vitest", pass: false }],
        attemptedRoutes: ["local: failed"],
        openIssues: ["failing test"],
      },
      ownership: { initiator: "like-water" },
    });
    const receipt = createHandoffReceipt({
      schemaVersion: 1,
      handoffId: "ho-9",
      receivedAt: "2026-12-29T00:01:00.000Z",
      status: "completed",
      costUsd: 0.02,
      latencyMs: 1000,
    });
    // The test double satisfies the HandoffExecutor signature defined in #35.
    const executor = async (request: { contract: typeof contract }) => {
      expect(request.contract.handoffId).toBe("ho-9");
      return receipt;
    };
    const result = await executor({ contract });
    expect(result.status).toBe("completed");
  });
});
