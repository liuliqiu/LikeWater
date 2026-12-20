import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContextManager, isInjectedMessage, type ModelMessage } from "../src/index.js";

function fourTurnMessages(): ModelMessage[] {
  return [
    { role: "user", content: "Turn one: postgres database schema migration plan?" },
    { role: "assistant", content: "Use alembic migrations for the postgres database schema." },
    { role: "user", content: "Turn two: how should I tune the SQL query index?" },
    { role: "assistant", content: "Add a composite SQL query index on orders(customer_id)." },
    { role: "user", content: "Turn three: how to style the React frontend button?" },
    { role: "assistant", content: "Use CSS layout tokens for the React frontend button." },
    { role: "user", content: "Turn four: summarize everything so far briefly." },
    { role: "assistant", content: "Summary: database migrations, SQL indexes, React styling." },
  ];
}

describe("ContextManager", () => {
  let runDir: string;
  let manager: ContextManager;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), "likewater-context-manager-"));
    manager = new ContextManager({ runDir });
  });

  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it("injects blueprint at index 1 and replaces on re-inject", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "initial question" },
      { role: "assistant", content: "initial reply" },
    ];
    const first = manager.injectBlueprint(messages, "blueprint one");
    expect(first.anchor).toMatch(/^\[ctx-blueprint#bp-/);
    expect(first.messages).toHaveLength(3);
    expect(first.messages[1]?.role).toBe("user");
    expect(first.messages[1]?.content.startsWith(first.anchor)).toBe(true);
    expect(first.messages[1]?.content).toContain("blueprint one");
    expect(first.messages[0]?.content).toBe("initial question");

    const second = manager.injectBlueprint(first.messages, "blueprint two");
    expect(second.messages).toHaveLength(3);
    const blueprintBlocks = second.messages.filter((m) => m.content.startsWith("[ctx-blueprint#"));
    expect(blueprintBlocks).toHaveLength(1);
    expect(blueprintBlocks[0]?.content).toContain("blueprint two");
    expect(second.messages[1]?.content.startsWith(second.anchor)).toBe(true);
  });

  it("evicts injected blocks after TTL and leaves originals intact", () => {
    const originals: ModelMessage[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "run tool" },
      { role: "tool", content: "tool result", toolCallId: "t1", name: "context_query" },
      { role: "assistant", content: "done" },
    ];
    const { messages: injected, anchor } = manager.injectBlueprint(originals, "bp text", 1);
    expect(injected).toHaveLength(6);

    // TTL default 6: not expired at turn 2.
    const early = manager.evictExpired(injected, 2);
    expect(early.evicted).toEqual([]);
    expect(early.messages).toHaveLength(6);

    const shortManager = new ContextManager({
      runDir,
      config: { injectTtlTurns: 2 },
    });
    const { messages: injected2 } = shortManager.injectBlueprint(originals, "bp text", 1);
    expect(injected2).toHaveLength(6);
    // turn=3, injectedTurn=1, ttl=2 -> 3-1=2 not > 2 -> alive
    expect(shortManager.evictExpired(injected2, 3).evicted).toEqual([]);
    const expired = shortManager.evictExpired(injected2, 4);
    expect(expired.evicted).toEqual([anchor]);
    expect(expired.messages).toEqual(originals);
    expect(expired.messages.filter((m) => m.role === "tool")).toHaveLength(1);
  });

  it("recognizes only the three injected anchor prefixes as injected messages", () => {
    expect(isInjectedMessage({ role: "user", content: "[ctx-blueprint#bp-1]\nx" })).toBe(true);
    expect(isInjectedMessage({ role: "user", content: "[ctx-inject#abc]\nx" })).toBe(true);
    expect(isInjectedMessage({ role: "user", content: "[ctx-query#q-1]\n{}" })).toBe(true);
    expect(isInjectedMessage({ role: "assistant", content: "[ctx-inject#abc]\nx" })).toBe(false);
    expect(isInjectedMessage({ role: "tool", content: "[ctx-query#q-1]\n{}" })).toBe(false);
    expect(isInjectedMessage({ role: "user", content: "normal user message" })).toBe(false);
  });

  it("prevents double-injecting a live chunk and allows re-inject after eviction", () => {
    const originals: ModelMessage[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "a" },
    ];
    const shortManager = new ContextManager({ runDir, config: { injectTtlTurns: 1 } });
    const { messages, anchor } = shortManager.injectBlueprint(originals, "bp", 1);
    shortManager.noteInjectedChunkIds(["c1"], anchor);
    expect(shortManager.canInjectChunk("c1")).toBe(false);
    expect(shortManager.aliveInjectedChunkIds().has("c1")).toBe(true);

    const evicted = shortManager.evictExpired(messages, 3);
    expect(evicted.evicted).toContain(anchor);
    expect(shortManager.canInjectChunk("c1")).toBe(true);
    expect(shortManager.aliveInjectedChunkIds().size).toBe(0);
  });

  it("compacts oldest groups when scheduler forces compaction", async () => {
    const forced = new ContextManager({ runDir, rng: () => 0 });
    const messages = fourTurnMessages();
    const result = await forced.compactIfNeeded({
      messages,
      turn: 1,
      estInputTokens: 8500,
      contextWindow: 10000,
      // Enough remaining turns (199 >= 147) so the payback guard passes at
      // u=0.5 / d=1/50, letting forceAt (0.8) force compaction (issue #15).
      expectedTurns: 200,
    });

    expect(result.action).toBe("compact");
    expect(result.events.context_checked).toBeDefined();
    expect(result.events.context_compacted).toBeDefined();
    expect(result.events.context_injected).toBeDefined();
    expect(result.events.context_injected?.kind).toBe("blueprint");
    expect(result.events.context_compacted?.groups).toBe(2);

    const originalContents = messages.map((m) => m.content);
    const remainingContents = result.messages
      .filter((m) => !isInjectedMessage(m))
      .map((m) => m.content);
    // Oldest two groups removed, newest two kept.
    expect(remainingContents).not.toContain(originalContents[0]);
    expect(remainingContents).not.toContain(originalContents[2]);
    expect(remainingContents).toContain(originalContents[4]);
    expect(remainingContents).toContain(originalContents[6]);
    expect(remainingContents).toHaveLength(4);

    const blueprintBlocks = result.messages.filter((m) => m.content.startsWith("[ctx-blueprint#"));
    expect(blueprintBlocks).toHaveLength(1);
    expect(result.messages[1]?.content.startsWith("[ctx-blueprint#")).toBe(true);
    expect(forced.aliveInjectedChunkIds().size).toBeGreaterThan(0);
  });

  it("returns action none below threshold", async () => {
    const messages = fourTurnMessages();
    const result = await manager.compactIfNeeded({
      messages,
      turn: 1,
      estInputTokens: 1000,
      contextWindow: 10000,
      expectedTurns: 10,
    });

    expect(result.action).toBe("none");
    expect(result.events.context_checked).toBeDefined();
    expect(result.events.context_compacted).toBeUndefined();
    expect(result.messages).toEqual(messages);
  });

  it("records cacheHitRatio/cacheWritePremium on context.checked and honors overrides", async () => {
    const messages = fourTurnMessages();
    const priced = new ContextManager({
      runDir,
      cacheHitRatio: 1 / 10,
      cacheWritePremium: 0.25,
      rng: () => 0,
    });
    const result = await priced.compactIfNeeded({
      messages,
      turn: 1,
      estInputTokens: 1000,
      contextWindow: 10000,
      expectedTurns: 10,
    });
    expect(result.events.context_checked?.cacheHitRatio).toBe(1 / 10);
    expect(result.events.context_checked?.cacheWritePremium).toBe(0.25);
  });

  it("does not compact sessions without user messages and records reason (issue #16)", async () => {
    const noUserMessages: ModelMessage[] = [
      { role: "assistant", content: "assistant-only content one" },
      { role: "tool", content: "tool output one", toolCallId: "t1", name: "read_file" },
      { role: "assistant", content: "assistant-only content two" },
      { role: "tool", content: "tool output two", toolCallId: "t2", name: "read_file" },
    ];
    const forced = new ContextManager({ runDir, rng: () => 0 });
    const result = await forced.compactIfNeeded({
      messages: noUserMessages,
      turn: 1,
      estInputTokens: 8500,
      contextWindow: 10000,
      expectedTurns: 10,
    });
    expect(result.action).toBe("none");
    expect(result.reason).toBe("no-user-turn-groups");
    expect(result.events.context_checked?.reason).toBe("no-user-turn-groups");
    expect(result.events.context_checked?.probability).toBe(0);
    expect(result.events.context_compacted).toBeUndefined();
    expect(result.messages).toEqual(noUserMessages);
  });

  it("queryForTool returns a tool patch with query anchor and notes chunk ids", async () => {
    const messages = fourTurnMessages();
    await manager.compactIfNeeded({
      messages,
      turn: 1,
      estInputTokens: 8500,
      contextWindow: 10000,
      expectedTurns: 10,
    });
    const query = await manager.queryForTool({ question: "postgres database schema migration" });
    expect(query.anchor).toMatch(/^\[ctx-query#q-/);
    expect(query.messagesPatch.role).toBe("tool");
    expect(query.messagesPatch.name).toBe("context_query");
    expect(query.messagesPatch.content.startsWith(query.anchor)).toBe(true);
    const parsed = JSON.parse(query.resultJson) as { results: unknown[] };
    expect(Array.isArray(parsed.results)).toBe(true);
  });
});
