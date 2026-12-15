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

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  costUsd: number;
}

export interface ModelResponse {
  text: string;
  toolCalls: ModelToolCall[];
  usage: ModelUsage;
  latencyMs: number;
  finishReason: string;
  raw?: unknown;
}

export interface StructuredResult<T> {
  object: T;
  response: ModelResponse;
}

export interface ModelAdapter {
  id: string;
  capabilities: ModelCapabilities;
  call(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
  generateObject?<T>(
    req: ModelRequest,
    schema: ZodType<T>,
    signal?: AbortSignal,
  ): Promise<StructuredResult<T>>;
}
