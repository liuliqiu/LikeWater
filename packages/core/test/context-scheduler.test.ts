import { describe, expect, it } from "vitest";
import {
  ContextScheduler,
  DEFAULT_SCHEDULER_CONFIG,
  paybackOk,
  paybackTurns,
  type TurnGroup,
} from "../src/index.js";

function makeGroup(index: number, tokenCount: number, archived = false): TurnGroup {
  return {
    turnGroupId: `tg-${index + 1}`,
    userMessageId: `um-${index + 1}`,
    userText: `turn ${index + 1}`,
    startSeq: index * 2,
    endSeq: index * 2 + 1,
    tokenCount,
    turnCount: 1,
    archived,
  };
}

const WINDOW = 100_000;

describe("payback", () => {
  it("computes 49*R/(1-u) and Infinity at u>=1", () => {
    expect(paybackTurns(0.5)).toBeCloseTo(147);
    expect(paybackTurns(0.9)).toBeCloseTo(735);
    expect(paybackTurns(1)).toBe(Infinity);
    expect(paybackOk(200, 0.5)).toBe(true);
    expect(paybackOk(10, 0.9)).toBe(false);
  });

  it("has the documented defaults", () => {
    expect(DEFAULT_SCHEDULER_CONFIG).toMatchObject({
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
      cacheHitRatio: 1 / 50,
      cacheWritePremium: 0,
    });
  });

  it("scales payback turns by cache-hit ratio d (issue #14 formula)", () => {
    // r * (1 - d) / (d * (1 - u)) with r = 1.5, u = 0.5.
    const ratios: Array<[number, number]> = [
      [1 / 50, 147],
      [1 / 20, 57],
      [1 / 10, 27],
      [1 / 5, 12],
      [1 / 2, 3],
    ];
    for (const [d, expected] of ratios) {
      expect(paybackTurns(0.5, 1.5, d)).toBeCloseTo(expected);
    }
    // u >= 1 or invalid d still returns Infinity.
    expect(paybackTurns(1, 1.5, 1 / 2)).toBe(Infinity);
    expect(paybackTurns(0.5, 1.5, 0)).toBe(Infinity);
    // Higher d pays back sooner: 50 remaining turns pass at d=1/2, fail at d=1/50.
    expect(paybackOk(50, 0.5, 1.5, 1 / 2)).toBe(true);
    expect(paybackOk(50, 0.5, 1.5, 1 / 50)).toBe(false);
  });

  it("folds the cache-write premium w into the payback guard", () => {
    // u=0.5, d=1/50: base payback = 147 turns; with w=0.25 (effective r=1.75)
    // payback = 171.5 turns. 160 remaining turns pass without w, fail with w.
    const base = new ContextScheduler({}, () => 0).decide({
      turn: 40,
      estInputTokens: 50_000,
      contextWindow: WINDOW,
      expectedTurns: 200,
      groups: [makeGroup(0, 1000), makeGroup(1, 1000), makeGroup(2, 1000), makeGroup(3, 1000)],
      u: 0.5,
    });
    expect(base.paybackOk).toBe(true);

    const withPremium = new ContextScheduler({ cacheWritePremium: 0.25 }, () => 0).decide({
      turn: 40,
      estInputTokens: 50_000,
      contextWindow: WINDOW,
      expectedTurns: 200,
      groups: [makeGroup(0, 1000), makeGroup(1, 1000), makeGroup(2, 1000), makeGroup(3, 1000)],
      u: 0.5,
    });
    expect(withPremium.paybackOk).toBe(false);
    expect(withPremium.action).toBe("none");
    expect(withPremium.probability).toBe(0);
    expect(withPremium.cacheWritePremium).toBe(0.25);
  });
});

