import path from "node:path";
import { HarnessLibrary } from "@likewater/harness";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { Estimator, loadTaskFile } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-estimator-fast-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

const VALID_ESTIMATE = {
  difficulty: 4,
  risk: "medium",
  verifiability: "objective",
  expectedTurns: 5,
  neededCapabilities: ["code", "tools"],
  expectedCostUsd: 0.01,
  expectedLatencyMs: 1000,
  confidence: 0.7,
  reasons: ["model says harder"],
};

function harness(): ReturnType<HarnessLibrary["load"]> {
  return new HarnessLibrary({ dir: path.join(root, "harnesses") }).load("estimate-tight@1");
}

describe("Estimator mode", () => {
  it("fast mode skips the adapter and returns a rules estimate", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: () => {
        throw new Error("adapter must not be called in fast mode");
      },
    });
    const estimator = new Estimator({ adapter, harness: harness(), mode: "fast" });
    const estimate = await estimator.estimate({
      task: loaded.task,
      taskDir: loaded.taskDir,
    });
    expect(adapter.callCount).toBe(0);
    expect(estimate.source).toBe("rules");
  });

  it("thorough mode (and default) calls the adapter and returns a model estimate", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: [{ text: JSON.stringify(VALID_ESTIMATE) }],
    });
    const estimator = new Estimator({ adapter, harness: harness(), mode: "thorough" });
    const estimate = await estimator.estimate({
      task: loaded.task,
      taskDir: loaded.taskDir,
    });
    expect(adapter.callCount).toBe(1);
    expect(estimate.source).toBe("model");
    expect(estimate.difficulty).toBe(4);

    const defaultAdapter = new FakeAdapter({
      id: "cheap-b",
      script: [{ text: JSON.stringify(VALID_ESTIMATE) }],
    });
    const defaultEstimator = new Estimator({ adapter: defaultAdapter, harness: harness() });
    const defaultEstimate = await defaultEstimator.estimate({
      task: loaded.task,
      taskDir: loaded.taskDir,
    });
    expect(defaultAdapter.callCount).toBe(1);
    expect(defaultEstimate.source).toBe("model");
  });

  it("fast mode with explorationRate=0 stays fast and records non-exploration meta", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: () => {
        throw new Error("adapter must not be called when not exploring");
      },
    });
    const estimator = new Estimator({
      adapter,
      harness: harness(),
      mode: "fast",
      explorationRate: 0,
      rng: () => 0,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(adapter.callCount).toBe(0);
    expect(estimate.source).toBe("rules");
    expect(estimator.lastMeta).toEqual({ mode: "fast", exploration: false });
  });

  it("fast mode with explorationRate=1 explores via the LLM path", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: [{ text: JSON.stringify(VALID_ESTIMATE) }],
    });
    const estimator = new Estimator({
      adapter,
      harness: harness(),
      mode: "fast",
      explorationRate: 1,
      rng: () => 0,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(adapter.callCount).toBe(1);
    expect(estimate.source).toBe("model");
    expect(estimate.difficulty).toBe(4);
    expect(estimator.lastMeta).toEqual({ mode: "thorough", exploration: true });
  });

  it("fast mode respects rng >= explorationRate and skips exploration", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: () => {
        throw new Error("adapter must not be called when rng >= rate");
      },
    });
    const estimator = new Estimator({
      adapter,
      harness: harness(),
      mode: "fast",
      explorationRate: 0.5,
      rng: () => 0.5,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(adapter.callCount).toBe(0);
    expect(estimate.source).toBe("rules");
    expect(estimator.lastMeta).toEqual({ mode: "fast", exploration: false });
  });

  it("thorough mode records thorough non-exploration meta", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const adapter = new FakeAdapter({
      id: "cheap-b",
      script: [{ text: JSON.stringify(VALID_ESTIMATE) }],
    });
    const estimator = new Estimator({
      adapter,
      harness: harness(),
      mode: "thorough",
      explorationRate: 1,
      rng: () => 0,
    });
    const estimate = await estimator.estimate({ task: loaded.task, taskDir: loaded.taskDir });
    expect(adapter.callCount).toBe(1);
    expect(estimate.source).toBe("model");
    expect(estimator.lastMeta).toEqual({ mode: "thorough", exploration: false });
  });
});
