import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildDeterministicReport,
  DispatchDecisionSchema,
  ExecutionReportSchema,
  fallbackEstimate,
  generateTraceId,
  HarnessSpecSchema,
  readTrace,
  TaskEstimateSchema,
  TaskSpecSchema,
  TRACE_EVENT_TYPES,
  TraceEventSchema,
  TraceWriter,
  VerifierSpecSchema,
} from "../src/index.js";

export const SAMPLE_TASK = {
  id: "t1",
  kind: "code-fix",
  input: "Fix the bug",
  sideEffect: "reversible" as const,
  verifiers: [{ type: "command" as const, cmd: "node --test" }],
};

export const SAMPLE_ESTIMATE = {
  difficulty: 3 as const,
  risk: "medium" as const,
  verifiability: "objective" as const,
  expectedTurns: 4,
  neededCapabilities: ["tools"],
  expectedCostUsd: 0.01,
  expectedLatencyMs: 2000,
  confidence: 0.5,
  reasons: ["test"],
};

export const SAMPLE_REPORT = {
  traceId: "tr1",
  taskId: "t1",
  modelId: "m1",
  harnessId: "execute-medium@1",
  outcome: "success" as const,
  estimate: SAMPLE_ESTIMATE,
  actual: {
    turns: 2,
    toolCalls: 1,
    toolFailures: 0,
    verificationsPassed: 1,
    verificationsFailed: 0,
    escalations: 0,
    costUsd: 0.005,
    latencyMs: 900,
  },
  observedDifficulty: 3,
  calibration: { difficultyError: 0, costRatio: 0.5, latencyRatio: 0.45 },
  attribution: [],
  recommendations: [],
};

