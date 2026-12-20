import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import {
  ContextConfigSchema,
  DEFAULT_CACHE_HIT_RATIO,
  DEFAULT_CONTEXT_CONFIG,
  DEFAULT_SCHEDULER_CONFIG,
  loadContextConfig,
  mergeContextConfig,
  PartialContextConfigSchema,
  TaskSpecSchema,
  toContextManagerConfig,
  toSchedulerConfig,
} from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-context-config-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("context config", () => {
  it("has the documented defaults matching scheduler/tool defaults", () => {
    expect(DEFAULT_CONTEXT_CONFIG).toMatchObject({
      compressionRatio: 0.125,
      checkpoints: [0.4, 0.6, 0.8],
      forceAt: 0.8,
      hardAt: 0.95,
      sigmoidA: 4,
      sigmoidB: 2,
      sigmoidG: 2,
      sigmoidC: 0,
      largeGroupThreshold: 0.05,
      keepRecentTurnGroups: 2,
      cooldownTurns: 3,
      injectTtlTurns: 6,
      dedupThreshold: 0.97,
      clusterJoinThreshold: 0.75,
      blueprintMaxTokens: 2000,
      queryTopK: 5,
      queryDefaultBudget: 1500,
      entityRegex: ["[A-Za-z_][A-Za-z0-9_]{2,}", "[\\w.]+\\.(?:ts|js|yaml|json)"],
    });
    expect(toSchedulerConfig(DEFAULT_CONTEXT_CONFIG)).toMatchObject({
      cacheHitRatio: DEFAULT_SCHEDULER_CONFIG.cacheHitRatio,
      cacheWritePremium: DEFAULT_SCHEDULER_CONFIG.cacheWritePremium,
      checkpoints: DEFAULT_SCHEDULER_CONFIG.checkpoints,
      forceAt: DEFAULT_SCHEDULER_CONFIG.forceAt,
      hardAt: DEFAULT_SCHEDULER_CONFIG.hardAt,
      sigmoidA: DEFAULT_SCHEDULER_CONFIG.sigmoidA,
      sigmoidB: DEFAULT_SCHEDULER_CONFIG.sigmoidB,
      sigmoidG: DEFAULT_SCHEDULER_CONFIG.sigmoidG,
      sigmoidC: DEFAULT_SCHEDULER_CONFIG.sigmoidC,
      largeGroupThreshold: DEFAULT_SCHEDULER_CONFIG.largeGroupThreshold,
      keepRecentTurnGroups: DEFAULT_SCHEDULER_CONFIG.keepRecentTurnGroups,
      cooldownTurns: DEFAULT_SCHEDULER_CONFIG.cooldownTurns,
    });
    expect(toContextManagerConfig(DEFAULT_CONTEXT_CONFIG)).toMatchObject({
      compressionRatio: 0.125,
      injectTtlTurns: 6,
      dedupThreshold: 0.97,
      clusterJoinThreshold: 0.75,
      blueprintMaxTokens: 2000,
      queryTopK: 5,
      queryDefaultBudget: 1500,
    });
  });

  it("exposes the cache-hit ratio default (1/50)", () => {
    expect(DEFAULT_CACHE_HIT_RATIO).toBe(1 / 50);
    expect(DEFAULT_SCHEDULER_CONFIG.cacheHitRatio).toBe(1 / 50);
    expect(DEFAULT_SCHEDULER_CONFIG.cacheWritePremium).toBe(0);
  });

  it("loads the repo-root context.yaml", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const config = loadContextConfig(repoRoot);
    expect(config).toEqual(DEFAULT_CONTEXT_CONFIG);
  });

  it("falls back to defaults when context.yaml is missing", () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lw-context-empty-"));
    try {
      expect(loadContextConfig(emptyRoot)).toEqual(DEFAULT_CONTEXT_CONFIG);
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it("loads partial overrides from <rootDir>/context.yaml with defaults merged", () => {
    const cfgRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lw-context-yaml-"));
    try {
      fs.writeFileSync(
        path.join(cfgRoot, "context.yaml"),
        ["hardAt: 0.9", "queryTopK: 3", "checkpoints: [0.5, 0.75]"].join("\n"),
        "utf8",
      );
      const config = loadContextConfig(cfgRoot);
      expect(config.hardAt).toBe(0.9);
      expect(config.queryTopK).toBe(3);
      expect(config.checkpoints).toEqual([0.5, 0.75]);
      expect(config.forceAt).toBe(0.8);
      expect(config.entityRegex).toEqual(DEFAULT_CONTEXT_CONFIG.entityRegex);
    } finally {
      fs.rmSync(cfgRoot, { recursive: true, force: true });
    }
  });

  it("rejects unknown fields and invalid values", () => {
    expect(() => PartialContextConfigSchema.parse({ unknownKnob: 1 })).toThrow();
    expect(() => ContextConfigSchema.parse({ ...DEFAULT_CONTEXT_CONFIG, forceAt: 2 })).toThrow();
    expect(() =>
      ContextConfigSchema.parse({ ...DEFAULT_CONTEXT_CONFIG, checkpoints: [] }),
    ).toThrow();
    expect(() =>
      ContextConfigSchema.parse({ ...DEFAULT_CONTEXT_CONFIG, keepRecentTurnGroups: -1 }),
    ).toThrow();
    expect(() =>
      ContextConfigSchema.parse({ ...DEFAULT_CONTEXT_CONFIG, hardAt: "high" }),
    ).toThrow();
    expect(() =>
      ContextConfigSchema.parse({ ...DEFAULT_CONTEXT_CONFIG, entityRegex: ["("] }),
    ).toThrow();
    const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lw-context-bad-"));
    try {
      fs.writeFileSync(path.join(badRoot, "context.yaml"), "forceAt: nope\n", "utf8");
      expect(() => loadContextConfig(badRoot)).toThrow();
      fs.writeFileSync(path.join(badRoot, "context.yaml"), "mystery: 1\n", "utf8");
      expect(() => loadContextConfig(badRoot)).toThrow();
    } finally {
      fs.rmSync(badRoot, { recursive: true, force: true });
    }
  });

  it("merges task-level overrides over base config and validates them", () => {
    const base = mergeContextConfig({}, { hardAt: 0.9, queryTopK: 4 });
    const merged = mergeContextConfig(base, { queryTopK: 2, injectTtlTurns: 9 });
    expect(merged.hardAt).toBe(0.9);
    expect(merged.queryTopK).toBe(2);
    expect(merged.injectTtlTurns).toBe(9);
    expect(merged.forceAt).toBe(DEFAULT_CONTEXT_CONFIG.forceAt);
    expect(base.queryTopK).toBe(4);
    expect(() => mergeContextConfig(base, { unknownKnob: 1 } as never)).toThrow();
  });

  it("accepts optional context overrides in TaskSpecSchema and rejects unknown fields", () => {
    const task = TaskSpecSchema.parse({
      id: "t1",
      kind: "code-fix",
      input: "Fix",
      sideEffect: "reversible",
      context: { hardAt: 0.9, entityRegex: ["[a-z]+"] },
    });
    expect(task.context).toEqual({ hardAt: 0.9, entityRegex: ["[a-z]+"] });
    expect(() =>
      TaskSpecSchema.parse({
        id: "t1",
        kind: "code-fix",
        input: "Fix",
        sideEffect: "reversible",
        context: { bogus: true },
      }),
    ).toThrow();
  });
});
