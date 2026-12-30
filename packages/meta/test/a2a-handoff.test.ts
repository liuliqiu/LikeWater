import fs from "node:fs";
import path from "node:path";
import { clearAgentCardCache } from "@likewater/agents";
import type { TaskSpec } from "@likewater/core";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  type MockA2AScenario,
  type MockA2AServer,
  startMockA2AServer,
} from "../../agents/test/a2a-mock-server.js";
import {
  type AdapterFactory,
  checkTargetAvailability,
  loadHandoffConfig,
  Pipeline,
  parseHandoffConfig,
  ruleEstimate,
} from "../src/index.js";

const TASK_DIR = path.join(REPO_ROOT, "tasksets", "core-v0", "cf-sum-range");
const TASK_PATH = path.join(TASK_DIR, "task.yaml");

let root: string;
let server: MockA2AServer;

function writeHandoffConfig(
  cardUrl: string,
  overrides: {
    enabled?: boolean;
    maxHops?: number;
    timeoutMs?: number;
    pollIntervalMs?: number;
    stream?: boolean;
    auth?: Record<string, unknown>;
    capabilities?: Record<string, unknown>;
    costModel?: Record<string, unknown>;
    allowedArtifactHosts?: string[];
    maxArtifactBytes?: number;
  } = {},
): void {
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
    - id: remote-a2a
      kind: a2a
      label: "Mock remote A2A agent"
      agentCardUrl: "${cardUrl}"
      allowInsecureLocalhost: true
      timeoutMs: ${overrides.timeoutMs ?? 10000}
      pollIntervalMs: ${overrides.pollIntervalMs ?? 50}
      stream: ${overrides.stream ?? false}
      maxArtifactBytes: ${overrides.maxArtifactBytes ?? 1048576}
      allowedArtifactHosts: ${JSON.stringify(overrides.allowedArtifactHosts ?? [])}
      ${overrides.auth ? `auth: ${JSON.stringify(overrides.auth)}` : ""}
      capabilities: ${JSON.stringify(
        overrides.capabilities ?? {
          tools: false,
          workspaceWrite: false,
          taskKinds: ["code-fix", "task"],
        },
      )}
      costModel: ${JSON.stringify(overrides.costModel ?? { unit: "call", fixedUsd: 0.02 })}
      trust: 0.95
      estLatencyMs: 500
`;
  fs.writeFileSync(path.join(root, "handoff.yaml"), yaml, "utf8");
}

function failingLocalFactory(): AdapterFactory {
  return (modelId, { stage, task }) => {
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
}

beforeEach(() => {
  root = createTempRoot("lw-a2a-handoff-");
});

afterEach(async () => {
  clearAgentCardCache();
  if (server) await server.close();
  cleanupTempRoot(root);
});

async function startServer(overrides: Partial<MockA2AScenario> = {}): Promise<void> {
  server = await startMockA2AServer({
    sendMode: "sync-completed",
    echoExtension: true,
    artifacts: [
      {
        artifactId: "art-1",
        name: "sum.js",
        parts: [
          {
            text: fs.readFileSync(path.join(TASK_DIR, "solution", "sum.js"), "utf8"),
            mediaType: "text/javascript",
          },
        ],
      },
    ],
    ...overrides,
  });
}

describe("A2A remote target in handoff config/target registry", () => {
  it("parses a valid a2a target, validates agentCardUrl, and marks missing auth env unavailable", () => {
    const config = parseHandoffConfig({
      handoff: {
        enabled: true,
        targets: [
          {
            id: "remote-a2a",
            kind: "a2a",
            agentCardUrl: "https://agent.example/.well-known/agent-card.json",
            capabilities: { tools: true, workspaceWrite: false },
            costModel: { unit: "call", fixedUsd: 0.02 },
          },
        ],
      },
    });
    const target = config.handoff.targets[0]!;
    expect(target.kind).toBe("a2a");
    expect(target.agentCardUrl).toBe("https://agent.example/.well-known/agent-card.json");
    // HTTPS target with no required env/command is available.
    expect(checkTargetAvailability(target, {}).available).toBe(true);

    // Missing agentCardUrl is rejected with a clear error including the target id.
    expect(() =>
      parseHandoffConfig({
        handoff: {
          enabled: true,
          targets: [
            {
              id: "missing-card",
              kind: "a2a",
              capabilities: { tools: false, workspaceWrite: false },
              costModel: { unit: "none" },
            },
          ],
        },
      }),
    ).toThrow(/missing-card.*agentCardUrl/);

    // Dangerous scheme rejected at config load.
    expect(() =>
      parseHandoffConfig({
        handoff: {
          enabled: true,
          targets: [
            {
              id: "bad-scheme",
              kind: "a2a",
              agentCardUrl: "file:///etc/passwd",
              capabilities: { tools: false, workspaceWrite: false },
              costModel: { unit: "none" },
            },
          ],
        },
      }),
    ).toThrow(/bad-scheme.*scheme/);

    // Missing auth env marks target unavailable with a clear reason.
    const withAuth = parseHandoffConfig({
      handoff: {
        enabled: true,
        targets: [
          {
            id: "authed-a2a",
            kind: "a2a",
            agentCardUrl: "https://agent.example/.well-known/agent-card.json",
            auth: { type: "bearer", tokenEnv: "A2A_TEST_MISSING_ENV" },
            capabilities: { tools: false, workspaceWrite: false },
            costModel: { unit: "none" },
          },
        ],
      },
    }).handoff.targets[0]!;
    const availability = checkTargetAvailability(withAuth, {});
    expect(availability.available).toBe(false);
    expect(availability.reason).toContain("A2A_TEST_MISSING_ENV");
  });

  it("loads handoff.yaml with an a2a target", async () => {
    await startServer();
    writeHandoffConfig(server.cardUrl);
    const loaded = loadHandoffConfig(root);
    expect(loaded.handoff.enabled).toBe(true);
    expect(loaded.handoff.targets[0]?.kind).toBe("a2a");
    expect(loaded.handoff.targets[0]?.agentCardUrl).toBe(server.cardUrl);
  });
});

describe("automatic A2A handoff end-to-end (mock A2A server)", () => {
  it("completed + landed artifact passes local verifier, writes verified trace and AgentScore", async () => {
    await startServer();
    writeHandoffConfig(server.cardUrl, {
      capabilities: { tools: true, workspaceWrite: true, taskKinds: ["code-fix", "task"] },
    });
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: failingLocalFactory(),
      rng: () => 1,
      handoffTargetId: "remote-a2a",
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
    expect(result.report?.handoff?.verifiedPassed).toBeGreaterThanOrEqual(1);
    expect(result.report?.handoff?.targets).toContain("remote-a2a");
    // Artifact landed and copied into workspace so the local verifier passes.
    expect(fs.readFileSync(path.join(result.workspaceDir, "sum.js"), "utf8")).toContain(
      "function sumRange",
    );
    // RPC wire calls used the A2A v1.0 header.
    const send = server.requests.find((r) => r.method === "SendMessage");
    expect(send?.headers["a2a-version"]).toBe("1.0");

    // AgentScore written for (targetId, taskClass) with known cost.
    const scoresPath = path.join(root, "data", "scores", "agents.json");
    expect(fs.existsSync(scoresPath)).toBe(true);
    const scores = JSON.parse(fs.readFileSync(scoresPath, "utf8"));
    const entry = scores.entries.find(
      (e: { targetId: string; taskClass: string }) =>
        e.targetId === "remote-a2a" && e.taskClass === "code-fix",
    );
    expect(entry).toBeDefined();
    expect(entry.samples).toBe(1);
    expect(entry.successRate).toBe(1);
    expect(entry.source).toBe("measured");
    expect(entry.totalCostUsd).toBeCloseTo(0.02, 6);
    // models.json not polluted with agent scores.
    const modelsScores = path.join(root, "data", "models-scores.json");
    expect(fs.existsSync(modelsScores) ? fs.readFileSync(modelsScores, "utf8") : "").not.toContain(
      "remote-a2a",
    );
  }, 30000);

  it("remote COMPLETED with failing local verifier is NOT success: marks failed, scores rework, rolls back", async () => {
    await startServer({
      artifacts: [
        {
          artifactId: "bad",
          name: "sum.js",
          parts: [{ text: "export function sumRange() { return 0; } // broken" }],
        },
      ],
    });
    writeHandoffConfig(server.cardUrl, {
      capabilities: { tools: true, workspaceWrite: true, taskKinds: ["code-fix", "task"] },
    });
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: failingLocalFactory(),
      rng: () => 1,
      handoffTargetId: "remote-a2a",
    });
    const result = await pipeline.run({
      taskPath: TASK_PATH,
      modelId: "cheap-b",
      handoffRollbackStrategy: "workspace-snapshot",
    });
    expect(result.outcome).not.toBe("success");
    const verified = result.events.find((e) => e.type === "handoff.verified");
    expect(verified && verified.type === "handoff.verified" && verified.pass).toBe(false);
    const scores = JSON.parse(
      fs.readFileSync(path.join(root, "data", "scores", "agents.json"), "utf8"),
    );
    const entry = scores.entries.find((e: { targetId: string }) => e.targetId === "remote-a2a");
    expect(entry.successRate).toBe(0);
    expect(entry.reworkRate).toBe(1);
    // Rolled back: original fixture restored.
    expect(fs.readFileSync(path.join(result.workspaceDir, "sum.js"), "utf8")).toContain(
      "function sumRange",
    );
    expect(fs.readFileSync(path.join(result.workspaceDir, "sum.js"), "utf8")).not.toContain(
      "broken",
    );
  }, 30000);

  it("no verifier => unverified (never auto success) and cost unknown not written as 0", async () => {
    await startServer();
    writeHandoffConfig(server.cardUrl, {
      capabilities: { tools: false, workspaceWrite: false, taskKinds: ["task"] },
      costModel: { unit: "token", costPerMTok: { in: 1, out: 2 } },
    });
    const task: TaskSpec = {
      id: "unverified-task",
      kind: "task",
      input: "extract data",
      sideEffect: "reversible",
      tools: [],
      workspace: "workspace",
      verifiers: [],
    };
    const taskDir = path.join(root, "tasksets", "unverified");
    fs.mkdirSync(path.join(taskDir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(taskDir, "task.yaml"), "", "utf8");
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: failingLocalFactory(),
      rng: () => 1,
      handoffTargetId: "remote-a2a",
    });
    const result = await pipeline.run({ task, taskDir, modelId: "cheap-b" });
    expect(result.outcome).not.toBe("success");
    const received = result.events.find((e) => e.type === "handoff.received");
    expect(received && received.type === "handoff.received" && received.status).toBe("unverified");
    expect(received && received.type === "handoff.received" && received.costUnknown).toBe(true);
    expect(result.report?.handoff?.unverified).toBe(1);
    expect(result.events.some((e) => e.type === "handoff.verified" && e.pass)).toBe(false);
    const scores = JSON.parse(
      fs.readFileSync(path.join(root, "data", "scores", "agents.json"), "utf8"),
    );
    const entry = scores.entries.find((e: { targetId: string }) => e.targetId === "remote-a2a");
    expect(entry.knownCostSamples).toBe(0);
    expect(entry.totalCostUsd).toBeUndefined();
  }, 30000);

  it("INPUT_REQUIRED => needs-input receipt, no auto continuation", async () => {
    await startServer({ sendMode: "sync-input-required" });
    writeHandoffConfig(server.cardUrl, {
      capabilities: { tools: true, workspaceWrite: true, taskKinds: ["code-fix", "task"] },
    });
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: failingLocalFactory(),
      rng: () => 1,
      handoffTargetId: "remote-a2a",
    });
    const result = await pipeline.run({ taskPath: TASK_PATH, modelId: "cheap-b" });
    expect(result.outcome).not.toBe("success");
    const received = result.events.find((e) => e.type === "handoff.received");
    expect(received && received.type === "handoff.received" && received.status).toBe("needs-input");
    expect(server.requests.filter((r) => r.method === "SendMessage").length).toBe(1);
    const scores = JSON.parse(
      fs.readFileSync(path.join(root, "data", "scores", "agents.json"), "utf8"),
    );
    const entry = scores.entries.find((e: { targetId: string }) => e.targetId === "remote-a2a");
    expect(entry.samples).toBeGreaterThanOrEqual(1);
    expect(entry.successRate).toBe(0);
  }, 30000);

  it("timeout cancels the remote task and fails cleanly under maxHops", async () => {
    await startServer({
      sendMode: "sync-working",
      cancelRejected: true,
      pollStates: ["TASK_STATE_WORKING", "TASK_STATE_WORKING", "TASK_STATE_WORKING"],
      cardOverride: (card) => ({ ...card, capabilities: { streaming: false } }),
    });
    writeHandoffConfig(server.cardUrl, {
      timeoutMs: 300,
      pollIntervalMs: 50,
      maxHops: 1,
      capabilities: { tools: true, workspaceWrite: true, taskKinds: ["code-fix", "task"] },
    });
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: failingLocalFactory(),
      rng: () => 1,
      handoffTargetId: "remote-a2a",
    });
    const result = await pipeline.run({
      taskPath: TASK_PATH,
      modelId: "cheap-b",
      handoffRollbackStrategy: "workspace-snapshot",
    });
    expect(result.outcome).not.toBe("success");
    expect(server.requests.some((r) => r.method === "CancelTask")).toBe(true);
    const received = result.events.filter((e) => e.type === "handoff.received");
    expect(received.length).toBeGreaterThanOrEqual(1);
    expect(received.length).toBeLessThanOrEqual(2);
    // No duplicate task created on timeout retry.
    expect(server.requests.filter((r) => r.method === "SendMessage").length).toBeLessThanOrEqual(2);
  }, 30000);

  it("disabled handoff.yaml leaves legacy run unchanged", async () => {
    await startServer();
    writeHandoffConfig(server.cardUrl, { enabled: false });
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: failingLocalFactory(),
      rng: () => 1,
    });
    const result = await pipeline.run({ taskPath: TASK_PATH, modelId: "cheap-b" });
    expect(result.events.some((e) => e.type.startsWith("handoff."))).toBe(false);
    expect(server.requests.length).toBe(0);
  }, 30000);
});
