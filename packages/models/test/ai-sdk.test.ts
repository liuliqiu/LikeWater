import http from "node:http";
import type { AddressInfo } from "node:net";
import { TaskEstimateSchema } from "@likewater/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ModelConfig } from "../src/index.js";
import { AiSdkAdapter, extractAiUsage } from "../src/index.js";

interface CapturedBody {
  model?: string;
  messages?: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
  response_format?: unknown;
  tool_choice?: unknown;
  stream?: boolean;
}

let server: http.Server;
let baseUrl: string;
const captured: CapturedBody[] = [];
const REQUEST_LOG: string[] = [];

function replyText(res: http.ServerResponse, content: string, finishReason = "stop"): void {
  const payload = {
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: finishReason,
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
  };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function replyToolCall(res: http.ServerResponse, name: string, args: string): void {
  const payload = {
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: args } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
  };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      REQUEST_LOG.push(`${req.method} ${req.url} ${raw.slice(0, 500)}`);
      let body: CapturedBody = {};
      try {
        body = JSON.parse(raw) as CapturedBody;
      } catch {
        // ignore
      }
      captured.push(body);
      const last = body.messages?.[body.messages.length - 1];
      const contentText =
        typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      if (contentText.includes("CALL_TOOL")) {
        replyToolCall(res, "read_file", JSON.stringify({ path: "a.txt" }));
        return;
      }
      if (contentText.includes("ESTIMATE_OBJECT")) {
        replyText(
          res,
          JSON.stringify({
            difficulty: 3,
            risk: "medium",
            verifiability: "objective",
            expectedTurns: 4,
            neededCapabilities: ["tools"],
            expectedCostUsd: 0.01,
            expectedLatencyMs: 2000,
            confidence: 0.6,
            reasons: ["mock estimate"],
            ranges: {
              costUsd: [0.005, 0.02],
              turns: [2, 6],
              latencyMs: [1000, 3000],
            },
          }),
        );
        return;
      }
      if (contentText.includes("JSON_OBJECT") || body.response_format) {
        replyText(res, JSON.stringify({ answer: 42, label: "ok" }));
        return;
      }
      replyText(res, "hello from mock");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function config(): ModelConfig {
  return {
    id: "mock-strong",
    provider: "openai-compatible",
    baseUrlEnv: "LW_MOCK_BASE_URL",
    apiKeyEnv: "LW_MOCK_API_KEY",
    model: "mock-model",
    contextWindow: 128000,
    costPerMTok: { in: 2, out: 4 },
    capabilities: { tools: true, structuredOutput: true },
    tier: "strong",
  };
}

describe("AI SDK usage extraction", () => {
  it("supports inputTokens/outputTokens, legacy promptTokens/completionTokens and null defaults", () => {
    expect(extractAiUsage({ inputTokens: 12, outputTokens: 5, totalTokens: 17 })).toEqual({
      inputTokens: 12,
      outputTokens: 5,
      totalTokens: 17,
    });
    expect(extractAiUsage({ promptTokens: 20, completionTokens: 8, total_tokens: 28 })).toEqual({
      inputTokens: 20,
      outputTokens: 8,
      totalTokens: 28,
    });
    expect(
      extractAiUsage({
        inputTokens: null,
        outputTokens: null,
        promptTokens: 9,
        completionTokens: 4,
      }),
    ).toEqual({ inputTokens: 9, outputTokens: 4, totalTokens: 13 });
    expect(extractAiUsage(undefined)).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  });
});

describe("AiSdkAdapter against a local mock OpenAI-compatible server", () => {
  it("maps text responses, usage, latency and cost", async () => {
    const adapter = new AiSdkAdapter(config(), {
      LW_MOCK_BASE_URL: baseUrl,
      LW_MOCK_API_KEY: "local-dummy",
    });
    const response = await adapter.call({
      system: "Be brief.",
      messages: [{ role: "user", content: "say hi" }],
      temperature: 0,
    });
    expect(response.text).toBe("hello from mock");
    expect(response.toolCalls).toEqual([]);
    expect(response.usage.inputTokens).toBe(12);
    expect(response.usage.outputTokens).toBe(5);
    expect(response.finishReason).toBe("stop");
    expect(response.usage.costUsd).toBeCloseTo((12 * 2 + 5 * 4) / 1_000_000, 10);
    const body = captured[captured.length - 1];
    expect(body?.model).toBe("mock-model");
  });

  it("maps tool calls returned by the provider", async () => {
    const adapter = new AiSdkAdapter(config(), {
      LW_MOCK_BASE_URL: baseUrl,
      LW_MOCK_API_KEY: "local-dummy",
    });
    const response = await adapter.call({
      messages: [{ role: "user", content: "CALL_TOOL please" }],
      temperature: 0,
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
    });
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]?.name).toBe("read_file");
    expect(response.toolCalls[0]?.id).toBe("call_1");
    expect(response.toolCalls[0]?.arguments).toEqual({ path: "a.txt" });
    expect(response.finishReason).toMatch(/tool/);
  });

  it("maps structured generateObject responses with zod validation", async () => {
    const adapter = new AiSdkAdapter(config(), {
      LW_MOCK_BASE_URL: baseUrl,
      LW_MOCK_API_KEY: "local-dummy",
    });
    const schema = z.object({ answer: z.number(), label: z.string() });
    const result = await adapter.generateObject!(
      {
        system: "Return JSON.",
        messages: [{ role: "user", content: "JSON_OBJECT" }],
        temperature: 0,
      },
      schema,
    );
    expect(result.object).toEqual({ answer: 42, label: "ok" });
    expect(result.response.usage.inputTokens).toBeGreaterThan(0);
  });

  it("sends a provider-compatible TaskEstimate JSON schema (no tuple items arrays)", async () => {
    const adapter = new AiSdkAdapter(config(), {
      LW_MOCK_BASE_URL: baseUrl,
      LW_MOCK_API_KEY: "local-dummy",
    });
    const result = await adapter.generateObject!(
      {
        system: "Return JSON.",
        messages: [{ role: "user", content: "ESTIMATE_OBJECT" }],
        temperature: 0,
      },
      TaskEstimateSchema,
    );
    expect(result.object.difficulty).toBe(3);
    expect(result.object.ranges?.costUsd).toEqual([0.005, 0.02]);
    expect(result.object.ranges?.turns).toEqual([2, 6]);

    const body = captured[captured.length - 1];
    const responseFormat = body?.response_format as
      | { type?: string; json_schema?: { schema?: unknown } }
      | undefined;
    expect(responseFormat?.type).toBe("json_schema");
    const jsonSchema = responseFormat?.json_schema?.schema;
    expect(jsonSchema).toBeTypeOf("object");
    expect(jsonSchema).not.toBeNull();

    // Providers reject tuple JSON schemas where `items` is an array.
    const assertNoTupleItems = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const entry of node) assertNoTupleItems(entry);
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const record = node as Record<string, unknown>;
      if ("items" in record) {
        expect(Array.isArray(record.items)).toBe(false);
      }
      expect(record.prefixItems).toBeUndefined();
      for (const value of Object.values(record)) assertNoTupleItems(value);
    };
    assertNoTupleItems(jsonSchema);

    const root = jsonSchema as {
      type?: string;
      properties?: Record<string, unknown>;
    };
    expect(root.type).toBe("object");
    const ranges = root.properties?.ranges as
      | { type?: string; properties?: Record<string, Record<string, unknown>> }
      | undefined;
    expect(ranges?.type).toBe("object");
    for (const key of ["costUsd", "turns", "latencyMs"]) {
      const range = ranges?.properties?.[key] ?? {};
      expect(range.type).toBe("array");
      expect(range.minItems).toBe(2);
      expect(range.maxItems).toBe(2);
      expect(Array.isArray(range.items)).toBe(false);
      expect((range.items as { type?: string } | undefined)?.type).toBe("number");
    }
  });
});

// Keep reference so unused warnings do not fire when debugging.
void REQUEST_LOG;
