import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

export const CostPerMTokSchema = z.object({
  in: z.number().nonnegative(),
  out: z.number().nonnegative(),
});
export type CostPerMTok = z.infer<typeof CostPerMTokSchema>;

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Optional time-window discount applied on top of the effective per-model
 * pricing. The window may wrap midnight (e.g. 22:00 -> 08:00); times are
 * evaluated in `timezone` (IANA name, default UTC). `factor` multiplies both
 * input and output prices (e.g. 0.5 = 50% off).
 */
export const NightDiscountSchema = z.object({
  start: z.string().regex(TIME_OF_DAY_RE, "Expected HH:MM (24h) time"),
  end: z.string().regex(TIME_OF_DAY_RE, "Expected HH:MM (24h) time"),
  factor: z.number().nonnegative().max(1),
  timezone: z.string().min(1).optional(),
});
export type NightDiscount = z.infer<typeof NightDiscountSchema>;

/**
 * Optional per-model pricing block. `override` replaces the base costPerMTok;
 * `nightDiscount` applies a time-based factor on top; `version` is recorded in
 * trace/report pricing metadata for auditing.
 */
export const ModelPricingConfigSchema = z.object({
  override: CostPerMTokSchema.optional(),
  nightDiscount: NightDiscountSchema.optional(),
  version: z.string().min(1).optional(),
});
export type ModelPricingConfig = z.infer<typeof ModelPricingConfigSchema>;

/**
 * Default cache-hit price ratio d = cache-hit price / miss price.
 * DeepSeek ~1/50 (0.02), OpenAI ~1/2 (0.5), Claude ~1/10 (0.1),
 * Qwen implicit caching ~1/5 (0.2). 1/50 matches the scheduler's historical
 * 49x payback factor.
 */
export const DEFAULT_CACHE_HIT_RATIO = 1 / 50;

/**
 * Default cache-write premium w per cached token relative to the miss price.
 * Implicit caching has no write premium (0); explicit caching conventions:
 * 5-minute TTL ~0.25, 1-hour TTL ~1.0.
 */
export const DEFAULT_CACHE_WRITE_PREMIUM = 0;

export const ModelCapabilitiesConfigSchema = z.object({
  tools: z.boolean().default(true),
  structuredOutput: z.boolean().default(true),
  streaming: z.boolean().optional(),
  modalities: z.array(z.string()).optional(),
});

/**
 * Named provider credentials. Only environment variable names are stored here;
 * secrets stay in the environment (or a gitignored .env).
 */
