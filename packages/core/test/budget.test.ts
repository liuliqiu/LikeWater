import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDeterministicReport,
  type CompiledHarnessView,
  type ModelAdapter,
  type ModelPricingHint,
  type ModelRequest,
  type ModelResponse,
  type RuntimeDeps,
  runTask,
  type TaskSpec,
} from "../src/index.js";

let root: string;
let workspace: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-budget-"));
  workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const harnessSpec = {
  id: "execute-budget",
  version: 1,
  level: "loose" as const,
  systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
  tools: { allow: ["list_dir", "write_file"] },
  maxTurns: 8,
  createdBy: "hand" as const,
};
const harness: CompiledHarnessView = {
  spec: harnessSpec,
  render: (vars) =>
    harnessSpec.systemTemplate.replace(
      /\{\{\s*(\w+)\s*\}\}/g,
      (_m, key: string) => vars[key] ?? "",
    ),
};

interface AdapterScript {
  requests: ModelRequest[];
  adapter: ModelAdapter;
}

function scriptAdapter(
  script: Array<() => ModelResponse>,
  requests: ModelRequest[] = [],
): AdapterScript {
  let index = 0;
  return {
    requests,
    adapter: {
      id: "fake-budget",
      capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
      async call(req: ModelRequest): Promise<ModelResponse> {
        requests.push(req);
        const step = script[index];
        index += 1;
        if (!step) throw new Error("script exhausted");
        return step();
      },
    },
  };
}

function toolCall(name: string, args: Record<string, unknown>, costUsd = 0, id = "call-1") {
  return (): ModelResponse => ({
    text: "",
    toolCalls: [{ id, name, arguments: args }],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd },
    latencyMs: 1,
    finishReason: "tool-calls",
  });
}

function finalText(text = "Done.", costUsd = 0): () => ModelResponse {
  return () => ({
    text,
    toolCalls: [],
    usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16, costUsd },
    latencyMs: 1,
    finishReason: "stop",
  });
}

interface ReportCallCounter {
  calls: number;
}

function makeDeps(
  adapter: ModelAdapter,
  options: { pricing?: ModelPricingHint; reporterCalls?: ReportCallCounter } = {},
): RuntimeDeps {
  return {
    estimate: () => ({
      difficulty: 1,
      risk: "low",
      verifiability: "objective",
      expectedTurns: 2,
      neededCapabilities: ["tools"],
      expectedCostUsd: 0,
      expectedLatencyMs: 10,
      confidence: 0.5,
      reasons: ["test"],
      source: "fallback",
    }),
    route: () => ({
      modelId: "fake-budget",
      harnessId: "execute-budget@1",
      delegate: false,
      utility: 1,
      reasons: ["test"],
    }),
    loadHarness: () => harness,
    report: (ctx) => {
      if (options.reporterCalls) options.reporterCalls.calls += 1;
      return buildDeterministicReport({
        traceId: ctx.traceId,
        task: ctx.task,
        modelId: ctx.modelId,
        harnessId: ctx.harnessId,
        outcome: ctx.outcome,
        estimate: ctx.estimate,
        actual: ctx.actual,
        maxTurns: ctx.maxTurns,
        events: ctx.events,
      });
    },
    getAdapter: () => adapter,
    ...(options.pricing ? { getModelPricing: () => options.pricing } : {}),
  };
}

function makeTask(overrides: Partial<TaskSpec> = {}): { task: TaskSpec; taskDir: string } {
  const taskDir = path.join(root, "task");
  fs.mkdirSync(path.join(taskDir, "workspace"), { recursive: true });
  const verifierCmd = overrides.verifiers?.[0]?.type === "command" ? "" : "true";
  const task: TaskSpec = {
    id: "budget-test",
    kind: "code-fix",
    input: "Inspect the workspace and finish.",
    sideEffect: "reversible",
    verifiers: [{ type: "command", cmd: verifierCmd }],
    ...overrides,
  };
  fs.writeFileSync(
    path.join(taskDir, "task.yaml"),
    `id: budget-test\nkind: code-fix\ninput: Inspect the workspace and finish.\nsideEffect: reversible\n`,
    "utf8",
  );
  return { task, taskDir };
}