describe("zod schemas", () => {
  it("parses a TaskSpec and defaults verifiers", () => {
    const parsed = TaskSpecSchema.parse({
      ...SAMPLE_TASK,
      verifiers: undefined,
    });
    expect(parsed.verifiers).toEqual([]);
    expect(() => TaskSpecSchema.parse({ ...SAMPLE_TASK, sideEffect: "dangerous" })).toThrow();
  });

  it("validates optional task/harness commandTimeoutMs", () => {
    expect(
      TaskSpecSchema.parse({ ...SAMPLE_TASK, commandTimeoutMs: 300_000 }).commandTimeoutMs,
    ).toBe(300_000);
    for (const bad of [0, -1, 1.5, 999_999_999, "60000"]) {
      expect(() => TaskSpecSchema.parse({ ...SAMPLE_TASK, commandTimeoutMs: bad })).toThrow();
    }
    const harness = HarnessSpecSchema.parse({
      id: "h-timeout",
      version: 1,
      level: "medium",
      systemTemplate: "{{input}} {{acceptance}}",
      tools: { allow: [] },
      maxTurns: 3,
      commandTimeoutMs: 120_000,
      createdBy: "hand",
    });
    expect(harness.commandTimeoutMs).toBe(120_000);
    expect(() =>
      HarnessSpecSchema.parse({
        id: "h-timeout",
        version: 1,
        level: "medium",
        systemTemplate: "{{input}} {{acceptance}}",
        tools: { allow: [] },
        maxTurns: 3,
        commandTimeoutMs: 0,
        createdBy: "hand",
      }),
    ).toThrow();
  });

  it("parses all three verifier kinds", () => {
    expect(VerifierSpecSchema.parse({ type: "command", cmd: "true" }).type).toBe("command");
    expect(VerifierSpecSchema.parse({ type: "json_schema", schema: "{}" }).type).toBe(
      "json_schema",
    );
    expect(VerifierSpecSchema.parse({ type: "equals", field: "a.b", value: 3 }).type).toBe(
      "equals",
    );
  });

  it("validates TaskEstimate difficulty and confidence ranges", () => {
    expect(TaskEstimateSchema.parse(SAMPLE_ESTIMATE).difficulty).toBe(3);
    expect(() => TaskEstimateSchema.parse({ ...SAMPLE_ESTIMATE, difficulty: 6 })).toThrow();
    expect(() => TaskEstimateSchema.parse({ ...SAMPLE_ESTIMATE, confidence: 1.5 })).toThrow();
    const withRanges = TaskEstimateSchema.parse({
      ...SAMPLE_ESTIMATE,
      ranges: { costUsd: [0.01, 0.05], turns: [2, 8], latencyMs: [500, 4000] },
    });
    expect(withRanges.ranges).toEqual({
      costUsd: [0.01, 0.05],
      turns: [2, 8],
      latencyMs: [500, 4000],
    });
    expect(TaskEstimateSchema.parse(SAMPLE_ESTIMATE).ranges).toBeUndefined();
    expect(() =>
      TaskEstimateSchema.parse({
        ...SAMPLE_ESTIMATE,
        ranges: { costUsd: [0.01] },
      }),
    ).toThrow();
    expect(() =>
      TaskEstimateSchema.parse({
        ...SAMPLE_ESTIMATE,
        ranges: { costUsd: [-1, 0.05] },
      }),
    ).toThrow();
  });

  it("converts TaskEstimate ranges to provider-compatible array schema (no tuple items)", () => {
    const schema = z.toJSONSchema(TaskEstimateSchema) as Record<string, unknown>;
    const assertCompatible = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const entry of node) assertCompatible(entry);
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const record = node as Record<string, unknown>;
      if ("items" in record) expect(Array.isArray(record.items)).toBe(false);
      expect(record.prefixItems).toBeUndefined();
      for (const value of Object.values(record)) assertCompatible(value);
    };
    assertCompatible(schema);
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    const ranges = properties.ranges;
    expect(ranges?.type).toBe("object");
    const rangeProps = (ranges?.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const key of ["costUsd", "turns", "latencyMs"]) {
      const range = rangeProps[key] ?? {};
      expect(range.type).toBe("array");
      expect(range.minItems).toBe(2);
      expect(range.maxItems).toBe(2);
      expect(Array.isArray(range.items)).toBe(false);
      expect((range.items as { type?: string } | undefined)?.type).toBe("number");
    }
  });

  it("parses DispatchDecision and HarnessSpec", () => {
    const decision = DispatchDecisionSchema.parse({
      modelId: "strong-a",
      harnessId: "execute-medium@1",
      delegate: false,
      utility: 0.1,
      reasons: ["ok"],
    });
    expect(decision.delegate).toBe(false);
    expect(decision.candidates).toBeUndefined();
    const withCandidates = DispatchDecisionSchema.parse({
      ...decision,
      candidates: [
        {
          modelId: "strong-a",
          harnessId: "execute-medium@1",
          pSuccess: 0.9,
          costEst: 0.0012,
          latencyEst: 6000,
          composite: 0.0612,
          costEstUsd: 0.0012,
          latencyEstMs: 6000,
          utility: 0.8376,
          passedQualityGate: true,
        },
        {
          modelId: "cheap-b",
          harnessId: "execute-medium@1",
          pSuccess: 0.7,
          costEst: 0.0012,
          latencyEst: 6000,
          composite: 0.0612,
          passedQualityGate: false,
          eliminatedReason: "below-quality-gate: below qualityFloor 0.8",
        },
      ],
    });
    expect(withCandidates.candidates).toHaveLength(2);
    // Legacy v0 candidate objects (without utility details) still parse.
    expect(withCandidates.candidates?.[1]?.utility).toBeUndefined();
    expect(withCandidates.candidates?.[1]?.eliminatedReason).toContain("below-quality-gate");
    // Trace dispatch.decided carries candidate utility details through the decision.
    const dispatchEvent = TraceEventSchema.parse({
      traceId: "tr-utility",
      seq: 2,
      at: new Date().toISOString(),
      type: "dispatch.decided",
      decision: withCandidates,
    });
    expect(dispatchEvent.type).toBe("dispatch.decided");
    if (dispatchEvent.type === "dispatch.decided") {
      expect(dispatchEvent.decision.candidates).toHaveLength(2);
      expect(dispatchEvent.decision.candidates?.[0]?.utility).toBe(0.8376);
      expect(dispatchEvent.decision.candidates?.[0]?.costEstUsd).toBe(0.0012);
      expect(dispatchEvent.decision.candidates?.[0]?.latencyEstMs).toBe(6000);
    }
    const harness = HarnessSpecSchema.parse({
      id: "h",
      version: 1,
      level: "medium",
      systemTemplate: "{{input}} {{acceptance}}",
      tools: { allow: [] },
      maxTurns: 3,
      createdBy: "hand",
    });
    expect(harness.maxTurns).toBe(3);
    expect(() => DispatchDecisionSchema.parse({ ...decision, delegate: true })).toThrow();
  });

  it("has exactly 29 trace event types and validates events", () => {
    expect(TRACE_EVENT_TYPES).toHaveLength(29);
    expect(new Set(TRACE_EVENT_TYPES).size).toBe(29);
    const event = TraceEventSchema.parse({
      traceId: "t",
      seq: 0,
      at: new Date().toISOString(),
      type: "model.called",
      modelId: "m",
      tokens: { input: 1, output: 2 },
      costUsd: 0,
      latencyMs: 1,
      finishReason: "stop",
    });
    expect(event.type).toBe("model.called");
    expect(() =>
      TraceEventSchema.parse({
        traceId: "t",
        seq: 0,
        at: new Date().toISOString(),
        type: "nope",
      }),
    ).toThrow();
  });

  it("parses ExecutionReport", () => {
    expect(ExecutionReportSchema.parse(SAMPLE_REPORT).outcome).toBe("success");
    expect(() => ExecutionReportSchema.parse({ ...SAMPLE_REPORT, outcome: "great" })).toThrow();
  });
});

