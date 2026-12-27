import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  estimateRequestInputTokens,
  type ModelAdapter,
  type ModelCallHooks,
  type ModelCapabilities,
  type ModelMessage,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCall,
  type StructuredResult,
} from "@likewater/core";
import {
  type ModelMessage as AiModelMessage,
  generateObject,
  generateText,
  jsonSchema,
  streamText,
  tool,
} from "ai";
import type { ZodType } from "zod";
import type { ModelConfig } from "./config.js";
import { defaultApiKeyEnv } from "./config.js";
import { computeCostUsd, pricingMetadata, resolveEffectivePricing } from "./pricing.js";
import {
  abortableSleep,
  type CircuitBreakerRegistry,
  circuitBreakerKey,
  computeBackoffDelayMs,
  computeTimeoutRetryMs,
  createAbortError,
  createCircuitOpenError,
  createTimeoutError,
  DEFAULT_ADAPTIVE_TIMEOUT_MAX_MULTIPLIER,
  DEFAULT_CIRCUIT_COOLDOWN_MS,
  DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
  DEFAULT_MAX_CALL_DURATION_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_ATTEMPTS,
  DEFAULT_TIMEOUT_MS,
  defaultCircuitBreakerRegistry,
  envBool,
  envInt,
  extractRetryAfterMs,
  ModelHttpError,
  resolveCallTimeoutMs,
  translateModelError,
} from "./reliability.js";

export interface AiSdkAdapterOptions {
  /** Injectable fetch implementation (tests / proxies). Defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Injectable sleep used for retry backoff (tests). Defaults to abortableSleep. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable random source for jitter (tests). Defaults to Math.random. */
  random?: () => number;
  /** Shared circuit breaker registry. Defaults to the process-wide singleton. */
  circuitBreakerRegistry?: CircuitBreakerRegistry;
  /** Injectable AI SDK generateText implementation (tests). Defaults to ai.generateText. */
  generateText?: typeof generateText;
  /** Injectable AI SDK streamText implementation (tests). Defaults to ai.streamText. */
  streamText?: typeof streamText;
  /** Injectable AI SDK generateObject implementation (tests). Defaults to ai.generateObject. */
  generateObject?: typeof generateObject;
  /** Injectable clock used for night-discount window evaluation (tests). */
  now?: () => Date;
}

/** Minimal language model shape accepted by generateText/generateObject. */
type AiLanguageModel = Parameters<typeof generateText>[0]["model"];

interface AttemptState {
  timeoutMs: number;
  connectTimeoutMs: number;
  connectTimedOut: boolean;
  totalTimedOut: boolean;
  callerAborted: boolean;
}

type FetchFn = typeof globalThis.fetch;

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

interface FetchAttemptContext {
  state: AttemptState;
  baseFetch: FetchFn;
}

export class AiSdkAdapter implements ModelAdapter {
  readonly id: string;
  readonly capabilities: ModelCapabilities;
  readonly modelId: string;
  private readonly config: ModelConfig;
  private readonly aiModel: AiLanguageModel;
  private readonly generateTextFn: typeof generateText;
  private readonly streamTextFn: typeof streamText;
  private readonly generateObjectFn: typeof generateObject;
  private readonly baseFetch: FetchFn;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly retryMaxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  /** Explicit base timeout (from config/env) or DEFAULT_TIMEOUT_MS. */
  private readonly baseTimeoutMs: number;
  /** True when timeoutMs came explicitly from model config or LW_MODEL_TIMEOUT_MS. */
  private readonly explicitTimeout: boolean;
  /** True when adaptive long-context scaling is enabled (default: when not explicit). */
  private readonly adaptiveTimeout: boolean;
  /** Hard cap for adaptive timeout (base * maxMultiplier). */
  private readonly adaptiveMaxTimeoutMs: number;
  /** Total wall-clock budget across attempts + backoff for one call. */
  private readonly maxCallDurationMs: number;
  private readonly connectTimeoutMs?: number;
  private readonly now: () => Date;
  private readonly breakerKey: string;
  private readonly breaker: ReturnType<CircuitBreakerRegistry["get"]>;
  private readonly attemptContexts = new WeakMap<AbortSignal, FetchAttemptContext>();

