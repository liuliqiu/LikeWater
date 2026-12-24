import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDeterministicReport,
  type CompiledHarnessView,
  type ModelAdapter,
  type ModelCallHooks,
  type ModelRequest,
  type ModelResponse,
  type RuntimeDeps,
  runTask,
  summarizeTrace,
  type TaskSpec,
  type TraceEvent,
} from "../src/index.js";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-model-trace-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const harnessSpec = {
  id: "execute-model-trace",
  version: 1,
  level: "loose" as const,
  systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
  tools: { allow: ["list_dir"] },
  maxTurns: 4,
  createdBy: "hand" as const,
};
const harness: CompiledHarnessView = {
  spec: harnessSpec,
  render: (vars) =>
    harnessSpec.systemTemplate.replace(
      /\{\{\s*(\w+)\s*\}\}/g,
      (_m, key: string) => vars[key] ?? "",
    ),
};

function makeTask(): { task: TaskSpec; taskDir: string } {
  const taskDir = path.join(root, "task");
  fs.mkdirSync(path.join(taskDir, "workspace"), { recursive: true });
  const task: TaskSpec = {
    id: "model-trace-test",
    kind: "code-fix",
    input: "Finish.",
    sideEffect: "reversible",
    verifiers: [{ type: "command", cmd: "true" }],
  };
  fs.writeFileSync(
    path.join(taskDir, "task.yaml"),
    `id: model-trace-test\nkind: code-fix\ninput: Finish.\nsideEffect: reversible\n`,
    "utf8",
  );
  return { task, taskDir };
}

function depsFor(adapter: ModelAdapter): RuntimeDeps {
  return {
    estimate: () => ({
      difficulty: 1,
      risk: "low",
      verifiability: "objective",
      expectedTurns: 1,
      neededCapabilities: ["tools"],
      expectedCostUsd: 0,
      expectedLatencyMs: 10,
      confidence: 0.5,
      reasons: ["test"],
      source: "fallback",
    }),
    route: () => ({
      modelId: adapter.id,
      harnessId: "execute-model-trace@1",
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
}

describe("runtime model attempt/timeout trace", () => {
  it("records model.attempt and enriched model.retry fields, and model.called timeout metadata", async () => {
    const { task, taskDir } = makeTask();
    const adapter: ModelAdapter = {
      id: "fake-trace",
      capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
      async call(_req: ModelRequest, _signal?: AbortSignal, hooks?: ModelCallHooks) {
        hooks?.onAttempt?.({
          attempt: 1,
          timeoutMs: 137_000,
          elapsedMs: 137_000,
          contextTokens: 85_000,
          timeoutAdaptive: true,
          outcome: "error",
          code: "timeout",
          retryable: true,
          timeoutStage: "total",
          error: 'Model provider "fake-trace" timed out after 137000ms',
          retryPlanned: true,
          nextTimeoutMs: 205_500,
        });
        hooks?.onRetry?.({
          attempt: 1,
          delayMs: 250,
          reason: 'Model provider "fake-trace" timed out after 137000ms',
          code: "timeout",
          timeoutMs: 137_000,
          nextTimeoutMs: 205_500,
          elapsedMs: 137_000,
          contextTokens: 85_000,
        });
        hooks?.onAttempt?.({
          attempt: 2,
          timeoutMs: 205_500,
          elapsedMs: 93_800,
          contextTokens: 85_000,
          timeoutAdaptive: true,
          outcome: "success",
        });
        const response: ModelResponse = {
          text: "Done.",
          toolCalls: [],
          usage: { inputTokens: 85_000, outputTokens: 10, totalTokens: 85_010, costUsd: 0.01 },
          latencyMs: 230_800,
          finishReason: "stop",
          attempts: 2,
          timeoutMs: 205_500,
          timeoutAdaptive: true,
          contextTokens: 85_000,
        };
        return response;
      },
    };

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      depsFor(adapter),
    );
    expect(result.outcome).toBe("success");

    const attemptEvents = result.events.filter(
      (e): e is Extract<TraceEvent, { type: "model.attempt" }> => e.type === "model.attempt",
    );
    expect(attemptEvents).toHaveLength(2);
    expect(attemptEvents[0]).toMatchObject({
      attempt: 1,
      outcome: "error",
      code: "timeout",
      timeoutMs: 137_000,
      timeoutAdaptive: true,
      contextTokens: 85_000,
      retryPlanned: true,
      nextTimeoutMs: 205_500,
      timeoutStage: "total",
    });
    expect(attemptEvents[0]?.elapsedMs).toBe(137_000);
    expect(attemptEvents[1]).toMatchObject({
      attempt: 2,
      outcome: "success",
      timeoutMs: 205_500,
      contextTokens: 85_000,
    });

    const retryEvents = result.events.filter(
      (e): e is Extract<TraceEvent, { type: "model.retry" }> => e.type === "model.retry",
    );
    expect(retryEvents).toHaveLength(1);
    expect(retryEvents[0]).toMatchObject({
      attempt: 1,
      code: "timeout",
      timeoutMs: 137_000,
      nextTimeoutMs: 205_500,
      elapsedMs: 137_000,
      contextTokens: 85_000,
      delayMs: 250,
    });

    const called = result.events.find(
      (e): e is Extract<TraceEvent, { type: "model.called" }> => e.type === "model.called",
    );
    expect(called).toMatchObject({
      attempts: 2,
      retries: 1,
      timeoutMs: 205_500,
      timeoutAdaptive: true,
      contextTokens: 85_000,
    });

    const summary = summarizeTrace(result.events);
    expect(summary).toContain("model.attempt");
    expect(summary).toContain("timeout=137000ms");
    expect(summary).toContain("nextTimeout=205500ms");
    expect(summary).toContain("ctx=85000");
    expect(summary).toContain("adaptive");
  });

  it("bounds timeout retries in one call when adapter enforces a call budget", async () => {
    const { task, taskDir } = makeTask();
    let calls = 0;
    const seenAttempts: number[] = [];
    const adapter: ModelAdapter = {
      id: "fake-timeout-budget",
      capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
      async call(_req: ModelRequest, _signal?: AbortSignal, hooks?: ModelCallHooks) {
        calls += 1;
        seenAttempts.push(calls);
        hooks?.onAttempt?.({
          attempt: 1,
          timeoutMs: 60_000,
          elapsedMs: 60_000,
          contextTokens: 85_000,
          timeoutAdaptive: true,
          outcome: "error",
          code: "timeout",
          retryable: true,
          timeoutStage: "total",
          error: 'Model provider "fake-timeout-budget" timed out after 60000ms',
          stopReason: "call-budget",
        });
        throw Object.assign(
          new Error('Model provider "fake-timeout-budget" timed out after 60000ms'),
          { code: "timeout", retryable: true, attempts: 1 },
        );
      },
    };

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      depsFor(adapter),
    );

    expect(result.outcome).toBe("failed");
    // Only one outer call; no unbounded retry loop at the runtime level.
    expect(calls).toBe(1);
    expect(seenAttempts).toEqual([1]);
    const attemptEvents = result.events.filter((e) => e.type === "model.attempt");
    expect(attemptEvents).toHaveLength(1);
    const attempt = attemptEvents[0];
    if (attempt && attempt.type === "model.attempt") {
      expect(attempt.stopReason).toBe("call-budget");
      expect(attempt.retryPlanned).toBeUndefined();
    }
    expect(result.events.some((e) => e.type === "model.retry")).toBe(false);
  });
});
