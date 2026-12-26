import type {
  ModelAdapter,
  ModelCapabilities,
  ModelRequest,
  ModelResponse,
  ModelToolCall,
  ModelUsage,
  PricingUsageMetadata,
  StructuredResult,
} from "@likewater/core";
import type { ZodType } from "zod";

export interface FakeToolCall {
  id?: string;
  name: string;
  arguments?: unknown;
}

export interface FakeStep {
  text?: string;
  toolCalls?: FakeToolCall[];
  /** Pre-built object returned by generateObject; otherwise text is parsed as JSON. */
  object?: unknown;
  usage?: Partial<ModelUsage>;
  costUsd?: number;
  latencyMs?: number;
  finishReason?: string;
  throwError?: string;
}

export interface FakeAdapterOptions {
  id?: string;
  capabilities?: Partial<ModelCapabilities>;
  script: FakeStep[] | ((req: ModelRequest, callIndex: number) => FakeStep);
  costPerMTok?: { in: number; out: number };
  /** Optional effective pricing provenance recorded on each response. */
  pricing?: PricingUsageMetadata;
  defaultInputTokens?: number;
  defaultOutputTokens?: number;
  defaultLatencyMs?: number;
}

/**
 * Deterministic, offline scripted model adapter. Each call consumes the next
 * script step (or invokes the script function). Used in tests, demos and as
 * the offline path for real-adapter cassette tests.
 */
export class FakeAdapter implements ModelAdapter {
  readonly id: string;
  readonly capabilities: ModelCapabilities;
  private readonly script: FakeAdapterOptions["script"];
  private readonly costPerMTok: { in: number; out: number };
  private readonly pricing?: PricingUsageMetadata;
  private readonly defaultInputTokens: number;
  private readonly defaultOutputTokens: number;
  private readonly defaultLatencyMs: number;
  private callIndex = 0;

  constructor(options: FakeAdapterOptions) {
    this.id = options.id ?? "fake-model";
    this.capabilities = {
      tools: options.capabilities?.tools ?? true,
      structuredOutput: options.capabilities?.structuredOutput ?? true,
      streaming: options.capabilities?.streaming ?? false,
      contextWindow: options.capabilities?.contextWindow ?? 128_000,
      maxOutputTokens: options.capabilities?.maxOutputTokens,
      modalities: options.capabilities?.modalities ?? ["text"],
    };
    this.script = options.script;
    this.costPerMTok = options.costPerMTok ?? { in: 0, out: 0 };
    this.pricing = options.pricing;
    this.defaultInputTokens = options.defaultInputTokens ?? 300;
    this.defaultOutputTokens = options.defaultOutputTokens ?? 100;
    this.defaultLatencyMs = options.defaultLatencyMs ?? 25;
  }

  get callCount(): number {
    return this.callIndex;
  }

  remainingScript(): number {
    if (typeof this.script === "function") return Number.POSITIVE_INFINITY;
    return Math.max(0, this.script.length - this.callIndex);
  }

  private consume(req: ModelRequest, index: number): FakeStep {
    if (typeof this.script === "function") return this.script(req, index);
    const step = this.script[index];
    if (!step) {
      throw new Error(`FakeAdapter(${this.id}) script exhausted at call ${index + 1}`);
    }
    return step;
  }

  private buildResponse(step: FakeStep, index: number): ModelResponse {
    if (step.throwError) throw new Error(step.throwError);
    const toolCalls: ModelToolCall[] = (step.toolCalls ?? []).map((call, i) => ({
      id: call.id ?? `call_${index}_${i}`,
      name: call.name,
      arguments: call.arguments ?? {},
    }));
    const inputTokens = step.usage?.inputTokens ?? this.defaultInputTokens;
    const outputTokens = step.usage?.outputTokens ?? this.defaultOutputTokens;
    const computedCost =
      (inputTokens * this.costPerMTok.in + outputTokens * this.costPerMTok.out) / 1_000_000;
    const costUsd = step.costUsd ?? step.usage?.costUsd ?? computedCost;
    const text =
      step.text ??
      (step.object !== undefined ? JSON.stringify(step.object) : toolCalls.length > 0 ? "" : "");
    return {
      text,
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: step.usage?.totalTokens ?? inputTokens + outputTokens,
        costUsd,
        ...((step.usage?.pricing ?? this.pricing)
          ? { pricing: step.usage?.pricing ?? this.pricing }
          : {}),
      },
      latencyMs: step.latencyMs ?? this.defaultLatencyMs,
      finishReason: step.finishReason ?? (toolCalls.length > 0 ? "tool-calls" : "stop"),
    };
  }

  async call(
    req: ModelRequest,
    _signal?: AbortSignal,
    hooks?: {
      onTextDelta?: (delta: string) => void;
    },
  ): Promise<ModelResponse> {
    const index = this.callIndex;
    this.callIndex += 1;
    const step = this.consume(req, index);
    const response = this.buildResponse(step, index);
    if (this.capabilities.streaming && hooks?.onTextDelta && response.text) {
      const chunkSize = 16;
      for (let offset = 0; offset < response.text.length; offset += chunkSize) {
        hooks.onTextDelta(response.text.slice(offset, offset + chunkSize));
      }
    }
    return response;
  }

  async generateObject<T>(
    req: ModelRequest,
    schema: ZodType<T>,
    _signal?: AbortSignal,
  ): Promise<StructuredResult<T>> {
    const index = this.callIndex;
    this.callIndex += 1;
    const step = this.consume(req, index);
    const response = this.buildResponse(step, index);
    let object: T;
    if (step.object !== undefined) {
      object = schema.parse(step.object);
      response.text = JSON.stringify(step.object);
    } else {
      const parsedJson = JSON.parse(response.text) as unknown;
      object = schema.parse(parsedJson);
    }
    return { object, response };
  }
}
