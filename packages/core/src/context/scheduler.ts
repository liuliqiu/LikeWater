import type { TurnGroup } from "./types.js";

/**
 * Default cache-hit price ratio d = cache-hit price / miss price.
 * 1/50 (0.02) matches DeepSeek and preserves the historical 49x payback factor.
 * Typical values: DeepSeek ~1/50, OpenAI ~1/2, Claude ~1/10, Qwen implicit ~1/5.
 */
export const DEFAULT_CACHE_HIT_RATIO = 1 / 50;

/**
 * Default explicit cache-write premium w per cached token relative to the
 * miss price. 0 means implicit caching / no write premium.
 */
export const DEFAULT_CACHE_WRITE_PREMIUM = 0;

/** Tunable knobs for the context compression scheduler. */
export interface SchedulerConfig {
  /** Ratios at which a probabilistic compression check happens. */
  checkpoints: number[];
  /**
   * Ratio at/above which, when a checkpoint is crossed, compression is
   * strongly preferred. Still subject to the payback guard (see class docs).
   */
  forceAt: number;
  /** Ratio at/above which compression is unconditional (highest priority). */
  hardAt: number;
  /** Sigmoid scale on the context ratio. */
  sigmoidA: number;
  /** Sigmoid penalty for remaining expected turns. */
  sigmoidB: number;
  /** Sigmoid weight on the compressible-group ratio. */
  sigmoidG: number;
  /** Sigmoid bias. */
  sigmoidC: number;
  /** Single-group ratio that counts as an extra checkpoint. */
  largeGroupThreshold: number;
  /** Number of newest turn groups kept intact. */
  keepRecentTurnGroups: number;
  /** Turns to wait after any decision before deciding again. */
  cooldownTurns: number;
  /** Cache rebuild turns R used by the payback guard. */
  paybackR: number;
  /**
   * Cache-hit price ratio d = cache-hit price / miss price (0 < d <= 1).
   * Defaults to 1/50. Populated from the active model's ModelConfig.
   */
  cacheHitRatio: number;
  /**
   * Explicit cache-write premium w (relative to the miss price per cached
   * token). 5m TTL ~0.25, 1h TTL ~1.0, implicit caching 0.
   * Populated from the active model's ModelConfig.
   */
  cacheWritePremium: number;
}

export type ContextSchedulerConfig = SchedulerConfig;

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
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
  paybackR: 1.5,
  cacheHitRatio: DEFAULT_CACHE_HIT_RATIO,
  cacheWritePremium: DEFAULT_CACHE_WRITE_PREMIUM,
};

/**
 * Turns needed to pay back a compression whose window has useful ratio `u`.
 *
 * Formula: `r * (1 - d) / (d * (1 - u))` where `d` is the cache-hit price
 * ratio (cache-hit price / miss price). At the default d = 1/50 this reduces
 * to the historical `49 * r / (1 - u)`.
 *
 * Rationale: each turn saved costs `d` of a miss price, while compression
 * removes `(1 - u)` of the prefix, so a higher `d` (expensive cache hits, e.g.
 * OpenAI ~1/2) pays back much faster than a low `d` (DeepSeek ~1/50).
 *
 * Returns Infinity when `u >= 1` or when `d <= 0` (no cache discount).
 */
export function paybackTurns(
  u: number,
  r: number = DEFAULT_SCHEDULER_CONFIG.paybackR,
  d: number = DEFAULT_SCHEDULER_CONFIG.cacheHitRatio,
): number {
  if (u >= 1) return Infinity;
  if (!(d > 0) || !Number.isFinite(d)) return Infinity;
  if (d > 1) return 0;
  const useful = Math.max(0, u);
  return (r * (1 - d)) / (d * (1 - useful));
}

/** True when `nRemaining` turns are enough to break even on compression. */
export function paybackOk(
  nRemaining: number,
  u: number,
  r: number = DEFAULT_SCHEDULER_CONFIG.paybackR,
  d: number = DEFAULT_SCHEDULER_CONFIG.cacheHitRatio,
): boolean {
  return nRemaining >= paybackTurns(u, r, d);
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return value > 0 ? 1 : 0;
  return Math.min(1, Math.max(0, value));
}

