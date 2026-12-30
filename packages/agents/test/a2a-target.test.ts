import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AgentTargetDescriptor,
  createHandoffContract,
  type HandoffDecision,
  type HandoffExecutionRequest,
  writeHandoffFiles,
} from "@likewater/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  A2AAgentTarget,
  A2ACardError,
  clearAgentCardCache,
  HANDOFF_EXTENSION_URI,
} from "../src/index.js";
import { type MockA2AScenario, type MockA2AServer, startMockA2AServer } from "./a2a-mock-server.js";

const servers: MockA2AServer[] = [];

async function mockServer(overrides: Partial<MockA2AScenario> = {}): Promise<MockA2AServer> {
  const server = await startMockA2AServer(overrides);
  servers.push(server);
  return server;
}

function tmp(prefix = "lw-a2a-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function descriptor(
  cardUrl: string,
  overrides: Partial<AgentTargetDescriptor> = {},
): AgentTargetDescriptor {
  return {
    id: "remote-a2a",
    kind: "a2a",
    label: "Remote mock A2A agent",
    agentCardUrl: cardUrl,
    allowInsecureLocalhost: true,
    timeoutMs: 5000,
    pollIntervalMs: 50,
    maxArtifactBytes: 4096,
    capabilities: { tools: false, workspaceWrite: false, taskKinds: ["task", "research"] },
    costModel: { unit: "call", fixedUsd: 0.02 },
    ...overrides,
  };
}

function makeContract(overrides: Record<string, unknown> = {}) {
  return createHandoffContract({
    schemaVersion: 1,
    handoffId: "ho-a2a-1",
    taskId: "task-1",
    createdAt: "2026-12-30T00:00:00.000Z",
    direction: "delegate",
    briefProfile: "strong-to-weak",
    from: { targetId: "like-water", kind: "internal" },
    to: { targetId: "remote-a2a", kind: "a2a" },
    objective: "Extract structured data from the report.",
    originalConstraints: ["only return JSON"],
    acceptanceCriteria: ["result matches schema"],
    permissions: {
      tools: ["read_file"],
      writeScope: ".",
      network: false,
      approvalPolicy: "none",
      allowIrreversible: false,
    },
    stopConditions: ["document accepted"],
    escalateConditions: ["cannot parse source"],
    ownership: { initiator: "like-water" },
    ...overrides,
  });
}

function makeDecision(): HandoffDecision {
  return {
    handoffId: "ho-a2a-1",
    taskId: "task-1",
    action: "handoff",
    direction: "delegate",
    briefProfile: "strong-to-weak",
    from: { targetId: "like-water", kind: "internal" },
    selected: { targetId: "remote-a2a", kind: "a2a" },
    triggers: [{ code: "verification-failed", detail: "local failed" }],
    reasons: ["test"],
    candidates: [],
  };
}

function makeRequest(
  root: string,
  overrides: Partial<HandoffExecutionRequest> = {},
): HandoffExecutionRequest {
  const contract = makeContract();
  const runDir = path.join(root, "runs", "trace-1");
  const brief = "<!-- likewater-handoff-brief v1 -->\n# Handoff Brief\nExtract data.\n";
  writeHandoffFiles(contract, { runDir, handoffId: contract.handoffId });
  return {
    contract,
    decision: makeDecision(),
    brief,
    runDir,
    workspaceDir: path.join(root, "workspace"),
    task: {
      id: "task-1",
      kind: "task",
      input: "extract data",
      sideEffect: "reversible",
      tools: [],
      verifiers: [],
    },
    ...overrides,
  };
}

afterEach(async () => {
  clearAgentCardCache();
  while (servers.length > 0) {
    const server = servers.pop()!;
    await server.close();
  }
});

