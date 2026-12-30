import fs from "node:fs";
import path from "node:path";
import {
  buildDeterministicReport,
  createHandoffContract,
  createHandoffReceipt,
  type HandoffExecutionRequest,
  type HandoffReceipt,
  runHandoffPhase,
  summarizeHandoffReport,
  type TaskSpec,
  traceCost,
} from "@likewater/core";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  type AdapterFactory,
  Pipeline,
  recordAgentScore,
  ruleEstimate,
  updateAgentScoreEntries,
} from "../src/index.js";

const MOCK_AGENT = path.join(
  REPO_ROOT,
  "packages",
  "agents",
  "test",
  "fixtures",
  "mock-acp-agent.mjs",
);
const TASK_DIR = path.join(REPO_ROOT, "tasksets", "core-v0", "cf-sum-range");
const TASK_PATH = path.join(TASK_DIR, "task.yaml");

let root: string;

function mockCommand(mode: string): string {
  return `"${process.execPath}" "${MOCK_AGENT}" ${mode}`;
}

function writeHandoffConfig(
  overrides: {
    targetCommand?: string;
    approvalPolicy?: "none" | "ask" | "deny";
    tools?: string[];
    costModel?: Record<string, unknown>;
    enabled?: boolean;
    maxHops?: number;
    rollback?: string;
  } = {},
): void {
  const tools = overrides.tools ?? [
    "read_file",
    "write_file",
    "edit_file",
    "list_dir",
    "glob",
    "grep",
    "run_command",
  ];
  const yaml = `handoff:
  enabled: ${overrides.enabled ?? true}
  policy:
    maxHops: ${overrides.maxHops ?? 2}
    cooldownMs: 0
    restartCandidate: true
    allowDowngradeWithoutVerification: true
    irreversibleRequires: "human-or-strong"
    triggers:
      maxToolFailures: 3
      contextRatio: 0.85
      costRatio: 1.5
      latencyRatio: 2.0
  targets:
    - id: external-acp
      kind: acp
      label: "Local fake ACP agent"
      command: '${overrides.targetCommand ?? mockCommand("write-fix")}'
      envAllowlist: ["PATH", "HOME", "MOCK_WRITE_FILE", "MOCK_WRITE_CONTENT"]
      timeoutMs: 10000
      capabilities:
        tools: true
        workspaceWrite: true
        taskKinds: ["code-fix", "refactor", "task"]
      costModel: ${JSON.stringify(overrides.costModel ?? { unit: "call", fixedUsd: 0.02 })}
      permissions:
        approvalPolicy: "${overrides.approvalPolicy ?? "none"}"
        tools: ${JSON.stringify(tools)}
        allowIrreversible: false
      trust: 0.95
      estLatencyMs: 1000
`;
  fs.writeFileSync(path.join(root, "handoff.yaml"), yaml, "utf8");
  if (overrides.rollback) {
    // rollback strategy is a runtime option; tests pass via handoffRollbackStrategy.
  }
}

