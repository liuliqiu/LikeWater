import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ModelConfig, ModelHttpError as ModelHttpErrorType } from "../src/index.js";
import {
  AiSdkAdapter,
  abortableSleep,
  CircuitBreaker,
  CircuitBreakerRegistry,
  computeAdaptiveTimeoutMs,
  computeBackoffDelayMs,
  computeTimeoutRetryMs,
  DEFAULT_ADAPTIVE_TIMEOUT_THRESHOLD_TOKENS,
  DEFAULT_TIMEOUT_MS,
  ModelHttpError,
  parseRetryAfterMs,
  resolveCallTimeoutMs,
  translateModelError,
} from "../src/index.js";

type FetchArgs = Parameters<typeof globalThis.fetch>;
type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function baseConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: "mock-strong",
    provider: "openai-compatible",
    baseUrlEnv: "LW_TEST_BASE_URL",
    apiKeyEnv: "LW_TEST_API_KEY",
    model: "mock-model",
    contextWindow: 128000,
    costPerMTok: { in: 2, out: 4 },
    capabilities: { tools: true, structuredOutput: true },
    tier: "strong",
    ...overrides,
  };
}

const ENV = { LW_TEST_BASE_URL: "http://test.local/v1", LW_TEST_API_KEY: "dummy-key" };

