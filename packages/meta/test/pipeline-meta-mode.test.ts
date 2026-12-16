import path from "node:path";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanupTempRoot,
  createTempRoot,
  setMetaMode,
} from "../../../tests/helpers/temp-root.js";
import {
  type AdapterFactory,
  fakeExecutionScript,
  loadTaskFile,
  Pipeline,
} from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-meta-mode-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

const VALID_ESTIMATE = JSON.stringify({
  difficulty: 4,
  risk: "medium",
  verifiability: "objective",
  expectedTurns: 5,
  neededCapabilities: ["code", "tools"],
  expectedCostUsd: 0.01,
  expectedLatencyMs: 1000,
  confidence: 0.7,
  reasons: ["model says harder"],
});

function countingFactory(): { factory: AdapterFactory; estimateCalls: () => number } {
  const estimateAdapters: FakeAdapter[] = [];
  const factory: AdapterFactory = (modelId, { stage, taskDir }) => {
    if (stage === "estimate") {
      const adapter = new FakeAdapter({
        id: modelId,
        script: [{ text: VALID_ESTIMATE }],
      });
      estimateAdapters.push(adapter);
      return adapter;
    }
    if (stage === "execute") {
      return new FakeAdapter({ id: modelId, script: fakeExecutionScript(taskDir) });
    }
    return new FakeAdapter({ id: modelId, script: [] });
  };
  return {
    factory,
    estimateCalls: () => estimateAdapters.reduce((sum, adapter) => sum + adapter.callCount, 0),
  };
}

describe("Pipeline meta.mode wiring", () => {
  it("fast mode skips the estimator model and yields a rules estimate", async () => {
    setMetaMode(root, "fast");
    const { factory, estimateCalls } = countingFactory();
    const pipeline = new Pipeline({ rootDir: root, fake: true, adapterFactory: factory });
    const result = await pipeline.run({ taskPath: TASK_PATH(), reporterMode: "deterministic" });
    expect(result.outcome).toBe("success");
    expect(estimateCalls()).toBe(0);
    expect(result.estimate.source).toBe("rules");
    expect(result.events.some((e) => e.type === "model.called" && e.stage === "estimate")).toBe(
      false,
    );
  });

  it("thorough mode calls the estimator model and yields a model estimate", async () => {
    setMetaMode(root, "thorough");
    const { factory, estimateCalls } = countingFactory();
    const pipeline = new Pipeline({ rootDir: root, fake: true, adapterFactory: factory });
    const result = await pipeline.run({ taskPath: TASK_PATH(), reporterMode: "deterministic" });
    expect(result.outcome).toBe("success");
    expect(estimateCalls()).toBe(1);
    expect(result.estimate.source).toBe("model");
    expect(result.estimate.difficulty).toBe(4);
    expect(result.events.some((e) => e.type === "model.called" && e.stage === "estimate")).toBe(
      true,
    );
  });

  it("estimate-only path also respects meta.mode", async () => {
    setMetaMode(root, "fast");
    const fast = countingFactory();
    const fastPipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: fast.factory,
    });
    const loadedFast = loadTaskFile(TASK_PATH());
    const fastEstimate = await fastPipeline.estimateTask(loadedFast.task, loadedFast.taskDir);
    expect(fast.estimateCalls()).toBe(0);
    expect(fastEstimate.source).toBe("rules");

    setMetaMode(root, "thorough");
    const thorough = countingFactory();
    const thoroughPipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: thorough.factory,
    });
    const loaded = loadTaskFile(TASK_PATH());
    const thoroughEstimate = await thoroughPipeline.estimateTask(loaded.task, loaded.taskDir);
    expect(thorough.estimateCalls()).toBe(1);
    expect(thoroughEstimate.source).toBe("model");
  });
});