beforeEach(() => {
  root = createTempRoot("lw-acp-handoff-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("automatic ACP handoff end-to-end (fake ACP agent)", () => {
  it("verifier passes: decided → sent → received → verified, receipt and AgentScore written", async () => {
    writeHandoffConfig({ targetCommand: mockCommand("write-fix") });
    const solution = fs.readFileSync(path.join(TASK_DIR, "solution", "sum.js"), "utf8");
    process.env.MOCK_WRITE_FILE = "sum.js";
    process.env.MOCK_WRITE_CONTENT = solution;
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
        });
      }
      if (stage === "execute") {
        return new FakeAdapter({
          id: modelId,
          script: [{ text: "Local attempt could not finish." }],
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
      handoffTargetId: "external-acp",
    });
    const result = await pipeline.run({ taskPath: TASK_PATH, modelId: "cheap-b" });

    expect(result.outcome).toBe("success");
    const types = result.events.map((e) => e.type);
    expect(types).toContain("handoff.decided");
    expect(types).toContain("handoff.sent");
    expect(types).toContain("handoff.received");
    expect(types).toContain("handoff.verified");
    const verified = result.events.find((e) => e.type === "handoff.verified");
    expect(verified && verified.type === "handoff.verified" && verified.pass).toBe(true);
    const received = result.events.find((e) => e.type === "handoff.received");
    expect(received && received.type === "handoff.received" && received.status).toBe("completed");
    // Parent trace contains the handoff lifecycle and report includes the handoff summary.
    expect(result.report?.handoff).toBeDefined();
    expect(result.report?.handoff?.verifiedPassed).toBeGreaterThanOrEqual(1);
    expect(result.report?.handoff?.targets).toContain("external-acp");

    const handoffId = (
      result.events.find((e) => e.type === "handoff.decided") as {
        handoffId: string;
      }
    ).handoffId;
    const handoffDir = path.join(root, "runs", result.traceId, "handoff", handoffId);
    expect(fs.existsSync(path.join(handoffDir, "contract.json"))).toBe(true);
    expect(fs.existsSync(path.join(handoffDir, "brief.md"))).toBe(true);
    expect(fs.existsSync(path.join(handoffDir, "receipt.json"))).toBe(true);
    expect(fs.existsSync(path.join(handoffDir, "external-result.json"))).toBe(true);
    const receipt = JSON.parse(fs.readFileSync(path.join(handoffDir, "receipt.json"), "utf8"));
    expect(receipt.schemaVersion).toBe(1);
    expect(receipt.handoffId).toBe(handoffId);
    expect(receipt.status).toBe("completed");
    expect(receipt.costUsd).toBeCloseTo(0.02, 6);
    const brief = fs.readFileSync(path.join(handoffDir, "brief.md"), "utf8");
    expect(brief).toContain("## Acceptance Criteria");
    expect(brief).toContain("Command verifier must exit 0");
    expect(brief).not.toContain("chain-of-thought");

    // AgentScore written to data/scores/agents.json, models.json untouched by agents.
    const agentsScoresPath = path.join(root, "data", "scores", "agents.json");
    expect(fs.existsSync(agentsScoresPath)).toBe(true);
    const scores = JSON.parse(fs.readFileSync(agentsScoresPath, "utf8"));
    const entry = scores.entries.find(
      (e: { targetId: string; taskClass: string }) =>
        e.targetId === "external-acp" && e.taskClass === "code-fix",
    );
    expect(entry).toBeDefined();
    expect(entry.samples).toBe(1);
    expect(entry.successRate).toBe(1);
    expect(entry.source).toBe("measured");
    expect(entry.totalCostUsd).toBeCloseTo(0.02, 6);

    // Verified workspace has the fixed solution (external agent wrote it).
    expect(fs.readFileSync(path.join(result.workspaceDir, "sum.js"), "utf8")).toBe(solution);
    delete process.env.MOCK_WRITE_FILE;
    delete process.env.MOCK_WRITE_CONTENT;
  }, 30000);

  it("receiver end_turn is NOT success: verifier failure marks failed, scores rework, and rolls back workspace", async () => {
    writeHandoffConfig({ targetCommand: mockCommand("write-fix") });
    // Make the fake agent overwrite sum.js with a bad implementation.
    process.env.MOCK_WRITE_FILE = "sum.js";
    process.env.MOCK_WRITE_CONTENT = "broken()";
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
        });
      }
      if (stage === "execute") {
        return new FakeAdapter({ id: modelId, script: [{ text: "Local attempt failed." }] });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    try {
      const pipeline = new Pipeline({
        rootDir: root,
        fake: true,
        adapterFactory: factory,
        rng: () => 1,
        handoffTargetId: "external-acp",
      });
      const result = await pipeline.run({
        taskPath: TASK_PATH,
        modelId: "cheap-b",
        handoffRollbackStrategy: "workspace-snapshot",
      });
      expect(result.outcome).not.toBe("success");
      const verified = result.events.find((e) => e.type === "handoff.verified");
      expect(verified && verified.type === "handoff.verified" && verified.pass).toBe(false);
      expect(result.report?.handoff?.verifiedFailed).toBeGreaterThanOrEqual(1);
      expect(result.report?.handoff?.verifiedPassed ?? 0).toBe(0);
      // The failed handoff was rolled back: workspace restored to the original fixture.
      expect(fs.readFileSync(path.join(result.workspaceDir, "sum.js"), "utf8")).toContain(
        "function sumRange",
      );
      const scores = JSON.parse(
        fs.readFileSync(path.join(root, "data", "scores", "agents.json"), "utf8"),
      );
      const entry = scores.entries.find((e: { targetId: string }) => e.targetId === "external-acp");
      expect(entry).toBeDefined();
      expect(entry.successRate).toBe(0);
      expect(entry.reworkRate).toBe(1);
    } finally {
      delete process.env.MOCK_WRITE_FILE;
      delete process.env.MOCK_WRITE_CONTENT;
    }
  }, 30000);

  it("no verifier => marked unverified, never claimed as verified success", async () => {
    writeHandoffConfig({ targetCommand: mockCommand("write-fix") });
    const task: TaskSpec = {
      id: "unverified-task",
      kind: "task",
      input: "write result.txt",
      sideEffect: "reversible",
      tools: ["read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "run_command"],
      workspace: "workspace",
      verifiers: [],
    };
    const taskDir = path.join(root, "tasksets", "unverified");
    fs.mkdirSync(path.join(taskDir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(taskDir, "task.yaml"), "", "utf8");
    const factory: AdapterFactory = (modelId, { stage, task: ctxTask }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(ctxTask) }, { object: ruleEstimate(ctxTask) }],
        });
      }
      if (stage === "execute") {
        return new FakeAdapter({ id: modelId, script: [{ text: "local failed" }] });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
      handoffTargetId: "external-acp",
    });
    const result = await pipeline.run({ task, taskDir, modelId: "cheap-b" });
    expect(result.outcome).not.toBe("success");
    const received = result.events.find((e) => e.type === "handoff.received");
    expect(received && received.type === "handoff.received" && received.status).toBe("unverified");
    expect(result.report?.handoff?.unverified).toBe(1);
    expect(result.events.some((e) => e.type === "handoff.verified" && e.pass)).toBe(false);
  }, 30000);

  it("permission denied => conservative rejection recorded in trace, handoff fails", async () => {
    writeHandoffConfig({
      targetCommand: mockCommand("permission"),
      approvalPolicy: "ask",
      tools: ["read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "run_command"],
    });
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
        });
      }
      if (stage === "execute") {
        return new FakeAdapter({ id: modelId, script: [{ text: "local failed" }] });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
      handoffTargetId: "external-acp",
    });
    const result = await pipeline.run({ taskPath: TASK_PATH, modelId: "cheap-b" });
    expect(result.outcome).not.toBe("success");
    const received = result.events.find((e) => e.type === "handoff.received");
    expect(received).toBeDefined();
    if (received && received.type === "handoff.received") {
      expect(received.permissionDecisions?.length).toBeGreaterThanOrEqual(1);
      expect(received.permissionDecisions?.[0]?.allowed).toBe(false);
    }
  }, 30000);

  it("timeout/cancel produces failed handoff and respects maxHops (no infinite ping-pong)", async () => {
    writeHandoffConfig({ targetCommand: mockCommand("hang") });
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
        });
      }
      if (stage === "execute") {
        return new FakeAdapter({ id: modelId, script: [{ text: "local failed" }] });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const controller = new AbortController();
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
      handoffTargetId: "external-acp",
    });
    // Force a short timeout via contract descriptor timeoutMs by adjusting handoff.yaml target.
    const yamlPath = path.join(root, "handoff.yaml");
    fs.writeFileSync(
      yamlPath,
      fs.readFileSync(yamlPath, "utf8").replace("timeoutMs: 10000", "timeoutMs: 500"),
    );
    const run = pipeline.run({
      taskPath: TASK_PATH,
      modelId: "cheap-b",
      signal: controller.signal,
      handoffRollbackStrategy: "workspace-snapshot",
    });
    const result = await run;
    expect(result.outcome).not.toBe("success");
    const receivedEvents = result.events.filter((e) => e.type === "handoff.received");
    expect(receivedEvents.length).toBeGreaterThanOrEqual(1);
    expect(receivedEvents.length).toBeLessThanOrEqual(3);
    expect(
      receivedEvents.some(
        (e) => e.type === "handoff.received" && (e.status === "failed" || e.status === "cancelled"),
      ),
    ).toBe(true);
    // No repeated same target (ping-pong prevention) across hops.
    const decided = result.events.filter((e) => e.type === "handoff.decided");
    const targets = decided.map((e) => (e.type === "handoff.decided" ? e.toTargetId : ""));
    expect(new Set(targets).size).toBe(targets.length);
  }, 30000);

  it("disabled handoff.yaml leaves legacy run unchanged (no handoff events)", async () => {
    writeHandoffConfig({ enabled: false });
    const factory: AdapterFactory = (modelId, { stage, task, taskDir }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
        });
      }
      if (stage === "execute") {
        return new FakeAdapter({ id: modelId, script: [{ text: "No handoff, local only" }] });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const result = await pipeline.run({ taskPath: TASK_PATH, modelId: "cheap-b" });
    expect(result.events.some((e) => e.type.startsWith("handoff."))).toBe(false);
    expect(result.report?.handoff).toBeUndefined();
    void taskDirUnused;
  }, 30000);
});

