/**
 * Reliability primitives for real model HTTP calls: error translation,
 * abortable sleep/backoff, and a cross-adapter circuit breaker registry.
 */

export const DEFAULT_RETRY_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 8000;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
/** Context size (estimated input tokens) at or below which the base timeout is used. */
export const DEFAULT_ADAPTIVE_TIMEOUT_THRESHOLD_TOKENS = 32_000;
/** Maximum factor applied to the base timeout for very long contexts. */
export const DEFAULT_ADAPTIVE_TIMEOUT_MAX_MULTIPLIER = 4;
/** Total wall-clock budget (ms) across all attempts + backoff for one model call. */
export const DEFAULT_MAX_CALL_DURATION_MS = 600_000;
/** Timeout escalation factor used when retrying after a timeout (slow generation). */
export const DEFAULT_TIMEOUT_RETRY_MULTIPLIER = 1.5;

export type ModelErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "network"
  | "aborted"
  | "circuit_open"
  | "unknown";

export interface ModelHttpErrorOptions {
  statusCode?: number;
  retryable: boolean;
  code: ModelErrorCode;
  retryAfterMs?: number;
  cause?: unknown;
  attempts?: number;
  providerId?: string;
}

/** Normalized error thrown by model adapters after translation. */
export class ModelHttpError extends Error {
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly code: ModelErrorCode;
  readonly retryAfterMs?: number;
  readonly attempts?: number;
  readonly providerId?: string;

  constructor(message: string, options: ModelHttpErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ModelHttpError";
    this.statusCode = options.statusCode;
    this.retryable = options.retryable;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
    this.attempts = options.attempts;
    this.providerId = options.providerId;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** Best-effort extraction of an HTTP status code from provider/SDK errors. */
export function extractStatusCode(error: unknown): number | undefined {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): number | undefined => {
    if (depth > 4 || value === null || value === undefined || seen.has(value)) return undefined;
    seen.add(value);
    const rec = asRecord(value);
    if (!rec) return undefined;
    const direct = firstNumber(
      rec.statusCode,
      rec.status,
      asRecord(rec.data)?.statusCode,
      asRecord(rec.response)?.status,
      asRecord(rec.cause)?.statusCode,
      asRecord(rec.lastError)?.statusCode,
    );
    if (direct !== undefined) return direct;
    for (const key of ["cause", "lastError", "data", "response"]) {
      const nested = visit(rec[key], depth + 1);
      if (nested !== undefined) return nested;
    }
    const message = typeof rec.message === "string" ? rec.message : "";
    const fromMessage = /\b(?:status(?:\s+code)?\s*:?\s*)?([45]\d\d)\b/i.exec(message);
    if (fromMessage?.[1]) return Number(fromMessage[1]);
    return undefined;
  };
  return visit(error, 0);
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  if (typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get: (key: string) => string | null }).get(lower);
    return value ?? undefined;
  }
  const rec = asRecord(headers);
  if (!rec) return undefined;
  for (const [key, value] of Object.entries(rec)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  }
  return undefined;
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfterMs(
  value: string | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - nowMs);
}

