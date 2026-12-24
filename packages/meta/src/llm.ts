import type {
  ModelAdapter,
  ModelCallHooks,
  ModelRequest,
  ModelResponse,
  TraceWriter,
} from "@likewater/core";
import { round, toTokenCount } from "@likewater/core";
import type { ZodType } from "zod";

export function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fence?.[1]?.trim() ?? trimmed;
}

function logModelCalled(
  trace: TraceWriter | undefined,
  modelId: string,
  response: ModelResponse,
  stage: string,
): void {
  if (!trace) return;
  const inputTokens = toTokenCount(response.usage.inputTokens);
  const outputTokens = toTokenCount(response.usage.outputTokens);
  const totalTokens = toTokenCount(response.usage.totalTokens) || inputTokens + outputTokens;
  trace.emit({
    type: "model.called",
    modelId,
    tokens: {
      input: inputTokens,
      output: outputTokens,
      total: totalTokens,
    },
    costUsd: round(
      typeof response.usage.costUsd === "number" && Number.isFinite(response.usage.costUsd)
        ? response.usage.costUsd
        : 0,
      8,
    ),
    latencyMs: response.latencyMs,
    finishReason: response.finishReason,
    stage,
    attempts: response.attempts,
    retries: response.attempts !== undefined ? Math.max(0, response.attempts - 1) : undefined,
    ...(response.timeoutMs !== undefined ? { timeoutMs: response.timeoutMs } : {}),
    ...(response.timeoutAdaptive !== undefined
      ? { timeoutAdaptive: response.timeoutAdaptive }
      : {}),
    ...(response.contextTokens !== undefined ? { contextTokens: response.contextTokens } : {}),
    ...(response.usage.pricing ? { pricing: response.usage.pricing } : {}),
  });
}

function retryHook(trace: TraceWriter | undefined, modelId: string, stage: string): ModelCallHooks {
  return {
    onRetry: (info) => {
      trace?.emit({
        type: "model.retry",
        modelId,
        attempt: info.attempt,
        delayMs: info.delayMs,
        reason: info.reason,
        statusCode: info.statusCode,
        stage,
        ...(info.code !== undefined ? { code: info.code } : {}),
        ...(info.timeoutMs !== undefined ? { timeoutMs: info.timeoutMs } : {}),
        ...(info.nextTimeoutMs !== undefined ? { nextTimeoutMs: info.nextTimeoutMs } : {}),
        ...(info.elapsedMs !== undefined ? { elapsedMs: info.elapsedMs } : {}),
        ...(info.contextTokens !== undefined ? { contextTokens: info.contextTokens } : {}),
      });
    },
    onAttempt: (info) => {
      trace?.emit({
        type: "model.attempt",
        modelId,
        attempt: info.attempt,
        timeoutMs: info.timeoutMs,
        elapsedMs: info.elapsedMs,
        contextTokens: info.contextTokens,
        timeoutAdaptive: info.timeoutAdaptive,
        outcome: info.outcome,
        ...(info.code !== undefined ? { code: info.code } : {}),
        ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}),
        ...(info.retryable !== undefined ? { retryable: info.retryable } : {}),
        ...(info.timeoutStage !== undefined ? { timeoutStage: info.timeoutStage } : {}),
        ...(info.error !== undefined ? { error: info.error } : {}),
        ...(info.retryPlanned !== undefined ? { retryPlanned: info.retryPlanned } : {}),
        ...(info.nextTimeoutMs !== undefined ? { nextTimeoutMs: info.nextTimeoutMs } : {}),
        ...(info.stopReason !== undefined ? { stopReason: info.stopReason } : {}),
        stage,
      });
    },
  };
}

export interface CallJsonOptions<T> {
  adapter: ModelAdapter;
  trace?: TraceWriter;
  stage: string;
  request: ModelRequest;
  schema: ZodType<T>;
  attempts?: number;
  schemaName?: string;
}

/**
 * Call a model for a structured JSON result. Parses and validates with zod;
 * retries once with the validation error appended; logs model.called events.
 */
export async function callJsonWithRetry<T>(options: CallJsonOptions<T>): Promise<T> {
  const attempts = options.attempts ?? 2;
  const messages = options.request.messages.map((m) => ({ ...m }));
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const req: ModelRequest = {
      ...options.request,
      messages: messages.map((m) => ({ ...m })),
      responseFormat: "json",
    };
    try {
      const hooks = retryHook(options.trace, options.adapter.id, options.stage);
      if (options.adapter.generateObject) {
        const result = await options.adapter.generateObject(req, options.schema, undefined, hooks);
        logModelCalled(options.trace, options.adapter.id, result.response, options.stage);
        return options.schema.parse(result.object);
      }
      const response = await options.adapter.call(req, undefined, hooks);
      logModelCalled(options.trace, options.adapter.id, response, options.stage);
      const text = stripCodeFences(response.text);
      const parsed: unknown = JSON.parse(text);
      return options.schema.parse(parsed);
    } catch (error) {
      lastError = error as Error;
      messages.push({
        role: "user",
        content: `Your previous output was invalid: ${lastError.message}. Return only one JSON object matching the required ${options.schemaName ?? "output"} schema, without markdown fences.`,
      });
    }
  }
  throw lastError ?? new Error("model structured call failed");
}