function okResponse(content = "hello"): Response {
  const payload = {
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(
  status: number,
  body: unknown = { error: { message: `err ${status}` } },
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeAdapter(
  responses: Array<
    Response | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
  >,
  options: {
    config?: Partial<ModelConfig>;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    registry?: CircuitBreakerRegistry;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  let call = 0;
  const fetchMock = vi.fn<FetchImpl>(async (_input, init) => {
    const entry = responses[Math.min(call, responses.length - 1)];
    call += 1;
    if (typeof entry === "function") return entry(_input, init);
    if (!entry) throw new Error("no mock response");
    return entry.clone();
  });
  const sleeps: number[] = [];
  const sleep =
    options.sleep ??
    (async (ms: number) => {
      sleeps.push(ms);
    });
  const adapter = new AiSdkAdapter(baseConfig(options.config), options.env ?? ENV, {
    fetch: fetchMock as unknown as typeof globalThis.fetch,
    sleep,
    random: () => 0.5,
    circuitBreakerRegistry: options.registry ?? new CircuitBreakerRegistry(),
  });
  return { adapter, fetchMock, sleeps };
}

const REQ = { messages: [{ role: "user" as const, content: "hi" }], temperature: 0 };

describe("error translation", () => {
  it("translates HTTP statuses into readable messages preserving status codes", () => {
    const cases: Array<[number, RegExp, string]> = [
      [401, /invalid API key/i, "unauthorized"],
      [403, /forbidden/i, "forbidden"],
      [404, /model not found/i, "not_found"],
      [429, /rate limited/i, "rate_limited"],
      [500, /server error/i, "server_error"],
      [503, /server error/i, "server_error"],
    ];
    for (const [status, pattern, code] of cases) {
      const err = translateModelError({ statusCode: status, message: "raw", responseHeaders: {} });
      expect(err).toBeInstanceOf(ModelHttpError);
      expect(err.statusCode).toBe(status);
      expect(err.code).toBe(code);
      expect(err.message).toMatch(pattern);
    }
    expect(translateModelError({ statusCode: 429 }).retryable).toBe(true);
    expect(translateModelError({ statusCode: 500 }).retryable).toBe(true);
    expect(translateModelError({ statusCode: 401 }).retryable).toBe(false);
    expect(translateModelError({ statusCode: 404 }).retryable).toBe(false);
  });

  it("notes Retry-After on 429 and parses seconds/date values", () => {
    expect(parseRetryAfterMs("2")).toBe(2000);
    expect(parseRetryAfterMs("")).toBeUndefined();
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:28:00 GMT", 0)).toBeGreaterThan(0);
    const err = translateModelError({
      statusCode: 429,
      responseHeaders: { "retry-after": "3" },
      message: "too many",
    });
    expect(err.retryAfterMs).toBe(3000);
    expect(err.message).toMatch(/Retry-After=3s/);
  });

  it("translates network and timeout errors to retryable errors", () => {
    const network = translateModelError(new Error("fetch failed: ECONNRESET"));
    expect(network.code).toBe("network");
    expect(network.retryable).toBe(true);
    const timeout = translateModelError(new Error("request timed out"));
    expect(timeout.code).toBe("timeout");
    expect(timeout.retryable).toBe(true);
  });

  it("computes exponential backoff with jitter and honors Retry-After", () => {
    const base = computeBackoffDelayMs({ attempt: 1, baseDelayMs: 100, random: () => 0.5 });
    const next = computeBackoffDelayMs({ attempt: 2, baseDelayMs: 100, random: () => 0.5 });
    expect(next).toBeGreaterThan(base);
    expect(
      computeBackoffDelayMs({ attempt: 1, baseDelayMs: 100, retryAfterMs: 2000, random: () => 0 }),
    ).toBe(2000);
  });
});

describe("AiSdkAdapter retries and backoff", () => {
  it("retries 429 and succeeds, reporting attempt count and retry hook", async () => {
    const { adapter, fetchMock, sleeps } = makeAdapter([
      errorResponse(429),
      errorResponse(429),
      okResponse("recovered"),
    ]);
    const retries: Array<{
      attempt: number;
      delayMs: number;
      statusCode?: number;
      reason?: string;
    }> = [];
    const response = await adapter.call(REQ, undefined, {
      onRetry: (info) => retries.push(info),
    });
    expect(response.text).toBe("recovered");
    expect(response.attempts).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
    expect(retries).toHaveLength(2);
    expect(retries[0]?.attempt).toBe(1);
    expect(retries[0]?.statusCode).toBe(429);
    expect(retries[0]?.reason).toMatch(/rate limited/i);
    expect(retries[1]?.attempt).toBe(2);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0]);
  });

  it("retries 5xx until exhausted then throws a translated server error", async () => {
    const { adapter, fetchMock, sleeps } = makeAdapter(
      [errorResponse(503), errorResponse(503), errorResponse(502)],
      { config: { retryMaxAttempts: 3 } },
    );
    let caught: unknown;
    try {
      await adapter.call(REQ);
    } catch (error) {
      caught = error;
    }
    const err = caught as ModelHttpErrorType;
    expect(err).toBeInstanceOf(ModelHttpError);
    expect(err.statusCode).toBe(502);
    expect(err.code).toBe("server_error");
    expect(err.message).toMatch(/server error/i);
    expect(err.attempts).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
  });

  it("does not retry 401 and surfaces an invalid API key message", async () => {
    const { adapter, fetchMock, sleeps } = makeAdapter([errorResponse(401)]);
    await expect(adapter.call(REQ)).rejects.toMatchObject({
      statusCode: 401,
      retryable: false,
      attempts: 1,
      message: expect.stringMatching(/invalid API key/i),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toHaveLength(0);
  });

  it("translates 404 into model not found without retrying", async () => {
    const { adapter, fetchMock } = makeAdapter([errorResponse(404)]);
    await expect(adapter.call(REQ)).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringMatching(/model not found/i),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries generateObject on 429 and reports attempts", async () => {
    const schema = z.object({ answer: z.number() });
    const json = JSON.stringify({ answer: 42 });
    const { adapter, fetchMock } = makeAdapter([errorResponse(429), okResponse(json)]);
    const result = await adapter.generateObject(REQ, schema);
    expect(result.object).toEqual({ answer: 42 });
    expect(result.response.attempts).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("AiSdkAdapter timeout and abort", () => {
  it("aborts a hanging request after timeoutMs and reports a readable timeout error", async () => {
    const hanging: FetchImpl = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    const { adapter, fetchMock } = makeAdapter([hanging], {
      config: { timeoutMs: 25, retryMaxAttempts: 1 },
    });
    const started = Date.now();
    await expect(adapter.call(REQ)).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringMatching(/timed out after 25ms/i),
    });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("defaults connectTimeoutMs to timeoutMs instead of capping at 60s", async () => {
    vi.useFakeTimers();
    try {
      const hanging: FetchImpl = (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      const { adapter, fetchMock } = makeAdapter([hanging], {
        config: { timeoutMs: 300_000, retryMaxAttempts: 1 },
      });
      let settled = false;
      const call = adapter.call(REQ).finally(() => {
        settled = true;
      });
      const expectation = expect(call).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringMatching(/timed out after 300000ms/i),
      });
      await vi.advanceTimersByTimeAsync(60_001);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(300_000);
      await expectation;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults connectTimeoutMs to a shorter timeoutMs", async () => {
    vi.useFakeTimers();
    try {
      const hanging: FetchImpl = (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      const { adapter } = makeAdapter([hanging], {
        config: { timeoutMs: 5000, retryMaxAttempts: 1 },
      });
      let settled = false;
      const call = adapter.call(REQ).finally(() => {
        settled = true;
      });
      const expectation = expect(call).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringMatching(/timed out after 5000ms/i),
      });
      await vi.advanceTimersByTimeAsync(4000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1001);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows LW_MODEL_CONNECT_TIMEOUT_MS to explicitly override the default", async () => {
    const hanging: FetchImpl = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    const { adapter } = makeAdapter([hanging], {
      config: { timeoutMs: 300_000, retryMaxAttempts: 1 },
      env: { ...ENV, LW_MODEL_CONNECT_TIMEOUT_MS: "25" },
    });
    await expect(adapter.call(REQ)).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringMatching(/timed out after 25ms/i),
    });
  });

  it("honors an already-aborted caller signal without calling fetch", async () => {
    const { adapter, fetchMock } = makeAdapter([okResponse()]);
    const controller = new AbortController();
    controller.abort();
    await expect(adapter.call(REQ, controller.signal)).rejects.toMatchObject({
      name: expect.any(String),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("abortableSleep rejects promptly when the signal aborts", async () => {
    const controller = new AbortController();
    const promise = abortableSleep(5000, controller.signal);
    controller.abort();
    await expect(promise).rejects.toThrow(/abort/i);
  });
});

describe("circuit breaker", () => {
  it("opens after threshold failures, fast-fails, and resets after cooldown", () => {
    let now = 1000;
    const breaker = new CircuitBreaker("openai-compatible:LW_TEST_BASE_URL", {
      failureThreshold: 3,
      cooldownMs: 30_000,
      now: () => now,
    });
    expect(breaker.check().allowed).toBe(true);
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.state).toBe("closed");
    expect(breaker.check().allowed).toBe(true);
    breaker.recordFailure();
    expect(breaker.state).toBe("open");
    const blocked = breaker.check();
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBe(30_000);
    now += 30_001;
    expect(breaker.state).toBe("half-open");
    expect(breaker.check().allowed).toBe(true);
    breaker.recordSuccess();
    expect(breaker.state).toBe("closed");
  });

  it("shares breaker state across adapters via registry and fast-fails while open", async () => {
    const registry = new CircuitBreakerRegistry();
    const config = { retryMaxAttempts: 1, circuitBreakerCooldownMs: 60_000 };
    const first = makeAdapter([errorResponse(500)], { config, registry });
    for (let i = 0; i < 3; i += 1) {
      await expect(first.adapter.call(REQ)).rejects.toBeInstanceOf(ModelHttpError);
    }
    expect(first.adapter.circuitBreakerState.state).toBe("open");
    expect(registry.peek("openai-compatible:LW_TEST_BASE_URL")?.state).toBe("open");

    const second = makeAdapter([okResponse()], { config, registry });
    await expect(second.adapter.call(REQ)).rejects.toMatchObject({
      code: "circuit_open",
      message: expect.stringMatching(/circuit breaker open/i),
    });
    expect(second.fetchMock).not.toHaveBeenCalled();

    registry.reset();
    const third = makeAdapter([okResponse("back")], { config, registry });
    const response = await third.adapter.call(REQ);
    expect(response.text).toBe("back");
  });
});

describe("adaptive model timeout", () => {
  it("keeps the base timeout for short/ordinary contexts", () => {
    const resolved = resolveCallTimeoutMs({
      contextTokens: 1000,
      baseTimeoutMs: DEFAULT_TIMEOUT_MS,
      adaptive: true,
    });
    expect(resolved.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolved.adaptive).toBe(false);
    expect(
      computeAdaptiveTimeoutMs({
        contextTokens: DEFAULT_ADAPTIVE_TIMEOUT_THRESHOLD_TOKENS,
        baseTimeoutMs: DEFAULT_TIMEOUT_MS,
      }),
    ).toBe(DEFAULT_TIMEOUT_MS);
  });

  it("widens the timeout for long contexts proportional to token estimate and caps it", () => {
    // 85k input tokens: ~2.65x of the 60s base.
    const long = resolveCallTimeoutMs({
      contextTokens: 85_000,
      baseTimeoutMs: 60_000,
      adaptive: true,
    });
    expect(long.adaptive).toBe(true);
    expect(long.timeoutMs).toBeGreaterThan(150_000);
    expect(long.timeoutMs).toBeLessThan(180_000);
    // Capped at maxMultiplier (4x default).
    const huge = computeAdaptiveTimeoutMs({
      contextTokens: 1_000_000,
      baseTimeoutMs: 60_000,
    });
    expect(huge).toBe(240_000);
    // Disabled adaptive falls back to the base timeout.
    expect(
      resolveCallTimeoutMs({
        contextTokens: 200_000,
        baseTimeoutMs: 60_000,
        adaptive: false,
      }).timeoutMs,
    ).toBe(60_000);
  });

  it("honors explicit timeout config/env over adaptive scaling unless explicitly enabled", () => {
    const explicit = resolveCallTimeoutMs({
      contextTokens: 200_000,
      baseTimeoutMs: 60_000,
      explicitTimeoutMs: 45_000,
    });
    expect(explicit).toEqual({ timeoutMs: 45_000, adaptive: false, contextTokens: 200_000 });
    const explicitAdaptive = resolveCallTimeoutMs({
      contextTokens: 200_000,
      explicitTimeoutMs: 30_000,
      adaptive: true,
    });
    expect(explicitAdaptive.timeoutMs).toBe(120_000);
    expect(explicitAdaptive.adaptive).toBe(true);
    // Retry escalation multiplies but respects the cap.
    expect(computeTimeoutRetryMs(60_000, 240_000)).toBe(90_000);
    expect(computeTimeoutRetryMs(200_000, 240_000)).toBe(240_000);
  });

  it("long-context call is not aborted at the fixed 60s default and reports the widened timeout", async () => {
    vi.useFakeTimers();
    try {
      const hanging: FetchImpl = (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      const { adapter, fetchMock } = makeAdapter([hanging], {
        config: { retryMaxAttempts: 1 },
      });
      // ~85k estimated tokens (chars/4).
      const longReq = {
        system: "You are a model.",
        messages: [{ role: "user" as const, content: "x".repeat(340_000) }],
        temperature: 0,
      };
      const attempts: Array<{
        attempt: number;
        timeoutMs: number;
        timeoutAdaptive: boolean;
        contextTokens: number;
        timeoutStage?: string;
      }> = [];
      let settled = false;
      const call = adapter
        .call(longReq, undefined, { onAttempt: (info) => attempts.push(info) })
        .catch((error) => error)
        .finally(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(60_001);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(120_000);
      const error = (await call) as ModelHttpErrorType;
      expect(error.code).toBe("timeout");
      expect(error.message).toMatch(/timed out after \d+ms/);
      const usedMs = Number(/timed out after (\d+)ms/.exec(error.message)?.[1]);
      expect(usedMs).toBeGreaterThan(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.timeoutAdaptive).toBe(true);
      expect(attempts[0]?.contextTokens).toBeGreaterThan(80_000);
      expect(attempts[0]?.timeoutStage).toBe("total");
    } finally {
      vi.useRealTimers();
    }
  });

  it("explicit LW_MODEL_TIMEOUT_MS overrides adaptive scaling for long contexts", async () => {
    vi.useFakeTimers();
    try {
      const hanging: FetchImpl = (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      const { adapter } = makeAdapter([hanging], {
        config: { retryMaxAttempts: 1 },
        env: { ...ENV, LW_MODEL_TIMEOUT_MS: "5000" },
      });
      const longReq = {
        messages: [{ role: "user" as const, content: "x".repeat(340_000) }],
      };
      let settled = false;
      const call = adapter.call(longReq).finally(() => {
        settled = true;
      });
      const expectation = expect(call).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringMatching(/timed out after 5000ms/),
      });
      await vi.advanceTimersByTimeAsync(4000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1001);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fast ordinary call is unchanged: single attempt, base timeout, no adaptive flag", async () => {
    const { adapter, fetchMock } = makeAdapter([okResponse("quick")]);
    const attempts: Array<{ timeoutMs: number; timeoutAdaptive: boolean; outcome: string }> = [];
    const response = await adapter.call(REQ, undefined, {
      onAttempt: (info) => attempts.push(info),
    });
    expect(response.text).toBe("quick");
    expect(response.attempts).toBe(1);
    expect(response.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(response.timeoutAdaptive).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(attempts[0]?.timeoutAdaptive).toBe(false);
    expect(attempts[0]?.outcome).toBe("success");
  });
});

describe("timeout retry budget and attempt tracing", () => {
  it("escalates the timeout on retry after a timeout and reports attempt details", async () => {
    const hanging: FetchImpl = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    const { adapter, fetchMock, sleeps } = makeAdapter([hanging], {
      config: { timeoutMs: 25, retryMaxAttempts: 2, adaptiveTimeout: true },
      env: { ...ENV, LW_MODEL_RETRY_BASE_DELAY_MS: "1" },
    });
    const attempts: Array<{
      attempt: number;
      timeoutMs: number;
      nextTimeoutMs?: number;
      code?: string;
      stopReason?: string;
      retryPlanned?: boolean;
      elapsedMs: number;
    }> = [];
    const retries: Array<{
      attempt: number;
      code?: string;
      timeoutMs?: number;
      nextTimeoutMs?: number;
      elapsedMs?: number;
      contextTokens?: number;
    }> = [];
    await expect(
      adapter.call(REQ, undefined, {
        onAttempt: (info) => attempts.push(info),
        onRetry: (info) => retries.push(info),
      }),
    ).rejects.toMatchObject({ code: "timeout", attempts: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toHaveLength(1);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.attempt).toBe(1);
    expect(attempts[0]?.timeoutMs).toBe(25);
    expect(attempts[0]?.code).toBe("timeout");
    expect(attempts[0]?.retryPlanned).toBe(true);
    const escalated = attempts[0]?.nextTimeoutMs;
    expect(escalated).toBeGreaterThan(25);
    expect(attempts[1]?.timeoutMs).toBe(escalated);
    expect(attempts[1]?.stopReason).toBe("max-attempts");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ attempt: 1, code: "timeout", timeoutMs: 25 });
    expect(retries[0]?.nextTimeoutMs).toBe(escalated);
    expect(retries[0]?.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(retries[0]?.contextTokens).toBeGreaterThan(0);
  });

  it("stops retrying timeouts once the total per-call duration budget is exhausted", async () => {
    const hanging: FetchImpl = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    const { adapter, fetchMock, sleeps } = makeAdapter([hanging], {
      config: {
        timeoutMs: 20,
        retryMaxAttempts: 5,
        maxCallDurationMs: 30,
      },
      env: { ...ENV, LW_MODEL_RETRY_BASE_DELAY_MS: "50" },
    });
    const attempts: Array<{
      attempt: number;
      stopReason?: string;
      retryPlanned?: boolean;
      elapsedMs: number;
    }> = [];
    const started = Date.now();
    await expect(
      adapter.call(REQ, undefined, { onAttempt: (info) => attempts.push(info) }),
    ).rejects.toMatchObject({ code: "timeout", attempts: 1 });
    expect(Date.now() - started).toBeLessThan(2000);
    // Would have retried 4 more times without the per-call budget cap.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toHaveLength(0);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.retryPlanned).toBeUndefined();
    expect(attempts[0]?.stopReason).toBe("call-budget");
  });

  it("caps the next attempt timeout by the remaining call budget", async () => {
    const hanging: FetchImpl = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    const { adapter, fetchMock } = makeAdapter([hanging], {
      config: {
        timeoutMs: 25,
        adaptiveTimeout: true,
        retryMaxAttempts: 3,
        maxCallDurationMs: 120,
      },
      env: { ...ENV, LW_MODEL_RETRY_BASE_DELAY_MS: "1" },
    });
    const attempts: Array<{ attempt: number; timeoutMs: number; nextTimeoutMs?: number }> = [];
    const started = Date.now();
    await expect(
      adapter.call(REQ, undefined, { onAttempt: (info) => attempts.push(info) }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(3);
    expect(attempts.length).toBeLessThanOrEqual(3);
    for (const info of attempts) {
      expect(info.timeoutMs).toBeLessThanOrEqual(120);
    }
    if (attempts.length > 1) {
      expect(attempts[0]?.nextTimeoutMs).toBeLessThanOrEqual(120);
    }
  });

  it("does not retry non-timeout 429 beyond backoff policy and marks onAttempt as non-retryable on failure", async () => {
    const { adapter, fetchMock } = makeAdapter([errorResponse(401)]);
    const attempts: Array<{
      outcome: string;
      code?: string;
      statusCode?: number;
      retryable?: boolean;
      stopReason?: string;
    }> = [];
    await expect(
      adapter.call(REQ, undefined, { onAttempt: (info) => attempts.push(info) }),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      outcome: "error",
      code: "unauthorized",
      statusCode: 401,
      retryable: false,
      stopReason: "non-retryable",
    });
  });
});