export function extractRetryAfterMs(error: unknown, nowMs = Date.now()): number | undefined {
  const rec = asRecord(error);
  if (!rec) return undefined;
  const candidates = [
    rec.responseHeaders,
    asRecord(rec.data)?.responseHeaders,
    asRecord(rec.response)?.headers,
    asRecord(rec.cause)?.responseHeaders,
  ];
  for (const headers of candidates) {
    const parsed = parseRetryAfterMs(headerValue(headers, "retry-after"), nowMs);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

const NETWORK_PATTERNS = [
  /econnreset/i,
  /econnrefused/i,
  /etimedout/i,
  /epipe/i,
  /enotfound/i,
  /eai_again/i,
  /ehostunreach/i,
  /enetunreach/i,
  /und_err/i,
  /fetch failed/i,
  /socket hang up/i,
  /connection reset/i,
  /network/i,
  /terminated/i,
  /other side closed/i,
];

const TIMEOUT_PATTERNS = [/timed?\s?out/i, /timeout/i, /ETIMEDOUT/i];

function detailOf(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const rec = asRecord(current);
    if (!rec) {
      parts.push(String(current));
      break;
    }
    const message = typeof rec.message === "string" ? rec.message : undefined;
    const code = typeof rec.code === "string" ? rec.code : undefined;
    if (message && !parts.some((part) => part.includes(message))) parts.push(message);
    if (code && !parts.some((part) => part.includes(code))) parts.push(code);
    const responseBody = typeof rec.responseBody === "string" ? rec.responseBody : undefined;
    if (
      responseBody &&
      responseBody.length > 0 &&
      !parts.some((part) => part.includes(responseBody.slice(0, 40)))
    ) {
      parts.push(responseBody.slice(0, 200));
    }
    current = rec.cause;
  }
  return (parts.join(" — ") || String(error)).trim();
}

function isAbortLike(error: unknown): boolean {
  const rec = asRecord(error);
  const name = typeof rec?.name === "string" ? rec.name : "";
  const message = typeof rec?.message === "string" ? rec.message : "";
  return name === "AbortError" || /aborted|abort signal/i.test(message);
}

function hasNonRetryableSdkName(error: unknown): boolean {
  const name = asRecord(error)?.name;
  if (typeof name !== "string") return false;
  return /NoObjectGenerated|TypeValidation|InvalidPrompt|InvalidArgument|NoSuchTool/i.test(name);
}

/**
 * Convert raw HTTP / network / SDK errors into a readable ModelHttpError that
 * preserves the original status code and records whether it is retryable.
 */
export function translateModelError(error: unknown, providerId?: string): ModelHttpError {
  if (error instanceof ModelHttpError) return error;
  const prefix = providerId ? `Model provider "${providerId}"` : "Model request";
  const statusCode = extractStatusCode(error);
  const detail = detailOf(error);
  const retryAfterMs = extractRetryAfterMs(error);

  if (statusCode !== undefined) {
    if (statusCode === 401) {
      return new ModelHttpError(
        `${prefix} rejected the API key (401 unauthorized; invalid API key): check the configured API key env var. ${detail}`,
        { statusCode, retryable: false, code: "unauthorized", cause: error, providerId },
      );
    }
    if (statusCode === 403) {
      return new ModelHttpError(
        `${prefix} forbidden (403): access to the model or endpoint is denied. ${detail}`,
        { statusCode, retryable: false, code: "forbidden", cause: error, providerId },
      );
    }
    if (statusCode === 404) {
      return new ModelHttpError(
        `${prefix} model not found (404): check the configured model name and base URL. ${detail}`,
        { statusCode, retryable: false, code: "not_found", cause: error, providerId },
      );
    }
    if (statusCode === 429) {
      const retryNote =
        retryAfterMs !== undefined ? ` Retry-After=${Math.ceil(retryAfterMs / 1000)}s.` : "";
      return new ModelHttpError(
        `${prefix} rate limited (429): too many requests; back off and retry.${retryNote} ${detail}`,
        {
          statusCode,
          retryable: true,
          code: "rate_limited",
          retryAfterMs,
          cause: error,
          providerId,
        },
      );
    }
    if (statusCode === 408) {
      return new ModelHttpError(`${prefix} request timeout (408). ${detail}`, {
        statusCode,
        retryable: true,
        code: "timeout",
        cause: error,
        providerId,
      });
    }
    if (statusCode >= 500) {
      return new ModelHttpError(
        `${prefix} server error (${statusCode}): upstream provider error, safe to retry. ${detail}`,
        { statusCode, retryable: true, code: "server_error", cause: error, providerId },
      );
    }
    if (statusCode >= 400) {
      return new ModelHttpError(`${prefix} request rejected (${statusCode}). ${detail}`, {
        statusCode,
        retryable: false,
        code: "unknown",
        cause: error,
        providerId,
      });
    }
  }

  if (hasNonRetryableSdkName(error)) {
    return new ModelHttpError(`${prefix} returned an invalid response. ${detail}`, {
      statusCode,
      retryable: false,
      code: "unknown",
      cause: error,
      providerId,
    });
  }

  if (isAbortLike(error)) {
    return new ModelHttpError(`${prefix} was aborted. ${detail}`, {
      statusCode,
      retryable: false,
      code: "aborted",
      cause: error,
      providerId,
    });
  }

  const message = detail;
  if (TIMEOUT_PATTERNS.some((pattern) => pattern.test(message))) {
    return new ModelHttpError(`${prefix} timed out. ${message}`, {
      statusCode,
      retryable: true,
      code: "timeout",
      cause: error,
      providerId,
    });
  }
  if (NETWORK_PATTERNS.some((pattern) => pattern.test(message))) {
    return new ModelHttpError(`${prefix} network error. ${message}`, {
      statusCode,
      retryable: true,
      code: "network",
      cause: error,
      providerId,
    });
  }
  const explicitRetryable = asRecord(error)?.isRetryable;
  const retryable = explicitRetryable === true;
  return new ModelHttpError(`${prefix} failed: ${message}`, {
    statusCode,
    retryable,
    code: retryable ? "network" : "unknown",
    cause: error,
    providerId,
  });
}

export function isRetryableError(error: unknown): boolean {
  return translateModelError(error).retryable;
}

export function createTimeoutError(timeoutMs: number, providerId?: string): ModelHttpError {
  const prefix = providerId ? `Model provider "${providerId}"` : "Model request";
  return new ModelHttpError(
    `${prefix} timed out after ${timeoutMs}ms (timeoutMs=${timeoutMs}); request aborted.`,
    { retryable: true, code: "timeout", providerId },
  );
}

export function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(
    typeof reason === "string" && reason.length > 0 ? reason : "Model call aborted by signal",
  );
  error.name = "AbortError";
  return error;
}

