import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

export const RouterConfigSchema = z.object({
  qualityFloor: z.number().min(0).max(1).default(0.8),
  qualityTolerance: z.number().min(0).max(1).default(0.05),
  /** Dollars per second of expected latency. */
  timeWeight: z.number().nonnegative().default(0.01),
  contextTokensPerTurn: z.number().positive().default(2000),
  outputTokensPerTurn: z.number().positive().default(500),
  toolLatencyMs: z.number().nonnegative().default(2000),
});
export type RouterConfig = z.infer<typeof RouterConfigSchema>;

export const MetaRoleConfigSchema = z.object({
  modelId: z.string().min(1),
  harnessId: z.string().min(1),
  budgetUsd: z.number().nonnegative().optional(),
});

export const ScoringConfigSchema = z.object({
  router: RouterConfigSchema.default({
    qualityFloor: 0.8,
    qualityTolerance: 0.05,
    timeWeight: 0.01,
    contextTokensPerTurn: 2000,
    outputTokensPerTurn: 500,
    toolLatencyMs: 2000,
  }),
  meta: z
    .object({
      estimator: MetaRoleConfigSchema,
      reporter: MetaRoleConfigSchema,
    })
    .default({
      estimator: { modelId: "cheap-b", harnessId: "estimate-tight@1" },
      reporter: { modelId: "strong-a", harnessId: "report-medium@1" },
    }),
  scoring: z
    .object({
      samplePrior: z.number().positive().default(10),
    })
    .default({ samplePrior: 10 }),
});
export type ScoringConfig = z.infer<typeof ScoringConfigSchema>;

export function loadScoringConfig(rootDir: string): ScoringConfig {
  const filePath = path.join(rootDir, "scoring", "scoring.yaml");
  if (!fs.existsSync(filePath)) return ScoringConfigSchema.parse({});
  const raw = YAML.parse(fs.readFileSync(filePath, "utf8"));
  return ScoringConfigSchema.parse(raw ?? {});
}
