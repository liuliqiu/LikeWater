import fs from "node:fs";
import path from "node:path";
import { readJsonFile, repoPaths } from "@likewater/core";
import YAML from "yaml";
import { z } from "zod";

export const StaticScoreSchema = z.object({
  value: z.number().min(0).max(1),
  source: z.string(),
  fetchedAt: z.string(),
  raw: z.record(z.string(), z.number()).optional(),
});
export type StaticScore = z.infer<typeof StaticScoreSchema>;

export const PublicBenchmarksSchema = z.object({
  models: z.record(z.string(), z.record(z.string(), StaticScoreSchema)),
});
export type PublicBenchmarks = z.infer<typeof PublicBenchmarksSchema>;

export function loadPublicBenchmarks(rootDir: string): PublicBenchmarks {
  const filePath = path.join(repoPaths(rootDir).publicBenchmarksDir, "models.yaml");
  if (!fs.existsSync(filePath)) return { models: {} };
  const raw = YAML.parse(fs.readFileSync(filePath, "utf8"));
  return PublicBenchmarksSchema.parse(raw ?? { models: {} });
}

/** Merge static benchmarks with recomputed blended scores when available. */
export function loadModelBlendedScores(rootDir: string): Record<string, Record<string, number>> {
  const benchmarks = loadPublicBenchmarks(rootDir);
  const scores: Record<string, Record<string, number>> = {};
  for (const [modelId, classes] of Object.entries(benchmarks.models)) {
    scores[modelId] = {};
    for (const [taskClass, entry] of Object.entries(classes)) {
      scores[modelId][taskClass] = entry.value;
    }
  }
  const scoresPath = repoPaths(rootDir).modelsScoresPath;
  if (fs.existsSync(scoresPath)) {
    try {
      const file = readJsonFile<{
        entries?: Array<{ modelId: string; taskClass: string; blended: number }>;
      }>(scoresPath);
      for (const entry of file.entries ?? []) {
        scores[entry.modelId] ??= {};
        scores[entry.modelId][entry.taskClass] = entry.blended;
      }
    } catch {
      // Ignore corrupt cache; static benchmarks are still usable.
    }
  }
  return scores;
}

export function staticScoreFor(
  benchmarks: PublicBenchmarks,
  modelId: string,
  taskClass: string,
): StaticScore | undefined {
  return benchmarks.models[modelId]?.[taskClass];
}
