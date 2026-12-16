import path from "node:path";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanupTempRoot,
  createTempRoot,
  setMetaExplorationRate,
  setMetaMode,
} from "../../../tests/helpers/temp-root.js";
import { type AdapterFactory, fakeExecutionScript, loadTaskFile, Pipeline } from "../src/index.js";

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
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const result = await pipeline.run({ taskPath: TASK_PATH(), reporterMode: "deterministic" });
    expect(result.outcome).toBe("success");
    expect(estimateCalls()).toBe(0);
    expect(result.estimate.source).toBe("rules");
    expect(result.events.some((e) => e.type === "model.called" && e.stage === "estimate")).toBe(
      false,
    );
    const estimateEvent = result.events.find((e) => e.type === "estimate.produced");
    expect(estimateEvent).toBeDefined();
    if (estimateEvent && estimateEvent.type === "estimate.produced") {
      expect(estimateEvent.mode).toBe("fast");
      expect(estimateEvent.exploration).toBe(false);
    }
  });

  it("fast mode explores via LLM when explorationRate=1 and records it", async () => {
    setMetaMode(root, "fast");
    setMetaExplorationRate(root, 1);
    const { factory, estimateCalls } = countingFactory();
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 0,
    });
    const result = await pipeline.run({ taskPath: TASK_PATH(), reporterMode: "deterministic" });
    expect(result.outcome).toBe("success");
    expect(estimateCalls()).toBe(1);
    expect(result.estimate.source).toBe("model");
    const estimateEvent = result.events.find((e) => e.type === "estimate.produced");
    expect(estimateEvent).toBeDefined();
    if (estimateEvent && estimateEvent.type === "estimate.produced") {
      expect(estimateEvent.mode).toBe("thorough");
      expect(estimateEvent.exploration).toBe(true);
    }
  });

  it("fast mode uses injected rng to decide exploration", async () => {
    setMetaMode(root, "fast");
    setMetaExplorationRate(root, 0.5);

    const skip = countingFactory();
    const skipPipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: skip.factory,
      rng: () => 0.6,
    });
    const skipped = await skipPipeline.run({
      taskPath: TASK_PATH(),
      reporterMode: "deterministic",
    });
    expect(skip.estimateCalls()).toBe(0);
    expect(skipped.estimate.source).toBe("rules");
    const skippedEvent = skipped.events.find((e) => e.type === "estimate.produced");
    if (skippedEvent && skippedEvent.type === "estimate.produced") {
      expect(skippedEvent.mode).toBe("fast");
      expect(skippedEvent.exploration).toBe(false);
    }

    const explore = countingFactory();
    const explorePipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: explore.factory,
      rng: () => 0.1,
    });
    const explored = await explorePipeline.run({
      taskPath: TASK_PATH(),
      reporterMode: "deterministic",
    });
    expect(explore.estimateCalls()).toBe(1);
    expect(explored.estimate.source).toBe("model");
    const exploredEvent = explored.events.find((e) => e.type === "estimate.produced");
    if (exploredEvent && exploredEvent.type === "estimate.produced") {
      expect(exploredEvent.mode).toBe("thorough");
      expect(exploredEvent.exploration).toBe(true);
    }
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
    const estimateEvent = result.events.find((e) => e.type === "estimate.produced");
    expect(estimateEvent).toBeDefined();
    if (estimateEvent && estimateEvent.type === "estimate.produced") {
      expect(estimateEvent.mode).toBe("thorough");
      expect(estimateEvent.exploration).toBe(false);
    }
  });

  it("estimate-only path also respects meta.mode", async () => {
    setMetaMode(root, "fast");
    const fast = countingFactory();
    const fastPipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: fast.factory,
      rng: () => 1,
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