export function createCircuitOpenError(
  key: string,
  failureCount: number,
  retryAfterMs: number,
): ModelHttpError {
  return new ModelHttpError(
    `Circuit breaker open for "${key}" after ${failureCount} consecutive failures; fast-failing (retry in ${Math.ceil(retryAfterMs / 1000)}s).`,
    { retryable: false, code: "circuit_open", providerId: key, attempts: 0 },
  );
}

/** Abortable sleep used for retry backoff. Rejects immediately if signal aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(createAbortError(signal));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface BackoffOptions {
  attempt: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterMs?: number;
  random?: () => number;
}

/** Exponential backoff with full jitter, honoring Retry-After when provided. */
export function computeBackoffDelayMs(options: BackoffOptions): number {
  const base = options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const max = options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const exp = Math.min(max, base * 2 ** Math.max(0, options.attempt - 1));
  const random = options.random ?? Math.random;
  const jitter = exp * (0.5 + random() * 0.5);
  const jittered = Math.min(max, Math.max(0, Math.round(jitter)));
  if (options.retryAfterMs !== undefined) {
    return Math.min(max, Math.max(jittered, Math.round(options.retryAfterMs)));
  }
  return jittered;
}

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
}

export interface CircuitStateSnapshot {
  key: string;
  state: "closed" | "open" | "half-open";
  consecutiveFailures: number;
  openedAt?: number;
  retryAfterMs?: number;
}

/** Per-provider circuit breaker: opens after N consecutive failures for a cooldown. */
export class CircuitBreaker {
  readonly key: string;
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  private readonly now: () => number;
  private consecutiveFailures = 0;
  private openedAt?: number;
  private halfOpenProbeInFlight = false;

