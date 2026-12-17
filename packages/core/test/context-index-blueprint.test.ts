import { describe, expect, it } from "vitest";
import {
  buildClusterMap,
  bumpHeat,
  type Chunk,
  clusterHeat,
  generateBlueprint,
  searchChunks,
  similarity,
  type TurnGroup,
  tokenize,
} from "../src/index.js";

function makeChunk(
  partial: Partial<Chunk> & { chunkId: string; seq: number; text: string },
): Chunk {
  return {
    turnGroupId: "tg-1",
    tokens: Math.max(1, Math.round(partial.text.length / 4)),
    createdAt: "2026-01-01T00:00:00.000Z",
    turnRange: { from: partial.seq, to: partial.seq },
    summary: partial.text.slice(0, 80),
    clusterId: null,
    entities: [],
    source: "conversation",
    ...partial,
  };
}

const chunks: Chunk[] = [
  makeChunk({
    chunkId: "c-db",
    seq: 0,
    text: "Postgres database schema migration and SQL index tuning for the orders table.",
    summary: "Postgres schema migration",
    entities: ["Postgres", "SQL"],
  }),
  makeChunk({
    chunkId: "c-ui",
    seq: 1,
    text: "React frontend button component styling with CSS layout and responsive design.",
    summary: "React frontend styling",
    entities: ["React", "CSS"],
  }),
  makeChunk({
    chunkId: "c-ml",
    seq: 2,
    text: "Train a neural network model with gradient descent and evaluate accuracy metrics.",
    summary: "Neural network training",
    entities: ["neural"],
  }),
];

describe("tokenize", () => {
  it("splits latin words and segments CJK text", () => {
    expect(tokenize("Hello World 123")).toEqual(["hello", "world", "123"]);
    const zh = tokenize("数据库索引优化");
    expect(zh.length).toBeGreaterThan(0);
    expect(zh.every((t) => t.length > 0)).toBe(true);
  });
});