describe("ContextScheduler", () => {
  const groups = [makeGroup(0, 1000), makeGroup(1, 1000), makeGroup(2, 1000), makeGroup(3, 1000)];

  it("does not re-decide the same checkpoint after rolling", () => {
    const scheduler = new ContextScheduler({}, () => 0.99);
    const first = scheduler.decide({
      turn: 1,
      estInputTokens: 45_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.5,
    });
    expect(first.rolled).toBe(true);
    expect(first.action).toBe("none");

    // Immediately after: cooldown.
    const cooled = scheduler.decide({
      turn: 2,
      estInputTokens: 45_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.5,
    });
    expect(cooled.action).toBe("none");
    expect(cooled.reason).toBe("cooldown");

    // After cooldown the 40% checkpoint is already decided.
    const later = scheduler.decide({
      turn: 5,
      estInputTokens: 45_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.5,
    });
    expect(later.action).toBe("none");
    expect(later.reason).toBe("decided");
  });

  it("forces compaction at 80% regardless of rng outcome", () => {
    const scheduler = new ContextScheduler({}, () => 0.99);
    const decision = scheduler.decide({
      turn: 1,
      estInputTokens: 81_000,
      contextWindow: WINDOW,
      // 199 remaining turns >= 147 payback turns, so forceAt is not blocked.
      expectedTurns: 200,
      groups,
      u: 0.5,
    });
    expect(decision.action).toBe("compact");
    expect(decision.reason).toBe("forced");
    expect(decision.probability).toBe(1);
    expect(decision.groupsToCompact?.map((g) => g.turnGroupId)).toEqual(["tg-1", "tg-2"]);
  });

  it("respects the payback guard between 40% and 60%", () => {
    const scheduler = new ContextScheduler({}, () => 0);
    const decision = scheduler.decide({
      turn: 98,
      estInputTokens: 50_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.9,
    });
    expect(decision.paybackOk).toBe(false);
    expect(decision.action).toBe("none");
    expect(decision.probability).toBe(0);
  });

  it("weighs larger, less useful compressible groups higher", () => {
    const fixedRng = () => 0.5;
    const lowUseful = [makeGroup(0, 8000), makeGroup(1, 1000), makeGroup(2, 1000)];
    const small = [makeGroup(0, 1000), makeGroup(1, 1000), makeGroup(2, 1000)];

    const busy = new ContextScheduler({}, fixedRng).decide({
      turn: 1,
      estInputTokens: 50_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups: lowUseful,
      u: 0.2,
    });
    const quiet = new ContextScheduler({}, fixedRng).decide({
      turn: 1,
      estInputTokens: 50_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups: small,
      u: 0.9,
    });
    expect(busy.groupCompressible).toBeGreaterThan(quiet.groupCompressible);
    expect(busy.probability).toBeGreaterThan(quiet.probability);
  });

  it("honours cooldown after a forced compaction", () => {
    const scheduler = new ContextScheduler({}, () => 0.99);
    const first = scheduler.decide({
      turn: 10,
      estInputTokens: 81_000,
      contextWindow: WINDOW,
      expectedTurns: 200,
      groups,
      u: 0.5,
    });
    expect(first.action).toBe("compact");

    for (const turn of [11, 12]) {
      const decision = scheduler.decide({
        turn,
        estInputTokens: 50_000,
        contextWindow: WINDOW,
        expectedTurns: 200,
        groups,
        u: 0.5,
      });
      expect(decision.reason).toBe("cooldown");
      expect(decision.action).toBe("none");
    }

    // At turn 13 cooldown expires and the 60% checkpoint is evaluated.
    const afterCooldown = scheduler.decide({
      turn: 13,
      estInputTokens: 65_000,
      contextWindow: WINDOW,
      expectedTurns: 200,
      groups,
      u: 0.5,
    });
    expect(afterCooldown.reason).not.toBe("cooldown");
  });

  it("uses cacheHitRatio to gate decisions and scale probability (issue #14)", () => {
    const args = {
      turn: 50,
      estInputTokens: 50_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.5,
    };
    // nRemaining=50: payback fails at d=1/50 (needs 147) but passes at d=1/2 (needs 3).
    const smallCache = new ContextScheduler({ cacheHitRatio: 1 / 50 }, () => 0).decide(args);
    expect(smallCache.paybackOk).toBe(false);
    expect(smallCache.action).toBe("none");
    expect(smallCache.probability).toBe(0);
    expect(smallCache.reason).toBe("payback");
    expect(smallCache.cacheHitRatio).toBe(1 / 50);

    const largeCache = new ContextScheduler({ cacheHitRatio: 1 / 2 }, () => 0).decide(args);
    expect(largeCache.paybackOk).toBe(true);
    expect(largeCache.action).toBe("compact");
    expect(largeCache.cacheHitRatio).toBe(1 / 2);
  });

  it("raises the probabilistic benefit when cache hits are expensive (d)", () => {
    const args = {
      turn: 1,
      estInputTokens: 50_000,
      contextWindow: WINDOW,
      // Payback satisfied at all d values (199 >= 147) so probability is non-zero.
      expectedTurns: 200,
      groups,
      u: 0.5,
    };
    const lowD = new ContextScheduler({ cacheHitRatio: 1 / 50 }, () => 0.99).decide(args);
    const midD = new ContextScheduler({ cacheHitRatio: 1 / 10 }, () => 0.99).decide(args);
    const highD = new ContextScheduler({ cacheHitRatio: 1 / 2 }, () => 0.99).decide(args);
    expect(lowD.probability).toBeGreaterThan(0);
    expect(midD.probability).toBeGreaterThan(lowD.probability);
    expect(highD.probability).toBeGreaterThanOrEqual(midD.probability);
  });

  it("lets payback guard override forceAt, but hardAt overrides payback (issue #15)", () => {
    // ratio 0.82 >= forceAt(0.8) but < hardAt(0.95); nRemaining=2, u=0.9 -> payback fails.
    const blocked = new ContextScheduler({}, () => 0).decide({
      turn: 98,
      estInputTokens: 82_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.9,
    });
    expect(blocked.action).toBe("none");
    expect(blocked.probability).toBe(0);
    expect(blocked.rolled).toBe(true);

    // Same ratio but payback satisfied -> forced, p=1.
    const allowed = new ContextScheduler({}, () => 0.99).decide({
      turn: 1,
      estInputTokens: 82_000,
      contextWindow: WINDOW,
      // 199 remaining turns >= 147 payback turns at u=0.5 / d=1/50.
      expectedTurns: 200,
      groups,
      u: 0.5,
    });
    expect(allowed.action).toBe("compact");
    expect(allowed.reason).toBe("forced");
    expect(allowed.probability).toBe(1);

    // ratio >= hardAt compacts even when payback fails.
    const hard = new ContextScheduler({}, () => 0).decide({
      turn: 98,
      estInputTokens: 96_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.9,
    });
    expect(hard.action).toBe("compact");
    expect(hard.reason).toBe("hard");
    expect(hard.paybackOk).toBe(false);
  });

  it("compacts unconditionally above hardAt even when payback fails", () => {
    const scheduler = new ContextScheduler({}, () => 0.99);
    const decision = scheduler.decide({
      turn: 99,
      estInputTokens: 96_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.99,
    });
    expect(decision.action).toBe("compact");
    expect(decision.reason).toBe("hard");
    expect(decision.probability).toBe(1);
    expect(decision.paybackOk).toBe(false);
  });

  it("supports custom checkpoints and injected rng", () => {
    const scheduler = new ContextScheduler({ checkpoints: [0.3], forceAt: 0.9 }, () => 0);
    const decision = scheduler.decide({
      turn: 1,
      estInputTokens: 35_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups,
      u: 0.1,
    });
    expect(decision.threshold).toBe(0.3);
    expect(decision.rolled).toBe(true);
    expect(decision.action).toBe("compact");
    expect(decision.reason).toBe("prob");
  });

  it("treats a large single group as an extra checkpoint", () => {
    const large = [makeGroup(0, 12_000), makeGroup(1, 1000), makeGroup(2, 1000)];
    const scheduler = new ContextScheduler({ checkpoints: [], forceAt: 1 }, () => 0);
    const decision = scheduler.decide({
      turn: 1,
      estInputTokens: 30_000,
      contextWindow: WINDOW,
      expectedTurns: 100,
      groups: large,
      u: 0.1,
    });
    expect(decision.action).toBe("compact");
    expect(decision.reason).toBe("large-group");
  });
});