  constructor(key: string, options: CircuitBreakerOptions = {}) {
    this.key = key;
    this.failureThreshold = options.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  get state(): "closed" | "open" | "half-open" {
    if (this.openedAt === undefined) return "closed";
    return this.now() - this.openedAt >= this.cooldownMs ? "half-open" : "open";
  }

  /** Returns whether a request may proceed, plus retryAfterMs when open. */
  check(): { allowed: boolean; retryAfterMs?: number; state: CircuitStateSnapshot["state"] } {
    const state = this.state;
    if (state === "closed") return { allowed: true, state };
    if (state === "open") {
      const elapsed = this.now() - (this.openedAt ?? this.now());
      return { allowed: false, retryAfterMs: Math.max(0, this.cooldownMs - elapsed), state };
    }
    // half-open: allow a single probe
    if (this.halfOpenProbeInFlight) {
      return { allowed: false, retryAfterMs: 0, state };
    }
    this.halfOpenProbeInFlight = true;
    return { allowed: true, state };
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAt = undefined;
    this.halfOpenProbeInFlight = false;
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    this.halfOpenProbeInFlight = false;
    if (this.openedAt !== undefined) {
      // Probe failed while half-open: restart the cooldown window.
      this.openedAt = this.now();
      return;
    }
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openedAt = this.now();
    }
  }

  /** Release a half-open probe slot without recording a success or failure. */
  releaseProbe(): void {
    this.halfOpenProbeInFlight = false;
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.openedAt = undefined;
    this.halfOpenProbeInFlight = false;
  }

  snapshot(): CircuitStateSnapshot {
    const state = this.state;
    return {
      key: this.key,
      state,
      consecutiveFailures: this.consecutiveFailures,
      openedAt: this.openedAt,
      retryAfterMs:
        state === "open" && this.openedAt !== undefined
          ? Math.max(0, this.cooldownMs - (this.now() - this.openedAt))
          : undefined,
    };
  }
}

/** Registry shared across adapters so breaker state is per provider/config key. */
export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly now?: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now;
  }

  get(key: string, options: CircuitBreakerOptions = {}): CircuitBreaker {
    const existing = this.breakers.get(key);
    if (existing) return existing;
    const breaker = new CircuitBreaker(key, {
      failureThreshold: options.failureThreshold,
      cooldownMs: options.cooldownMs,
      now: options.now ?? this.now,
    });
    this.breakers.set(key, breaker);
    return breaker;
  }

  peek(key: string): CircuitBreaker | undefined {
    return this.breakers.get(key);
  }

  reset(key?: string): void {
    if (key === undefined) {
      this.breakers.clear();
      return;
    }
    this.breakers.delete(key);
  }

  keys(): string[] {
    return [...this.breakers.keys()];
  }
}

/** Process-wide registry used by AiSdkAdapter/factory; reset in tests as needed. */
export const defaultCircuitBreakerRegistry = new CircuitBreakerRegistry();

export function resetCircuitBreakers(key?: string): void {
  defaultCircuitBreakerRegistry.reset(key);
}

export interface CircuitBreakerConfigLike {
  provider: string;
  baseUrlEnv?: string;
  id?: string;
}

/** Stable breaker key per provider configuration (shared by all models on it). */
export function circuitBreakerKey(config: CircuitBreakerConfigLike): string {
  return `${config.provider}:${config.baseUrlEnv ?? "LW_BASE_URL"}`;
}

export function isCircuitBreakerOpen(
  config: CircuitBreakerConfigLike,
  registry: CircuitBreakerRegistry = defaultCircuitBreakerRegistry,
): { open: boolean; retryAfterMs?: number } {
  const key = circuitBreakerKey(config);
  const breaker = registry.peek(key);
  if (!breaker) return { open: false };
  // Use a snapshot so inspection never consumes the half-open probe.
  const snap = breaker.snapshot();
  return snap.state === "open" ? { open: true, retryAfterMs: snap.retryAfterMs } : { open: false };
}

