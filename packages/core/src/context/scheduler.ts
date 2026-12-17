import type { TurnGroup } from "./types.js";

/** Tunable knobs for the context compression scheduler. */
export interface SchedulerConfig {
  /** Ratios at which a probabilistic compression check happens. */
  checkpoints: number[];
  /** Ratio at/above which compression is forced without rolling. */
  forceAt: number;
  /** Ratio at/above which compression is unconditional. */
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
};

/**
 * Turns needed to pay back a compression whose window has useful ratio `u`.
 * Returns Infinity when `u >= 1`.
 */
export function paybackTurns(u: number, r: number = DEFAULT_SCHEDULER_CONFIG.paybackR): number {
  if (u >= 1) return Infinity;
  const useful = Math.max(0, u);
  return (49 * r) / (1 - useful);
}

/** True when `nRemaining` turns are enough to break even on compression. */
export function paybackOk(
  nRemaining: number,
  u: number,
  r: number = DEFAULT_SCHEDULER_CONFIG.paybackR,
): boolean {
  return nRemaining >= paybackTurns(u, r);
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
  groupsToCompact?: TurnGroup[];
}

/**
 * Decides when context compression should run. Pure selection logic: it never
 * mutates turn groups and only returns which complete groups to compact.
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
    const paybackSatisfied = paybackOk(nRemaining, u, cfg.paybackR);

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
    };

    // Cooldown after any previous decision.
    if (this.lastDecisionTurn !== null && turn < this.lastDecisionTurn + cfg.cooldownTurns) {
      return { ...baseDecision, action: "none", reason: "cooldown", probability: 0 };
    }

    // Hard emergency threshold: compress unconditionally.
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

    if (forced) {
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

    const x =
      cfg.sigmoidA * (ratio - 0.5) -
      cfg.sigmoidB * remainingFraction +
      cfg.sigmoidG * groupTerm +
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
      reason: "not-rolled",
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
