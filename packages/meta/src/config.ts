import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

export const DEFAULT_UTILITY_COST_WEIGHT = 2;
export const DEFAULT_UTILITY_LATENCY_WEIGHT = 0.005;

export const RouterConfigSchema = z.object({
  qualityFloor: z.number().min(0).max(1).default(0.8),
  qualityTolerance: z.number().min(0).max(1).default(0.05),
  /** Dollars per second of expected latency. */
  timeWeight: z.number().nonnegative().default(0.01),
  contextTokensPerTurn: z.number().positive().default(2000),
  outputTokensPerTurn: z.number().positive().default(500),
  toolLatencyMs: z.number().nonnegative().default(2000),
  /**
   * P2-2 utility scoring penalty per USD of estimated cost.
   * Default 2 meaning an extra $0.10 of cost costs 0.2 utility points
   * (0.2 probability-of-success points).
   */
  utilityCostWeight: z.number().nonnegative().default(DEFAULT_UTILITY_COST_WEIGHT),
  /**
   * P2-2 utility scoring penalty per second of estimated latency.
   * Default 0.005 meaning an extra minute costs 0.3 utility points
   * (roughly 0.5% success probability per 10 seconds).
   */
  utilityLatencyWeight: z.number().nonnegative().default(DEFAULT_UTILITY_LATENCY_WEIGHT),
  /** Tie-break only: preferred providers among candidates that already passed the quality gate. */
  preferredProviders: z.array(z.string()).optional(),
});
type ParsedRouterConfig = z.infer<typeof RouterConfigSchema>;
/** Utility weights are optional in literal configs for backward compatibility; defaults apply when omitted. */
export type RouterConfig = Omit<
  ParsedRouterConfig,
  "utilityCostWeight" | "utilityLatencyWeight"
> & {
  utilityCostWeight?: number;
  utilityLatencyWeight?: number;
};

export const RoutingConfigSchema = z.object({
  preferredProviders: z.array(z.string()).optional(),
});
export type RoutingConfig = z.infer<typeof RoutingConfigSchema>;

export const MetaRoleConfigSchema = z.object({
  modelId: z.string().min(1),
  harnessId: z.string().min(1),
  budgetUsd: z.number().nonnegative().optional(),
});

export const MetaModeSchema = z.enum(["fast", "thorough"]);
export type MetaMode = z.infer<typeof MetaModeSchema>;

export const ThoroughTriggerSchema = z.object({
  difficultyErrorAbs: z.number().positive().default(2),
  costRatio: z.number().positive().default(5),
  latencyRatio: z.number().positive().default(5),
});
export type ThoroughTrigger = z.infer<typeof ThoroughTriggerSchema>;

const META_DEFAULTS = {
  estimator: { modelId: "cheap-b", harnessId: "estimate-tight@1" },
  reporter: { modelId: "strong-a", harnessId: "report-medium@1" },
  mode: "fast" as const,
  explorationRate: 0.1,
  thoroughTrigger: { difficultyErrorAbs: 2, costRatio: 5, latencyRatio: 5 },
};

export const ScoringConfigSchema = z
  .object({
    router: RouterConfigSchema.default({
      qualityFloor: 0.8,
      qualityTolerance: 0.05,
      timeWeight: 0.01,
      contextTokensPerTurn: 2000,
      outputTokensPerTurn: 500,
      toolLatencyMs: 2000,
      utilityCostWeight: DEFAULT_UTILITY_COST_WEIGHT,
      utilityLatencyWeight: DEFAULT_UTILITY_LATENCY_WEIGHT,
    }),
    routing: RoutingConfigSchema.optional(),
    meta: z
      .object({
        estimator: MetaRoleConfigSchema,
        reporter: MetaRoleConfigSchema,
        mode: MetaModeSchema.default("fast"),
        explorationRate: z.number().min(0).max(1).default(0.1),
        thoroughTrigger: ThoroughTriggerSchema.default(META_DEFAULTS.thoroughTrigger),
      })
      .default(META_DEFAULTS),
    scoring: z
      .object({
        samplePrior: z.number().positive().default(10),
      })
      .default({ samplePrior: 10 }),
  })
  .transform((config) => {
    const preferredProviders =
      config.routing?.preferredProviders ?? config.router.preferredProviders;
    return {
      ...config,
      router: { ...config.router, preferredProviders: preferredProviders ?? [] },
      routing: { preferredProviders: preferredProviders ?? [] },
    };
  });
export type ScoringConfig = z.infer<typeof ScoringConfigSchema>;

export function loadScoringConfig(rootDir: string): ScoringConfig {
  const filePath = path.join(rootDir, "scoring", "scoring.yaml");
  if (!fs.existsSync(filePath)) return ScoringConfigSchema.parse({});
  const raw = YAML.parse(fs.readFileSync(filePath, "utf8"));
  return ScoringConfigSchema.parse(raw ?? {});
}
