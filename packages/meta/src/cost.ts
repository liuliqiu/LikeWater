import { round, type TaskEstimate } from "@likewater/core";
import { type ModelConfig, resolveEffectivePricing } from "@likewater/models";
import type { RouterConfig } from "./config.js";
import { type ObservedLatencyFile, resolveModelLatency } from "./latency.js";

export function harnessLevelFit(
  level: "loose" | "medium" | "tight",
  difficulty: number,
  strongModel: boolean,
  verifiability: TaskEstimate["verifiability"],
): number {
  if (verifiability === "weak" || verifiability === "none") {
    if (level === "tight") return 1.0;
    if (level === "medium") return 0.88;
    return 0.75;
  }
  if (level === "tight") return difficulty >= 4 ? 1.0 : 0.9;
  if (level === "medium") {
    if (difficulty === 3) return 1.0;
    if (difficulty <= 2) return 0.98;
    return 0.9;
  }
  // loose
  if (difficulty <= 2) return strongModel ? 1.0 : 0.85;
  if (difficulty === 3) return 0.9;
  return 0.78;
}

export function tierRank(tier: ModelConfig["tier"]): number {
  if (tier === "strong") return 3;
  if (tier === "medium") return 2;
  return 1;
}

export function strengthOf(model: ModelConfig, score: number): number {
  const rank = model.tier ? tierRank(model.tier) : score >= 0.85 ? 3 : score >= 0.7 ? 2 : 1;
  return rank * 100 + score * 10;
}

export function isStrongModel(model: ModelConfig, score: number): boolean {
  return model.tier === "strong" || (model.tier === undefined && score >= 0.85);
}

export function estimateModelCost(
  model: ModelConfig,
  estimate: TaskEstimate,
  router: RouterConfig,
  now?: Date,
): number {
  const pricing = resolveEffectivePricing(model, now ? { now } : {});
  const inputCost = (router.contextTokensPerTurn / 1_000_000) * pricing.costPerMTok.in;
  const outputCost = (router.outputTokensPerTurn / 1_000_000) * pricing.costPerMTok.out;
  return (inputCost + outputCost) * estimate.expectedTurns;
}

export function estimateModelLatency(
  model: ModelConfig,
  estimate: TaskEstimate,
  router: RouterConfig,
  observedLatency?: ObservedLatencyFile,
): number {
  const resolution = resolveModelLatency(model, observedLatency);
  return resolution.latencyP95Ms * estimate.expectedTurns + router.toolLatencyMs;
}

export function roundMetric(value: number, digits = 6): number {
  return round(value, digits);
}
