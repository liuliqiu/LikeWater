import fs from "node:fs";
import path from "node:path";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, setMetaMode } from "../../../tests/helpers/temp-root.js";
import {
  type AdapterFactory,
  Estimator,
  fakeExecutionScript,
  loadTaskFile,
  Pipeline,
  ruleEstimate,
} from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-estimates-jsonl-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");
const ESTIMATES_FILE = () => path.join(root, "data", "estimates.jsonl");

function readRecords(): Array<Record<string, unknown>> {
  return fs
    .readFileSync(ESTIMATES_FILE(), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("estimates.jsonl recording and thorough review trigger", () => {
  it("appends one complete record per FakeModel run", async () => {
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const result = await pipeline.run({ taskPath: TASK_PATH() });
    expect(result.outcome).toBe("success");
    expect(fs.existsSync(ESTIMATES_FILE())).toBe(true);
    const records = readRecords();
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    const report = result.report!;
    for (const field of [
      "kind",
      "taskId",
      "difficulty",
      "expectedTurns",
      "expectedCostUsd",
      "expectedLatencyMs",
      "actualDifficulty",
      "actualTurns",
      "actualCostUsd",
      "actualLatencyMs",
      "difficultyError",
      "costRatio",
      "latencyRatio",
      "outcome",
      "needsThoroughReview",
      "reasons",
    ]) {
      expect(rec, field).toHaveProperty(field);
    }
    expect(rec.kind).toBe("code-fix");
    expect(rec.taskId).toBe(report.taskId);
    expect(rec.difficulty).toBe(report.estimate.difficulty);
    expect(rec.expectedTurns).toBe(report.estimate.expectedTurns);
    expect(rec.expectedCostUsd).toBe(report.estimate.expectedCostUsd);
    expect(rec.expectedLatencyMs).toBe(report.estimate.expectedLatencyMs);
    expect(rec.actualDifficulty).toBe(report.observedDifficulty);
    expect(rec.actualTurns).toBe(report.actual.turns);
    expect(rec.actualCostUsd).toBe(report.actual.costUsd);
    expect(rec.actualLatencyMs).toBe(report.actual.latencyMs);
    expect(rec.difficultyError).toBe(report.calibration.difficultyError);
    expect(rec.outcome).toBe("success");
    expect(typeof rec.needsThoroughReview).toBe("boolean");
    expect(Array.isArray(rec.reasons)).toBe(true);
    // Normal successful FakeModel run with small deviation should not trigger review.
    expect(rec.needsThoroughReview).toBe(false);
    expect(report.needsThoroughReview).toBe(false);
    expect(report.thoroughReasons).toEqual([]);
    expect(rec.reasons).toEqual([]);
    const reportEvent = result.events.find((e) => e.type === "report.produced");
    expect(reportEvent).toBeDefined();
    if (reportEvent && reportEvent.type === "report.produced") {
      expect(reportEvent.report.needsThoroughReview).toBe(false);
    }
  });

  it("flags a large deviation (actual cost far above estimate) and lists reasons", async () => {
    setMetaMode(root, "thorough");
    const lowEstimate = JSON.stringify({
      difficulty: 1,
      risk: "low",
      verifiability: "objective",
      expectedTurns: 2,
      neededCapabilities: ["code", "tools"],
      expectedCostUsd: 0.000001,
      expectedLatencyMs: 1,
      confidence: 0.7,
      reasons: ["low estimate"],
    });
    const factory: AdapterFactory = (modelId, { stage, taskDir }) => {
      if (stage === "estimate") {
        return new FakeAdapter({ id: modelId, script: [{ text: lowEstimate }] });
      }
      if (stage === "execute") {
        return new FakeAdapter({
          id: modelId,
          script: fakeExecutionScript(taskDir),
          costPerMTok: { in: 0.1, out: 0.1 },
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
    const result = await pipeline.run({
      taskPath: TASK_PATH(),
      reporterMode: "deterministic",
    });
    expect(result.outcome).toBe("success");
    const report = result.report!;
    expect(report.estimate.difficulty).toBe(1);
    expect(report.calibration.difficultyError).toBe(
      report.observedDifficulty - report.estimate.difficulty,
    );
    expect(report.needsThoroughReview).toBe(true);
    expect(report.thoroughReasons?.length).toBeGreaterThan(0);
    expect(report.thoroughReasons?.some((r) => r.startsWith("costRatio:"))).toBe(true);
    const records = readRecords();
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.needsThoroughReview).toBe(true);
    expect(Array.isArray(rec.reasons)).toBe(true);
    expect((rec.reasons as string[]).some((r) => r.startsWith("costRatio:"))).toBe(true);
    expect(rec.costRatio as number).toBeGreaterThan(5);
    const reportEvent = result.events.find((e) => e.type === "report.produced");
    if (reportEvent && reportEvent.type === "report.produced") {
      expect(reportEvent.report.needsThoroughReview).toBe(true);
      expect(reportEvent.report.thoroughReasons?.length).toBeGreaterThan(0);
    }
  });

  it("flags non-success outcomes in reasons", async () => {
    const factory: AdapterFactory = (modelId, { stage }) => {
      if (stage === "estimate") {
        const loaded = loadTaskFile(TASK_PATH());
        return new FakeAdapter({
          id: modelId,
          script: [{ object: ruleEstimate(loaded.task) }],
        });
      }
      if (stage === "execute") {
        // Never write a solution: verifiers fail and the outcome is non-success.
        return new FakeAdapter({
          id: modelId,
          script: [{ text: "giving up" }, { text: "still nothing" }],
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
    const result = await pipeline.run({
      taskPath: TASK_PATH(),
      reporterMode: "deterministic",
    });
    expect(result.outcome).not.toBe("success");
    const rec = readRecords()[0]!;
    expect(rec.needsThoroughReview).toBe(true);
    expect(rec.outcome).toBe(result.outcome);
    expect((rec.reasons as string[]).some((r) => r === `outcome:${result.outcome}`)).toBe(true);
  });

  it("fast estimate for the same kind reads back the recorded history", async () => {
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    await pipeline.run({ taskPath: TASK_PATH() });
    const records = readRecords();
    expect(records).toHaveLength(1);
    const rec = records[0]!;

    const loaded = loadTaskFile(TASK_PATH());
    const estimator = new Estimator({
      adapter: new FakeAdapter({ id: "cheap-b", script: [] }),
      harness: new Pipeline({ rootDir: root, fake: true }).library.load("estimate-tight@1"),
      mode: "fast",
      estimatesFile: ESTIMATES_FILE(),
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(estimate.source).toBe("rules");
    expect(estimate.reasons).toContain(`history:${loaded.task.kind}:n=1`);
    expect(estimate.difficulty).toBe(
      Math.min(5, Math.max(1, Math.round(rec.actualDifficulty as number))),
    );
    expect(estimate.expectedTurns).toBe(Math.max(1, Math.round(rec.actualTurns as number)));
    expect(estimate.expectedCostUsd).toBeCloseTo(rec.actualCostUsd as number, 10);
    expect(estimate.expectedLatencyMs).toBe(Math.round(rec.actualLatencyMs as number));
  });
});