  constructor(
    config: ModelConfig,
    env: NodeJS.ProcessEnv = process.env,
    options: AiSdkAdapterOptions = {},
  ) {
    if (config.provider === "fake") {
      throw new Error(
        `AiSdkAdapter does not handle the fake provider (use FakeAdapter for ${config.id})`,
      );
    }
    if (!config.provider.trim()) {
      throw new Error(
        `Unknown provider "" for model ${config.id}. Use "openai-compatible", "anthropic", "fake", or a provider defined under providers: in models.yaml.`,
      );
    }
    const isAnthropic = config.provider === "anthropic";
    const baseUrlEnv = config.baseUrlEnv ?? (isAnthropic ? undefined : "LW_BASE_URL");
    const apiKeyEnv = config.apiKeyEnv ?? defaultApiKeyEnv(config.provider);
    const baseURL =
      (baseUrlEnv ? env[baseUrlEnv] : undefined) ?? (isAnthropic ? undefined : env.LW_BASE_URL);
    const apiKey = env[apiKeyEnv];
    if (!isAnthropic && !baseURL) {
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
    this.baseFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.generateTextFn = options.generateText ?? generateText;
    this.streamTextFn = options.streamText ?? streamText;
    this.generateObjectFn = options.generateObject ?? generateObject;
    this.sleep = options.sleep ?? abortableSleep;
    this.random = options.random ?? Math.random;
    this.retryMaxAttempts =
      config.retryMaxAttempts ??
      envInt(env, "LW_MODEL_RETRY_MAX_ATTEMPTS", 1) ??
      DEFAULT_RETRY_MAX_ATTEMPTS;
    this.retryBaseDelayMs =
      envInt(env, "LW_MODEL_RETRY_BASE_DELAY_MS", 0) ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.retryMaxDelayMs = envInt(env, "LW_MODEL_RETRY_MAX_DELAY_MS", 0) ?? 8000;
    const explicitTimeoutMs = config.timeoutMs ?? envInt(env, "LW_MODEL_TIMEOUT_MS", 1);
    this.explicitTimeout = explicitTimeoutMs !== undefined;
    this.baseTimeoutMs = explicitTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const adaptiveEnv = envBool(env, "LW_MODEL_ADAPTIVE_TIMEOUT");
    this.adaptiveTimeout = config.adaptiveTimeout ?? adaptiveEnv ?? !this.explicitTimeout;
    const maxMultiplier =
      envInt(env, "LW_MODEL_ADAPTIVE_TIMEOUT_MAX_MULTIPLIER", 1) ??
      DEFAULT_ADAPTIVE_TIMEOUT_MAX_MULTIPLIER;
    this.adaptiveMaxTimeoutMs = this.baseTimeoutMs * Math.max(1, maxMultiplier);
    this.maxCallDurationMs =
      config.maxCallDurationMs ??
      envInt(env, "LW_MODEL_MAX_CALL_DURATION_MS", 1) ??
      DEFAULT_MAX_CALL_DURATION_MS;
    const connectEnv = envInt(env, "LW_MODEL_CONNECT_TIMEOUT_MS", 1);
    // Default the connect timeout (time until response headers arrive) to the
    // overall per-attempt timeout instead of capping it at 60s. The AI SDK uses
    // non-streaming generateText/generateObject, where response headers may not
    // arrive until the model finishes generating, so a shorter connect timer
    // would abort legitimate long generations well before timeoutMs.
    // config.connectTimeoutMs / LW_MODEL_CONNECT_TIMEOUT_MS still override it,
    // and the per-attempt timeout remains the hard upper bound for the attempt.
    this.connectTimeoutMs = config.connectTimeoutMs ?? connectEnv;
    this.now = options.now ?? (() => new Date());
    this.breakerKey = circuitBreakerKey(config);
    const registry = options.circuitBreakerRegistry ?? defaultCircuitBreakerRegistry;
    this.breaker = registry.get(this.breakerKey, {
      failureThreshold:
        config.circuitBreakerFailureThreshold ??
        envInt(env, "LW_CIRCUIT_BREAKER_FAILURE_THRESHOLD", 1) ??
        DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
      cooldownMs:
        config.circuitBreakerCooldownMs ??
        envInt(env, "LW_CIRCUIT_BREAKER_COOLDOWN_MS", 0) ??
        DEFAULT_CIRCUIT_COOLDOWN_MS,
    });
    if (isAnthropic) {
      const anthropicBaseURL = baseURL ?? (env.ANTHROPIC_BASE_URL?.trim() || undefined);
      const provider = createAnthropic({
        apiKey,
        ...(anthropicBaseURL ? { baseURL: anthropicBaseURL } : {}),
        fetch: this.createReliableFetch(),
      });
      this.aiModel = provider(config.model) as unknown as AiLanguageModel;
    } else {
      const provider = createOpenAICompatible({
        name: config.id,
        baseURL: baseURL as string,
        apiKey,
        supportsStructuredOutputs: config.capabilities.structuredOutput,
        // Ask OpenAI-compatible providers to include usage in the final SSE
        // chunk; otherwise streamed calls report zero tokens/cost.
        includeUsage: true,
        fetch: this.createReliableFetch(),
      });
      this.aiModel = provider(config.model) as unknown as AiLanguageModel;
    }
  }

  /** Current circuit breaker state for this provider/config key. */
  get circuitBreakerState(): ReturnType<typeof this.breaker.snapshot> {
    return this.breaker.snapshot();
  }

  /**
   * Wrap fetch to apply a connect timeout (until response headers arrive) on
   * top of the per-attempt AbortSignal, and to route to the injectable fetch.
   */
  private createReliableFetch(): FetchFn {
    const reliableFetch: FetchFn = async (input, init) => {
      const signal = init?.signal ?? undefined;
      const ctx = signal ? this.attemptContexts.get(signal) : undefined;
      if (!ctx || !signal) {
        return this.baseFetch(input, init);
      }
      // Note: if the attempt signal is already aborted, do not start a request.

      const controller = new AbortController();
      const onAbort = () => controller.abort(signal.reason);
      if (signal.aborted) {
        controller.abort(signal.reason);
        if (ctx.state.totalTimedOut) throw createTimeoutError(ctx.state.timeoutMs, this.id);
        if (ctx.state.connectTimedOut) {
          throw createTimeoutError(ctx.state.connectTimeoutMs, this.id);
        }
        throw createAbortError(signal);
      }
      signal.addEventListener("abort", onAbort, { once: true });
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      const connectTimeoutMs =
        this.connectTimeoutMs !== undefined ? this.connectTimeoutMs : ctx.state.timeoutMs;
      ctx.state.connectTimeoutMs = connectTimeoutMs;
      if (connectTimeoutMs > 0) {
        connectTimer = setTimeout(() => {
          ctx.state.connectTimedOut = true;
          controller.abort(createTimeoutError(connectTimeoutMs, this.id));
        }, connectTimeoutMs);
      }
      // Race the underlying fetch against abort so a fetch implementation that
      // ignores its AbortSignal cannot keep the attempt waiting forever.
      let rejectAbort: ((reason: unknown) => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
      });
      const onControllerAbort = () => {
        rejectAbort?.(controller.signal.reason ?? createAbortError(controller.signal));
      };
      controller.signal.addEventListener("abort", onControllerAbort, { once: true });
      if (controller.signal.aborted) onControllerAbort();
      try {
        const response = await Promise.race([
          ctx.baseFetch(input, { ...init, signal: controller.signal }),
          abortPromise,
        ]);
        return response;
      } catch (error) {
        if (ctx.state.connectTimedOut) {
          throw createTimeoutError(ctx.state.connectTimeoutMs, this.id);
        }
        if (controller.signal.aborted && controller.signal.reason !== undefined) {
          throw controller.signal.reason;
        }
        throw error;
      } finally {
        if (connectTimer) clearTimeout(connectTimer);
        controller.signal.removeEventListener("abort", onControllerAbort);
        signal.removeEventListener("abort", onAbort);
      }
    };
    return reliableFetch;
  }

