import type { ModelAdapter, ModelCapabilities } from "@likewater/core";
import { AiSdkAdapter, type AiSdkAdapterOptions } from "./ai-sdk.js";
import {
  type CassetteMode,
  cassetteModeFromEnv,
  createCassetteAdapter,
  createReplayAdapter,
} from "./cassette.js";
import type { ModelConfig } from "./config.js";
import { FakeAdapter, type FakeAdapterOptions } from "./fake.js";
import { pricingMetadata, resolveEffectivePricing } from "./pricing.js";
import type { CircuitBreakerRegistry } from "./reliability.js";

export interface CreateAdapterOptions {
  fake?: boolean;
  fakeScript?: FakeAdapterOptions["script"];
  cassetteFile?: string;
  cassetteMode?: CassetteMode;
  env?: NodeJS.ProcessEnv;
  /** Shared circuit breaker registry (defaults to the process-wide singleton). */
  circuitBreakerRegistry?: CircuitBreakerRegistry;
  /** Injectable fetch/sleep/random for the real AiSdkAdapter (tests). */
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Injectable AI SDK generators for the real AiSdkAdapter (tests). */
  generateText?: AiSdkAdapterOptions["generateText"];
  streamText?: AiSdkAdapterOptions["streamText"];
  generateObject?: AiSdkAdapterOptions["generateObject"];
  /** Injectable clock for night-discount pricing evaluation (tests). */
  now?: () => Date;
}

export function isFakeModelEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LW_FAKE_MODEL?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function capabilitiesForConfig(config: ModelConfig): ModelCapabilities {
  return {
    tools: config.capabilities.tools,
    structuredOutput: config.capabilities.structuredOutput,
    streaming: config.capabilities.streaming ?? false,
    contextWindow: config.contextWindow,
    maxOutputTokens: config.maxOutputTokens,
    modalities: config.capabilities.modalities ?? ["text"],
  };
}

/**
 * Build a model adapter from static config. Keys/base URLs are read only from
 * environment variables; replay mode never needs them.
 */
export function createModelAdapter(
  config: ModelConfig,
  options: CreateAdapterOptions = {},
): ModelAdapter {
  const env = options.env ?? process.env;
  const cassetteMode = options.cassetteMode ?? cassetteModeFromEnv(env);
  if (cassetteMode === "replay") {
    const filePath = options.cassetteFile ?? env.LW_CASSETTE_FILE;
    if (!filePath) {
      throw new Error("LW_CASSETTE=replay requires LW_CASSETTE_FILE or cassetteFile option");
    }
    return createReplayAdapter({
      filePath,
      id: config.id,
      capabilities: capabilitiesForConfig(config),
      mode: "replay",
    });
  }
  const fake = options.fake ?? isFakeModelEnv(env) ?? false;
  let inner: ModelAdapter;
  if (fake || config.provider === "fake") {
    const pricing = resolveEffectivePricing(config, options.now ? { now: options.now() } : {});
    inner = new FakeAdapter({
      id: config.id,
      capabilities: capabilitiesForConfig(config),
      script: options.fakeScript ?? [],
      costPerMTok: pricing.costPerMTok,
      pricing: pricingMetadata(pricing),
    });
  } else {
    inner = new AiSdkAdapter(config, env, {
      fetch: options.fetch,
      sleep: options.sleep,
      random: options.random,
      circuitBreakerRegistry: options.circuitBreakerRegistry,
      generateText: options.generateText,
      streamText: options.streamText,
      generateObject: options.generateObject,
      ...(options.now ? { now: options.now } : {}),
    });
  }
  if (cassetteMode === "record") {
    const filePath = options.cassetteFile ?? env.LW_CASSETTE_FILE;
    if (!filePath) {
      throw new Error("LW_CASSETTE=record requires LW_CASSETTE_FILE or cassetteFile option");
    }
    return createCassetteAdapter({ adapter: inner, filePath, mode: "record" });
  }
  return inner;
}

export function recordCassetteAdapter(
  adapter: ModelAdapter,
  filePath: string,
  mode: CassetteMode = cassetteModeFromEnv(),
): ModelAdapter {
  return createCassetteAdapter({ adapter, filePath, mode });
}
