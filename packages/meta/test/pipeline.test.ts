import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildDeterministicReport,
  type ReportContext,
  readTrace,
  type TraceEvent,
  TraceWriter,
} from "@likewater/core";
import { HarnessLibrary } from "@likewater/harness";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, setMetaMode } from "../../../tests/helpers/temp-root.js";
import {
  type AdapterFactory,
  Estimator,
  fakeExecutionScript,
  loadTaskFile,
  Pipeline,
  Reporter,
  ruleEstimate,
} from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-pipeline-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

describe("FakeModel pipeline integration", () => {
  it("success path: trace events, report, workspace, scores and calibration", async () => {
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const result = await pipeline.run({ taskPath: TASK_PATH() });
    expect(result.outcome).toBe("success");
    expect(result.report).toBeDefined();
    expect(result.report!.outcome).toBe("success");
    expect(result.report!.reporter).toBe("deterministic");
    expect(result.report!.modelId).toBe("strong-a");
    expect(result.report!.harnessId).toBe("execute-medium@1");
    const types = new Set(result.events.map((e) => e.type));
    for (const required of [
      "run.started",
      "estimate.produced",
      "dispatch.decided",
      "harness.loaded",
      "turn.started",
      "model.called",
      "tool.called",
      "verification.result",
      "report.produced",
      "run.finished",
    ]) {
      expect(types.has(required as never)).toBe(true);
    }
    const trace = readTrace(result.tracePath);
    expect(trace).toHaveLength(result.events.length);
    expect(trace[trace.length - 1]?.type).toBe("run.finished");
    const finalWorkspace = fs.readFileSync(path.join(result.workspaceDir, "sum.js"), "utf8");
    expect(finalWorkspace).toContain("i <= b");
    expect(fs.existsSync(path.join(root, "data", "reports.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(root, "data", "estimates.jsonl"))).toBe(true);
    const scores = JSON.parse(
      fs.readFileSync(path.join(root, "data", "scores", "models.json"), "utf8"),
    );
    const strong = scores.entries.find(
      (e: { modelId: string; taskClass: string }) =>
        e.modelId === "strong-a" && e.taskClass === "code-fix",
    );
    expect(strong.measured.samples).toBe(1);
    expect(strong.measured.successRate).toBe(1);
    expect(strong.source).toBe("blended");
    expect(fs.existsSync(path.join(root, "data", "calibration.json"))).toBe(true);
  });

  it("invokes onEvent for every trace event in order", async () => {
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const seen: TraceEvent[] = [];
    const result = await pipeline.run({
      taskPath: TASK_PATH(),
      onEvent: (event) => {
        seen.push(event);
      },
    });
    expect(result.outcome).toBe("success");
    expect(seen.length).toBe(result.events.length);
    expect(seen.map((e) => e.type)).toEqual(result.events.map((e) => e.type));
    expect(seen[0]?.type).toBe("run.started");
    expect(seen[seen.length - 1]?.type).toBe("run.finished");
    expect(seen.some((e) => e.type === "model.called")).toBe(true);
  });

  it("runs the opencode, pi and freehand harnesses end-to-end under FakeModel", async () => {
    for (const harnessId of ["execute-opencode@1", "execute-pi@1", "execute-freehand@1"]) {
      const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
      const result = await pipeline.run({ taskPath: TASK_PATH(), harnessId });
      expect(result.outcome, harnessId).toBe("success");
      expect(result.report?.harnessId).toBe(harnessId);
      expect(result.report?.outcome).toBe("success");
      expect(result.events.some((e) => e.type === "harness.loaded")).toBe(true);
      expect(result.events.some((e) => e.type === "report.produced")).toBe(true);
      expect(fs.existsSync(result.tracePath)).toBe(true);
      expect(readTrace(result.tracePath).length).toBe(result.events.length);
    }
  });

  it("keeps hidden verifiers out of runs/<traceId>/ and rejects traversal commands", async () => {
    const leaks: string[] = [];
    const promptLeaks: string[] = [];
    const scan = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (/hidden|verifiers/i.test(entry.name)) leaks.push(full);
        if (entry.isDirectory()) scan(full);
      }
    };
    const solution = fs.readFileSync(
      path.join(root, "tasksets", "core-v0", "cf-sum-range", "solution", "sum.js"),
      "utf8",
    );
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
        });
      }
      if (stage === "execute") {
        return new FakeAdapter({
          id: modelId,
          script: (req, index) => {
            scan(path.join(root, "runs"));
            if (req.system && /hidden\.test\.js|verifiers/i.test(req.system)) {
              promptLeaks.push(req.system);
            }
            if (index === 0) {
              return {
                toolCalls: [
                  {
                    name: "run_command",
                    arguments: { cmd: "cat ../verifiers/hidden.test.js" },
                  },
                ],
              };
            }
            if (index === 1) {
              return {
                toolCalls: [
                  { name: "write_file", arguments: { path: "sum.js", content: solution } },
                ],
              };
            }
            return { text: "Done." };
          },
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };

    const stagingTmp = fs.mkdtempSync(path.join(os.tmpdir(), "lw-verify-test-"));
    const previousTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = stagingTmp;
    try {
      const pipeline = new Pipeline({
        rootDir: root,
        fake: true,
        adapterFactory: factory,
        rng: () => 1,
      });
      const result = await pipeline.run({ taskPath: TASK_PATH() });
      expect(result.outcome).toBe("success");
      expect(leaks).toEqual([]);
      expect(promptLeaks).toEqual([]);
      const runDir = path.join(root, "runs", result.traceId);
      expect(fs.readdirSync(runDir).sort()).toEqual([
        "session.json",
        "verification.log",
        "workspace",
      ]);
      expect(fs.existsSync(path.join(runDir, "verification.log"))).toBe(true);
      expect(fs.existsSync(path.join(runDir, "verifiers"))).toBe(false);
      expect(fs.existsSync(path.join(result.workspaceDir, ".hidden.test.js"))).toBe(false);
      const rejected = result.events.find((e) => e.type === "tool.rejected");
      expect(rejected).toBeDefined();
      if (rejected && rejected.type === "tool.rejected") {
        expect(rejected.name).toBe("run_command");
        expect(rejected.reason).toMatch(/traversal/i);
      }
      expect(result.events.some((e) => e.type === "tool.called" && e.name === "run_command")).toBe(
        false,
      );
      expect(fs.readdirSync(stagingTmp).filter((name) => name.startsWith("lw-verify-"))).toEqual(
        [],
      );
      let modelCalls = 0;
      for (const event of result.events) {
        if (event.type !== "model.called") continue;
        modelCalls += 1;
        expect(typeof event.tokens.input).toBe("number");
        expect(typeof event.tokens.output).toBe("number");
        expect(event.tokens.input).toBeGreaterThan(0);
        expect(event.tokens.output).toBeGreaterThan(0);
      }
      expect(modelCalls).toBeGreaterThan(0);
    } finally {
      if (previousTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpDir;
      fs.rmSync(stagingTmp, { recursive: true, force: true });
    }
  });

  it("verifier failure escalates once to the stronger model and succeeds", async () => {
    const factory: AdapterFactory = (modelId, { stage, task, taskDir }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
        });
      }
      if (stage === "execute") {
        if (modelId === "cheap-b") {
          return new FakeAdapter({
            id: modelId,
            script: [{ text: "I could not finish the task." }],
          });
        }
        return new FakeAdapter({ id: modelId, script: fakeExecutionScript(taskDir) });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const result = await pipeline.run({ taskPath: TASK_PATH(), modelId: "cheap-b" });
    expect(result.outcome).toBe("escalated-success");
    expect(result.report?.outcome).toBe("escalated-success");
    expect(result.report?.actual.escalations).toBe(1);
    expect(result.report?.actual.verificationsFailed).toBe(1);
    expect(result.report?.actual.verificationsPassed).toBe(1);
    const escalation = result.events.find((e) => e.type === "escalated");
    expect(escalation).toBeDefined();
    if (escalation && escalation.type === "escalated") {
      expect(escalation.fromModelId).toBe("cheap-b");
      expect(escalation.toModelId).toBe("strong-a");
    }
    expect(result.report?.attribution).toContain("escalated");
  });

  it("budget overrun aborts with budget.exceeded", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const task = {
      ...loaded.task,
      budget: { maxUsd: 0.01, maxTurns: 12, maxLatencyMs: 180000 },
    };
    const factory: AdapterFactory = (modelId, { stage, task: ctxTask }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(ctxTask) }, { object: ruleEstimate(ctxTask) }],
        });
      }
      return new FakeAdapter({
        id: modelId,
        script: [{ text: "expensive response", costUsd: 0.05 }],
      });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const result = await pipeline.run({ task, taskDir: loaded.taskDir });
    expect(result.outcome).toBe("aborted");
    expect(result.report?.outcome).toBe("aborted");
    const exceeded = result.events.find((e) => e.type === "budget.exceeded");
    expect(exceeded).toBeDefined();
    if (exceeded && exceeded.type === "budget.exceeded") {
      expect(exceeded.kind).toBe("cost");
      expect(exceeded.limit).toBe(0.01);
    }
    expect(result.report?.attribution).toContain("budget-exceeded");
  });

  it("irreversible task without --allow-irreversible returns human without model calls", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const task = { ...loaded.task, sideEffect: "irreversible" as const };
    const factory: AdapterFactory = () => {
      throw new Error("model adapter must not be called for blocked irreversible task");
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const result = await pipeline.run({ task, taskDir: loaded.taskDir });
    expect(result.outcome).toBe("human");
    expect(result.report?.outcome).toBe("human");
    expect(result.report?.attribution).toContain("irreversible-human-gate");
    expect(result.events.some((e) => e.type === "model.called")).toBe(false);
    expect(result.costUsd).toBe(0);

    const allowed = await new Pipeline({ rootDir: root, fake: true, rng: () => 1 }).run({
      task,
      taskDir: loaded.taskDir,
      allowIrreversible: true,
    });
    expect(allowed.outcome).toBe("success");
  });

  it("contextMode on: model can call context_query and trace records context.* events", async () => {
    const factory: AdapterFactory = (modelId, { stage, task, taskDir }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
        });
      }
      if (stage === "execute") {
        return new FakeAdapter({
          id: modelId,
          script: [
            { toolCalls: [{ name: "context_query", arguments: { question: "test" } }] },
            ...fakeExecutionScript(taskDir),
          ],
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const on = await pipeline.run({ taskPath: TASK_PATH(), contextMode: "on" });
    expect(on.outcome).toBe("success");
    expect(on.events.some((e) => e.type === "context.queried")).toBe(true);
    expect(on.events.some((e) => e.type === "context.checked")).toBe(true);
    expect(on.events.some((e) => e.type === "context.injected")).toBe(true);

    const off = await pipeline.run({ taskPath: TASK_PATH(), contextMode: "off" });
    expect(off.outcome).toBe("success");
    expect(off.events.some((e) => e.type.startsWith("context."))).toBe(false);
  });

  it("estimator failure falls back to a default estimate and the run still completes", async () => {
    setMetaMode(root, "thorough");
    const factory: AdapterFactory = (modelId, { stage, taskDir }) => {
      if (stage === "estimate") {
        return new FakeAdapter({
          id: modelId,
          script: [{ throwError: "estimator offline" }, { throwError: "still offline" }],
        });
      }
      return new FakeAdapter({ id: modelId, script: fakeExecutionScript(taskDir) });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const result = await pipeline.run({ taskPath: TASK_PATH() });
    expect(result.outcome).toBe("success");
    expect(result.estimate.source).toBe("fallback");
    expect(result.estimate.difficulty).toBe(3);
    expect(result.estimate.confidence).toBe(0.2);
    expect(result.estimate.reasons.join(" ")).toContain("fallback");
    expect(result.estimate.reasons.join(" ")).toContain("rule-baseline:code-fix");
    expect(result.estimate.expectedCostUsd).toBeGreaterThan(0);
    expect(result.estimate.expectedLatencyMs).toBeGreaterThan(0);
    expect(result.report?.calibration.costRatio).toBeUndefined();
    expect(result.report?.calibration.latencyRatio).toBeUndefined();
    const estimateEvent = result.events.find((e) => e.type === "estimate.produced");
    expect(
      estimateEvent && estimateEvent.type === "estimate.produced" && estimateEvent.estimate.source,
    ).toBe("fallback");
  });
});