export const ProviderConfigSchema = z.object({
  /** Optional for providers with a fixed official endpoint (e.g. anthropic). */
  baseUrlEnv: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/** Built-in provider identifiers kept for backward compatibility. */
export const BUILTIN_PROVIDERS = ["openai-compatible", "anthropic", "fake"] as const;

/** Default API key env var name per built-in provider protocol. */
export function defaultApiKeyEnv(provider: string): string {
  return provider === "anthropic" ? "ANTHROPIC_API_KEY" : "LW_API_KEY";
}

/** Default base URL env var name per built-in provider protocol (anthropic has an official default endpoint). */
export function defaultBaseUrlEnv(provider: string): string | undefined {
  return provider === "anthropic" ? undefined : "LW_BASE_URL";
}

export const ModelConfigSchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1).default("openai-compatible"),
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  model: z.string().min(1),
  contextWindow: z.number().int().positive().default(128_000),
  maxOutputTokens: z.number().int().positive().optional(),
  costPerMTok: CostPerMTokSchema,
  /** Shorthand override for costPerMTok (external pricing override wins). */
  costOverride: CostPerMTokSchema.optional(),
  /** Optional night/time discount applied to the effective price. */
  nightDiscount: NightDiscountSchema.optional(),
  /** Optional structured pricing block (override/nightDiscount/version). */
  pricing: ModelPricingConfigSchema.optional(),
  /** Optional pricing version label recorded in traces/reports for audit. */
  pricingVersion: z.string().min(1).optional(),
  /** Effective pricing provenance (set by external override application). */
  pricingSource: z.enum(["models.yaml", "override-file"]).optional(),
  /**
   * Cache-hit price ratio d = cache-hit price / miss price.
   * Optional; defaults to 1/50 (0.02) when omitted. See
   * DEFAULT_CACHE_HIT_RATIO for provider-specific conventions.
   */
  cacheHitRatio: z.number().positive().max(1).optional(),
  /**
   * Explicit cache-write premium w per cached token relative to miss price.
   * Optional; defaults to 0 (implicit caching). 5m TTL ~0.25, 1h TTL ~1.0.
   */
  cacheWritePremium: z.number().nonnegative().optional(),
  capabilities: ModelCapabilitiesConfigSchema.default({ tools: true, structuredOutput: true }),
  latencyP95Ms: z.number().positive().optional(),
  tier: z.enum(["strong", "medium", "cheap"]).optional(),
  notes: z.string().optional(),
  /** Max attempts (including the first) for retryable HTTP failures. */
  retryMaxAttempts: z.number().int().min(1).optional(),
  /** Explicit total timeout per underlying model call attempt in milliseconds. */
  timeoutMs: z.number().int().positive().optional(),
  /**
   * Adaptive per-attempt timeout for long-context requests (default true when
   * timeoutMs / LW_MODEL_TIMEOUT_MS is not explicitly set). Ignored when an
   * explicit timeout is configured.
   */
  adaptiveTimeout: z.boolean().optional(),
  /**
   * Total wall-clock budget (ms) across attempts + backoff for one model call
   * (default 600000). Prevents retrying full timeouts beyond the budget.
   */
  maxCallDurationMs: z.number().int().positive().optional(),
  /** Timeout for establishing a connection (waiting for response headers). */
  connectTimeoutMs: z.number().int().positive().optional(),
  /** Consecutive provider failures before the circuit breaker opens. */
  circuitBreakerFailureThreshold: z.number().int().min(1).optional(),
  /** How long the circuit breaker stays open before half-open probing (ms). */
  circuitBreakerCooldownMs: z.number().int().nonnegative().optional(),
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

const ModelsConfigObjectSchema = z.object({
  providers: z.record(z.string(), ProviderConfigSchema).default({}),
  models: z.array(ModelConfigSchema).min(1),
});

export const ModelsConfigSchema = ModelsConfigObjectSchema.superRefine((config, ctx) => {
  config.models.forEach((model, index) => {
    const isBuiltin = (BUILTIN_PROVIDERS as readonly string[]).includes(model.provider);
    if (!isBuiltin && !Object.hasOwn(config.providers, model.provider)) {
      ctx.addIssue({
        code: "custom",
        path: ["models", index, "provider"],
        message: `Model "${model.id}" references unknown provider "${model.provider}". Define it under providers: or use a built-in provider (${BUILTIN_PROVIDERS.join(", ")}).`,
      });
    }
  });
}).transform((config) => ({
  ...config,
  // Normalize named providers into each model's effective env var names so
  // downstream code can resolve credentials without threading providers around.
  models: config.models.map((model) => {
    const provider = config.providers[model.provider];
    if (!provider) return model;
    return {
      ...model,
      ...(provider.baseUrlEnv !== undefined ? { baseUrlEnv: provider.baseUrlEnv } : {}),
      apiKeyEnv: provider.apiKeyEnv,
    };
  }),
}));
export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

export function loadModelsConfig(filePath: string): ModelsConfig {
  const raw = YAML.parse(fs.readFileSync(filePath, "utf8"));
  return ModelsConfigSchema.parse(raw);
}

export function findModelConfig(config: ModelsConfig, modelId: string): ModelConfig {
  const found = config.models.find((m) => m.id === modelId);
  if (!found) {
    throw new Error(
      `Unknown model id "${modelId}". Configured: ${config.models.map((m) => m.id).join(", ")}`,
    );
  }
  return found;
}

export interface ModelAvailability {
  available: boolean;
  provider: string;
  baseUrlEnv?: string;
  apiKeyEnv?: string;
  missingEnv: string[];
}

export interface AvailabilityOptions {
  fake?: boolean;
  cassetteMode?: "record" | "replay" | "passthrough";
}

/**
 * Check whether a model has the environment variables it needs to run live.
 * Fake mode, the built-in fake provider, and cassette replay need no credentials.
 */
export function getModelAvailability(
  model: ModelConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: AvailabilityOptions = {},
): ModelAvailability {
  const baseUrlEnv = model.baseUrlEnv ?? defaultBaseUrlEnv(model.provider);
  const apiKeyEnv = model.apiKeyEnv ?? defaultApiKeyEnv(model.provider);
  if (options.fake || model.provider === "fake" || options.cassetteMode === "replay") {
    return {
      available: true,
      provider: model.provider,
      ...(baseUrlEnv !== undefined ? { baseUrlEnv } : {}),
      apiKeyEnv,
      missingEnv: [],
    };
  }
  const missingEnv: string[] = [];
  if (baseUrlEnv !== undefined && !env[baseUrlEnv]?.trim()) missingEnv.push(baseUrlEnv);
  if (!env[apiKeyEnv]?.trim()) missingEnv.push(apiKeyEnv);
  return {
    available: missingEnv.length === 0,
    provider: model.provider,
    ...(baseUrlEnv !== undefined ? { baseUrlEnv } : {}),
    apiKeyEnv,
    missingEnv,
  };
}

export interface UnavailableModelInfo {
  model: ModelConfig;
  availability: ModelAvailability;
}

export interface ModelPartition {
  available: ModelConfig[];
  unavailable: UnavailableModelInfo[];
}

export function partitionAvailableModels(
  models: ModelConfig[],
  env: NodeJS.ProcessEnv = process.env,
  options: AvailabilityOptions = {},
): ModelPartition {
  const available: ModelConfig[] = [];
  const unavailable: UnavailableModelInfo[] = [];
  for (const model of models) {
    const availability = getModelAvailability(model, env, options);
    if (availability.available) available.push(model);
    else unavailable.push({ model, availability });
  }
  return { available, unavailable };
}

export function formatMissingCredentials(unavailable: UnavailableModelInfo[]): string {
  return unavailable
    .map(
      ({ model, availability }) =>
        `${model.id} (provider ${availability.provider}; missing ${availability.missingEnv.join(", ")})`,
    )
    .join("; ");
}

export function allModelsUnavailableMessage(unavailable: UnavailableModelInfo[]): string {
  return `No usable models: all configured models are missing credentials. ${formatMissingCredentials(unavailable)}. Set the missing environment variables (see .env.example) or enable LW_FAKE_MODEL=1 for offline demo mode.`;
}

export function resolveModelsConfigPath(rootDir: string): string {
  return path.join(rootDir, "models", "models.yaml");
}
