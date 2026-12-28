import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDeterministicReport,
  type CompiledHarnessView,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type RuntimeDeps,
  runTask,
  SessionSearchService,
  type TaskSpec,
  ToolRegistry,
  toolRequiresApproval,
} from "../src/index.js";

let base: string;
let home: string;
let sessionsRoot: string;
let wsA: string;
let wsB: string;
let otherProjectWs: string;

function writeSession(input: {
  id: string;
  workspaceDir: string;
  project?: string;
  messages: Array<{ role?: string; content?: string; name?: string; toolCalls?: unknown[] }>;
  taskId?: string;
  title?: string;
  outcome?: string;
}): void {
  const dir = path.join(sessionsRoot, input.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(input.workspaceDir, { recursive: true });
  const metadata = {
    id: input.id,
    traceId: input.id,
    taskId: input.taskId ?? "old-task",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    status: "finished",
    outcome: input.outcome ?? "success",
    modelId: "strong-a",
    harnessId: "execute-opencode@2",
    turns: 2,
    costUsd: 0.02,
    traceFile: path.join(dir, "trace.jsonl"),
    sessionFile: path.join(dir, "session.json"),
    workspaceDir: input.workspaceDir,
    summaryFile: path.join(dir, "summary.md"),
    ...(input.title ? { title: input.title } : {}),
    ...(input.project ? { project: input.project } : {}),
  };
  fs.writeFileSync(path.join(dir, "metadata.json"), JSON.stringify(metadata));
  fs.writeFileSync(
    path.join(dir, "session.json"),
    JSON.stringify({
      traceId: input.id,
      workspaceDir: input.workspaceDir,
      messages: input.messages,
    }),
  );
  fs.writeFileSync(path.join(dir, "messages.json"), JSON.stringify({ messages: input.messages }));
  fs.writeFileSync(
    path.join(dir, "trace.jsonl"),
    `${JSON.stringify({ seq: 1, type: "tool.called", name: "grep", ok: true, args: "quorum" })}\n`,
  );
  if (input.project) {
    fs.writeFileSync(
      path.join(dir, "report.json"),
      JSON.stringify({ attribution: ["quorum lease expired"], recommendations: ["add test"] }),
    );
  }
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "lw-session-tools-"));
  home = path.join(base, "home");
  sessionsRoot = path.join(home, "sessions");
  fs.mkdirSync(sessionsRoot, { recursive: true });
  wsA = path.join(base, "repo-a", "workspace");
  wsB = path.join(base, "repo-b", "workspace");
  otherProjectWs = path.join(base, "other-project");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(otherProjectWs, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("session_search / session_read tool registry", () => {
  it("marks both tools read-only (no approval required)", () => {
    expect(toolRequiresApproval("session_search")).toBe(false);
    expect(toolRequiresApproval("session_read")).toBe(false);
    const registry = new ToolRegistry();
    const names = registry.getDefinitions().map((d) => d.name);
    expect(names).toContain("session_search");
    expect(names).toContain("session_read");
  });

  it("returns clear errors when the session search service is unavailable", async () => {
    const registry = new ToolRegistry();
    const ctx = { workspaceDir: wsA, allowedTools: ["session_search", "session_read"] };
    const search = await registry.execute("session_search", { query: "anything" }, ctx);
    expect(search.ok).toBe(false);
    expect(search.output).toMatch(/session search is unavailable/i);

    const read = await registry.execute("session_read", { session_id: "s1" }, ctx);
    expect(read.ok).toBe(false);
    expect(read.output).toMatch(/session search is unavailable/i);
  });

  it("finds old sessions, reads them, rejects cross-session reads and truncates output", async () => {
    writeSession({
      id: "old-a",
      workspaceDir: wsA,
      messages: [
        { role: "user", content: "Fix QUICRAFT reconnect in repo a" },
        { role: "assistant", content: `Worked on QUICRAFT ${"x".repeat(3000)}` },
      ],
    });
    writeSession({
      id: "old-b",
      workspaceDir: wsB,
      messages: [{ role: "user", content: "QUICRAFT in another workspace" }],
    });
    const service = new SessionSearchService({ homeDir: home, config: { queryWaitMs: 0 } });
    service.runSync();
    const registry = new ToolRegistry();
    const smallRegistry = new ToolRegistry({ maxOutputChars: 900 });
    const scope = {
      mode: "workspace" as const,
      workspacePaths: [path.resolve(wsA)],
      projectKey: `path:${path.resolve(wsA)}`,
    };
    const ctx = {
      workspaceDir: wsA,
      allowedTools: ["session_search", "session_read"],
      sessionSearch: service,
      sessionScope: scope,
      currentSessionId: "current-session",
    };

    const search = await registry.execute("session_search", { query: "QUICRAFT" }, ctx);
    expect(search.ok).toBe(true);
    const payload = JSON.parse(search.output) as {
      results: Array<{ sessionId: string; snippet: string }>;
      totalMatches: number;
    };
    expect(payload.results.map((r) => r.sessionId)).toEqual(["old-a"]);
    expect(search.meta?.matches).toBe(1);

    // Model-supplied scope override is rejected with a clear error.
    const override = await registry.execute(
      "session_search",
      { query: "QUICRAFT", scope: "all" },
      ctx,
    );
    expect(override.ok).toBe(false);
    expect(override.output).toContain("ERROR: session_search failed");

    const read = await registry.execute("session_read", { session_id: "old-a" }, ctx);
    expect(read.ok).toBe(true);
    expect(read.output).toContain("# Session old-a");
    expect(read.output).toContain("QUICRAFT");

    const truncatedRead = await smallRegistry.execute("session_read", { session_id: "old-a" }, ctx);
    expect(truncatedRead.ok).toBe(true);
    expect(truncatedRead.output).toContain("# Session old-a");
    expect(truncatedRead.output).toContain("session_read output truncated");
    expect(truncatedRead.output.length).toBeLessThanOrEqual(1000);
    expect(truncatedRead.meta?.truncated).toBe(true);

    const cross = await registry.execute("session_read", { session_id: "old-b" }, ctx);
    expect(cross.ok).toBe(false);
    expect(cross.output).toMatch(/not found or not readable/i);

    const current = await registry.execute("session_read", { session_id: "current-session" }, ctx);
    expect(current.ok).toBe(false);

    service.close();
  });
});

describe("session_search -> session_read runtime integration", () => {
  function makeHarness(): CompiledHarnessView {
    const spec = {
      id: "execute-session-tools",
      version: 1,
      level: "loose" as const,
      systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
      tools: { allow: ["session_search", "session_read"] },
      maxTurns: 6,
      createdBy: "hand" as const,
    };
    return {
      spec,
      render: (vars) =>
        spec.systemTemplate.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => vars[key] ?? ""),
    };
  }

  function toolCall(name: string, args: Record<string, unknown>, id: string): ModelResponse {
    return {
      text: "",
      toolCalls: [{ id, name, arguments: args }],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0 },
      latencyMs: 1,
      finishReason: "tool-calls",
    };
  }

  function finalText(): ModelResponse {
    return {
      text: "Done.",
      toolCalls: [],
      usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16, costUsd: 0 },
      latencyMs: 1,
      finishReason: "stop",
    };
  }

  async function runScript(
    script: Array<() => ModelResponse>,
    options: { workspaceDir: string; project?: string },
  ) {
    let index = 0;
    const adapter: ModelAdapter = {
      id: "fake-session-tools",
      capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
      async call(_req: ModelRequest): Promise<ModelResponse> {
        const step = script[index];
        index += 1;
        if (!step) throw new Error("script exhausted");
        return step();
      },
    };
    const task: TaskSpec = {
      id: "session-tools-task",
      kind: "code-fix",
      input: "Use session tools if useful",
      sideEffect: "reversible",
      verifiers: [{ type: "command", cmd: "true" }],
      ...(options.project ? { project: options.project } : {}),
    };
    const taskDir = path.join(base, "task");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.yaml"),
      `id: session-tools-task\nkind: code-fix\ninput: Use session tools if useful\nsideEffect: reversible\n${options.project ? `project: ${options.project}\n` : ""}`,
    );
    const harness = makeHarness();
    const deps: RuntimeDeps = {
      estimate: () => ({
        difficulty: 1,
        risk: "low",
        verifiability: "objective",
        expectedTurns: 2,
        neededCapabilities: ["tools"],
        expectedCostUsd: 0,
        expectedLatencyMs: 10,
        confidence: 0.5,
        reasons: ["test"],
      }),
      route: () => ({
        modelId: "fake-session-tools",
        harnessId: "execute-session-tools@1",
        delegate: false,
        utility: 1,
        reasons: ["test"],
      }),
      loadHarness: () => harness,
      report: (ctx) =>
        buildDeterministicReport({
          traceId: ctx.traceId,
          task: ctx.task,
          modelId: ctx.modelId,
          harnessId: ctx.harnessId,
          outcome: ctx.outcome,
          estimate: ctx.estimate,
          actual: ctx.actual,
          maxTurns: ctx.maxTurns,
          events: ctx.events,
        }),
      getAdapter: () => adapter,
    };
    const rootDir = path.join(base, "root");
    fs.mkdirSync(rootDir, { recursive: true });
    // Give the background index enough query wait time to finish for these small fixtures.
    const service = new SessionSearchService({ homeDir: home, config: { queryWaitMs: 2000 } });
    try {
      return {
        service,
        result: await runTask(
          {
            rootDir,
            task,
            taskDir,
            workspaceMode: "inPlace",
            workspaceDir: options.workspaceDir,
            reporterMode: "deterministic",
            sessionSearch: service,
            ...(options.project ? { project: options.project } : {}),
          },
          deps,
        ),
      };
    } finally {
      service.close();
    }
  }

  it("hits a same-project copy in another workspace and records tool.called", async () => {
    // Old session recorded in project SharedProject with a different workspace path.
    writeSession({
      id: "shared-old",
      workspaceDir: path.join(base, "old-copy"),
      project: "SharedProject",
      messages: [
        { role: "user", content: "PROJTOKEN earlier fix in shared project" },
        { role: "assistant", content: "Applied PROJTOKEN fix" },
      ],
    });
    // Another session in a different project that must stay invisible.
    writeSession({
      id: "foreign-old",
      workspaceDir: otherProjectWs,
      project: "OtherProject",
      messages: [{ role: "user", content: "PROJTOKEN foreign project secret" }],
    });
    const script: Array<() => ModelResponse> = [
      () => toolCall("session_search", { query: "PROJTOKEN" }, "call-1"),
      () => toolCall("session_read", { session_id: "shared-old" }, "call-2"),
      () => toolCall("session_read", { session_id: "foreign-old" }, "call-3"),
      () => finalText(),
    ];
    const { result } = await runScript(script, {
      workspaceDir: wsA,
      project: "SharedProject",
    });
    expect(result.outcome).toBe("success");
    const called = result.events.filter((e) => e.type === "tool.called");
    expect(called.map((e) => (e.type === "tool.called" ? e.name : ""))).toEqual([
      "session_search",
      "session_read",
      "session_read",
    ]);
    const searchEvent = called[0];
    const readEvent = called[1];
    const deniedEvent = called[2];
    expect(searchEvent?.type === "tool.called" && searchEvent.ok).toBe(true);
    expect(searchEvent?.type === "tool.called" && searchEvent.output).toContain("shared-old");
    expect(searchEvent?.type === "tool.called" && searchEvent.output).not.toContain("foreign-old");
    expect(readEvent?.type === "tool.called" && readEvent.ok).toBe(true);
    expect(readEvent?.type === "tool.called" && readEvent.output).toContain("# Session shared-old");
    expect(deniedEvent?.type === "tool.called" && deniedEvent.ok).toBe(false);
  });

  it("allows a same-workspace old session even without an explicit project label", async () => {
    writeSession({
      id: "ws-old",
      workspaceDir: wsB,
      messages: [{ role: "user", content: "WSTOKEN same workspace history" }],
    });
    writeSession({
      id: "ws-other",
      workspaceDir: otherProjectWs,
      messages: [{ role: "user", content: "WSTOKEN other workspace history" }],
    });
    const script: Array<() => ModelResponse> = [
      () => toolCall("session_search", { query: "WSTOKEN" }, "call-1"),
      () => toolCall("session_read", { session_id: "ws-other" }, "call-2"),
      () => finalText(),
    ];
    const { result } = await runScript(script, { workspaceDir: wsB });
    const called = result.events.filter((e) => e.type === "tool.called");
    const searchEvent = called[0];
    const deniedEvent = called[1];
    expect(searchEvent?.type === "tool.called" && searchEvent.output).toContain("ws-old");
    expect(searchEvent?.type === "tool.called" && searchEvent.output).not.toContain("ws-other");
    expect(deniedEvent?.type === "tool.called" && deniedEvent.ok).toBe(false);
  });
});