describe("searchChunks", () => {
  it("ranks the chunk about the queried topic highest", () => {
    const hits = searchChunks(chunks, "How do I optimize the Postgres SQL database index?", {
      topK: 3,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.chunk.chunkId).toBe("c-db");
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
    expect(hits[0]?.lowConfidence).toBe(false);
  });

  it("returns top-1 with low-confidence hint for unrelated questions", () => {
    const hits = searchChunks(chunks, "zzzq xxyyvv unrelated quantum banana", { topK: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.lowConfidence).toBe(true);
    expect(hits[0]?.hint).toBeTruthy();
    expect(hits[0]?.score).toBeLessThan(0.15);
  });

  it("accounts for entity mentions and heat", () => {
    const noHeat = searchChunks(chunks, "unknown query", { heat: {} });
    const hot = searchChunks(chunks, "unknown query", { heat: { "c-ml": 50 } });
    const noHeatScore = noHeat.find((h) => h.chunk.chunkId === "c-ml")?.score ?? 0;
    const hotScore = hot.find((h) => h.chunk.chunkId === "c-ml")?.score ?? 0;
    expect(hotScore).toBeGreaterThan(noHeatScore);
  });
});

describe("similarity", () => {
  it("is higher for near-identical chunks than unrelated ones", () => {
    const a = makeChunk({ chunkId: "a", seq: 0, text: "postgres database index tuning" });
    const b = makeChunk({ chunkId: "b", seq: 1, text: "postgres database index tuning guide" });
    const c = makeChunk({ chunkId: "c", seq: 2, text: "react css layout styling" });
    expect(similarity(a, b)).toBeGreaterThan(similarity(a, c));
  });
});

describe("buildClusterMap", () => {
  it("merges similar chunks into one cluster and splits dissimilar ones", () => {
    const a = makeChunk({
      chunkId: "a",
      seq: 0,
      text: "postgres database schema migration sql index tuning orders table",
      summary: "postgres schema",
    });
    const b = makeChunk({
      chunkId: "b",
      seq: 1,
      text: "postgres database schema migration sql index tuning orders table guide",
      summary: "postgres guide",
    });
    const c = makeChunk({
      chunkId: "c",
      seq: 2,
      text: "react frontend css button component responsive layout styling",
      summary: "react styling",
    });
    const map = buildClusterMap([a, b, c]);
    expect(map.clusters).toHaveLength(2);
    const abCluster = map.clusters.find((cl) => cl.chunkIds.includes("a"));
    expect(abCluster?.chunkIds).toContain("b");
    expect(abCluster?.chunkIds).not.toContain("c");
    expect(abCluster?.id).toBe("cl-1");
    expect(abCluster?.label).toContain("postgres");
    expect(map.clusters.every((cl) => cl.heat === 0)).toBe(true);

    const aNeighbors = map.neighbors.a ?? [];
    expect(aNeighbors.length).toBeGreaterThan(0);
    expect(aNeighbors[0]?.chunkId).toBe("b");
    expect(aNeighbors[0]?.sim).toBeGreaterThan(0.3);
  });

  it("preserves existing clusters and bumps heat on the matching cluster", () => {
    const existing = buildClusterMap(chunks);
    const map = buildClusterMap(chunks, existing);
    expect(map.clusters).toHaveLength(existing.clusters.length);

    const target = map.clusters.find((cl) => cl.chunkIds.includes("c-db"));
    expect(target).toBeDefined();
    const bumped = bumpHeat(map, "c-db");
    expect(bumped.clusters.find((cl) => cl.id === target!.id)?.heat).toBe(1);
    const bumpedById = clusterHeat(map, target!.id, 2);
    expect(bumpedById.clusters.find((cl) => cl.id === target!.id)?.heat).toBe(2);
  });
});

function makeGroup(index: number, tokenCount = 100): TurnGroup {
  return {
    turnGroupId: `tg-${index}`,
    userMessageId: `msg-${index}`,
    userText: `Question number ${index} about building a feature in the codebase with details`,
    startSeq: index * 2,
    endSeq: index * 2 + 1,
    tokenCount,
    turnCount: 2,
    archived: true,
  };
}

describe("generateBlueprint", () => {
  it("respects the compression ratio invariant", () => {
    const groups = [makeGroup(1), makeGroup(2), makeGroup(3)];
    const bp = generateBlueprint({
      totalContextTokens: 1000,
      compressionRatio: 0.125,
      groups,
      topics: [
        { label: "database", tokenCount: 200, hot: 1 },
        { label: "frontend", tokenCount: 100, hot: 0.5 },
      ],
      taskGoal: "Implement the context tool retrieval index",
    });
    expect(bp.tokens).toBe(Math.ceil(bp.text.length / 4));
    expect(bp.tokens).toBeLessThanOrEqual(125);
    expect(bp.compressionRatio).toBe(0.125);
    expect(bp.totalContextTokens).toBe(1000);
    expect(bp.range).toEqual({ fromSeq: 2, toSeq: 7 });
    expect(bp.groups).toHaveLength(3);
    expect(bp.groups[0]).toMatchObject({ turnGroupId: "tg-1", turnCount: 2, tokenCount: 100 });
    expect(bp.topics.length).toBeGreaterThan(0);
    expect(bp.text).toContain("[compressed context blueprint · ratio=0.125 · 1000 tok → 125 tok]");
    expect(bp.text).toContain("Task:");
    expect(bp.text).toContain("Archived: turns 2–7, 3 groups");
    expect(bp.text).toContain("Groups:");
    expect(bp.text).toContain("需要具体细节时调用 context_query。");
    expect(bp.hint).toBe("需要具体细节时调用 context_query。");
  });

  it("trims groups/topics when there are many and enforces targetBlueprintTokens", () => {
    const groups = Array.from({ length: 40 }, (_, i) => makeGroup(i + 1, 50 + i));
    const topics = Array.from({ length: 30 }, (_, i) => ({
      label: `topic-${i}`,
      tokenCount: 100 + i,
      hot: i / 10,
    }));
    const bp = generateBlueprint({
      totalContextTokens: 1000,
      compressionRatio: 0.125,
      targetBlueprintTokens: 80,
      groups,
      topics,
      taskGoal: "A very long task goal ".repeat(20),
    });
    expect(bp.tokens).toBe(Math.ceil(bp.text.length / 4));
    expect(bp.tokens).toBeLessThanOrEqual(80);
    expect(bp.tokens).toBeLessThanOrEqual(125);
    // fields are still complete
    expect(bp.groups).toHaveLength(40);
    expect(bp.topics).toHaveLength(30);
    expect(bp.text.length).toBeGreaterThan(0);
  });
});