const taskDirUnused = undefined;

describe("runHandoffPhase with injected executor", () => {
  it("respects maxHops, visited targets, rollback and records receipts/decision lifecycle", async () => {
    const runDir = path.join(root, "runs", "trace-synthetic");
    const workspaceDir = path.join(root, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "file.txt"), "original", "utf8");
    // Task with a verifier that fails, so handoff verification fails.
    const task: TaskSpec = {
      id: "synthetic",
      kind: "code-fix",
      input: "fix file",
      sideEffect: "reversible",
      tools: ["write_file"],
      verifiers: [{ type: "command", cmd: "exit 1" }],
    };
    const { TraceWriter } = await import("@likewater/core");
    const trace = new TraceWriter({
      traceId: "trace-synthetic",
      rootDir: root,
      date: "2026-12-30",
    });
    trace.emit({ type: "run.started", taskId: task.id });
    const decision = {
      handoffId: "ho-first",
      taskId: task.id,
      action: "handoff" as const,
      direction: "escalate" as const,
      briefProfile: "weak-to-strong" as const,
      from: { targetId: "internal:cheap::execute-medium@1", kind: "internal" as const },
      selected: { targetId: "acp-a", kind: "acp" as const },
      triggers: [{ code: "verification-failed" as const, detail: "local tests failed" }],
      reasons: ["need external"],
      candidates: [],
    };
    const history = { hops: 0, visitedTargetIds: [] as string[] };
    const calls: string[] = [];
    const result = await runHandoffPhase({
      task,
      taskDir: path.join(root, "tasksets", "core-v0", "cf-sum-range"),
      rootDir: root,
      runDir,
      workspaceDir,
      trace,
      decision,
      triggers: decision.triggers,
      history,
      fromTargetId: "internal:cheap::execute-medium@1",
      fromTargetKind: "internal",
      executor: async (request: HandoffExecutionRequest): Promise<HandoffReceipt> => {
        calls.push(request.decision.selected.targetId);
        // Simulate the external agent mutating the workspace before failing verification.
        fs.writeFileSync(path.join(workspaceDir, "file.txt"), "mutated", "utf8");
        return createHandoffReceipt({
          schemaVersion: 1,
          handoffId: request.contract.handoffId,
          receivedAt: new Date().toISOString(),
          status: "completed",
          claimedResult: "done",
          costUsd: 0.05,
          latencyMs: 100,
        });
      },
      evaluator: ({ decision: prev, history: h }) => {
        // Point to a second target on the first failure, then human.
        if (h && h.hops === 1) {
          return {
            ...prev!,
            handoffId: "ho-second",
            action: "handoff",
            selected: { targetId: "acp-b", kind: "acp" },
            triggers: [{ code: "verification-failed", detail: "retry" }],
          };
        }
        return {
          ...prev!,
          handoffId: "ho-third",
          action: "human",
          selected: { targetId: "human", kind: "human" },
        };
      },
      options: {
        rollbackStrategy: "workspace-snapshot",
        maxHops: 2,
      },
      startedAt: Date.now(),
      baseCostUsd: 0,
    });
    expect(calls).toEqual(["acp-a", "acp-b"]);
    expect(result.attempts.length).toBe(2);
    expect(result.attempts.every((a) => a.status === "failed")).toBe(true);
    expect(result.attempts[0]?.rollback?.restored).toBe(true);
    expect(result.outcome).toBe("human");
    expect(result.verifiedFailed).toBe(2);
    // Workspace restored by rollback after each failed handoff.
    expect(fs.readFileSync(path.join(workspaceDir, "file.txt"), "utf8")).toBe("original");
    // lifecycle events on the parent trace
    const types = trace.events.map((e) => e.type);
    expect(types).toContain("handoff.decided");
    expect(types).toContain("handoff.sent");
    expect(types).toContain("handoff.received");
    expect(types).toContain("handoff.verified");
    expect(types).toContain("handoff.failed");
    expect(history.hops).toBe(2);
    expect(history.visitedTargetIds).toEqual(["acp-a", "acp-b"]);
    // Unknown cost never written as definite 0.
    expect(result.handoffCostUsd).toBeCloseTo(0.1, 6);
  });

  it("costUnknown receipts propagate costUnknown and are not counted as 0", async () => {
    const runDir = path.join(root, "runs", "trace-cost");
    const workspaceDir = path.join(root, "workspace-cost");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const task: TaskSpec = {
      id: "cost-task",
      kind: "task",
      input: "do thing",
      sideEffect: "reversible",
      verifiers: [{ type: "command", cmd: "true" }],
    };
    const { TraceWriter } = await import("@likewater/core");
    const trace = new TraceWriter({ traceId: "trace-cost", rootDir: root, date: "2026-12-30" });
    trace.emit({ type: "run.started", taskId: task.id });
    const decision = {
      handoffId: "ho-cost",
      taskId: task.id,
      action: "handoff" as const,
      from: { targetId: "internal:x::h@1", kind: "internal" as const },
      selected: { targetId: "acp-token", kind: "acp" as const },
      triggers: [{ code: "verification-failed" as const, detail: "x" }],
      reasons: ["x"],
      candidates: [],
    };
    const result = await runHandoffPhase({
      task,
      taskDir: path.join(root, "tasksets", "core-v0", "cf-sum-range"),
      rootDir: root,
      runDir,
      workspaceDir,
      trace,
      decision,
      triggers: decision.triggers,
      history: { hops: 0, visitedTargetIds: [] },
      fromTargetId: "internal:x::h@1",
      fromTargetKind: "internal",
      executor: async (request) =>
        createHandoffReceipt({
          schemaVersion: 1,
          handoffId: request.contract.handoffId,
          receivedAt: new Date().toISOString(),
          status: "completed",
          costUnknown: true,
          latencyMs: 50,
        }),
      options: { maxHops: 0 },
      startedAt: Date.now(),
      baseCostUsd: 0,
    });
    expect(result.outcome).toBe("success");
    expect(result.handoffCostUnknown).toBe(true);
    const received = trace.events.find((e) => e.type === "handoff.received");
    expect(received && received.type === "handoff.received" && received.costUnknown).toBe(true);
    expect(received && received.type === "handoff.received" && received.costUsd).toBeUndefined();
    const report = summarizeHandoffReport(trace.events);
    expect(report?.costUnknown).toBe(true);
    expect(report?.costUsd).toBeUndefined();
  });
});