describe("trace writer/reader", () => {
  it("writes and reads all 29 event types in sequence (golden trace)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-trace-"));
    try {
      const traceId = generateTraceId("test");
      const writer = new TraceWriter({ traceId, rootDir: root, date: "2026-12-15" });
      expect(writer.emit({ type: "run.started", taskId: "t1", taskKind: "code-fix" }).seq).toBe(0);
      writer.emit({ type: "estimate.produced", estimate: SAMPLE_ESTIMATE });
      writer.emit({
        type: "dispatch.decided",
        decision: {
          modelId: "m1",
          harnessId: "execute-medium@1",
          delegate: false,
          utility: 0.1,
          reasons: ["selected"],
        },
      });
      writer.emit({
        type: "harness.loaded",
        harnessId: "execute-medium",
        version: 1,
        level: "medium",
      });
      writer.emit({ type: "turn.started", turn: 1, modelId: "m1" });
      writer.emit({
        type: "model.retry",
        modelId: "m1",
        attempt: 1,
        delayMs: 500,
        reason: "rate limited (429)",
        statusCode: 429,
      });
      writer.emit({
        type: "model.attempt",
        modelId: "m1",
        attempt: 1,
        timeoutMs: 60000,
        elapsedMs: 500,
        contextTokens: 1234,
        timeoutAdaptive: false,
        outcome: "success",
      });
      writer.emit({
        type: "model.called",
        modelId: "m1",
        tokens: { input: 10, output: 5 },
        costUsd: 0.001,
        latencyMs: 100,
        finishReason: "tool-calls",
        attempts: 2,
        retries: 1,
      });
      writer.emit({
        type: "tool.called",
        name: "list_dir",
        args: "{}",
        ok: true,
        latencyMs: 1,
        toolCallId: "call-0",
        sideEffect: "none",
      });
      writer.emit({
        type: "tool.rejected",
        name: "read_file",
        args: "{}",
        reason: "escapes workspace",
        toolCallId: "call-1",
        sideEffect: "none",
      });
      writer.emit({
        type: "verification.result",
        pass: true,
        checks: [{ type: "command", pass: true, detail: "exit 0" }],
      });
      writer.emit({ type: "escalated", fromModelId: "cheap", toModelId: "strong", reason: "fail" });
      writer.emit({
        type: "handoff.decided",
        handoffId: "ho-1",
        direction: "escalate",
        fromTargetId: "cheap",
        toTargetId: "strong",
        reason: "verification failed",
        policyVersion: "v1",
      });
      writer.emit({
        type: "handoff.sent",
        handoffId: "ho-1",
        toTargetId: "strong",
        briefRef: "runs/tr/handoff/ho-1/brief.md",
        briefBytes: 512,
      });
      writer.emit({
        type: "handoff.received",
        handoffId: "ho-1",
        status: "completed",
        receiptRef: "runs/tr/handoff/ho-1/receipt.json",
        artifactRefs: ["artifact-1"],
        evidenceRefs: ["evidence-1"],
      });
      writer.emit({
        type: "handoff.verified",
        handoffId: "ho-1",
        pass: true,
        checks: [{ type: "command", pass: true, detail: "exit 0" }],
      });
      writer.emit({
        type: "handoff.failed",
        handoffId: "ho-2",
        reason: "timeout",
        recoverable: true,
      });
      writer.emit({ type: "budget.exceeded", kind: "cost", limit: 0.01, actual: 0.02 });
      writer.emit({
        type: "budget.estimated",
        modelId: "m1",
        spentUsd: 0.005,
        limitUsd: 0.01,
        remainingUsd: 0.005,
        ratio: 0.5,
        inputTokens: 100,
        outputTokens: 50,
        estimatedCostUsd: 0.001,
        action: "proceed",
        wrapUp: false,
      });
      writer.emit({
        type: "budget.warning",
        modelId: "m1",
        threshold: 0.8,
        spentUsd: 0.008,
        limitUsd: 0.01,
        remainingUsd: 0.002,
        message: "budget warning",
      });
      writer.emit({
        type: "budget.wrapup",
        modelId: "m1",
        spentUsd: 0.009,
        limitUsd: 0.01,
        remainingUsd: 0.001,
        toolsDisabled: true,
        message: "budget wrap-up",
      });
      writer.emit({
        type: "budget.report",
        reason: "budget",
        partial: true,
      });
      writer.emit({
        type: "context.checked",
        threshold: 0.4,
        ratio: 0.5,
        remainingTurns: 3,
        probability: 0.2,
        groupCompressible: 100,
        rolled: false,
        paybackOk: true,
      });
      writer.emit({
        type: "context.compacted",
        groups: ["g-1"],
        chunks: 1,
        contextTokens: 900,
        blueprintTokens: 120,
        ratio: 0.5,
        reason: "prob",
      });
      writer.emit({
        type: "context.queried",
        question: "test",
        budget: 1500,
        hits: 1,
        scores: [0.5],
        truncated: false,
        latencyMs: 2,
      });
      writer.emit({
        type: "context.injected",
        anchor: "[ctx-blueprint#bp-1]",
        kind: "blueprint",
        tokens: 120,
        chunkIds: ["c1"],
      });
      writer.emit({ type: "context.evicted", anchor: "[ctx-blueprint#bp-1]", reason: "ttl" });
      writer.emit({ type: "report.produced", report: SAMPLE_REPORT });
      writer.emit({ type: "run.finished", outcome: "success", costUsd: 0.001, latencyMs: 100 });
      expect(writer.events).toHaveLength(29);
      const lines = fs
        .readFileSync(writer.filePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines).toHaveLength(29);
      const read = readTrace(writer.filePath);
      expect(read).toHaveLength(29);
      expect(read.map((e) => e.type)).toEqual(TRACE_EVENT_TYPES);
      expect(read.map((e) => e.seq)).toEqual([...Array(29).keys()]);
      expect(read.every((e) => e.traceId === traceId)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("deterministic fallback helpers", () => {
  it("fallbackEstimate marks source fallback and uses non-zero rule baselines", () => {
    const estimate = fallbackEstimate(SAMPLE_TASK);
    expect(estimate.difficulty).toBe(3);
    expect(estimate.confidence).toBe(0.2);
    expect(estimate.reasons).toContain("fallback");
    expect(estimate.reasons).toContain("rule-baseline:code-fix");
    expect(estimate.source).toBe("fallback");
    expect(estimate.expectedCostUsd).toBeGreaterThan(0);
    expect(estimate.expectedLatencyMs).toBeGreaterThan(0);
    expect(estimate.expectedTurns).toBe(6);
  });

  it("omits cost/latency ratios for fallback estimates even if expected values are zero", () => {
    const estimate = { ...fallbackEstimate(SAMPLE_TASK), expectedCostUsd: 0, expectedLatencyMs: 0 };
    const actual = {
      turns: 2,
      toolCalls: 1,
      toolFailures: 0,
      verificationsPassed: 1,
      verificationsFailed: 0,
      escalations: 0,
      costUsd: 0.02,
      latencyMs: 5000,
    };
    const report = buildDeterministicReport({
      traceId: "tr",
      task: SAMPLE_TASK,
      modelId: "m1",
      harnessId: "execute-medium@1",
      outcome: "success",
      estimate,
      actual,
      maxTurns: 8,
      events: [],
    });
    expect(report.calibration.costRatio).toBeUndefined();
    expect(report.calibration.latencyRatio).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("999");
  });

  it("buildDeterministicReport applies difficulty and attribution rules", () => {
    const report = buildDeterministicReport({
      traceId: "tr",
      task: SAMPLE_TASK,
      modelId: "m1",
      harnessId: "execute-medium@1",
      outcome: "failed",
      estimate: SAMPLE_ESTIMATE,
      actual: {
        turns: 8,
        toolCalls: 3,
        toolFailures: 1,
        verificationsPassed: 0,
        verificationsFailed: 1,
        escalations: 0,
        costUsd: 0.02,
        latencyMs: 5000,
      },
      maxTurns: 8,
      events: [],
    });
    expect(report.observedDifficulty).toBe(5);
    expect(report.attribution).toContain("verification-failed");
    expect(report.attribution).toContain("tool-failures>0");
    expect(report.attribution).toContain("turns-exhausted");
    expect(report.recommendations.length).toBeGreaterThan(0);
    expect(report.calibration.difficultyError).toBe(2);
    expect(report.calibration.costRatio).toBe(2);
  });
});
