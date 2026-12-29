import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildDeterministicReport,
  type CompiledHarnessView,
  type RuntimeDeps,
  runTask,
  type TaskSpec,
  TRACE_EVENT_TYPES,
  type UiEvent,
} from "@likewater/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  AiSdkAdapter,
  CircuitBreakerRegistry,
  FakeAdapter,
  type ModelConfig,
  ModelHttpError,
} from "../src/index.js";

interface CapturedRequest {
  url?: string;
  body: Record<string, unknown>;
}

const openAiCaptured: CapturedRequest[] = [];
const anthropicCaptured: CapturedRequest[] = [];

function openAiChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function openAiUsageChunk(input: number, output: number): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [],
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
  })}\n\n`;
}

function anthropicEvent(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function anthropicTextStream(parts: string[]): string {
  return [
    anthropicEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_stream",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 0 },
      },
    }),
    anthropicEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    ...parts.map((text) =>
      anthropicEvent("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      }),
    ),
    anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
    anthropicEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 5 },
    }),
    anthropicEvent("message_stop", { type: "message_stop" }),
  ].join("");
}

let server: http.Server;
let baseUrl: string;
const sockets = new Set<import("node:net").Socket>();

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
  });
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = (body.messages as Array<{ content?: unknown }> | undefined) ?? [];
  const last = messages[messages.length - 1];
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      if (req.url?.includes("/messages")) {
        anthropicCaptured.push({ url: req.url, body });
        const text = lastUserText(body);
        if (text.includes("ANTHROPIC_MIDSTREAM_ERROR")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            [
              anthropicTextStream(["partial "]).replace(/event: message_stop[\s\S]*$/, ""),
              anthropicEvent("error", {
                type: "error",
                error: { type: "overloaded_error", message: "Overloaded" },
              }),
            ].join(""),
          );
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(anthropicTextStream(["Hel", "lo ", "anthropic"]));
        res.end();
        return;
      }
      openAiCaptured.push({ url: req.url, body });
      const text = lastUserText(body);
      if (text.includes("STARTUP_503")) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "service overloaded", type: "server_error" } }));
        return;
      }
      if (text.includes("MIDSTREAM_ERROR")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(openAiChunk({ role: "assistant", content: "partial " }));
        res.write(
          `data: ${JSON.stringify({ error: { message: "overloaded", type: "server_error" } })}\n\n`,
        );
        res.end();
        return;
      }
      if (text.includes("TOOL_CALL_STREAM")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(openAiChunk({ role: "assistant", content: "checking " }));
        res.write(
          openAiChunk({
            tool_calls: [
              {
                index: 0,
                id: "call_stream_1",
                type: "function",
                function: { name: "read_file", arguments: "" },
              },
            ],
          }),
        );
        res.write(
          openAiChunk({
            tool_calls: [{ index: 0, function: { arguments: '{"path":"a.txt"}' } }],
          }),
        );
        res.write(openAiChunk({}, "tool_calls"));
        res.write(openAiUsageChunk(20, 8));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (text.includes("HANG_AFTER_FIRST_CHUNK")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(openAiChunk({ role: "assistant", content: "first " }));
        return; // never ends; client aborts/times out
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(openAiChunk({ role: "assistant", content: "Hel" }));
      res.write(openAiChunk({ content: "lo " }));
      res.write(openAiChunk({ content: "world" }));
      res.write(openAiChunk({}, "stop"));
      res.write(openAiUsageChunk(12, 5));
      res.write("data: [DONE]\n\n");
      res.end();
    })();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
});

afterAll(() => {
  process.off("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  // Give any stray rejected promise a tick to surface before assertions.
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(unhandled).toEqual([]);
});

function streamingConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: "mock-stream",
    provider: "openai-compatible",
    baseUrlEnv: "LW_STREAM_BASE_URL",
    apiKeyEnv: "LW_STREAM_API_KEY",
    model: "mock-model",
    contextWindow: 128000,
    costPerMTok: { in: 2, out: 4 },
    capabilities: { tools: true, structuredOutput: true, streaming: true },
    tier: "strong",
    retryMaxAttempts: 1,
    ...overrides,
  };
}

function openAiAdapter(configOverrides: Partial<ModelConfig> = {}, env: NodeJS.ProcessEnv = {}) {
  return new AiSdkAdapter(
    streamingConfig(configOverrides),
    {
      LW_STREAM_BASE_URL: baseUrl,
      LW_STREAM_API_KEY: "local-dummy",
      ...env,
    },
    {
      sleep: async () => {},
      random: () => 0.5,
      circuitBreakerRegistry: new CircuitBreakerRegistry(),
    },
  );
}

function anthropicAdapter(configOverrides: Partial<ModelConfig> = {}) {
  return new AiSdkAdapter(
    streamingConfig({
      id: "claude-stream",
      provider: "anthropic",
      baseUrlEnv: "ANTHROPIC_STREAM_BASE_URL",
      apiKeyEnv: "ANTHROPIC_STREAM_API_KEY",
      model: "claude-sonnet-4-5",
      costPerMTok: { in: 3, out: 15 },
      ...configOverrides,
    }),
    {
      ANTHROPIC_STREAM_BASE_URL: baseUrl.replace(/\/v1$/, ""),
      ANTHROPIC_STREAM_API_KEY: "sk-ant-local",
    },
    {
      sleep: async () => {},
      random: () => 0.5,
      circuitBreakerRegistry: new CircuitBreakerRegistry(),
    },
  );
}

describe("streaming adapter: OpenAI-compatible SSE", () => {
  it("streams text deltas in order, requests stream_options.include_usage, and maps usage/cost", async () => {
    const adapter = openAiAdapter();
    const deltas: string[] = [];
    const response = await adapter.call(
      {
        messages: [{ role: "user", content: "say hi" }],
        temperature: 0,
      },
      undefined,
      { onTextDelta: (delta) => deltas.push(delta) },
    );

    expect(deltas).toEqual(["Hel", "lo ", "world"]);
    expect(deltas.join("")).toBe("Hello world");
    expect(response.text).toBe("Hello world");
    expect(response.toolCalls).toEqual([]);
    expect(response.finishReason).toBe("stop");
    expect(response.usage.inputTokens).toBe(12);
    expect(response.usage.outputTokens).toBe(5);
    expect(response.usage.costUsd).toBeCloseTo((12 * 2 + 5 * 4) / 1_000_000, 10);

    const request = openAiCaptured[openAiCaptured.length - 1]!;
    expect(request.body.stream).toBe(true);
    expect(request.body.stream_options).toEqual({ include_usage: true });
  });

  it("maps streamed tool calls, usage and tool finish reason", async () => {
    const adapter = openAiAdapter();
    const deltas: string[] = [];
    const response = await adapter.call(
      {
        messages: [{ role: "user", content: "TOOL_CALL_STREAM" }],
        tools: [
          {
            name: "read_file",
            description: "Read a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
      },
      undefined,
      { onTextDelta: (delta) => deltas.push(delta) },
    );

    expect(deltas).toEqual(["checking "]);
    expect(response.toolCalls).toEqual([
      { id: "call_stream_1", name: "read_file", arguments: { path: "a.txt" } },
    ]);
    expect(response.finishReason).toMatch(/tool/);
    expect(response.usage.inputTokens).toBe(20);
    expect(response.usage.outputTokens).toBe(8);
    expect(response.usage.costUsd).toBeCloseTo((20 * 2 + 8 * 4) / 1_000_000, 10);
  });

  it("surfaces startup HTTP 503 with status code and retryability, and retries when configured", async () => {
    const failing = openAiAdapter({ retryMaxAttempts: 1 });
    await expect(
      failing.call({ messages: [{ role: "user", content: "STARTUP_503" }] }, undefined, {
        onTextDelta: () => {},
      }),
    ).rejects.toMatchObject({ statusCode: 503, retryable: true, code: "server_error" });

    const retries: Array<{ statusCode?: number }> = [];
    // First attempt 503 (fails), second attempt succeeds once the server returns SSE.
    let requests = 0;
    const flaky = new AiSdkAdapter(
      streamingConfig({ retryMaxAttempts: 2 }),
      { LW_STREAM_BASE_URL: baseUrl, LW_STREAM_API_KEY: "local-dummy" },
      {
        sleep: async () => {},
        random: () => 0.5,
        circuitBreakerRegistry: new CircuitBreakerRegistry(),
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          requests += 1;
          if (requests === 1) {
            return new Response(
              JSON.stringify({ error: { message: "overloaded", type: "server_error" } }),
              { status: 503, headers: { "content-type": "application/json" } },
            );
          }
          return await globalThis.fetch(input, init);
        }) as typeof globalThis.fetch,
      },
    );
    const deltas: string[] = [];
    const response = await flaky.call(
      { messages: [{ role: "user", content: "say hi" }] },
      undefined,
      {
        onTextDelta: (delta) => deltas.push(delta),
        onRetry: (info) => retries.push({ statusCode: info.statusCode }),
      },
    );
    expect(response.attempts).toBe(2);
    expect(retries).toEqual([{ statusCode: 503 }]);
    expect(deltas).toEqual(["Hel", "lo ", "world"]);
  });

  it("propagates mid-stream provider errors instead of swallowing them as a partial answer", async () => {
    const adapter = openAiAdapter();
    const deltas: string[] = [];
    let caught: unknown;
    try {
      await adapter.call({ messages: [{ role: "user", content: "MIDSTREAM_ERROR" }] }, undefined, {
        onTextDelta: (delta) => deltas.push(delta),
      });
    } catch (error) {
      caught = error;
    }
    expect(deltas).toEqual(["partial "]);
    expect(caught).toBeInstanceOf(ModelHttpError);
    const err = caught as ModelHttpError;
    expect(err.statusCode).toBe(503);
    expect(err.retryable).toBe(true);
    expect(err.code).toBe("server_error");
  });

  it("captures onError from an injected streamText and does not leak rejected result promises", async () => {
    let receivedArgs: Record<string, unknown> | undefined;
    const streamError = Object.assign(new Error("upstream mid-stream failure"), {
      statusCode: 502,
      isRetryable: true,
    });
    const rejected = new Error("No output generated. Check the stream for errors.");
    const fakeStreamText = ((args: Record<string, unknown>) => {
      receivedArgs = args;
      const textStream = (async function* () {
        yield "par";
        (args.onError as (event: { error: unknown }) => void)({ error: streamError });
        yield "tial";
      })();
      const reject = () => Promise.reject(rejected);
      return {
        textStream,
        text: reject(),
        toolCalls: reject(),
        usage: reject(),
        finishReason: reject(),
      };
    }) as unknown as NonNullable<ConstructorParameters<typeof AiSdkAdapter>[2]>["streamText"];

    const adapter = new AiSdkAdapter(
      streamingConfig({ retryMaxAttempts: 1 }),
      { LW_STREAM_BASE_URL: baseUrl, LW_STREAM_API_KEY: "local-dummy" },
      {
        streamText: fakeStreamText,
        sleep: async () => {},
        random: () => 0.5,
        circuitBreakerRegistry: new CircuitBreakerRegistry(),
      },
    );
    const deltas: string[] = [];
    let caught: unknown;
    try {
      await adapter.call({ messages: [{ role: "user", content: "hi" }] }, undefined, {
        onTextDelta: (delta) => deltas.push(delta),
      });
    } catch (error) {
      caught = error;
    }
    expect(typeof receivedArgs?.onError).toBe("function");
    expect(deltas).toEqual(["par", "tial"]);
    expect(caught).toBeInstanceOf(ModelHttpError);
    expect((caught as ModelHttpError).statusCode).toBe(502);
    expect((caught as ModelHttpError).retryable).toBe(true);
  });

  it("rejects with an abort error when the caller signal aborts mid-stream", async () => {
    const adapter = openAiAdapter();
    const controller = new AbortController();
    const deltas: string[] = [];
    const promise = adapter.call(
      { messages: [{ role: "user", content: "HANG_AFTER_FIRST_CHUNK" }] },
      controller.signal,
      {
        onTextDelta: (delta) => {
          deltas.push(delta);
          controller.abort();
        },
      },
    );
    await expect(promise).rejects.toThrow();
    expect(deltas).toEqual(["first "]);
  });

  it("rejects with a retryable timeout when the stream stalls past timeoutMs", async () => {
    const adapter = openAiAdapter({ timeoutMs: 80, retryMaxAttempts: 1 });
    const deltas: string[] = [];
    let caught: unknown;
    try {
      await adapter.call(
        { messages: [{ role: "user", content: "HANG_AFTER_FIRST_CHUNK" }] },
        undefined,
        { onTextDelta: (delta) => deltas.push(delta) },
      );
    } catch (error) {
      caught = error;
    }
    expect(deltas).toEqual(["first "]);
    expect(caught).toBeInstanceOf(ModelHttpError);
    expect((caught as ModelHttpError).code).toBe("timeout");
    expect((caught as ModelHttpError).retryable).toBe(true);
  });
});

describe("streaming adapter: Anthropic SSE", () => {
  it("streams text deltas in order and maps usage/cost/finishReason", async () => {
    const adapter = anthropicAdapter();
    const deltas: string[] = [];
    const response = await adapter.call(
      { messages: [{ role: "user", content: "say hi" }] },
      undefined,
      { onTextDelta: (delta) => deltas.push(delta) },
    );
    expect(deltas).toEqual(["Hel", "lo ", "anthropic"]);
    expect(deltas.join("")).toBe("Hello anthropic");
    expect(response.text).toBe("Hello anthropic");
    expect(response.finishReason).toBe("stop");
    expect(response.usage.inputTokens).toBe(12);
    expect(response.usage.outputTokens).toBe(5);
    expect(response.usage.costUsd).toBeCloseTo((12 * 3 + 5 * 15) / 1_000_000, 10);

    const request = anthropicCaptured[anthropicCaptured.length - 1]!;
    expect(request.url).toBe("/messages");
    expect(request.body.stream).toBe(true);
  });

  it("propagates Anthropic mid-stream errors with status and retryability after partial deltas", async () => {
    const adapter = anthropicAdapter();
    const deltas: string[] = [];
    let caught: unknown;
    try {
      await adapter.call(
        { messages: [{ role: "user", content: "ANTHROPIC_MIDSTREAM_ERROR" }] },
        undefined,
        { onTextDelta: (delta) => deltas.push(delta) },
      );
    } catch (error) {
      caught = error;
    }
    expect(deltas).toEqual(["partial "]);
    expect(caught).toBeInstanceOf(ModelHttpError);
    const err = caught as ModelHttpError;
    expect(err.retryable).toBe(true);
    expect(err.statusCode).toBe(529);
  });
});

describe("streaming adapter: non-streaming fallback", () => {
  it("uses generateText once and emits no deltas when streaming is disabled", async () => {
    let generateCalls = 0;
    let streamCalls = 0;
    const adapter = new AiSdkAdapter(
      streamingConfig({ capabilities: { tools: true, structuredOutput: true, streaming: false } }),
      { LW_STREAM_BASE_URL: "http://127.0.0.1:1/v1", LW_STREAM_API_KEY: "dummy" },
      {
        generateText: (async () => {
          generateCalls += 1;
          return {
            text: "final only",
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
            finishReason: "stop",
          };
        }) as unknown as NonNullable<ConstructorParameters<typeof AiSdkAdapter>[2]>["generateText"],
        streamText: (() => {
          streamCalls += 1;
          throw new Error("streamText must not be used when streaming is disabled");
        }) as unknown as NonNullable<ConstructorParameters<typeof AiSdkAdapter>[2]>["streamText"],
        sleep: async () => {},
        random: () => 0.5,
        circuitBreakerRegistry: new CircuitBreakerRegistry(),
      },
    );
    const deltas: string[] = [];
    const response = await adapter.call(
      { messages: [{ role: "user", content: "hi" }] },
      undefined,
      { onTextDelta: (delta) => deltas.push(delta) },
    );
    expect(generateCalls).toBe(1);
    expect(streamCalls).toBe(0);
    expect(deltas).toEqual([]);
    expect(response.text).toBe("final only");
  });

  it("uses generateText once when no onTextDelta hook is provided even for streaming models", async () => {
    let generateCalls = 0;
    let streamCalls = 0;
    const adapter = new AiSdkAdapter(
      streamingConfig(),
      { LW_STREAM_BASE_URL: "http://127.0.0.1:1/v1", LW_STREAM_API_KEY: "dummy" },
      {
        generateText: (async () => {
          generateCalls += 1;
          return {
            text: "final once",
            toolCalls: [],
            usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 },
            finishReason: "stop",
          };
        }) as unknown as NonNullable<ConstructorParameters<typeof AiSdkAdapter>[2]>["generateText"],
        streamText: (() => {
          streamCalls += 1;
          throw new Error("streamText must not be used without onTextDelta");
        }) as unknown as NonNullable<ConstructorParameters<typeof AiSdkAdapter>[2]>["streamText"],
        sleep: async () => {},
        random: () => 0.5,
        circuitBreakerRegistry: new CircuitBreakerRegistry(),
      },
    );
    const response = await adapter.call({ messages: [{ role: "user", content: "hi" }] });
    expect(generateCalls).toBe(1);
    expect(streamCalls).toBe(0);
    expect(response.text).toBe("final once");
  });
});

describe("streaming runtime: trace and --json stay free of per-token events", () => {
  const harnessSpec = {
    id: "execute-stream",
    version: 1,
    level: "loose" as const,
    systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
    tools: { allow: ["read_file"] },
    maxTurns: 2,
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

  it("delivers assistant.delta UI events while trace.jsonl only records existing event types", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-stream-trace-"));
    try {
      const taskDir = path.join(root, "task");
      fs.mkdirSync(taskDir, { recursive: true });
      const task: TaskSpec = {
        id: "stream-trace",
        kind: "code-fix",
        input: "Stream an answer.",
        sideEffect: "reversible",
        verifiers: [],
      };
      fs.writeFileSync(
        path.join(taskDir, "task.yaml"),
        "id: stream-trace\nkind: code-fix\ninput: Stream an answer.\nsideEffect: reversible\n",
        "utf8",
      );
      const adapter = new FakeAdapter({
        id: "fake-stream",
        capabilities: { tools: true, structuredOutput: true, streaming: true },
        script: [
          {
            text: "abcdefghijklmnopqrstuvwxyz0123456789",
            usage: { inputTokens: 9, outputTokens: 4 },
          },
        ],
      });
      const deps: RuntimeDeps = {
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
          harnessId: "execute-stream@1",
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
      const uiEvents: UiEvent[] = [];
      const result = await runTask(
        {
          rootDir: root,
          task,
          taskDir,
          reporterMode: "deterministic",
          onUiEvent: (event) => uiEvents.push(event),
        },
        deps,
      );
      expect(result.outcome).toBe("success");
      const deltas = uiEvents.filter((e) => e.type === "assistant.delta");
      expect(deltas.length).toBeGreaterThan(1);
      expect(deltas.map((e) => (e as { text: string }).text).join("")).toBe(
        "abcdefghijklmnopqrstuvwxyz0123456789",
      );
      expect(uiEvents.some((e) => e.type === "assistant.completed")).toBe(true);

      const allowed = new Set<string>(TRACE_EVENT_TYPES);
      for (const event of result.events) {
        expect(allowed.has(event.type)).toBe(true);
        expect(event.type).not.toMatch(/delta|token\.|stream\.chunk/i);
      }
      const traceRaw = fs.readFileSync(result.tracePath, "utf8");
      const lines = traceRaw.split("\n").filter((line) => line.trim().length > 0);
      expect(lines).toHaveLength(result.events.length);
      // Per-token traces would multiply model events; the trace keeps one model.called.
      expect(result.events.filter((e) => e.type === "model.called")).toHaveLength(1);
      // UI deltas are not persisted into the trace shape.
      for (const delta of deltas) {
        const text = (delta as { text: string }).text;
        if (text.length >= 16) {
          expect(traceRaw).not.toContain(`"text":"${text}"`);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
