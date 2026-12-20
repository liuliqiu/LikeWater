import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadYamlFile } from "../config.js";
import { DEFAULT_ENTITY_PATTERNS } from "./chunker.js";
import type { ContextManagerConfig } from "./manager.js";
import {
  DEFAULT_CACHE_HIT_RATIO,
  DEFAULT_CACHE_WRITE_PREMIUM,
  type SchedulerConfig,
} from "./scheduler.js";

function isValidRegex(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

const ContextConfigShape = {
  compressionRatio: z.number().positive().max(1),
  checkpoints: z.array(z.number().min(0).max(1)).min(1),
  forceAt: z.number().min(0).max(1),
  hardAt: z.number().min(0).max(1),
  sigmoidA: z.number(),
  sigmoidB: z.number(),
  sigmoidG: z.number(),
  sigmoidC: z.number(),
  largeGroupThreshold: z.number().min(0).max(1),
  keepRecentTurnGroups: z.number().int().nonnegative(),
  cooldownTurns: z.number().int().nonnegative(),
  injectTtlTurns: z.number().int().nonnegative(),
  dedupThreshold: z.number().min(0).max(1),
  clusterJoinThreshold: z.number().min(0).max(1),
  blueprintMaxTokens: z.number().int().positive(),
  queryTopK: z.number().int().positive(),
  queryDefaultBudget: z.number().int().positive(),
  entityRegex: z
    .array(z.string().min(1))
    .min(1)
    .refine((patterns) => patterns.every(isValidRegex), {
      message: "entityRegex must contain valid regular expressions",
    }),
};

/** Full context_tool configuration (root context.yaml with defaults applied). */
export const ContextConfigSchema = z.object(ContextConfigShape).strict();
export type ContextConfig = z.infer<typeof ContextConfigSchema>;

/** Partial override accepted in task.yaml `context` and in context.yaml merging. */
export const PartialContextConfigSchema = z.object(ContextConfigShape).partial().strict();
export type PartialContextConfig = z.infer<typeof PartialContextConfigSchema>;

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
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
  entityRegex: [...DEFAULT_ENTITY_PATTERNS],
};

/**
 * Merge a base config (root context.yaml) with a partial override (task.context)
 * and validate the final result. Unknown fields in either input are rejected.
 */
export function mergeContextConfig(
  base: Partial<ContextConfig> = {},
  override: Partial<ContextConfig> = {},
): ContextConfig {
  const baseValidated = PartialContextConfigSchema.parse(base ?? {});
  const overrideValidated = PartialContextConfigSchema.parse(override ?? {});
  return ContextConfigSchema.parse({
    ...DEFAULT_CONTEXT_CONFIG,
    ...baseValidated,
    ...overrideValidated,
  });
}

/** Read `<rootDir>/context.yaml` (missing file means documented defaults). */
export function loadContextConfig(rootDir: string): ContextConfig {
  const filePath = path.join(rootDir, "context.yaml");
  if (!fs.existsSync(filePath)) return mergeContextConfig({}, {});
  const raw = loadYamlFile<unknown>(filePath);
  const parsed = PartialContextConfigSchema.parse(raw ?? {});
  return mergeContextConfig(parsed, {});
}

/** Map the shared context config to scheduler-only knobs. */
export function toSchedulerConfig(config: ContextConfig): Partial<SchedulerConfig> {
  return {
    checkpoints: [...config.checkpoints],
    forceAt: config.forceAt,
    hardAt: config.hardAt,
    sigmoidA: config.sigmoidA,
    sigmoidB: config.sigmoidB,
    sigmoidG: config.sigmoidG,
    sigmoidC: config.sigmoidC,
    largeGroupThreshold: config.largeGroupThreshold,
    keepRecentTurnGroups: config.keepRecentTurnGroups,
    cooldownTurns: config.cooldownTurns,
    cacheHitRatio: DEFAULT_CACHE_HIT_RATIO,
    cacheWritePremium: DEFAULT_CACHE_WRITE_PREMIUM,
  };
}

/** Map the shared context config to ContextManager/ContextToolService knobs. */
export function toContextManagerConfig(config: ContextConfig): Partial<ContextManagerConfig> {
  return {
    compressionRatio: config.compressionRatio,
    dedupThreshold: config.dedupThreshold,
    clusterJoinThreshold: config.clusterJoinThreshold,
    blueprintMaxTokens: config.blueprintMaxTokens,
    queryTopK: config.queryTopK,
    queryDefaultBudget: config.queryDefaultBudget,
    injectTtlTurns: config.injectTtlTurns,
    entityRegex: [...config.entityRegex],
  };
}