  private withAttempts(error: ModelHttpError, attempts: number): ModelHttpError {
    if (error.attempts === attempts) return error;
    return new ModelHttpError(error.message, {
      statusCode: error.statusCode,
      retryable: error.retryable,
      code: error.code,
      retryAfterMs: error.retryAfterMs,
      cause: error.cause ?? error,
      attempts,
      providerId: error.providerId ?? this.id,
    });
  }

  /**
   * Execute one model operation with circuit breaker gating, adaptive
   * per-attempt timeout, a total per-call duration budget, retry with
   * exponential backoff + jitter, and error translation. Emits per-attempt
   * details via hooks.onAttempt and retry details via hooks.onRetry.
   */
  private async withReliability<T>(
    run: (attemptSignal: AbortSignal) => Promise<T>,
    signal: AbortSignal | undefined,
    hooks: ModelCallHooks | undefined,
    contextTokens: number,
  ): Promise<{
    value: T;
    attempts: number;
    timeoutMs: number;
    timeoutAdaptive: boolean;
    contextTokens: number;
  }> {
    const gate = this.breaker.check();
    if (!gate.allowed) {
      throw createCircuitOpenError(
        this.breakerKey,
        this.breaker.snapshot().consecutiveFailures,
        gate.retryAfterMs ?? 0,
      );
    }
    const callStartedAt = Date.now();
    const resolvedTimeout = resolveCallTimeoutMs({
      contextTokens,
      baseTimeoutMs: this.baseTimeoutMs,
      ...(this.explicitTimeout ? { explicitTimeoutMs: this.baseTimeoutMs } : {}),
      adaptive: this.adaptiveTimeout,
    });
    let attemptTimeoutMs = resolvedTimeout.timeoutMs;
    const normalizedContextTokens = resolvedTimeout.contextTokens;
    const isAdaptiveTimeout = (timeoutMs: number): boolean =>
      this.adaptiveTimeout && timeoutMs > this.baseTimeoutMs;
    let probeSettled = false;
    let attempt = 0;
    let lastError: ModelHttpError | undefined;
    try {
      while (attempt < this.retryMaxAttempts) {
        if (signal?.aborted) throw createAbortError(signal);
        const elapsedBeforeAttempt = Date.now() - callStartedAt;
        const remainingBudgetMs = this.maxCallDurationMs - elapsedBeforeAttempt;
        if (this.maxCallDurationMs > 0 && remainingBudgetMs <= 0) {
          // Total per-call budget exhausted before starting another attempt.
          break;
        }
        const effectiveTimeoutMs =
          this.maxCallDurationMs > 0
            ? Math.min(attemptTimeoutMs, Math.max(1, remainingBudgetMs))
            : attemptTimeoutMs;
        attempt += 1;
        const attemptStartedAt = Date.now();
        const controller = new AbortController();
        const state: AttemptState = {
          timeoutMs: effectiveTimeoutMs,
          connectTimeoutMs: this.connectTimeoutMs ?? effectiveTimeoutMs,
          connectTimedOut: false,
          totalTimedOut: false,
          callerAborted: false,
        };
        const onCallerAbort = () => {
          state.callerAborted = true;
          controller.abort(createAbortError(signal));
        };
        if (signal?.aborted) onCallerAbort();
        else signal?.addEventListener("abort", onCallerAbort, { once: true });
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        if (effectiveTimeoutMs > 0) {
          timeoutTimer = setTimeout(() => {
            state.totalTimedOut = true;
            controller.abort(createTimeoutError(effectiveTimeoutMs, this.id));
          }, effectiveTimeoutMs);
        }
        this.attemptContexts.set(controller.signal, {
          state,
          baseFetch: this.baseFetch,
        });
        // Race the SDK call against the attempt signal so abort/timeout always
        // settles the attempt even if an underlying fetch or SDK step hangs.
        let rejectAttempt: ((reason: unknown) => void) | undefined;
        const attemptAborted = new Promise<never>((_resolve, reject) => {
          rejectAttempt = reject;
        });
        const onAttemptAbort = () => {
          rejectAttempt?.(controller.signal.reason ?? createAbortError(controller.signal));
        };
        controller.signal.addEventListener("abort", onAttemptAbort, { once: true });
        if (controller.signal.aborted) onAttemptAbort();
        try {
          const value = await Promise.race([run(controller.signal), attemptAborted]);
          this.breaker.recordSuccess();
          probeSettled = true;
          const elapsedMs = Date.now() - attemptStartedAt;
          hooks?.onAttempt?.({
            attempt,
            timeoutMs: effectiveTimeoutMs,
            elapsedMs,
            contextTokens: normalizedContextTokens,
            timeoutAdaptive: isAdaptiveTimeout(effectiveTimeoutMs),
            outcome: "success",
          });
          return {
            value,
            attempts: attempt,
            timeoutMs: effectiveTimeoutMs,
            timeoutAdaptive: isAdaptiveTimeout(effectiveTimeoutMs),
            contextTokens: normalizedContextTokens,
          };
        } catch (rawError) {
          const attemptElapsedMs = Date.now() - attemptStartedAt;
          let error: ModelHttpError;
          let timeoutStage: "total" | "connect" | undefined;
          if (state.totalTimedOut) {
            error = createTimeoutError(effectiveTimeoutMs, this.id);
            timeoutStage = "total";
          } else if (state.connectTimedOut) {
            error = createTimeoutError(state.connectTimeoutMs, this.id);
            timeoutStage = "connect";
          } else if (state.callerAborted || signal?.aborted) {
            const abortError = createAbortError(signal);
            this.breaker.releaseProbe();
            throw abortError;
          } else {
            error = translateModelError(rawError, this.id);
          }
          lastError = this.withAttempts(error, attempt);
          const retryAfterMs = error.retryAfterMs ?? extractRetryAfterMs(rawError);
          let stopReason: "max-attempts" | "non-retryable" | "call-budget" | undefined;
          let delayMs = 0;
          let nextTimeoutMs: number | undefined;
          // After a timeout (slow generation), give the retry more room when
          // adaptive timeouts are active; the total call budget still caps it.
          const timedOut = error.code === "timeout";
          const escalatedTimeoutMs =
            timedOut && this.adaptiveTimeout
              ? computeTimeoutRetryMs(attemptTimeoutMs, this.adaptiveMaxTimeoutMs)
              : attemptTimeoutMs;
          if (!error.retryable) {
            stopReason = "non-retryable";
          } else if (attempt >= this.retryMaxAttempts) {
            stopReason = "max-attempts";
          } else {
            delayMs = computeBackoffDelayMs({
              attempt,
              baseDelayMs: this.retryBaseDelayMs,
              maxDelayMs: this.retryMaxDelayMs,
              retryAfterMs,
              random: this.random,
            });
            if (this.maxCallDurationMs > 0) {
              const elapsedAfterDelay = Date.now() - callStartedAt + delayMs;
              const remainingAfterDelay = this.maxCallDurationMs - elapsedAfterDelay;
              if (remainingAfterDelay <= 0) {
                stopReason = "call-budget";
              } else {
                nextTimeoutMs = Math.max(1, Math.min(escalatedTimeoutMs, remainingAfterDelay));
              }
            } else {
              nextTimeoutMs = escalatedTimeoutMs;
            }
          }
          hooks?.onAttempt?.({
            attempt,
            timeoutMs: effectiveTimeoutMs,
            elapsedMs: attemptElapsedMs,
            contextTokens: normalizedContextTokens,
            timeoutAdaptive: isAdaptiveTimeout(effectiveTimeoutMs),
            outcome: "error",
            code: error.code,
            ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
            retryable: error.retryable,
            ...(timeoutStage ? { timeoutStage } : {}),
            error: error.message,
            ...(nextTimeoutMs !== undefined ? { retryPlanned: true, nextTimeoutMs } : {}),
            ...(stopReason ? { stopReason } : {}),
          });
          if (stopReason) {
            this.breaker.recordFailure();
            probeSettled = true;
            throw lastError;
          }
          hooks?.onRetry?.({
            attempt,
            delayMs,
            reason: error.message,
            statusCode: error.statusCode,
            code: error.code,
            timeoutMs: effectiveTimeoutMs,
            ...(nextTimeoutMs !== undefined ? { nextTimeoutMs } : {}),
            elapsedMs: attemptElapsedMs,
            contextTokens: normalizedContextTokens,
          });
          if (nextTimeoutMs !== undefined) attemptTimeoutMs = nextTimeoutMs;
          await this.sleep(delayMs, signal);
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          controller.signal.removeEventListener("abort", onAttemptAbort);
          signal?.removeEventListener("abort", onCallerAbort);
        }
      }
      if (!probeSettled) {
        this.breaker.recordFailure();
        probeSettled = true;
      }
      throw (
        lastError ??
        new ModelHttpError(`Model provider "${this.id}" call failed after ${attempt} attempt(s)`, {
          retryable: false,
          code: "unknown",
          attempts: attempt,
          providerId: this.id,
        })
      );
    } finally {
      if (!probeSettled && gate.state === "half-open") {
        this.breaker.releaseProbe();
      }
    }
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
    const pricing = resolveEffectivePricing(this.config, { now: this.now() });
    return {
      text: result.text ?? "",
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens,
        costUsd: computeCostUsd(pricing, inputTokens, outputTokens),
        pricing: pricingMetadata(pricing),
      },
      latencyMs,
      finishReason: result.finishReason ?? (toolCalls.length > 0 ? "tool-calls" : "stop"),
    };
  }

  /** Rough char/4 estimate of the request input tokens (drives adaptive timeout). */
  private estimateContextTokens(req: ModelRequest): number {
    try {
      return estimateRequestInputTokens({
        system: req.system,
        messages: req.messages,
        tools: req.tools,
      });
    } catch {
      return 0;
    }
  }

  async call(
    req: ModelRequest,
    signal?: AbortSignal,
    hooks?: ModelCallHooks,
  ): Promise<ModelResponse> {
    const started = Date.now();
    const contextTokens = this.estimateContextTokens(req);
    const {
      value: response,
      attempts,
      timeoutMs,
      timeoutAdaptive,
      contextTokens: ctx,
    } = await this.withReliability(
      async (attemptSignal) => {
        if (this.capabilities.streaming && hooks?.onTextDelta) {
          // streamText reports stream errors (startup HTTP errors, mid-stream
          // provider errors, truncated streams) via onError instead of
          // rejecting the result promises; capture the first error so the
          // call fails and reliability/retry logic can classify it.
          let streamError: unknown;
          const streamResult = this.streamTextFn({
            model: this.aiModel,
            instructions: req.system,
            messages: toAiMessages(req.messages),
            tools: buildTools(req),
            temperature: req.temperature ?? 0,
            maxOutputTokens: req.maxOutputTokens,
            abortSignal: attemptSignal,
            maxRetries: 0,
            onError: ({ error }) => {
              if (streamError === undefined) streamError = error;
            },
          });
          // Attach handlers eagerly so that if we throw (stream error, abort,
          // timeout race) before awaiting these promises, the SDK's rejected
          // result promises never surface as unhandled rejections.
          const textPromise = streamResult.text;
          const toolCallsPromise = streamResult.toolCalls;
          const usagePromise = streamResult.usage;
          const finishReasonPromise = streamResult.finishReason;
          for (const p of [textPromise, toolCallsPromise, usagePromise, finishReasonPromise]) {
            void Promise.resolve(p).catch(() => {});
          }
          try {
            for await (const delta of streamResult.textStream) {
              if (delta) hooks.onTextDelta(delta);
            }
            if (streamError !== undefined) throw streamError;
            const [text, toolCalls, usage, finishReason] = await Promise.all([
              textPromise,
              toolCallsPromise,
              usagePromise,
              finishReasonPromise,
            ]);
            if (streamError !== undefined) throw streamError;
            return this.mapResponse(
              {
                text,
                toolCalls: toolCalls as Array<{
                  toolCallId?: string;
                  toolName?: string;
                  input?: unknown;
                }>,
                usage: usage as AiUsageLike,
                finishReason,
              },
              Date.now() - started,
            );
          } finally {
            // Ensure the SDK stream is cancelled/drained on early exit (abort,
            // timeout race, or thrown stream error) so no reader is left open.
            const cancelable = streamResult as unknown as {
              textStream?: { cancel?: (reason?: unknown) => Promise<void> };
            };
            if (attemptSignal.aborted) {
              void cancelable.textStream?.cancel?.(attemptSignal.reason).catch(() => {});
            }
          }
        }
        const result = await this.generateTextFn({
          model: this.aiModel,
          instructions: req.system,
          messages: toAiMessages(req.messages),
          tools: buildTools(req),
          temperature: req.temperature ?? 0,
          maxOutputTokens: req.maxOutputTokens,
          abortSignal: attemptSignal,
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
      },
      signal,
      hooks,
      contextTokens,
    );
    return {
      ...response,
      attempts,
      timeoutMs,
      timeoutAdaptive,
      contextTokens: ctx,
    };
  }

  async generateObject<T>(
    req: ModelRequest,
    schema: ZodType<T>,
    signal?: AbortSignal,
    hooks?: ModelCallHooks,
  ): Promise<StructuredResult<T>> {
    const started = Date.now();
    const contextTokens = this.estimateContextTokens(req);
    const {
      value,
      attempts,
      timeoutMs,
      timeoutAdaptive,
      contextTokens: ctx,
    } = await this.withReliability(
      async (attemptSignal) => {
        const result = await this.generateObjectFn({
          model: this.aiModel,
          instructions: req.system,
          messages: toAiMessages(req.messages),
          schema,
          temperature: req.temperature ?? 0,
          abortSignal: attemptSignal,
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
      },
      signal,
      hooks,
      contextTokens,
    );
    return {
      object: value.object,
      response: {
        ...value.response,
        attempts,
        timeoutMs,
        timeoutAdaptive,
        contextTokens: ctx,
      },
    };
  }
}
