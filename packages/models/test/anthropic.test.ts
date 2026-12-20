import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ModelConfig } from "../src/index.js";
import {
  AiSdkAdapter,
  createModelAdapter,
  ModelsConfigSchema,
  partitionAvailableModels,
} from "../src/index.js";

function anthropicConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: "claude-test",
    provider: "anthropic",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    model: "claude-sonnet-4-5",
    contextWindow: 200000,
    costPerMTok: { in: 3, out: 15 },
    capabilities: { tools: true, structuredOutput: true },
    tier: "strong",
    ...overrides,
  };
}

describe("Anthropic provider configuration", () => {
  it("validates provider: anthropic with only apiKeyEnv and reports missing key clearly", () => {
    const config = ModelsConfigSchema.parse({
      providers: { anthropic: { apiKeyEnv: "ANTHROPIC_API_KEY" } },
      models: [
        {
          id: "claude-a",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          costPerMTok: { in: 3, out: 15 },
        },
      ],
    });
    const model = config.models[0]!;
    expect(model.provider).toBe("anthropic");
    expect(model.apiKeyEnv).toBe("ANTHROPIC_API_KEY");
    expect(model.baseUrlEnv).toBeUndefined();

    // Only the API key is needed; no base URL env required for anthropic.
    expect(
      partitionAvailableModels(config.models, {}).unavailable[0]?.availability.missingEnv,
    ).toEqual(["ANTHROPIC_API_KEY"]);
    expect(
      partitionAvailableModels(config.models, { ANTHROPIC_API_KEY: "sk-ant-dummy" }).available,
    ).toHaveLength(1);

    expect(() => new AiSdkAdapter(model, {})).toThrow(/Missing API key env var ANTHROPIC_API_KEY/);
  });

  it("reports clear errors for unknown providers and fake in AiSdkAdapter", () => {
    expect(() =>
      ModelsConfigSchema.parse({
        providers: {},
        models: [
          {
            id: "bad",
            provider: "not-a-provider",
            model: "x",
            costPerMTok: { in: 1, out: 2 },
          },
        ],
      }),
    ).toThrow(/unknown provider.*not-a-provider/i);

    expect(
      () => new AiSdkAdapter(anthropicConfig({ provider: "fake" }), { ANTHROPIC_API_KEY: "k" }),
    ).toThrow(/fake provider/i);
  });

  it("createModelAdapter builds an Anthropic adapter and maps text/tools/usage via injected generateText", async () => {
    let seenModel: { provider?: string; modelId?: string } | undefined;
    let seenArgs: Record<string, unknown> | undefined;
    const adapter = createModelAdapter(anthropicConfig(), {
      env: { ANTHROPIC_API_KEY: "sk-ant-dummy" },
      generateText: (async (args: Record<string, unknown>) => {
        seenArgs = args;
        seenModel = args.model as { provider?: string; modelId?: string };
        return {
          text: "hello from claude",
          toolCalls: [
            {
              toolCallId: "toolu_1",
              toolName: "read_file",
              input: { path: "a.txt" },
            },
          ],
          usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
          finishReason: "tool-calls",
        };
      }) as unknown as NonNullable<Parameters<typeof createModelAdapter>[1]>["generateText"],
    });
    expect(adapter).toBeInstanceOf(AiSdkAdapter);
    const response = await adapter.call({
      system: "Be brief.",
      messages: [{ role: "user", content: "say hi" }],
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
    expect(seenModel?.provider).toContain("anthropic");
    expect(seenModel?.modelId).toBe("claude-sonnet-4-5");
    expect(seenArgs?.instructions).toBe("Be brief.");
    expect(response.text).toBe("hello from claude");
    expect(response.toolCalls).toEqual([
      { id: "toolu_1", name: "read_file", arguments: { path: "a.txt" } },
    ]);
    expect(response.usage.inputTokens).toBe(12);
    expect(response.usage.outputTokens).toBe(5);
    expect(response.usage.totalTokens).toBe(17);
    expect(response.usage.costUsd).toBeCloseTo((12 * 3 + 5 * 15) / 1_000_000, 10);
  });

  it("maps structured output via injected generateObject", async () => {
    const adapter = new AiSdkAdapter(
      anthropicConfig(),
      { ANTHROPIC_API_KEY: "sk-ant-dummy" },
      {
        generateObject: (async () => ({
          object: { answer: 42, label: "ok" },
          usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
          finishReason: "stop",
        })) as unknown as NonNullable<
          ConstructorParameters<typeof AiSdkAdapter>[2]
        >["generateObject"],
      },
    );
    const schema = z.object({ answer: z.number(), label: z.string() });
    const result = await adapter.generateObject!(
      { system: "Return JSON.", messages: [{ role: "user", content: "JSON_OBJECT" }] },
      schema,
    );
    expect(result.object).toEqual({ answer: 42, label: "ok" });
    expect(result.response.text).toBe(JSON.stringify({ answer: 42, label: "ok" }));
    expect(result.response.usage.inputTokens).toBe(20);
    expect(result.response.usage.outputTokens).toBe(8);
  });
});

interface AnthropicCaptured {
  headers: http.IncomingHttpHeaders;
  url?: string;
  body: {
    model?: string;
    system?: string | Array<{ type?: string; text?: string }>;
    messages?: Array<{ role: string; content: unknown }>;
    tools?: Array<{ name?: string }>;
  };
}

describe("Anthropic adapter against a local mock Messages API server", () => {
  let server: http.Server;
  let baseUrl: string;
  const captured: AnthropicCaptured[] = [];

  function replyMessage(
    res: http.ServerResponse,
    content: unknown[],
    stopReason: string,
    usage = { input_tokens: 12, output_tokens: 5 },
  ): void {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage,
      }),
    );
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let body: AnthropicCaptured["body"] = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AnthropicCaptured["body"];
        } catch {
          // ignore
        }
        captured.push({ headers: req.headers, url: req.url, body });
        const last = body.messages?.[body.messages.length - 1];
        const text =
          typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
        if (text.includes("CALL_TOOL")) {
          replyMessage(
            res,
            [{ type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" } }],
            "tool_use",
            { input_tokens: 20, output_tokens: 8 },
          );
          return;
        }
        replyMessage(res, [{ type: "text", text: "hello from mock anthropic" }], "end_turn");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("sends x-api-key and Anthropic request shape, maps text and tool calls", async () => {
    const adapter = new AiSdkAdapter(anthropicConfig({ baseUrlEnv: "ANTHROPIC_MOCK_BASE_URL" }), {
      ANTHROPIC_API_KEY: "sk-ant-local",
      ANTHROPIC_MOCK_BASE_URL: baseUrl,
    });
    const response = await adapter.call({
      system: "Be brief.",
      messages: [{ role: "user", content: "say hi" }],
      temperature: 0,
    });
    expect(response.text).toBe("hello from mock anthropic");
    expect(response.usage.inputTokens).toBe(12);
    expect(response.usage.outputTokens).toBe(5);
    expect(response.finishReason).toBe("stop");

    const request = captured[captured.length - 1]!;
    expect(request.url).toBe("/messages");
    expect(request.headers["x-api-key"]).toBe("sk-ant-local");
    expect(request.headers["anthropic-version"]).toBeTruthy();
    expect(request.body.model).toBe("claude-sonnet-4-5");
    expect(
      typeof request.body.system === "string"
        ? request.body.system
        : request.body.system?.map((part) => part.text).join(""),
    ).toBe("Be brief.");
    expect(request.body.messages).toHaveLength(1);

    const toolResponse = await adapter.call({
      messages: [{ role: "user", content: "CALL_TOOL please" }],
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
    expect(toolResponse.toolCalls).toEqual([
      { id: "toolu_1", name: "read_file", arguments: { path: "a.txt" } },
    ]);
    const toolRequest = captured[captured.length - 1]!;
    expect(toolRequest.body.tools?.[0]?.name).toBe("read_file");
  });
});
