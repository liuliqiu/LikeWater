import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Blueprint,
  BlueprintSchema,
  type Chunk,
  ChunkSchema,
  ContextMapSchema,
  ContextStore,
  QueryResultSchema,
  SaveResultSchema,
  type TurnGroup,
  TurnGroupSchema,
} from "../src/index.js";

const SAMPLE_TURN_GROUP: TurnGroup = {
  turnGroupId: "tg-1",
  userMessageId: "um-1",
  userText: "Summarize the repo",
  startSeq: 0,
  endSeq: 1,
  tokenCount: 120,
  turnCount: 2,
  archived: false,
};

const SAMPLE_CHUNK: Chunk = {
  chunkId: "chunk-1",
  seq: 0,
  turnGroupId: "tg-1",
  text: "hello world",
  tokens: 12,
  createdAt: "2026-12-17T00:00:00.000Z",
  turnRange: { from: 0, to: 1 },
  summary: "greeting",
  clusterId: null,
  entities: ["repo"],
  source: "conversation",
};

const SAMPLE_BLUEPRINT: Blueprint = {
  text: "blueprint text",
  tokens: 30,
  compressionRatio: 4,
  totalContextTokens: 120,
  range: { fromSeq: 0, toSeq: 1 },
  groups: [{ turnGroupId: "tg-1", label: "intro", turnCount: 2, tokenCount: 120 }],
  topics: [{ label: "repo", tokenCount: 20, hot: 1 }],
  hint: "use search",
};

describe("context schemas", () => {
  it("parses sample chunks, blueprints and derived schemas", () => {
    expect(ChunkSchema.parse(SAMPLE_CHUNK).source).toBe("conversation");
    expect(ChunkSchema.parse({ ...SAMPLE_CHUNK, entities: undefined }).entities).toEqual([]);
    expect(() => ChunkSchema.parse({ ...SAMPLE_CHUNK, tokens: 0 })).toThrow();
    expect(TurnGroupSchema.parse(SAMPLE_TURN_GROUP).turnGroupId).toBe("tg-1");
    expect(BlueprintSchema.parse(SAMPLE_BLUEPRINT).tokens).toBe(30);

    const save = SaveResultSchema.parse({
      blueprint: SAMPLE_BLUEPRINT,
      savedChunkIds: ["chunk-1"],
      usedTurnGroups: ["tg-1"],
      contextTokens: 120,
    });
    expect(save.deduped).toBe(0);

    const query = QueryResultSchema.parse({
      results: [
        {
          text: "hello",
          tokens: 2,
          source: { chunkId: "chunk-1", turnGroupId: "tg-1", turnRange: { from: 0, to: 1 } },
          score: 0.9,
          isExcerpt: true,
        },
      ],
      truncated: false,
      hint: "none",
    });
    expect(query.results).toHaveLength(1);

    const map = ContextMapSchema.parse({
      clusters: [{ id: "c1", label: "repo", chunkIds: ["chunk-1"], updatedAt: "now", heat: 0 }],
      neighbors: { "chunk-1": [{ chunkId: "chunk-2", sim: 0.5 }] },
      updatedAt: "now",
    });
    expect(map.neighbors["chunk-1"]).toHaveLength(1);
  });
});

describe("ContextStore", () => {
  let runDir: string;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-context-"));
  });

  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it("initializes empty defaults when nothing exists", () => {
    const store = new ContextStore({ runDir });
    expect(store.readChunks()).toEqual([]);
    expect(store.readBlueprints()).toEqual([]);
    expect(store.readTurnGroups()).toEqual([]);
    const map = store.readContextMap();
    expect(map.clusters).toEqual([]);
    expect(map.neighbors).toEqual({});
    expect(typeof map.updatedAt).toBe("string");
  });

  it("appends chunks and reads them back in order", () => {
    const store = new ContextStore({ runDir });
    const second: Chunk = { ...SAMPLE_CHUNK, chunkId: "chunk-2", seq: 1 };
    store.appendChunks([SAMPLE_CHUNK]);
    store.appendChunks([second]);
    const chunks = store.readChunks();
    expect(chunks.map((c) => c.chunkId)).toEqual(["chunk-1", "chunk-2"]);
    expect(chunks[0]).toEqual(SAMPLE_CHUNK);
    const lines = fs
      .readFileSync(path.join(runDir, "context", "chunks.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(2);
  });

  it("writes and reads turn groups", () => {
    const store = new ContextStore({ runDir });
    expect(store.readTurnGroups()).toEqual([]);
    store.writeTurnGroups([SAMPLE_TURN_GROUP]);
    expect(store.readTurnGroups()).toEqual([SAMPLE_TURN_GROUP]);
    store.writeTurnGroups([]);
    expect(store.readTurnGroups()).toEqual([]);
  });

  it("appends and reads blueprints", () => {
    const store = new ContextStore({ runDir });
    store.appendBlueprint(SAMPLE_BLUEPRINT);
    store.appendBlueprint({ ...SAMPLE_BLUEPRINT, hint: "second" });
    const blueprints = store.readBlueprints();
    expect(blueprints).toHaveLength(2);
    expect(blueprints[1]?.hint).toBe("second");
  });

  it("writes and reads the context map", () => {
    const store = new ContextStore({ runDir });
    const map = {
      clusters: [
        { id: "c1", label: "repo", chunkIds: ["chunk-1"], updatedAt: "2026-12-17", heat: 2 },
      ],
      neighbors: { "chunk-1": [{ chunkId: "chunk-2", sim: 0.25 }] },
      updatedAt: "2026-12-17",
    };
    store.writeContextMap(map);
    expect(store.readContextMap()).toEqual(map);
  });
});