export interface SchedulerDecideArgs {
  turn: number;
  estInputTokens: number;
  contextWindow: number;
  expectedTurns: number;
  groups: TurnGroup[];
  /** Useful ratio of the context window (default 0.5). */
  u?: number;
}

export interface SchedulerDecision {
  action: "none" | "compact";
  reason: string;
  threshold?: number;
  ratio: number;
  probability: number;
  rolled: boolean;
  paybackOk: boolean;
  groupCompressible: number;
  /** Cache-hit price ratio d used for this decision. */
  cacheHitRatio: number;
  /** Cache-write premium w used for this decision. */
  cacheWritePremium: number;
  groupsToCompact?: TurnGroup[];
}

/**
 * Decides when context compression should run. Pure selection logic: it never
 * mutates turn groups and only returns which complete groups to compact.
 *
 * Decision priority (highest first):
 *   1. Cooldown — no decision within `cooldownTurns` after the last one.
 *   2. hardAt — `ratio >= hardAt` compacts unconditionally, even when the
 *      payback guard is not satisfied (emergency).
 *   3. Payback guard — even at/above `forceAt`, compression is skipped when
 *      `paybackOk` is false (probability 0, reason "payback"). `forceAt` only
 *      strengthens the decision (p = 1) once payback is satisfied.
 *   4. forceAt — with a crossed checkpoint and satisfied payback, compacts
 *      deterministically (p = 1, reason "forced").
 *   5. Probabilistic sigmoid check — otherwise rolls `rng() < probability`.
 *
 * Cache pricing: the payback guard uses the active model's cache-hit ratio d
 * and write premium w. The premium `w * P` (P = cached prefix price) is
 * accounted for as `w` extra equivalent rebuild turns on top of `paybackR`,
 * since both are proportional to the prefix size P. The sigmoid's benefit term
 * is scaled by d relative to the 1/50 baseline so models with more expensive
 * cache hits (higher d) favour compression more strongly.
 */
export class ContextScheduler {
  readonly config: SchedulerConfig;
  private readonly rng: () => number;
  private readonly decided = new Set<number>();
  private lastDecisionTurn: number | null = null;

  constructor(config: Partial<SchedulerConfig> = {}, rng?: () => number) {
    this.config = {
      ...DEFAULT_SCHEDULER_CONFIG,
      ...config,
      checkpoints: [...(config.checkpoints ?? DEFAULT_SCHEDULER_CONFIG.checkpoints)],
    };
    this.rng = rng ?? Math.random;
  }

