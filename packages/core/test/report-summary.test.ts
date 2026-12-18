import { describe, expect, it } from "vitest";
import { type ExecutionReport, formatReportSummary } from "../src/index.js";

function makeReport(overrides: Partial<ExecutionReport> = {}): ExecutionReport {
  return {
    traceId: "trace-abc",
    taskId: "task-1",
    modelId: "strong-a",
    harnessId: "execute-medium@1",
    outcome: "success",
    estimate: {
      difficulty: 3,
      risk: "medium",
      verifiability: "objective",
      expectedTurns: 4,
      neededCapabilities: ["tools"],
      expectedCostUsd: 0.01,
      expectedLatencyMs: 2000,
      confidence: 0.6,
      reasons: ["test"],
    },
    actual: {
      turns: 2,
      toolCalls: 3,
      toolFailures: 0,
      verificationsPassed: 1,
      verificationsFailed: 1,
      escalations: 0,
      costUsd: 0.005,
      latencyMs: 900,
    },
    observedDifficulty: 3,
    calibration: { difficultyError: 0, costRatio: 0.5, latencyRatio: 0.45 },
    attribution: ["verification-failed"],
    recommendations: ["Use a stronger model."],
    taskClass: "code-fix",
    reporter: "deterministic",
    ...overrides,
  };
}

describe("formatReportSummary", () => {
  it("renders markdown with estimate vs actual table and metadata", () => {
    const out = formatReportSummary(makeReport(), {
      traceFile: "/tmp/trace.jsonl",
      taskText: "Fix the sum bug",
      tokens: { input: 100, output: 50 },
    });
    expect(out).toContain("# 执行总结: task-1");
    expect(out).toContain("outcome: success（成功）");
    expect(out).toContain("预估 vs 实际");
    expect(out).toContain("| difficulty | 3 | 3 |");
    expect(out).toContain("| turns | 4 | 2 |");
    expect(out).toContain("| costUsd | $0.01 | $0.005 |");
    expect(out).toContain("| latencyMs | 2000 | 900 |");
    expect(out).toContain("## Attribution");
    expect(out).toContain("- verification-failed");
    expect(out).toContain("## Recommendations");
    expect(out).toContain("- Use a stronger model.");
    expect(out).toContain("traceId: trace-abc");
    expect(out).toContain("traceFile: /tmp/trace.jsonl");
    expect(out).toContain("tokens: input=100 output=50 total=150");
    expect(out).toContain("Fix the sum bug");
  });

  it("renders 无 for empty attribution and recommendations", () => {
    const out = formatReportSummary(
      makeReport({ attribution: [], recommendations: [], outcome: "failed" }),
    );
    expect(out).toContain("outcome: failed（失败）");
    expect(out).toContain("## Attribution\n\n- 无");
    expect(out).toContain("## Recommendations\n\n- 无");
  });

  it("shows thorough review reasons and handles aborted outcome", () => {
    const out = formatReportSummary(
      makeReport({
        outcome: "aborted",
        needsThoroughReview: true,
        thoroughReasons: ["outcome:aborted", "costRatio:6>=5"],
      }),
    );
    expect(out).toContain("outcome: aborted（中止）");
    expect(out).toContain("需要深度复盘");
    expect(out).toContain("needsThoroughReview: true");
    expect(out).toContain("reason: outcome:aborted");
    expect(out).toContain("reason: costRatio:6>=5");
  });

  it("omits thorough review section when flags are absent", () => {
    const out = formatReportSummary(makeReport());
    expect(out).not.toContain("需要深度复盘");
  });
});
