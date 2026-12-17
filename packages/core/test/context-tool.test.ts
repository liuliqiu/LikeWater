import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildTurnGroups,
  CONTEXT_QUERY_TOOL_NAME,
  ContextStore,
  ContextToolService,
  contextQueryToolDefinition,
  type ModelMessage,
  QueryResultSchema,
  SaveResultSchema,
  type TurnGroup,
} from "../src/index.js";

const DB_TEXT =
  "Postgres database schema migration and SQL index tuning for the orders table, including vacuum and query planner statistics.";
const UI_TEXT =
  "React frontend button component styling with CSS layout and responsive design for mobile viewports.";

function makeMessages(): ModelMessage[] {
  return [
    { role: "user", content: "How do I optimize the Postgres SQL database index?" },
    { role: "assistant", content: DB_TEXT },
    { role: "user", content: "How should I style the React frontend button?" },
    { role: "assistant", content: UI_TEXT },
  ];
}

function archiveGroups(messages: ModelMessage[]): TurnGroup[] {
  return buildTurnGroups(messages).map((group) => ({ ...group, archived: false }));
}

describe("contextQueryToolDefinition", () => {
  it("declares the context_query tool schema", () => {
    expect(CONTEXT_QUERY_TOOL_NAME).toBe("context_query");
    expect(contextQueryToolDefinition.name).toBe("context_query");
    expect(contextQueryToolDefinition.description.length).toBeGreaterThan(0);
    expect(contextQueryToolDefinition.parameters).toMatchObject({
      type: "object",
      required: ["question"],
      additionalProperties: false,
    });
    const properties = contextQueryToolDefinition.parameters.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties.question?.type).toBe("string");
    expect(properties.budget).toMatchObject({ type: "integer", minimum: 200, maximum: 4000 });
  });
});

describe("ContextToolService", () => {
  let runDir: string;
  let service: ContextToolService;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), "likewater-context-tool-"));
    service = new ContextToolService({ runDir });
  });

  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it("saves chunks, blueprint, and archives turn groups", async () => {
    const messages = makeMessages();
    const groups = archiveGroups(messages);
    const result = await service.save({
      groups,
      messages,
      opts: { totalContextTokens: 800, taskGoal: "optimize code", compressionRatio: 0.125 },
    });

    SaveResultSchema.parse(result);
    expect(result.savedChunkIds.length).toBeGreaterThan(0);
    expect(result.usedTurnGroups).toEqual(groups.map((g) => g.turnGroupId));
    expect(result.deduped).toBe(0);
    expect(result.blueprint.tokens).toBeLessThanOrEqual(Math.round(800 * 0.125));

    const store = new ContextStore({ runDir });
    const chunks = store.readChunks();
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.map((c) => c.chunkId)).toEqual(expect.arrayContaining(result.savedChunkIds));

    // seqs are strictly increasing from 0
    expect(chunks.map((c) => c.seq)).toEqual(chunks.map((_, i) => i));

    const savedGroups = store.readTurnGroups();
    expect(savedGroups.length).toBe(groups.length);
    expect(savedGroups.every((g) => g.archived === true)).toBe(true);

    const blueprints = store.readBlueprints();
    expect(blueprints.length).toBe(1);
    expect(result.blueprint.topics.length).toBeGreaterThan(0);
  });

  it("dedups identical content on repeated save", async () => {
    const messages = makeMessages();
    const groups = archiveGroups(messages);
    const first = await service.save({ groups, messages });
    const store = new ContextStore({ runDir });
    const chunksAfterFirst = store.readChunks().length;
    expect(first.savedChunkIds.length).toBeGreaterThan(0);

    const second = await service.save({ groups, messages });
    expect(second.deduped).toBeGreaterThan(0);
    expect(second.savedChunkIds).toHaveLength(0);
    expect(store.readChunks().length).toBe(chunksAfterFirst);
  });

  it("queries the right topic and returns sources", async () => {
    const messages = makeMessages();
    await service.save({ groups: archiveGroups(messages), messages });

    const result = await service.query("schema migration vacuum planner statistics", { topK: 2 });
    QueryResultSchema.parse(result);
    expect(result.results.length).toBeGreaterThan(0);
    const top = result.results[0]!;
    expect(top.text).toContain("Postgres");
    expect(top.source.chunkId).toBeTruthy();
    expect(top.source.turnRange).toEqual({ from: 1, to: 1 });
    expect(top.isExcerpt).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.hint).toBeTruthy();
  });

  it("respects a small budget with an excerpt or truncation flag", async () => {
    const longText = `${DB_TEXT} ${"Postgres index tuning details. ".repeat(60)}`;
    const messages: ModelMessage[] = [
      { role: "user", content: "Explain Postgres database index tuning" },
      { role: "assistant", content: longText },
    ];
    await service.save({ groups: archiveGroups(messages), messages });

    const result = await service.query("Postgres database index tuning", { budget: 200 });
    QueryResultSchema.parse(result);
    expect(result.results.length).toBeGreaterThan(0);
    const last = result.results[result.results.length - 1]!;
    expect(last.isExcerpt || result.truncated).toBe(true);
    expect(last.tokens).toBeLessThanOrEqual(200);
  });

  it("returns top-1 with a hint for unrelated questions", async () => {
    const messages = makeMessages();
    await service.save({ groups: archiveGroups(messages), messages });

    const result = await service.query("zzzq xxyyvv quantum banana unrelated", { topK: 5 });
    QueryResultSchema.parse(result);
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results).toHaveLength(1);
    expect(result.hint).toMatch(/low confidence|低置信度/i);
  });

  it("returns empty results with a hint when nothing is stored", async () => {
    const result = await service.query("anything");
    QueryResultSchema.parse(result);
    expect(result.results).toEqual([]);
    expect(result.hint).toBeTruthy();
  });

  it("bumps cluster heat for returned hits", async () => {
    const messages = makeMessages();
    await service.save({ groups: archiveGroups(messages), messages });
    const store = new ContextStore({ runDir });
    const before = store.readContextMap();

    const result = await service.query("Postgres SQL database index migration", { topK: 1 });
    const hitChunkId = result.results[0]!.source.chunkId;
    const beforeCluster = before.clusters.find((c) => c.chunkIds.includes(hitChunkId));
    expect(beforeCluster).toBeTruthy();

    const after = store.readContextMap();
    const afterCluster = after.clusters.find((c) => c.id === beforeCluster!.id);
    expect(afterCluster).toBeTruthy();
    expect(afterCluster!.heat).toBeGreaterThan(beforeCluster!.heat);
  });

  it("recovers archived original text through query (reversibility)", async () => {
    const messages = makeMessages();
    await service.save({ groups: archiveGroups(messages), messages });

    const result = await service.query("React frontend button CSS styling", { topK: 3 });
    const combined = result.results.map((r) => r.text).join("\n");
    expect(combined).toContain("React frontend button component styling");
    expect(combined).toContain("responsive design");
  });

  it("handleQuery returns JSON-serializable query result", async () => {
    const messages = makeMessages();
    await service.save({ groups: archiveGroups(messages), messages });

    const raw = await service.handleQuery({ question: "Postgres database index", budget: 500 });
    const parsed = QueryResultSchema.parse(JSON.parse(raw));
    expect(parsed.results.length).toBeGreaterThan(0);
  });
});