  decide(args: SchedulerDecideArgs): SchedulerDecision {
    const { turn, estInputTokens, contextWindow, expectedTurns, groups } = args;
    const cfg = this.config;
    const ratio = contextWindow > 0 ? estInputTokens / contextWindow : 0;
    const u = clamp01(args.u ?? 0.5);
    const nRemaining = Math.max(expectedTurns - turn, 1);
    const remainingFraction =
      expectedTurns > 0 ? clamp01(Math.max(expectedTurns - turn, 1) / expectedTurns) : 1;

    const d = cfg.cacheHitRatio;
    const w = cfg.cacheWritePremium;
    // Explicit cache write premium w*P is proportional to the prefix price P;
    // express it as w extra turns of cache rebuild cost on top of paybackR.
    const effectiveRebuildTurns = cfg.paybackR + Math.max(0, w);
    const paybackSatisfied = paybackOk(nRemaining, u, effectiveRebuildTurns, d);

    const compressibleGroups = this.selectCompressibleGroups(groups);
    const groupCompressible = compressibleGroups.reduce(
      (max, group) => Math.max(max, group.tokenCount * (1 - u)),
      0,
    );
    const avgGroup =
      compressibleGroups.length > 0
        ? compressibleGroups.reduce((sum, group) => sum + group.tokenCount, 0) /
          compressibleGroups.length
        : 0;
    const groupTerm = avgGroup > 0 ? groupCompressible / avgGroup : 0;

    const baseDecision = {
      ratio,
      rolled: false,
      paybackOk: paybackSatisfied,
      groupCompressible,
      cacheHitRatio: d,
      cacheWritePremium: w,
    };

    // Cooldown after any previous decision.
    if (this.lastDecisionTurn !== null && turn < this.lastDecisionTurn + cfg.cooldownTurns) {
      return { ...baseDecision, action: "none", reason: "cooldown", probability: 0 };
    }

    // Hard emergency threshold: compress unconditionally, ignoring payback.
    if (ratio >= cfg.hardAt) {
      this.lastDecisionTurn = turn;
      this.decided.add(cfg.hardAt);
      return {
        ...baseDecision,
        action: "compact",
        reason: "hard",
        threshold: cfg.hardAt,
        probability: 1,
        groupsToCompact: compressibleGroups,
      };
    }

    // First crossed, undecided checkpoint (ascending).
    const checkpoints = [...cfg.checkpoints].sort((a, b) => a - b);
    const threshold = checkpoints.find((cp) => ratio >= cp && !this.decided.has(cp));

    // Large single group acts as an extra, decided-exempt checkpoint.
    let largestGroupRatio = 0;
    for (const group of compressibleGroups) {
      if (contextWindow > 0) {
        largestGroupRatio = Math.max(largestGroupRatio, group.tokenCount / contextWindow);
      }
    }
    const largeGroupTriggered = largestGroupRatio >= cfg.largeGroupThreshold;

    if (threshold === undefined && !largeGroupTriggered) {
      const anyCrossed = checkpoints.some((cp) => ratio >= cp);
      return {
        ...baseDecision,
        action: "none",
        reason: anyCrossed ? "decided" : "below-checkpoint",
        probability: 0,
      };
    }

    const forced = threshold !== undefined && ratio >= cfg.forceAt;

    // Priority: hardAt (handled above) > payback > forceAt.
    // forceAt only strengthens the decision to p=1 once payback is satisfied;
    // when the payback guard fails, never compact here (probability stays 0).
    if (forced && paybackSatisfied) {
      this.decided.add(threshold);
      this.lastDecisionTurn = turn;
      return {
        ...baseDecision,
        action: "compact",
        reason: "forced",
        threshold,
        probability: 1,
        groupsToCompact: compressibleGroups,
      };
    }

    // Scale the compression benefit term by d relative to the 1/50 baseline:
    // higher cache-hit prices mean keeping the cached prefix costs more, so
    // compression is more attractive; lower d means cached tokens are cheap.
    const baseline = DEFAULT_CACHE_HIT_RATIO;
    const clampedD = Math.min(Math.max(d, 1e-6), 0.999999);
    const benefitScale = (clampedD * (1 - baseline)) / (baseline * (1 - clampedD));

    const x =
      cfg.sigmoidA * (ratio - 0.5) -
      cfg.sigmoidB * remainingFraction +
      cfg.sigmoidG * groupTerm * benefitScale +
      cfg.sigmoidC;
    let probability = clamp01(sigmoid(x));
    if (!paybackSatisfied) probability = 0;

    const largeGroupReason = threshold === undefined && largeGroupTriggered;
    const effectiveThreshold = threshold ?? largestGroupRatio;

    const r = this.rng();
    const rolled = true;
    const compact = r < probability;

    this.lastDecisionTurn = turn;
    if (threshold !== undefined) this.decided.add(threshold);

    if (compact) {
      return {
        ...baseDecision,
        action: "compact",
        reason: largeGroupReason ? "large-group" : "prob",
        threshold: effectiveThreshold,
        probability,
        rolled,
        groupsToCompact: compressibleGroups,
      };
    }
    return {
      ...baseDecision,
      action: "none",
      reason: paybackSatisfied ? "not-rolled" : "payback",
      threshold: effectiveThreshold,
      probability,
      rolled,
    };
  }

  private selectCompressibleGroups(groups: TurnGroup[]): TurnGroup[] {
    const keepStart = Math.max(0, groups.length - this.config.keepRecentTurnGroups);
    return groups
      .slice(0, keepStart)
      .filter((group) => !group.archived)
      .sort((a, b) => a.startSeq - b.startSeq);
  }
}