describe("cost budget pre-call estimation", () => {
  it("rejects a call whose pre-call estimate would exceed the budget and still writes a partial report", async () => {
    const { task, taskDir } = makeTask({ budget: { maxUsd: 0.0001 } });
    const scripted = scriptAdapter([finalText("should never run")]);
    const reporterCalls: ReportCallCounter = { calls: 0 };
    // High pricing makes any full call (with tool schemas + output tokens) exceed $0.0001.
    const pricing: ModelPricingHint = { costPerMTok: { in: 1000, out: 1000 }, version: "test" };

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "auto" },
      makeDeps(scripted.adapter, { pricing, reporterCalls }),
    );

    expect(scripted.requests).toHaveLength(0);
    expect(result.outcome).toBe("aborted");
    expect(result.events.some((e) => e.type === "model.called")).toBe(false);
    const estimated = result.events.find((e) => e.type === "budget.estimated");
    expect(estimated).toBeDefined();
    if (estimated && estimated.type === "budget.estimated") {
      expect(estimated.action).toBe("stop");
      expect(estimated.estimatedCostUsd).toBeGreaterThan(0);
      expect(estimated.remainingUsd).toBeCloseTo(0.0001, 8);
    }
    const exceeded = result.events.find((e) => e.type === "budget.exceeded");
    expect(exceeded).toBeDefined();
    if (exceeded && exceeded.type === "budget.exceeded") {
      expect(exceeded.kind).toBe("cost");
      expect(exceeded.stage).toBe("pre-call");
      expect(exceeded.estimatedCallCostUsd).toBeGreaterThan(0);
      expect(exceeded.singleCallOvershoot).toBe(false);
    }
    // Budget stop never spends more on a model reporter.
    expect(reporterCalls.calls).toBe(0);
    expect(result.events.some((e) => e.type === "budget.report")).toBe(true);
    const report = result.report;
    expect(report?.outcome).toBe("aborted");
    expect(report?.reporter).toBe("deterministic");
    expect(report?.attribution).toContain("budget-exceeded");
    expect(report?.attribution).toContain("partial-report");
    expect(report?.budgetStop?.overshootCause).toBe("pre-call-estimate-rejected");
    expect(report?.budgetStop?.stoppedModelCalls).toBe(true);
    expect(report?.partial?.reason).toBe("budget");
    expect(report?.partial?.verificationStatus).toBe("not-run");
    expect(result.costUsd).toBe(0);
  });

  it("injects 80% and 90% convergence warnings without breaking a successful run", async () => {
    const { task, taskDir } = makeTask({ budget: { maxUsd: 0.01 } });
    const scripted = scriptAdapter([
      toolCall("list_dir", { path: "." }, 0.0082),
      toolCall("list_dir", { path: "." }, 0.0009, "call-2"),
      finalText("Done.", 0.0002),
    ]);
    const pricing: ModelPricingHint = { costPerMTok: { in: 0.01, out: 0.01 } };

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(scripted.adapter, { pricing }),
    );

    expect(result.outcome).toBe("success");
    expect(result.report?.outcome).toBe("success");
    const warnings = result.events.filter(
      (e): e is Extract<typeof e, { type: "budget.warning" }> => e.type === "budget.warning",
    );
    expect(warnings.map((w) => w.threshold)).toEqual([0.8, 0.9]);
    expect(warnings[0]!.message).toContain("[budget-warning 80%]");
    expect(warnings[1]!.message).toContain("[budget-warning 90%]");
    expect(scripted.requests).toHaveLength(3);
    const secondRequestText = scripted.requests[1]!.messages.map((m) => m.content).join("\n");
    expect(secondRequestText).toContain("[budget-warning 80%]");
    const thirdRequestText = scripted.requests[2]!.messages.map((m) => m.content).join("\n");
    expect(thirdRequestText).toContain("[budget-warning 80%]");
    expect(thirdRequestText).toContain("[budget-warning 90%]");
    const estimates = result.events.filter((e) => e.type === "budget.estimated");
    expect(estimates.length).toBe(3);
  });

  it("keeps one final tools-disabled wrap-up turn when the remaining budget cannot afford a full call", async () => {
    const { task, taskDir } = makeTask({ budget: { maxUsd: 0.01 } });
    const scripted = scriptAdapter([
      toolCall("list_dir", { path: "." }, 0.0097),
      finalText("Final summary of completed work.", 0.0001),
    ]);
    // Output estimate = 500 tokens * $0.2/MTok = $0.0001; the full call with
    // tool schemas costs ~$0.00033 > $0.0003 remaining, while a shrunk
    // tools-disabled wrap-up call (~$0.0002) still fits.
    const pricing: ModelPricingHint = { costPerMTok: { in: 1, out: 0.2 } };

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(scripted.adapter, { pricing }),
    );

    expect(scripted.requests).toHaveLength(2);
    const wrapUpRequest = scripted.requests[1]!;
    expect(wrapUpRequest.tools).toEqual([]);
    const wrapUpText = wrapUpRequest.messages.map((m) => m.content).join("\n");
    expect(wrapUpText).toContain("[budget-wrap-up]");
    expect(wrapUpText).toContain("Tools are disabled");
    const wrapUps = result.events.filter((e) => e.type === "budget.wrapup");
    expect(wrapUps).toHaveLength(1);
    if (wrapUps[0] && wrapUps[0].type === "budget.wrapup") {
      expect(wrapUps[0].toolsDisabled).toBe(true);
      expect(wrapUps[0].contextShrunk).toBe(true);
    }
    const estimated = result.events.filter((e) => e.type === "budget.estimated");
    const lastEstimate = estimated[estimated.length - 1]!;
    if (lastEstimate.type !== "budget.estimated") throw new Error("unexpected event");
    expect(lastEstimate.action).toBe("wrap-up");
    expect(lastEstimate.wrapUp).toBe(true);
    expect(result.outcome).toBe("success");
    expect(result.report?.outcome).toBe("success");
  });

  it("does not inject warnings or estimates when the task has no cost budget", async () => {
    const { task, taskDir } = makeTask();
    const scripted = scriptAdapter([toolCall("list_dir", { path: "." }, 0.5), finalText("Done.")]);
    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(scripted.adapter),
    );
    expect(result.outcome).toBe("success");
    expect(result.events.some((e) => e.type === "budget.estimated")).toBe(false);
    expect(result.events.some((e) => e.type === "budget.warning")).toBe(false);
    expect(result.report?.budgetStop).toBeUndefined();
    expect(result.report?.partial).toBeUndefined();
  });
});

