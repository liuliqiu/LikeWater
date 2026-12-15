import type { ModelAdapter, ModelRequest, ModelResponse, TraceWriter } from "@likewater/core";
import { round } from "@likewater/core";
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
  trace.emit({
    type: "model.called",
    modelId,
    tokens: {
      input: response.usage.inputTokens,
      output: response.usage.outputTokens,
      total: response.usage.totalTokens ?? response.usage.inputTokens + response.usage.outputTokens,
    },
    costUsd: round(response.usage.costUsd, 8),
    latencyMs: response.latencyMs,
    finishReason: response.finishReason,
    stage,
  });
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
      if (options.adapter.generateObject) {
        const result = await options.adapter.generateObject(req, options.schema);
        logModelCalled(options.trace, options.adapter.id, result.response, options.stage);
        return options.schema.parse(result.object);
      }
      const response = await options.adapter.call(req);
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