describe("Estimator", () => {
  it("injects calibration notes and parses model structured output", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const harness = new HarnessLibrary({ dir: path.join(root, "harnesses") }).load(
      "estimate-tight@1",
    );
    let seenSystem = "";
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: (req) => {
        seenSystem = req.system ?? "";
        return {
          text: JSON.stringify({
            difficulty: 4,
            risk: "medium",
            verifiability: "objective",
            expectedTurns: 5,
            neededCapabilities: ["code", "tools"],
            expectedCostUsd: 0.01,
            expectedLatencyMs: 1000,
            confidence: 0.7,
            reasons: ["model says harder"],
          }),
        };
      },
    });
    const estimator = new Estimator({
      adapter,
      harness,
      calibration: {
        generatedAt: "2026-12-15T00:00:00.000Z",
        kinds: {
          "code-fix": {
            samples: 3,
            meanDifficultyError: 0.6,
            meanCostRatio: 1.2,
            meanLatencyRatio: 1.1,
            updatedAt: "2026-12-15T00:00:00.000Z",
          },
        },
      },
    });
    const estimate = await estimator.estimate({
      task: loaded.task,
      taskDir: loaded.taskDir,
    });
    expect(estimate.difficulty).toBe(4);
    expect(estimate.source).toBe("model");
    expect(seenSystem).toContain("higher than you estimated by 0.60");
  });

  it("retries once on invalid JSON then returns fallback estimate", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const harness = new HarnessLibrary({ dir: path.join(root, "harnesses") }).load(
      "estimate-tight@1",
    );
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: [{ text: "not json at all" }, { text: "still not json" }],
    });
    const trace = new TraceWriter({ traceId: "est-fallback", rootDir: root });
    const estimator = new Estimator({ adapter, harness });
    const estimate = await estimator.estimate({
      task: loaded.task,
      taskDir: loaded.taskDir,
      trace,
    });
    expect(adapter.callCount).toBe(2);
    expect(estimate.source).toBe("fallback");
    expect(estimate.difficulty).toBe(3);
    expect(estimate.confidence).toBe(0.2);
    expect(estimate.reasons.join(" ")).toContain("fallback");
    expect(estimate.expectedCostUsd).toBeGreaterThan(0);
    expect(estimate.expectedLatencyMs).toBeGreaterThan(0);
  });
});

