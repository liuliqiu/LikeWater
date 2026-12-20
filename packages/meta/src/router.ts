import {
  type CandidateEvaluation,
  type DispatchDecision,
  type HarnessSpec,
  round,
  type TaskEstimate,
  type TaskSpec,
} from "@likewater/core";
import { type ModelConfig, resolveEffectivePricing } from "@likewater/models";
import {
  DEFAULT_UTILITY_COST_WEIGHT,
  DEFAULT_UTILITY_LATENCY_WEIGHT,
  type RouterConfig,
} from "./config.js";
import { type ObservedLatencyFile, resolveModelLatency } from "./latency.js";

export class RouterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouterError";
  }
}

export interface RouterInput {
  task: TaskSpec;
  estimate: TaskEstimate;
  /** modelId -> taskClass -> blended score (0..1) */
  modelScores: Record<string, Record<string, number>>;
  models: ModelConfig[];
  harnesses: HarnessSpec[];
  modelOverride?: string;
  harnessOverride?: string;
  /** Observed per-model latency p95 from traces (preferred when enough samples). */
  observedLatency?: ObservedLatencyFile;
  /** Injectable clock for pricing/night-discount evaluation (tests). */
  now?: Date;
}

export function harnessLevelFit(
  level: HarnessSpec["level"],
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

function tierRank(tier: ModelConfig["tier"]): number {
  if (tier === "strong") return 3;
  if (tier === "medium") return 2;
  return 1;
}

function strengthOf(model: ModelConfig, score: number): number {
  const rank = model.tier ? tierRank(model.tier) : score >= 0.85 ? 3 : score >= 0.7 ? 2 : 1;
  return rank * 100 + score * 10;
}

function isStrongModel(model: ModelConfig, score: number): boolean {
  return model.tier === "strong" || (model.tier === undefined && score >= 0.85);
}

export function findStrongerFallback(
  selectedModelId: string,
  models: ModelConfig[],
  scores: Record<string, number>,
): { modelId: string; reason: string } | undefined {
  const selected = models.find((m) => m.id === selectedModelId);
  if (!selected) return undefined;
  const selectedScore = scores[selectedModelId] ?? 0.5;
  const selectedStrength = strengthOf(selected, selectedScore);
  const others = models
    .filter((m) => m.id !== selectedModelId)
    .map((m) => {
      const score = scores[m.id] ?? 0.5;
      return { model: m, score, strength: strengthOf(m, score) };
    })
    .filter((candidate) => candidate.strength > selectedStrength);
  if (others.length === 0) return undefined;
  others.sort((a, b) => b.strength - a.strength || b.model.id.localeCompare(a.model.id));
  const best = others[0]!;
  return {
    modelId: best.model.id,
    reason: `${best.model.id} is stronger (tier=${best.model.tier ?? "auto"}, score=${best.score}) than ${selectedModelId}`,
  };
}

function estimateCost(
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

function estimateLatency(
  model: ModelConfig,
  estimate: TaskEstimate,
  router: RouterConfig,
  observedLatency?: ObservedLatencyFile,
): number {
  const resolution = resolveModelLatency(model, observedLatency);
  return resolution.latencyP95Ms * estimate.expectedTurns + router.toolLatencyMs;
}

/**
 * Router v0 + P2-2 utility rules: lexicographic selection.
 * 1) hard constraints, 2) quality gate (floor + tolerance), 3) composite cost+time.
 * Every candidate also gets an explicit rule utility for ranking/recording:
 *   utility = pSuccess - utilityCostWeight * costEstUsd
 *                      - utilityLatencyWeight * (latencyEstMs / 1000)
 * Utility never rescues a candidate outside the quality gate; it is recorded on
 * each candidate and used as a tie-break among quality-gate-passing candidates.
 */
export function routeTask(input: RouterInput, routerConfig: RouterConfig): DispatchDecision {
  const { task, estimate, models, harnesses, modelScores } = input;
  const reasons: string[] = [];
  const utilityCostWeight = routerConfig.utilityCostWeight ?? DEFAULT_UTILITY_COST_WEIGHT;
  const utilityLatencyWeight = routerConfig.utilityLatencyWeight ?? DEFAULT_UTILITY_LATENCY_WEIGHT;

  let candidateModels = [...models].sort((a, b) => a.id.localeCompare(b.id));
  let candidateHarnesses = [...harnesses].sort(
    (a, b) => a.id.localeCompare(b.id) || a.version - b.version,
  );

  if (input.modelOverride) {
    candidateModels = candidateModels.filter((m) => m.id === input.modelOverride);
    if (candidateModels.length === 0) {
      throw new RouterError(
        `Model override "${input.modelOverride}" not found. Configured: ${models.map((m) => m.id).join(", ")}`,
      );
    }
    reasons.push(`model overridden to ${input.modelOverride}`);
  } else {
    reasons.push("execution harnesses only (estimate/report harnesses excluded)");
  }

  if (input.harnessOverride) {
    const ref = input.harnessOverride;
    const exact = candidateHarnesses.filter((h) => `${h.id}@${h.version}` === ref || h.id === ref);
    if (exact.length === 0) {
      throw new RouterError(`Harness override "${ref}" not found`);
    }
    // If id without version given, prefer latest.
    const maxVersion = Math.max(...exact.map((h) => h.version));
    candidateHarnesses = exact.filter((h) => (ref.includes("@") ? true : h.version === maxVersion));
    reasons.push(`harness overridden to ${ref}`);
  } else {
    candidateHarnesses = candidateHarnesses.filter(
      (h) => !h.id.startsWith("estimate-") && !h.id.startsWith("report-"),
    );
  }

  if (candidateHarnesses.length === 0) {
    throw new RouterError("No execution harnesses available");
  }
  if (candidateModels.length === 0) {
    throw new RouterError("No models available");
  }

  type Evaluation = CandidateEvaluation & {
    costEst: number;
    latencyEst: number;
    composite: number;
    costEstUsd: number;
    latencyEstMs: number;
    utility: number;
    model: ModelConfig;
    harness: HarnessSpec;
  };
  const evaluations: Evaluation[] = [];

  for (const model of candidateModels) {
    const classScores = modelScores[model.id] ?? {};
    const score = classScores[task.kind] ?? 0.5;
    const strong = isStrongModel(model, score);
    for (const harness of candidateHarnesses) {
      const fit = harnessLevelFit(
        harness.level,
        estimate.difficulty,
        strong,
        estimate.verifiability,
      );
      const pSuccess = round(score * fit, 4);
      const costEst = round(estimateCost(model, estimate, routerConfig, input.now), 6);
      const latencyEst = round(
        estimateLatency(model, estimate, routerConfig, input.observedLatency),
        2,
      );
      const composite = round(costEst + routerConfig.timeWeight * (latencyEst / 1000), 6);
      const utility = round(
        pSuccess - utilityCostWeight * costEst - utilityLatencyWeight * (latencyEst / 1000),
        6,
      );
      let eliminatedReason: string | undefined;

      if (harness.target?.models && harness.target.models.length > 0) {
        if (!harness.target.models.includes(model.id)) {
          eliminatedReason = `harness target models excludes ${model.id}`;
        }
      }
      if (!eliminatedReason && harness.target?.taskKinds && harness.target.taskKinds.length > 0) {
        if (!harness.target.taskKinds.includes(task.kind)) {
          eliminatedReason = `harness target taskKinds excludes ${task.kind}`;
        }
      }
      const needsTools = (task.tools?.length ?? 0) > 0 || harness.tools.allow.length > 0;
      if (!eliminatedReason && needsTools && !model.capabilities.tools) {
        eliminatedReason = "model does not support tools";
      }
      if (
        !eliminatedReason &&
        (harness.outputSchema || estimate.neededCapabilities.includes("structured-output")) &&
        !model.capabilities.structuredOutput
      ) {
        eliminatedReason = "model does not support structured output";
      }
      if (
        !eliminatedReason &&
        task.sideEffect === "irreversible" &&
        (!strong || harness.level === "loose")
      ) {
        eliminatedReason =
          "irreversible-requires-strong: irreversible task requires a strong model and medium/tight harness";
      }
      if (!eliminatedReason && task.budget?.maxUsd !== undefined && costEst > task.budget.maxUsd) {
        eliminatedReason = `budget-exceeded: estimated cost $${costEst} exceeds budget $${task.budget.maxUsd}`;
      }

      evaluations.push({
        modelId: model.id,
        harnessId: `${harness.id}@${harness.version}`,
        pSuccess,
        costEst,
        latencyEst,
        composite,
        costEstUsd: costEst,
        latencyEstMs: latencyEst,
        utility,
        passedQualityGate: false,
        eliminatedReason,
        model,
        harness,
      });
    }
  }

  const hard = evaluations.filter((e) => !e.eliminatedReason);
  if (hard.length === 0) {
    const detail = evaluations
      .map((e) => `${e.modelId}×${e.harnessId}: ${e.eliminatedReason}`)
      .join("; ");
    throw new RouterError(`No candidate satisfies hard constraints: ${detail}`);
  }

  const floor = routerConfig.qualityFloor;
  const tolerance = routerConfig.qualityTolerance;
  let qualityPool = hard.filter((e) => e.pSuccess >= floor);
  if (qualityPool.length === 0) {
    const maxP = Math.max(...hard.map((e) => e.pSuccess));
    qualityPool = hard.filter((e) => e.pSuccess === maxP);
    reasons.push(`no candidate met qualityFloor=${floor}; selected highest P_success=${maxP}`);
  } else {
    const maxP = Math.max(...qualityPool.map((e) => e.pSuccess));
    if (qualityPool.length > 1 && tolerance >= 0) {
      const threshold = maxP - tolerance;
      const before = qualityPool.length;
      qualityPool = qualityPool.filter((e) => e.pSuccess >= threshold - 1e-9);
      if (qualityPool.length < before) {
        reasons.push(
          `qualityTolerance=${tolerance} trimmed ${before - qualityPool.length} candidates below P_success ${round(threshold, 4)}`,
        );
      }
    }
    reasons.push(`quality gate passed by ${qualityPool.length} candidate(s) at floor=${floor}`);
  }

  const poolIds = new Set(qualityPool.map((e) => `${e.modelId}::${e.harnessId}`));
  for (const evaluation of hard) {
    const id = `${evaluation.modelId}::${evaluation.harnessId}`;
    if (poolIds.has(id)) {
      evaluation.passedQualityGate = true;
    } else if (!evaluation.eliminatedReason) {
      if (evaluation.pSuccess < floor) {
        evaluation.eliminatedReason = `below-quality-gate: below qualityFloor ${floor} (P_success=${evaluation.pSuccess})`;
      } else {
        const maxP = Math.max(...hard.map((e) => e.pSuccess));
        evaluation.eliminatedReason = `dominated-quality-tolerance: below qualityTolerance window (P_success=${evaluation.pSuccess} < ${round(maxP - tolerance, 4)})`;
      }
    }
  }

  const preferredProviders = routerConfig.preferredProviders ?? [];
  const providerPreference = (provider: string): number =>
    preferredProviders.includes(provider) ? 0 : 1;
  qualityPool.sort(
    (a, b) =>
      a.composite - b.composite ||
      providerPreference(a.model.provider) - providerPreference(b.model.provider) ||
      b.utility - a.utility ||
      b.pSuccess - a.pSuccess ||
      a.modelId.localeCompare(b.modelId) ||
      a.harnessId.localeCompare(b.harnessId),
  );
  const selected = qualityPool[0]!;
  const tieBrokenByProvider =
    preferredProviders.length > 0 &&
    qualityPool
      .slice(1)
      .some(
        (candidate) =>
          candidate.composite === selected.composite &&
          providerPreference(candidate.model.provider) > 0 &&
          providerPreference(selected.model.provider) === 0,
      );
  if (tieBrokenByProvider) {
    reasons.push(
      `preferredProviders=${preferredProviders.join(",")} tie-break favors ${selected.model.provider} among equal-composite quality candidates`,
    );
  }

  const fallbackScores: Record<string, number> = {};
  for (const model of models) {
    fallbackScores[model.id] = modelScores[model.id]?.[task.kind] ?? 0.5;
  }
  const fallback = findStrongerFallback(selected.modelId, models, fallbackScores);
  if (fallback) {
    reasons.push(`fallback model set to ${fallback.modelId}: ${fallback.reason}`);
  }
  const utilityTieBreak =
    qualityPool.slice(1).some((candidate) => candidate.composite === selected.composite) &&
    qualityPool
      .slice(1)
      .some(
        (candidate) =>
          candidate.composite === selected.composite &&
          providerPreference(candidate.model.provider) ===
            providerPreference(selected.model.provider) &&
          candidate.utility !== selected.utility,
      );
  if (utilityTieBreak) {
    reasons.push(
      `utility tie-break among equal-composite candidates: ${selected.modelId}×${selected.harnessId} utility=${selected.utility}`,
    );
  }
  reasons.push(
    `selected ${selected.modelId} × ${selected.harnessId}: P_success=${selected.pSuccess}, cost_est=$${selected.costEst}, latency_est=${selected.latencyEst}ms, composite=${selected.composite}, utility=${selected.utility} (weights cost=${utilityCostWeight}, latency=${utilityLatencyWeight})`,
  );

  const publicCandidates: CandidateEvaluation[] = evaluations.map((e) => ({
    modelId: e.modelId,
    harnessId: e.harnessId,
    pSuccess: e.pSuccess,
    costEst: e.costEst,
    latencyEst: e.latencyEst,
    composite: e.composite,
    costEstUsd: e.costEstUsd,
    latencyEstMs: e.latencyEstMs,
    utility: e.utility,
    passedQualityGate: e.passedQualityGate,
    eliminatedReason: e.eliminatedReason,
  }));

  return {
    modelId: selected.modelId,
    harnessId: selected.harnessId,
    delegate: false,
    utility: selected.utility,
    reasons,
    fallback,
    candidates: publicCandidates,
  };
}
