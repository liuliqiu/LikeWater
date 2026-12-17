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
    });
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
      expectedTurns: 100,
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
      expectedTurns: 100,
      groups,
      u: 0.5,
    });
    expect(first.action).toBe("compact");

    for (const turn of [11, 12]) {
      const decision = scheduler.decide({
        turn,
        estInputTokens: 50_000,
        contextWindow: WINDOW,
        expectedTurns: 100,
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
      expectedTurns: 100,
      groups,
      u: 0.5,
    });
    expect(afterCooldown.reason).not.toBe("cooldown");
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