describe("cost budget post-call overshoot", () => {
  it("records a single-call overshoot and still produces a partial report with deterministic reporter", async () => {
    const { task, taskDir } = makeTask({ budget: { maxUsd: 0.01 } });
    const scripted = scriptAdapter([finalText("Expensive answer", 0.05)]);
    const reporterCalls: ReportCallCounter = { calls: 0 };

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "auto" },
      makeDeps(scripted.adapter, { reporterCalls }),
    );

    expect(result.outcome).toBe("aborted");
    expect(result.costUsd).toBeCloseTo(0.05, 6);
    const exceeded = result.events.find((e) => e.type === "budget.exceeded");
    expect(exceeded).toBeDefined();
    if (exceeded && exceeded.type === "budget.exceeded") {
      expect(exceeded.kind).toBe("cost");
      expect(exceeded.stage).toBe("post-call");
      expect(exceeded.limit).toBe(0.01);
      expect(exceeded.actual).toBeCloseTo(0.05, 6);
      expect(exceeded.singleCallOvershoot).toBe(true);
      expect(exceeded.priorCostUsd).toBeCloseTo(0, 6);
    }
    // No extra model calls after the stop; deterministic reporter only.
    expect(reporterCalls.calls).toBe(0);
    expect(result.events.some((e) => e.type === "budget.report")).toBe(true);
    const report = result.report;
    expect(report?.outcome).toBe("aborted");
    expect(report?.reporter).toBe("deterministic");
    expect(report?.attribution).toContain("budget-exceeded");
    expect(report?.attribution).toContain("single-call-overshoot");
    expect(report?.attribution).toContain("partial-report");
    expect(report?.budgetStop).toMatchObject({
      kind: "cost",
      limit: 0.01,
      singleCallOvershoot: true,
      overshootCause: "single-call",
      stoppedModelCalls: true,
    });
    expect(report?.budgetStop?.overshootUsd).toBeCloseTo(0.04, 6);
    expect(report?.budgetStop?.overshootRatio).toBeCloseTo(4, 4);
    expect(report?.partial).toBeDefined();
    expect(report?.partial?.verificationStatus).toBe("not-run");
    expect(report?.partial?.unfinished).toContain("verification-not-run");
  });

  it("includes completed work and verification status in the partial report", async () => {
    const taskDir = path.join(root, "task2");
    fs.mkdirSync(path.join(taskDir, "workspace"), { recursive: true });
    // Verifier fails so the run is not yet successful when the final call overshoots.
    const task: TaskSpec = {
      id: "budget-partial",
      kind: "code-fix",
      input: "Write hello.txt then verify.",
      sideEffect: "reversible",
      verifiers: [{ type: "command", cmd: "test -f hello.txt" }],
      budget: { maxUsd: 0.01 },
    };
    fs.writeFileSync(
      path.join(taskDir, "task.yaml"),
      "id: budget-partial\nkind: code-fix\ninput: Write hello.txt then verify.\nsideEffect: reversible\n",
      "utf8",
    );
    const scripted = scriptAdapter([
      () => ({
        text: "",
        toolCalls: [
          {
            id: "call-1",
            name: "write_file",
            arguments: { path: "hello.txt", content: "hi\n" },
          },
        ],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.008 },
        latencyMs: 1,
        finishReason: "tool-calls",
      }),
      finalText("Done writing hello.txt", 0.005),
    ]);

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(scripted.adapter),
    );

    expect(result.outcome).toBe("aborted");
    const report = result.report;
    expect(report?.partial).toBeDefined();
    expect(report?.partial?.filesTouched).toContain("hello.txt");
    expect(report?.partial?.completed).toContain("file-updated:hello.txt");
    expect(report?.partial?.completed.some((item) => item.startsWith("assistant:"))).toBe(true);
    expect(report?.partial?.toolCalls).toBe(1);
    expect(report?.partial?.toolNames).toContain("write_file");
    expect(report?.partial?.verificationStatus).toBe("not-run");
    expect(report?.budgetStop?.singleCallOvershoot).toBe(true);
    expect(report?.budgetStop?.overshootCause).toBe("single-call");
    expect(report?.budgetStop?.priorCostUsd).toBeCloseTo(0.008, 6);
  });
});