describe("AgentScore write-back", () => {
  it("updates (targetId, taskClass), excludes unknown cost samples, and preserves other entries", () => {
    const base = {
      targetId: "acp-a",
      taskClass: "code-fix",
      samples: 1,
      successRate: 1,
      reworkRate: 0,
      escalationRate: 0,
      firstPassRate: 1,
      costPerSuccessUsd: 0.02,
      p95LatencyMs: 100,
      totalCostUsd: 0.02,
      knownCostSamples: 1,
      successCount: 1,
      reworkCount: 0,
      escalationCount: 0,
      firstPassCount: 1,
      totalLatencyMs: 100,
      source: "measured" as const,
      updatedAt: "2026-12-30T00:00:00.000Z",
    };
    const entries = updateAgentScoreEntries(
      [base],
      {
        targetId: "acp-a",
        taskClass: "code-fix",
        success: true,
        firstPass: false,
        rework: false,
        escalation: false,
        latencyMs: 300,
        costUnknown: true,
        verified: true,
        unverified: false,
        status: "completed",
        handoffId: "ho-2",
      },
      "2026-12-30T01:00:00.000Z",
    );
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.samples).toBe(2);
    expect(entry.successRate).toBe(1);
    expect(entry.firstPassRate).toBe(0.5);
    // Unknown cost sample does not alter cost or knownCostSamples.
    expect(entry.totalCostUsd).toBeCloseTo(0.02, 6);
    expect(entry.knownCostSamples).toBe(1);
    expect(entry.costPerSuccessUsd).toBeCloseTo(0.01, 6);

    // Per-task-class separation + persistence doesn't touch models.json.
    const file = recordAgentScore(
      root,
      {
        targetId: "acp-a",
        taskClass: "refactor",
        success: false,
        firstPass: false,
        rework: true,
        escalation: true,
        latencyMs: 500,
        costUsd: 0.03,
        costUnknown: false,
        verified: false,
        unverified: false,
        status: "failed",
        handoffId: "ho-3",
      },
      { generatedAt: "2026-12-30T02:00:00.000Z" },
    );
    expect(file.entries).toHaveLength(1);
    expect(file.entries[0]?.taskClass).toBe("refactor");
    expect(file.entries[0]?.successRate).toBe(0);
    expect(file.entries[0]?.costPerSuccessUsd).toBeUndefined();
    const second = recordAgentScore(
      root,
      {
        targetId: "acp-a",
        taskClass: "code-fix",
        success: true,
        firstPass: true,
        rework: false,
        escalation: false,
        latencyMs: 200,
        costUnknown: true,
        verified: true,
        unverified: false,
        status: "completed",
        handoffId: "ho-4",
      },
      { generatedAt: "2026-12-30T03:00:00.000Z" },
    );
    expect(second.entries.map((e) => e.taskClass).sort()).toEqual(["code-fix", "refactor"]);
    expect(fs.existsSync(path.join(root, "data", "scores", "models.json"))).toBe(false);
  });
});
