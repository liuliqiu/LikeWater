import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { loadObservedLatency, Pipeline } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-pipeline-feedback-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

describe("Pipeline pricing feedback", () => {
  it("records pricing source/version on model.called, report and run.finished", async () => {
    fs.writeFileSync(
      path.join(root, "data", "pricing-override.yaml"),
      `version: "override-v9"
models:
  strong-a:
    costPerMTok: { in: 1.0, out: 2.0 }
    nightDiscount: { start: "22:00", end: "08:00", factor: 0.5, timezone: UTC }
`,
      "utf8",
    );
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      rng: () => 1,
      now: () => new Date("2026-12-20T23:00:00Z"),
    });
    const result = await pipeline.run({ taskPath: TASK_PATH() });
    expect(result.outcome).toBe("success");

    const modelCalled = result.events.find((event) => event.type === "model.called");
    expect(modelCalled).toBeDefined();
    if (modelCalled && modelCalled.type === "model.called" && modelCalled.modelId === "strong-a") {
      expect(modelCalled.pricing).toMatchObject({
        source: "override-file",
        version: "override-v9",
        nightDiscountApplied: true,
        nightDiscountFactor: 0.5,
      });
      expect(modelCalled.pricing?.costPerMTok).toEqual({ in: 0.5, out: 1.0 });
    }
    expect(result.report?.pricing).toMatchObject({
      source: "override-file",
      version: "override-v9",
    });
    const finished = result.events.find((event) => event.type === "run.finished");
    expect(finished && finished.type === "run.finished" ? finished.pricingVersion : undefined).toBe(
      "override-v9",
    );
  });

  it("writes observed latency after runs and can be refreshed on demand", async () => {
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const result = await pipeline.run({ taskPath: TASK_PATH() });
    expect(result.outcome).toBe("success");
    const observed = loadObservedLatency(root);
    expect(observed).toBeDefined();
    const strong = observed?.models["strong-a"];
    expect(strong).toBeDefined();
    expect(strong?.samples).toBeGreaterThanOrEqual(1);
    expect(strong?.p95LatencyMs).toBeGreaterThan(0);
  });
});