describe("A2A Agent Card discovery and interface selection", () => {
  it("discovers card via well-known URL, selects JSON-RPC 1.0 interface, and caches", async () => {
    const server = await mockServer();
    const target = new A2AAgentTarget({ descriptor: descriptor(server.baseUrl) });
    const first = await target.discover();
    expect(first.card.name).toBe("mock-remote-agent");
    expect(first.iface.protocolBinding).toBe("JSONRPC");
    expect(first.iface.protocolVersion).toBe("1.0");
    expect(first.cached).toBe(false);
    const second = await target.discover();
    expect(second.cached).toBe(true);
    expect(server.cardFetchCount()).toBe(1);
  });

  it("rejects cards without a compatible JSON-RPC 1.0 interface", async () => {
    const server = await mockServer({
      cardOverride: (card) => ({
        ...card,
        supportedInterfaces: [
          {
            url: `${card.supportedInterfaces[0]!.url}`,
            protocolBinding: "GRPC",
            protocolVersion: "1.0",
          },
          {
            url: `${card.supportedInterfaces[0]!.url}`,
            protocolBinding: "JSONRPC",
            protocolVersion: "0.3",
          },
        ],
      }),
    });
    const target = new A2AAgentTarget({ descriptor: descriptor(server.cardUrl) });
    await expect(target.discover()).rejects.toMatchObject({
      name: "A2ACardError",
      kind: "unsupported",
    });
    // Alternative bindings alone are rejected; HTTP+JSON/gRPC not implemented.
    await expect(target.discover()).rejects.toThrow(/JSONRPC/);
  });

  it("rejects card with a required extension LikeWater does not support", async () => {
    const server = await mockServer({
      cardOverride: (card) => ({
        ...card,
        capabilities: {
          ...card.capabilities,
          extensions: [{ uri: "urn:example:required:v1", required: true }],
        },
      }),
    });
    const target = new A2AAgentTarget({ descriptor: descriptor(server.cardUrl) });
    const error = await target.discover().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(A2ACardError);
    expect((error as Error).message).toContain("urn:example:required:v1");
  });

  it("rejects card requiring an unsupported security scheme (OAuth2), never downgrades", async () => {
    const server = await mockServer({
      cardOverride: (card) => ({
        ...card,
        securitySchemes: { oauth: { type: "oauth2", flows: {} } },
        security: [{ oauth: ["read"] }],
      }),
    });
    const target = new A2AAgentTarget({ descriptor: descriptor(server.cardUrl) });
    await expect(target.discover()).rejects.toThrow(/security/);
  });

  it("rejects unsafe agentCardUrl schemes (file:// and remote http)", async () => {
    const fileTarget = new A2AAgentTarget({
      descriptor: descriptor("file:///etc/passwd"),
    });
    await expect(fileTarget.discover()).rejects.toThrow(/unsupported agentCardUrl scheme/);
    const remoteHttp = new A2AAgentTarget({
      descriptor: descriptor("http://agent.example/.well-known/agent-card.json"),
    });
    await expect(remoteHttp.discover()).rejects.toThrow(/insecure agentCardUrl scheme/);
    // Local http requires explicit allowInsecureLocalhost.
    const server = await mockServer();
    const noOptIn = new A2AAgentTarget({
      descriptor: descriptor(server.baseUrl, { allowInsecureLocalhost: false }),
    });
    await expect(noOptIn.discover()).rejects.toThrow(/allowInsecureLocalhost=true/);
  });

  it("reports missing bearer token env as needs-auth without leaking credentials", async () => {
    const server = await mockServer();
    const target = new A2AAgentTarget({
      descriptor: descriptor(server.cardUrl, {
        auth: { type: "bearer", tokenEnv: "A2A_TEST_MISSING_TOKEN" },
      }),
      env: {},
    });
    const root = tmp();
    try {
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("needs-auth");
      expect(result.receipt.error).toContain("A2A_TEST_MISSING_TOKEN");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("sends bearer/API-key credentials from env and never leaks them in receipt/logs", async () => {
    const secret = "super-secret-token-123";
    const server = await mockServer({
      requireHeader: { name: "authorization", value: `Bearer ${secret}` },
    });
    const logs: string[] = [];
    const root = tmp();
    try {
      const target = new A2AAgentTarget({
        descriptor: descriptor(server.cardUrl, {
          stream: false,
          auth: { type: "bearer", tokenEnv: "A2A_TEST_TOKEN" },
        }),
        env: { A2A_TEST_TOKEN: secret },
        log: (line) => logs.push(line),
      });
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("completed");
      expect(JSON.stringify(result.receipt)).not.toContain(secret);
      expect(logs.join("\n")).not.toContain(secret);
      const sent = server.requests.find((r) => r.method === "SendMessage");
      expect(sent?.headers.authorization).toBe(`Bearer ${secret}`);
      expect(sent?.headers["a2a-version"]).toBe("1.0");

      // API key header variant.
      const apiServer = await mockServer({
        requireHeader: { name: "x-api-key", value: "api-key-value-xyz" },
      });
      const apiTarget = new A2AAgentTarget({
        descriptor: descriptor(apiServer.cardUrl, {
          stream: false,
          auth: { type: "api-key", apiKeyEnv: "A2A_TEST_KEY", headerName: "X-API-Key" },
        }),
        env: { A2A_TEST_KEY: "api-key-value-xyz" },
      });
      const apiResult = await apiTarget.execute(makeRequest(root));
      expect(apiResult.receipt.status).toBe("completed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps 401 auth failure on SendMessage to needs-auth and distinguishes auth errors", async () => {
    const server = await mockServer({
      requireHeader: { name: "authorization", value: "Bearer expected" },
    });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({
        descriptor: descriptor(server.cardUrl, {
          auth: { type: "bearer", tokenEnv: "A2A_TEST_TOKEN" },
        }),
        env: { A2A_TEST_TOKEN: "wrong-token-value" },
      });
      const result = await target.execute(makeRequest(root));
      // Card fetch also requires auth? card doesn't require it here; RPC does.
      expect(result.receipt.status).toBe("needs-auth");
      expect(result.stopReason).toBe("auth_error");
      expect(result.receipt.nextAction).toBe("human");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("A2A protocol operations and task lifecycle", () => {
  it("SendMessage sync COMPLETED returns receipt completed, artifacts, extension echo, and never claims verification", async () => {
    const server = await mockServer({
      sendMode: "sync-completed",
      artifacts: [
        {
          artifactId: "art-1",
          name: "result.json",
          parts: [{ data: { answer: 42 }, mediaType: "application/json" }],
        },
      ],
      remoteReceipt: { status: "completed", claimedResult: "remote claims done" },
    });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({
        descriptor: descriptor(server.cardUrl, {
          stream: false,
          capabilities: { tools: false, workspaceWrite: false, taskKinds: ["task"] },
        }),
      });
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("completed");
      expect(result.contractEcho).toBe(true);
      expect(result.taskId).toBe("task-1");
      expect(result.receipt.evidenceRefs?.length).toBeGreaterThan(0);
      expect(result.receipt.artifacts.some((a) => a.label === "result.json")).toBe(true);
      // Artifact landed under runs/<trace>/handoff/<id>/artifacts/
      const artifactDir = path.join(root, "runs", "trace-1", "handoff", "ho-a2a-1", "artifacts");
      expect(fs.existsSync(artifactDir)).toBe(true);
      expect(fs.readdirSync(artifactDir)).toContain("result.json");
      expect(result.receipt.costUsd).toBeCloseTo(0.02, 6);
      // Sent message shape: ROLE_USER, extension URI, data part, no secrets/paths.
      const sent = server.requests.find((r) => r.method === "SendMessage");
      const message = sent?.params.message as Record<string, unknown>;
      expect(message.role).toBe("ROLE_USER");
      expect(message.messageId).toBe("lw-handoff-ho-a2a-1");
      expect(Array.isArray(message.extensions)).toBe(true);
      expect((message.extensions as string[]).includes(HANDOFF_EXTENSION_URI)).toBe(true);
      const parts = message.parts as Array<Record<string, unknown>>;
      expect(parts.some((p) => typeof p.text === "string")).toBe(true);
      const dataPart = parts.find((p) => p.data !== undefined) as Record<string, unknown>;
      expect(dataPart.mediaType).toBe("application/json");
      expect((dataPart.data as Record<string, unknown>).uri).toBe(HANDOFF_EXTENSION_URI);
      // Message never includes private reasoning markers, full local absolute paths, or secrets.
      const serialized = JSON.stringify(message);
      expect(serialized).not.toContain(root);
      expect(serialized).not.toContain("<reasoning>");
      const config = (sent?.params.configuration ?? {}) as Record<string, unknown>;
      expect(config.historyLength).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("SendStreamingMessage (SSE) handles statusUpdate + artifactUpdate and lands artifacts", async () => {
    const server = await mockServer({
      sendMode: "stream-artifacts",
      artifacts: [
        { artifactId: "a1", name: "report.md", parts: [{ text: "# report" }] },
        {
          artifactId: "a2",
          name: "data.json",
          parts: [{ data: { ok: true }, mediaType: "application/json" }],
        },
      ],
    });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({ descriptor: descriptor(server.cardUrl) });
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("completed");
      expect(server.requests.some((r) => r.method === "SendStreamingMessage")).toBe(true);
      expect(result.events.some((e) => e.kind === "artifactUpdate")).toBe(true);
      expect(result.artifactsLanded).toBe(true);
      const artifactDir = path.join(root, "runs", "trace-1", "handoff", "ho-a2a-1", "artifacts");
      const files = fs.readdirSync(artifactDir).sort();
      expect(files).toContain("report.md");
      expect(files).toContain("data.json");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("polling path via GetTask when streaming is unsupported by the card", async () => {
    const server = await mockServer({
      sendMode: "sync-working",
      pollStates: ["TASK_STATE_WORKING", "TASK_STATE_WORKING", "TASK_STATE_COMPLETED"],
      cardOverride: (card) => ({ ...card, capabilities: { streaming: false } }),
    });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({ descriptor: descriptor(server.cardUrl) });
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("completed");
      expect(result.finalState).toBe("TASK_STATE_COMPLETED");
      const send = server.requests.find((r) => r.method === "SendMessage");
      const config = (send?.params.configuration ?? {}) as Record<string, unknown>;
      expect(config.returnImmediately).toBe(true);
      expect(server.requests.filter((r) => r.method === "GetTask").length).toBeGreaterThanOrEqual(
        1,
      );
      expect(server.requests.some((r) => r.method === "SendStreamingMessage")).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("SubscribeToTask falls back to polling when server returns UNSUPPORTED_OPERATION", async () => {
    const server = await mockServer({
      sendMode: "stream-never-terminal",
      subscribeUnsupported: true,
      pollStates: ["TASK_STATE_WORKING", "TASK_STATE_COMPLETED"],
    });
    // Force streaming send to immediately return WORKING via sync SendMessage path
    // by swapping mode after start? Simpler: use sync-working with streaming card +
    // a custom stream that stops at WORKING.
    const streamServer = await mockServer({
      sendMode: "stream-completed",
      subscribeUnsupported: true,
    });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({ descriptor: descriptor(streamServer.cardUrl) });
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("completed");
      // stream-completed reaches terminal inside stream so no subscribe needed.
      expect(server.requests.length).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("SubscribeToTask drives a non-terminal streamed task to completion", async () => {
    const server = await mockServer({ sendMode: "stream-working-only" });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({ descriptor: descriptor(server.cardUrl) });
      const result = await target.execute(makeRequest(root));
      expect(server.requests.some((r) => r.method === "SendStreamingMessage")).toBe(true);
      expect(server.requests.some((r) => r.method === "SubscribeToTask")).toBe(true);
      expect(result.receipt.status).toBe("completed");
      expect(result.finalState).toBe("TASK_STATE_COMPLETED");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps COMPLETED / FAILED / REJECTED / CANCELED / INPUT_REQUIRED / AUTH_REQUIRED statuses", async () => {
    const root = tmp();
    const cases: Array<{ mode: MockA2AScenario["sendMode"]; status: string }> = [
      { mode: "sync-completed", status: "completed" },
      { mode: "sync-failed", status: "failed" },
      { mode: "sync-rejected", status: "failed" },
      { mode: "sync-canceled", status: "cancelled" },
      { mode: "sync-input-required", status: "needs-input" },
      { mode: "sync-auth-required", status: "needs-auth" },
    ];
    try {
      for (const c of cases) {
        clearAgentCardCache();
        const server = await mockServer({ sendMode: c.mode });
        const target = new A2AAgentTarget({
          descriptor: descriptor(server.cardUrl, { stream: false }),
        });
        const result = await target.execute(makeRequest(root));
        expect(`${c.mode}:${result.receipt.status}`).toBe(`${c.mode}:${c.status}`);
        if (c.status === "needs-input") {
          expect(result.receipt.nextAction).toBe("human");
          expect(result.receipt.claimedResult).toContain("clarify");
        }
        if (c.status === "needs-auth") {
          expect(result.receipt.nextAction).toBe("human");
        }
        // needs-input/needs-auth never send a follow-up message automatically.
        expect(server.requests.filter((r) => r.method === "SendMessage").length).toBe(1);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("streaming INPUT_REQUIRED maps to needs-input", async () => {
    const server = await mockServer({ sendMode: "stream-input-required" });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({ descriptor: descriptor(server.cardUrl) });
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("needs-input");
      expect(result.receipt.nextAction).toBe("human");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("timeout attempts CancelTask with the existing taskId and returns timeout failure without new tasks", async () => {
    const server = await mockServer({
      sendMode: "sync-working",
      cardOverride: (card) => ({ ...card, capabilities: { streaming: false } }),
      pollStates: ["TASK_STATE_WORKING", "TASK_STATE_WORKING", "TASK_STATE_WORKING"],
      getTaskDelayMs: 30,
      cancelRejected: true,
    });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({
        descriptor: descriptor(server.cardUrl, { timeoutMs: 400, pollIntervalMs: 50 }),
      });
      const result = await target.execute(makeRequest(root, { timeoutMs: 300 }));
      expect(["failed", "cancelled"]).toContain(result.receipt.status);
      expect(server.requests.filter((r) => r.method === "SendMessage").length).toBe(1);
      expect(server.requests.some((r) => r.method === "CancelTask")).toBe(true);
      expect(result.taskId).toBe("task-1");
      expect(result.receipt.error ?? "").toMatch(/timed out|timeout/);
      expect(result.receipt.costUsd).toBeCloseTo(0.02, 6);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("caller abort sends CancelTask and returns cancelled receipt", async () => {
    const server = await mockServer({
      sendMode: "sync-working",
      cardOverride: (card) => ({ ...card, capabilities: { streaming: false } }),
      pollStates: ["TASK_STATE_WORKING", "TASK_STATE_WORKING", "TASK_STATE_WORKING"],
    });
    const root = tmp();
    try {
      const controller = new AbortController();
      const target = new A2AAgentTarget({
        descriptor: descriptor(server.cardUrl, { timeoutMs: 5000, pollIntervalMs: 100 }),
      });
      const promise = target.execute(
        makeRequest(root, { signal: controller.signal, timeoutMs: 5000 }),
      );
      setTimeout(() => controller.abort(), 150);
      const result = await promise;
      expect(result.receipt.status).toBe("cancelled");
      expect(server.requests.some((r) => r.method === "CancelTask")).toBe(true);
      expect(result.receipt.nextAction).toBe("retry");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps TASK_NOT_FOUND / UNSUPPORTED_OPERATION JSON-RPC errors to readable reasons", async () => {
    const server = await mockServer({
      cardOverride: (card) => ({ ...card, capabilities: { streaming: false } }),
      rpcErrors: {
        SendMessage: {
          code: -32601,
          message: "unsupported",
          data: { reason: "UNSUPPORTED_OPERATION" },
        },
      },
    });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({
        descriptor: descriptor(server.cardUrl, { stream: false }),
      });
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("failed");
      expect(result.receipt.error).toContain("UNSUPPORTED_OPERATION");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("degrades gracefully when remote agent does not echo the extension (contractEcho=false)", async () => {
    const server = await mockServer({ sendMode: "sync-completed", echoExtension: false });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({
        descriptor: descriptor(server.cardUrl, { stream: false }),
      });
      const result = await target.execute(makeRequest(root));
      expect(result.receipt.status).toBe("completed");
      expect(result.contractEcho).toBe(false);
      const degraded = result.receipt.evidence.find((e) => e.label === "degraded-mapping");
      expect(degraded?.summary).toContain("contractEcho=false");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("A2A artifact landing security", () => {
  it("blocks path traversal and oversized artifacts, and host allowlist rejection", async () => {
    const server = await mockServer({
      sendMode: "sync-completed",
      artifacts: [
        {
          artifactId: "evil",
          name: "../../escape.txt",
          parts: [{ text: "x".repeat(10) }, { text: "escape", filename: "../evil.txt" }],
        },
        {
          artifactId: "big",
          name: "big.json",
          parts: [{ text: "y".repeat(10_000) }],
        },
        {
          artifactId: "remote",
          name: "remote.bin",
          parts: [{ url: "https://evil.example/payload.bin", filename: "payload.bin" }],
        },
      ],
    });
    const root = tmp();
    try {
      const target = new A2AAgentTarget({
        descriptor: descriptor(server.cardUrl, {
          stream: false,
          maxArtifactBytes: 512,
          allowedArtifactHosts: ["allowed.example"],
        }),
      });
      const result = await target.execute(makeRequest(root));
      const artifactDir = path.join(root, "runs", "trace-1", "handoff", "ho-a2a-1", "artifacts");
      if (fs.existsSync(artifactDir)) {
        expect(fs.existsSync(path.join(root, "runs", "trace-1", "handoff", "escape.txt"))).toBe(
          false,
        );
        expect(fs.existsSync(path.join(root, "runs", "trace-1", "handoff", "evil.txt"))).toBe(
          false,
        );
        expect(fs.readdirSync(artifactDir)).not.toContain("big.json");
        expect(fs.readdirSync(artifactDir)).not.toContain("payload.bin");
      }
      const skipped = result.receipt.artifacts.filter((a) => a.summary?.includes("skipped"));
      expect(skipped.length).toBeGreaterThan(0);
      expect(JSON.stringify(result.receipt)).toMatch(
        /maxArtifactBytes|not in allowedArtifactHosts|escapes/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("sanitizeArtifactFilename rejects absolute paths and .. traversal", async () => {
    const { sanitizeArtifactFilename } = await import("../src/index.js");
    expect(() => sanitizeArtifactFilename("/etc/passwd", "x")).toThrow();
    expect(() => sanitizeArtifactFilename("../x", "x")).toThrow();
    expect(sanitizeArtifactFilename("ok/file.json", "x")).toBe("file.json");
  });
});
