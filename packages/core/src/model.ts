import type { ZodType, z } from "zod";
import type { ModelCapabilitiesSchema } from "./schema.js";

export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ModelToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelRequest {
  system?: string;
  messages: ModelMessage[];
  tools?: ToolDefinition[];
  responseFormat?: "text" | "json";
  temperature?: number;
  maxOutputTokens?: number;
  metadata?: Record<string, unknown>;
}

export interface PricingUsageMetadata {
  source: "models.yaml" | "override-file" | string;
  version: string;
  costPerMTok: { in: number; out: number };
  baseCostPerMTok?: { in: number; out: number };
  overrideApplied: boolean;
  nightDiscountApplied: boolean;
  nightDiscountFactor: number;
}

/** Effective per-token pricing hint used for pre-call budget estimation. */
export interface ModelPricingHint {
  costPerMTok: { in: number; out: number };
  version?: string;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  costUsd: number;
  /** Effective pricing provenance used to compute costUsd (optional for legacy adapters). */
  pricing?: PricingUsageMetadata;
}

export interface ModelResponse {
  text: string;
  toolCalls: ModelToolCall[];
  usage: ModelUsage;
  latencyMs: number;
  finishReason: string;
  raw?: unknown;
  /** Total number of underlying HTTP attempts (1 when no retry occurred). */
  attempts?: number;
  /** Estimated input/context tokens for the request (used for adaptive timeout). */
  contextTokens?: number;
  /** Per-attempt timeout used for the successful attempt (ms). */
  timeoutMs?: number;
  /** True when the timeout was widened because of long context. */
  timeoutAdaptive?: boolean;
}

export interface StructuredResult<T> {
  object: T;
  response: ModelResponse;
}

/** Notification emitted by adapters before waiting to retry a failed attempt. */
export interface ModelRetryInfo {
  /** 1-based number of the attempt that just failed. */
  attempt: number;
  /** Delay in milliseconds before the next attempt. */
  delayMs: number;
  /** Human-readable reason for the retry (translated error message). */
  reason: string;
  /** HTTP status code when the failure came from an HTTP response. */
  statusCode?: number;
  /** Normalized error code (e.g. timeout, rate_limited, server_error). */
  code?: string;
  /** Timeout used for the failed attempt (ms). */
  timeoutMs?: number;
  /** Timeout that will be used for the next attempt (ms, may be escalated). */
  nextTimeoutMs?: number;
  /** Wall-clock duration of the failed attempt (ms). */
  elapsedMs?: number;
  /** Estimated context tokens for the request. */
  contextTokens?: number;
}

/** Per-attempt detail emitted after every attempt settles (success or failure). */
export interface ModelAttemptInfo {
  /** 1-based attempt number. */
  attempt: number;
  /** Per-attempt timeout applied to this attempt (ms). */
  timeoutMs: number;
  /** Wall-clock duration of this attempt (ms). */
  elapsedMs: number;
  /** Estimated context tokens for the request. */
  contextTokens: number;
  /** True when the timeout was widened because of long context. */
  timeoutAdaptive: boolean;
  outcome: "success" | "error";
  /** Normalized error code on failure. */
  code?: string;
  statusCode?: number;
  retryable?: boolean;
  /** Which timer fired on a timeout failure. */
  timeoutStage?: "total" | "connect";
  error?: string;
  /** Whether the adapter plans to retry after this failure. */
  retryPlanned?: boolean;
  /** Timeout that will be used for the planned retry (ms). */
  nextTimeoutMs?: number;
  /** Set when retrying was stopped by the total per-call duration budget. */
  stopReason?: "max-attempts" | "non-retryable" | "call-budget";
}

export interface ModelCallHooks {
  /** Called after a retryable failure and before sleeping for the next attempt. */
  onRetry?: (info: ModelRetryInfo) => void;
  /** Called once per underlying attempt after it settles. */
  onAttempt?: (info: ModelAttemptInfo) => void;
  /** Called for each streamed assistant text delta when the adapter supports streaming. */
  onTextDelta?: (delta: string) => void;
}

export interface ModelAdapter {
  id: string;
  capabilities: ModelCapabilities;
  call(req: ModelRequest, signal?: AbortSignal, hooks?: ModelCallHooks): Promise<ModelResponse>;
  generateObject?<T>(
    req: ModelRequest,
    schema: ZodType<T>,
    signal?: AbortSignal,
    hooks?: ModelCallHooks,
  ): Promise<StructuredResult<T>>;
}