describe("Reporter", () => {
  function context(adapterMode: "model" | "fail"): {
    ctx: ReportContext;
    trace: TraceWriter;
  } {
    const loaded = loadTaskFile(TASK_PATH());
    const trace = new TraceWriter({ traceId: "rep-test", rootDir: root });
    const estimate = ruleEstimate(loaded.task);
    const actual = {
      turns: 2,
      toolCalls: 1,
      toolFailures: 0,
      verificationsPassed: 1,
      verificationsFailed: 0,
      escalations: 0,
      costUsd: 0.01,
      latencyMs: 900,
    };
    const harness = new HarnessLibrary({ dir: path.join(root, "harnesses") }).load(
      "report-medium@1",
    );
    const ctx: ReportContext = {
      traceId: "rep-test",
      task: loaded.task,
      taskDir: loaded.taskDir,
      trace,
      decision: {
        modelId: "strong-a",
        harnessId: "execute-medium@1",
        delegate: false,
        utility: 0.1,
        reasons: [],
      },
      harness,
      modelId: "strong-a",
      harnessId: "execute-medium@1",
      outcome: "success",
      estimate,
      actual,
      maxTurns: 8,
      events: trace.events,
      reporterMode: adapterMode === "model" ? "auto" : "auto",
    };
    return { ctx, trace };
  }

  it("uses model-generated report when valid", async () => {
    const { ctx, trace } = context("model");
    const base = buildDeterministicReport({
      traceId: ctx.traceId,
      task: ctx.task,
      modelId: ctx.modelId,
      harnessId: ctx.harnessId,
      outcome: ctx.outcome,
      estimate: ctx.estimate,
      actual: ctx.actual,
      maxTurns: ctx.maxTurns,
      events: [],
    });
    const adapter = new FakeAdapter({
      id: "strong-a",
      script: [
        {
          text: JSON.stringify({
            ...base,
            observedDifficulty: 4,
            recommendations: ["model advice"],
          }),
        },
      ],
    });
    const harness = new HarnessLibrary({ dir: path.join(root, "harnesses") }).load(
      "report-medium@1",
    );
    const reporter = new Reporter({ adapter, harness, reporterMode: "auto" });
    const report = await reporter.report(ctx);
    expect(report.reporter).toBe("model");
    expect(report.observedDifficulty).toBe(4);
    expect(report.recommendations).toContain("model advice");
    expect(trace.events.some((e) => e.type === "model.called" && e.stage === "report")).toBe(true);
  });

  it("falls back to deterministic report on repeated invalid output or deterministic mode", async () => {
    const { ctx } = context("fail");
    const adapter = new FakeAdapter({
      id: "strong-a",
      script: [{ text: '{"bad":true}' }, { text: "still bad" }],
    });
    const harness = new HarnessLibrary({ dir: path.join(root, "harnesses") }).load(
      "report-medium@1",
    );
    const reporter = new Reporter({ adapter, harness, reporterMode: "auto" });
    const report = await reporter.report(ctx);
    expect(report.reporter).toBe("deterministic");
    expect(adapter.callCount).toBe(2);
    const detReporter = new Reporter({ reporterMode: "deterministic" });
    const det = await detReporter.report(ctx);
    expect(det.reporter).toBe("deterministic");
    expect(det.recommendations.length).toBeGreaterThan(0);
  });
});
