import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type {
  ModelAdapter,
  ModelCapabilities,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelToolCall,
  StructuredResult,
} from "@likewater/core";
import {
  type ModelMessage as AiModelMessage,
  generateObject,
  generateText,
  jsonSchema,
  tool,
} from "ai";
import type { ZodType } from "zod";
import type { ModelConfig } from "./config.js";

function toAiMessages(messages: ModelMessage[]): AiModelMessage[] {
  const out: AiModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      out.push({ role: "system", content: message.content });
      continue;
    }
    if (message.role === "user") {
      out.push({ role: "user", content: message.content });
      continue;
    }
    if (message.role === "assistant") {
      if (message.toolCalls && message.toolCalls.length > 0) {
        const parts: Array<
          | { type: "text"; text: string }
          | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
        > = [];
        if (message.content) parts.push({ type: "text", text: message.content });
        for (const call of message.toolCalls) {
          let input: unknown = call.arguments;
          if (typeof input === "string") {
            try {
              input = JSON.parse(input);
            } catch {
              input = {};
            }
          }
          parts.push({
            type: "tool-call",
            toolCallId: call.id,
            toolName: call.name,
            input: input ?? {},
          });
        }
        out.push({ role: "assistant", content: parts });
      } else {
        out.push({ role: "assistant", content: message.content });
      }
      continue;
    }
    if (message.role === "tool") {
      out.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: message.toolCallId ?? "unknown",
            toolName: message.name ?? "unknown",
            output: { type: "text", value: message.content },
          },
        ],
      });
    }
  }
  return out;
}

export interface AiUsageLike {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  /** Older AI SDK / raw OpenAI usage naming. */
  promptTokens?: number | null;
  completionTokens?: number | null;
  total_tokens?: number | null;
  raw?: Record<string, unknown>;
}

function tokenNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Extract token counts from an AI SDK usage object. Supports the current
 * inputTokens/outputTokens fields as well as promptTokens/completionTokens
 * (and raw prompt_tokens/completion_tokens) for cross-version compatibility.
 */
export function extractAiUsage(usage: AiUsageLike | undefined | null): {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
} {
  const raw = usage?.raw;
  const inputTokens =
    tokenNumber(usage?.inputTokens) ??
    tokenNumber(usage?.promptTokens) ??
    tokenNumber(raw?.prompt_tokens) ??
    0;
  const outputTokens =
    tokenNumber(usage?.outputTokens) ??
    tokenNumber(usage?.completionTokens) ??
    tokenNumber(raw?.completion_tokens) ??
    0;
  const totalTokens =
    tokenNumber(usage?.totalTokens) ??
    tokenNumber(usage?.total_tokens) ??
    tokenNumber(raw?.total_tokens) ??
    inputTokens + outputTokens;
  return { inputTokens, outputTokens, totalTokens };
}

function buildTools(req: ModelRequest) {
  if (!req.tools || req.tools.length === 0) return undefined;
  const tools: Record<string, ReturnType<typeof tool>> = {};
  for (const def of req.tools) {
    tools[def.name] = tool({
      description: def.description,
      inputSchema: jsonSchema(def.parameters as Parameters<typeof jsonSchema>[0]),
    });
  }
  return tools;
}

export class AiSdkAdapter implements ModelAdapter {
  readonly id: string;
  readonly capabilities: ModelCapabilities;
  readonly modelId: string;
  private readonly config: ModelConfig;
  private readonly provider: ReturnType<typeof createOpenAICompatible>;
  private readonly aiModel: ReturnType<ReturnType<typeof createOpenAICompatible>>;

  constructor(config: ModelConfig, env: NodeJS.ProcessEnv = process.env) {
    if (config.provider === "anthropic" || config.provider === "fake") {
      throw new Error(
        `AiSdkAdapter only supports OpenAI-compatible providers in P1 (got "${config.provider}" for ${config.id})`,
      );
    }
    const baseUrlEnv = config.baseUrlEnv ?? "LW_BASE_URL";
    const apiKeyEnv = config.apiKeyEnv ?? "LW_API_KEY";
    const baseURL = env[baseUrlEnv] ?? env.LW_BASE_URL;
    const apiKey = env[apiKeyEnv];
    if (!baseURL) {
      throw new Error(`Missing base URL env var ${baseUrlEnv} for model ${config.id}`);
    }
    if (!apiKey) {
      throw new Error(`Missing API key env var ${apiKeyEnv} for model ${config.id}`);
    }
    this.config = config;
    this.id = config.id;
    this.modelId = config.model;
    this.capabilities = {
      tools: config.capabilities.tools,
      structuredOutput: config.capabilities.structuredOutput,
      streaming: config.capabilities.streaming ?? false,
      contextWindow: config.contextWindow,
      maxOutputTokens: config.maxOutputTokens,
      modalities: config.capabilities.modalities ?? ["text"],
    };
    this.provider = createOpenAICompatible({
      name: config.id,
      baseURL,
      apiKey,
      supportsStructuredOutputs: config.capabilities.structuredOutput,
    });
    this.aiModel = this.provider(config.model);
  }

  private costUsd(inputTokens: number, outputTokens: number): number {
    return (
      (inputTokens * this.config.costPerMTok.in + outputTokens * this.config.costPerMTok.out) /
      1_000_000
    );
  }

  private mapResponse(
    result: {
      text: string;
      toolCalls?: Array<{ toolCallId?: string; toolName?: string; input?: unknown }>;
      usage?: AiUsageLike;
      finishReason?: string;
    },
    latencyMs: number,
  ): ModelResponse {
    const toolCalls: ModelToolCall[] = (result.toolCalls ?? []).map((call, i) => ({
      id: call.toolCallId ?? `call_${i}`,
      name: call.toolName ?? "unknown",
      arguments: call.input ?? {},
    }));
    const { inputTokens, outputTokens, totalTokens } = extractAiUsage(result.usage);
    return {
      text: result.text ?? "",
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens,
        costUsd: this.costUsd(inputTokens, outputTokens),
      },
      latencyMs,
      finishReason: result.finishReason ?? (toolCalls.length > 0 ? "tool-calls" : "stop"),
    };
  }

  async call(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const started = Date.now();
    const result = await generateText({
      model: this.aiModel,
      instructions: req.system,
      messages: toAiMessages(req.messages),
      tools: buildTools(req),
      temperature: req.temperature ?? 0,
      maxOutputTokens: req.maxOutputTokens,
      abortSignal: signal,
      maxRetries: 0,
    });
    return this.mapResponse(
      {
        text: result.text,
        toolCalls: result.toolCalls as Array<{
          toolCallId?: string;
          toolName?: string;
          input?: unknown;
        }>,
        usage: result.usage as AiUsageLike,
        finishReason: result.finishReason,
      },
      Date.now() - started,
    );
  }

  async generateObject<T>(
    req: ModelRequest,
    schema: ZodType<T>,
    signal?: AbortSignal,
  ): Promise<StructuredResult<T>> {
    const started = Date.now();
    const result = await generateObject({
      model: this.aiModel,
      instructions: req.system,
      messages: toAiMessages(req.messages),
      schema,
      temperature: req.temperature ?? 0,
      abortSignal: signal,
      maxRetries: 0,
    });
    const response = this.mapResponse(
      {
        text: JSON.stringify(result.object),
        toolCalls: [],
        usage: result.usage as AiUsageLike,
        finishReason: result.finishReason,
      },
      Date.now() - started,
    );
    return { object: result.object as T, response };
  }
}