export function envInt(
  env: NodeJS.ProcessEnv | undefined,
  name: string,
  min = 0,
): number | undefined {
  const raw = env?.[name]?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) return undefined;
  return parsed;
}

export function envBool(env: NodeJS.ProcessEnv | undefined, name: string): boolean | undefined {
  const raw = env?.[name]?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return undefined;
}

export interface AdaptiveTimeoutOptions {
  /** Estimated input tokens for the request (system + tools + messages). */
  contextTokens: number;
  /** Base timeout applied to normal-sized contexts (default 60000ms). */
  baseTimeoutMs?: number;
  /** Context size at or below which the base timeout is used. */
  thresholdTokens?: number;
  /** Maximum multiplier applied to the base timeout for long contexts. */
  maxMultiplier?: number;
  /** Explicit per-attempt timeout (config or LW_MODEL_TIMEOUT_MS); always wins. */
  explicitTimeoutMs?: number;
  /** Set false to disable adaptive scaling (explicit fixed base timeout). */
  adaptive?: boolean;
}

export interface ResolvedCallTimeout {
  timeoutMs: number;
  /** True when the timeout was raised above the base because of long context. */
  adaptive: boolean;
  contextTokens: number;
}

/** Scale the base timeout up for long-context requests, bounded by maxMultiplier. */
export function computeAdaptiveTimeoutMs(options: {
  contextTokens: number;
  baseTimeoutMs?: number;
  thresholdTokens?: number;
  maxMultiplier?: number;
}): number {
  const base = options.baseTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const threshold = options.thresholdTokens ?? DEFAULT_ADAPTIVE_TIMEOUT_THRESHOLD_TOKENS;
  const maxMultiplier = options.maxMultiplier ?? DEFAULT_ADAPTIVE_TIMEOUT_MAX_MULTIPLIER;
  const tokens = Math.max(0, options.contextTokens);
  if (base <= 0 || threshold <= 0 || tokens <= threshold) return base;
  const multiplier = Math.min(maxMultiplier, tokens / threshold);
  return Math.max(base, Math.ceil(base * multiplier));
}

/**
 * Resolve the per-attempt timeout for a model call. Explicit config/env
 * timeout always wins; otherwise (adaptive enabled by default) long-context
 * requests get a proportionally wider timeout so 85k-token generations are not
 * aborted at a fixed 60s.
 */
export function resolveCallTimeoutMs(options: AdaptiveTimeoutOptions): ResolvedCallTimeout {
  const contextTokens = Math.max(0, Math.round(options.contextTokens));
  const base = options.baseTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const explicit = options.explicitTimeoutMs;
  // An explicit timeout (model config or LW_MODEL_TIMEOUT_MS) is used as-is
  // unless adaptive scaling was explicitly enabled on top of it.
  if (explicit !== undefined && options.adaptive !== true) {
    return { timeoutMs: explicit, adaptive: false, contextTokens };
  }
  const effectiveBase = explicit ?? base;
  if (options.adaptive === false) {
    return { timeoutMs: effectiveBase, adaptive: false, contextTokens };
  }
  const timeoutMs = computeAdaptiveTimeoutMs({
    contextTokens,
    baseTimeoutMs: effectiveBase,
    ...(options.thresholdTokens !== undefined ? { thresholdTokens: options.thresholdTokens } : {}),
    ...(options.maxMultiplier !== undefined ? { maxMultiplier: options.maxMultiplier } : {}),
  });
  return { timeoutMs, adaptive: timeoutMs > effectiveBase, contextTokens };
}

/** Timeout for a retry after a timeout failure (slow generation gets more room). */
export function computeTimeoutRetryMs(previousTimeoutMs: number, maxTimeoutMs: number): number {
  const escalated = Math.round(previousTimeoutMs * DEFAULT_TIMEOUT_RETRY_MULTIPLIER);
  return Math.max(previousTimeoutMs, Math.min(maxTimeoutMs, escalated));
}
