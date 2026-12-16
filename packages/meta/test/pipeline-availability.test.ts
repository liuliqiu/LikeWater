import path from "node:path";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { type AdapterFactory, fakeExecutionScript, Pipeline, ruleEstimate } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-availability-");
});

afterEach(() => {
  cleanupTempRoot(root);
  vi.restoreAllMocks();
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

function fakeFactory(): AdapterFactory {
  return (modelId, { stage, task, taskDir }) => {
    if (stage === "estimate") {
      return new FakeAdapter({
        id: modelId,
        script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
      });
    }
    if (stage === "execute") {
      return new FakeAdapter({ id: modelId, script: fakeExecutionScript(taskDir) });
    }
    return new FakeAdapter({ id: modelId, script: [] });
  };
}

describe("Pipeline credential degradation", () => {
  it("excludes models with missing env from routing candidates and warns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pipeline = new Pipeline({
      rootDir: root,
      env: {
        ALIYUN_TP_BASE_URL: "http://localhost:9999/v1",
        ALIYUN_TP_API_KEY: "dummy-aliyun",
      },
      fake: false,
      adapterFactory: fakeFactory(),
      rng: () => 1,
    });
    const availability = pipeline.modelAvailability();
    expect(availability.available.map((model) => model.id)).toEqual(["strong-a", "cheap-b"]);
    expect(availability.unavailable.map((info) => info.model.id)).toEqual([
      "deepseek-flash-direct",
    ]);

    const result = await pipeline.run({
      taskPath: TASK_PATH(),
      reporterMode: "deterministic",
    });
    expect(result.outcome).toBe("success");
    const dispatch = result.events.find((event) => event.type === "dispatch.decided");
    expect(dispatch).toBeDefined();
    if (dispatch && dispatch.type === "dispatch.decided") {
      expect(
        dispatch.decision.candidates?.some(
          (candidate) => candidate.modelId === "deepseek-flash-direct",
        ),
      ).toBe(false);
      expect(dispatch.decision.candidates?.length).toBeGreaterThan(0);
    }
    const warnings = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(warnings).toContain("deepseek-flash-direct");
    expect(warnings).toContain("DEEPSEEK_BASE_URL");
    expect(warnings).toContain("DEEPSEEK_API_KEY");
  });

  it("errors with missing env names only when no model is available", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pipeline = new Pipeline({
      rootDir: root,
      env: {},
      fake: false,
      adapterFactory: fakeFactory(),
      rng: () => 1,
    });
    await expect(
      pipeline.run({ taskPath: TASK_PATH(), reporterMode: "deterministic" }),
    ).rejects.toThrow(/ALIYUN_TP_BASE_URL/);
    await expect(
      pipeline.run({ taskPath: TASK_PATH(), reporterMode: "deterministic" }),
    ).rejects.toThrow(/DEEPSEEK_API_KEY/);
    expect(warn.mock.calls.length).toBeGreaterThan(0);
  });

  it("leaves LW_FAKE_MODEL=1 demo mode unaffected without any credentials", () => {
    const pipeline = new Pipeline({ rootDir: root, env: { LW_FAKE_MODEL: "1" } });
    expect(pipeline.fake).toBe(true);
    const availability = pipeline.modelAvailability();
    expect(availability.unavailable).toEqual([]);
    expect(availability.available).toHaveLength(3);
  });
});
