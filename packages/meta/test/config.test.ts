import { describe, expect, it } from "vitest";
import { ScoringConfigSchema } from "../src/index.js";

const LEGACY_CONFIG = {
  router: {
    qualityFloor: 0.8,
    qualityTolerance: 0.05,
    timeWeight: 0.01,
    contextTokensPerTurn: 2000,
    outputTokensPerTurn: 500,
    toolLatencyMs: 2000,
  },
  meta: {
    estimator: { modelId: "cheap-b", harnessId: "estimate-tight@1", budgetUsd: 0.01 },
    reporter: { modelId: "strong-a", harnessId: "report-medium@1", budgetUsd: 0.05 },
  },
};

describe("meta fast/thorough config", () => {
  it("fills utility weight defaults for legacy config without them", () => {
    const config = ScoringConfigSchema.parse(LEGACY_CONFIG);
    expect(config.router.utilityCostWeight).toBe(2);
    expect(config.router.utilityLatencyWeight).toBe(0.005);
    const custom = ScoringConfigSchema.parse({
      ...LEGACY_CONFIG,
      router: { ...LEGACY_CONFIG.router, utilityCostWeight: 3, utilityLatencyWeight: 0.01 },
    });
    expect(custom.router.utilityCostWeight).toBe(3);
    expect(custom.router.utilityLatencyWeight).toBe(0.01);
  });

  it("fills defaults for legacy config without new meta fields", () => {
    const config = ScoringConfigSchema.parse(LEGACY_CONFIG);
    expect(config.meta.estimator).toEqual({
      modelId: "cheap-b",
      harnessId: "estimate-tight@1",
      budgetUsd: 0.01,
    });
    expect(config.meta.reporter).toEqual({
      modelId: "strong-a",
      harnessId: "report-medium@1",
      budgetUsd: 0.05,
    });
    expect(config.meta.mode).toBe("fast");
    expect(config.meta.explorationRate).toBe(0.1);
    expect(config.meta.thoroughTrigger).toEqual({
      difficultyErrorAbs: 2,
      costRatio: 5,
      latencyRatio: 5,
    });
  });

  it("fills defaults when meta is omitted entirely", () => {
    const config = ScoringConfigSchema.parse({});
    expect(config.meta.mode).toBe("fast");
    expect(config.meta.explorationRate).toBe(0.1);
    expect(config.meta.thoroughTrigger).toEqual({
      difficultyErrorAbs: 2,
      costRatio: 5,
      latencyRatio: 5,
    });
  });

  it("accepts explicitly configured fast/thorough fields", () => {
    const config = ScoringConfigSchema.parse({
      ...LEGACY_CONFIG,
      meta: {
        ...LEGACY_CONFIG.meta,
        mode: "thorough",
        explorationRate: 0.25,
        thoroughTrigger: { difficultyErrorAbs: 1.5, costRatio: 3, latencyRatio: 4 },
      },
    });
    expect(config.meta.mode).toBe("thorough");
    expect(config.meta.explorationRate).toBe(0.25);
    expect(config.meta.thoroughTrigger).toEqual({
      difficultyErrorAbs: 1.5,
      costRatio: 3,
      latencyRatio: 4,
    });
  });

  it("fills defaults for partial thoroughTrigger", () => {
    const config = ScoringConfigSchema.parse({
      ...LEGACY_CONFIG,
      meta: { ...LEGACY_CONFIG.meta, thoroughTrigger: { costRatio: 8 } },
    });
    expect(config.meta.thoroughTrigger).toEqual({
      difficultyErrorAbs: 2,
      costRatio: 8,
      latencyRatio: 5,
    });
  });

  it("rejects out-of-range explorationRate and unknown mode", () => {
    expect(() =>
      ScoringConfigSchema.parse({
        ...LEGACY_CONFIG,
        meta: { ...LEGACY_CONFIG.meta, explorationRate: 1.5 },
      }),
    ).toThrow();
    expect(() =>
      ScoringConfigSchema.parse({
        ...LEGACY_CONFIG,
        meta: { ...LEGACY_CONFIG.meta, mode: "turbo" },
      }),
    ).toThrow();
  });
});
