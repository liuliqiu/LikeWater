import type { ModelMessage, ToolDefinition } from "../model.js";
import { generateBlueprint } from "./blueprint.js";
import { chunkTurnGroup, DEFAULT_ENTITY_PATTERNS } from "./chunker.js";
import {
  buildClusterMap,
  bumpHeat,
  LOW_CONFIDENCE_THRESHOLD,
  searchChunks,
  similarity,
} from "./index.js";
import { ContextStore } from "./store.js";
import type { Chunk, ContextMap, QueryResult, SaveResult, TurnGroup } from "./types.js";

export const CONTEXT_QUERY_TOOL_NAME = "context_query";

export const contextQueryToolDefinition: ToolDefinition = {
  name: CONTEXT_QUERY_TOOL_NAME,
  description:
    "查询被压缩历史中的具体细节（原文片段、主题、轮次范围）。当上下文已被压缩、需要回忆早先对话的具体内容时调用。",
  parameters: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "要查询的问题或关键词，用于检索被压缩的历史细节",
      },
      budget: {
        type: "integer",
        minimum: 200,
        maximum: 4000,
        description: "返回结果的最大 token 预算（默认 1500，范围 200–4000）",
      },
    },
    required: ["question"],
    additionalProperties: false,
  },
};

export const DEFAULT_QUERY_HINT = "使用 context_query 获取被压缩历史的细节。";
export const LOW_CONFIDENCE_QUERY_HINT = "low confidence; top match shown";
export const EMPTY_QUERY_HINT = "当前没有可查询的已压缩历史记录。";

const MIN_BUDGET = 200;
const MAX_BUDGET = 4000;

export interface ContextToolConfig {
  compressionRatio: number;
  queryTopK: number;
  queryDefaultBudget: number;
  dedupThreshold: number;
  blueprintMaxTokens: number;
  clusterJoinThreshold: number;
  entityRegex: string[];
}

export const DEFAULT_CONTEXT_TOOL_CONFIG: ContextToolConfig = {
  compressionRatio: 0.125,
  queryTopK: 5,
  queryDefaultBudget: 1500,
  dedupThreshold: 0.97,
  blueprintMaxTokens: 2000,
  clusterJoinThreshold: 0.75,
  entityRegex: [...DEFAULT_ENTITY_PATTERNS],
};

export interface ContextToolServiceOptions {
  runDir: string;
  config?: Partial<ContextToolConfig>;
}

export interface SaveInput {
  groups: TurnGroup[];
  messages: ModelMessage[];
  opts?: {
    targetBlueprintTokens?: number;
    compressionRatio?: number;
    totalContextTokens?: number;
    taskGoal?: string;
  };
}

export interface QueryInputOptions {
  budget?: number;
  topK?: number;
}

function tokensOf(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function clampBudget(value: number | undefined, fallback: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(MAX_BUDGET, Math.max(MIN_BUDGET, Math.round(raw)));
}

export class ContextToolService {
  readonly store: ContextStore;
  readonly config: ContextToolConfig;

  constructor(options: ContextToolServiceOptions) {
    this.store = new ContextStore({ runDir: options.runDir });
    this.config = { ...DEFAULT_CONTEXT_TOOL_CONFIG, ...(options.config ?? {}) };
  }

  async save(input: SaveInput): Promise<SaveResult> {
    const existingChunks = this.store.readChunks();
    const existingMap = this.store.readContextMap();
    const existingGroups = this.store.readTurnGroups();

    const maxExistingSeq = existingChunks.reduce((max, chunk) => Math.max(max, chunk.seq), -1);
    let nextSeq = maxExistingSeq + 1;

    // Dedup against existing chunks and previously accepted chunks in this batch.
    const knownChunks: Chunk[] = [...existingChunks];
    const acceptedChunks: Chunk[] = [];
    let deduped = 0;

    for (const group of input.groups) {
      const candidates = chunkTurnGroup(group, input.messages, {
        startSeq: 0,
        entityRegex: this.config.entityRegex,
      });
      for (const candidate of candidates) {
        const isDuplicate = knownChunks.some(
          (known) => similarity(candidate, known) > this.config.dedupThreshold,
        );
        if (isDuplicate) {
          deduped += 1;
          continue;
        }
        const chunk: Chunk = { ...candidate, seq: nextSeq++ };
        acceptedChunks.push(chunk);
        knownChunks.push(chunk);
      }
    }

    const allChunks = [...existingChunks, ...acceptedChunks];
    const map: ContextMap = buildClusterMap(allChunks, existingMap, {
      clusterJoinThreshold: this.config.clusterJoinThreshold,
    });

    const clusterByChunkId = new Map<string, string>();
    for (const cluster of map.clusters) {
      for (const chunkId of cluster.chunkIds) clusterByChunkId.set(chunkId, cluster.id);
    }
    for (const chunk of acceptedChunks) {
      chunk.clusterId = clusterByChunkId.get(chunk.chunkId) ?? null;
    }

    if (acceptedChunks.length > 0) {
      this.store.appendChunks(acceptedChunks);
    }
    this.store.writeContextMap(map);

    // Mark this batch's groups archived and write back the merged group list.
    const archivedGroups: TurnGroup[] = input.groups.map((group) => ({
      ...group,
      archived: true,
    }));
    const incomingById = new Map(archivedGroups.map((group) => [group.turnGroupId, group]));
    const mergedGroups = existingGroups.map(
      (group) => incomingById.get(group.turnGroupId) ?? group,
    );
    for (const group of archivedGroups) {
      if (!existingGroups.some((existing) => existing.turnGroupId === group.turnGroupId)) {
        mergedGroups.push(group);
      }
    }
    this.store.writeTurnGroups(mergedGroups);

    const chunkById = new Map(allChunks.map((chunk) => [chunk.chunkId, chunk]));
    const topics = map.clusters.map((cluster) => {
      let tokenCount = 0;
      for (const chunkId of cluster.chunkIds) {
        tokenCount += chunkById.get(chunkId)?.tokens ?? 0;
      }
      return { label: cluster.label, tokenCount, hot: cluster.heat };
    });

    const contextTokens =
      input.opts?.totalContextTokens ?? allChunks.reduce((sum, chunk) => sum + chunk.tokens, 0);

    const blueprint = generateBlueprint({
      totalContextTokens: contextTokens,
      compressionRatio: input.opts?.compressionRatio ?? this.config.compressionRatio,
      targetBlueprintTokens: input.opts?.targetBlueprintTokens ?? this.config.blueprintMaxTokens,
      groups: archivedGroups,
      topics,
      taskGoal: input.opts?.taskGoal,
    });
    this.store.appendBlueprint(blueprint);

    return {
      blueprint,
      savedChunkIds: acceptedChunks.map((chunk) => chunk.chunkId),
      usedTurnGroups: archivedGroups.map((group) => group.turnGroupId),
      contextTokens,
      deduped,
    };
  }

  async query(question: string, opts: QueryInputOptions = {}): Promise<QueryResult> {
    const chunks = this.store.readChunks();
    if (chunks.length === 0) {
      return { results: [], truncated: false, hint: EMPTY_QUERY_HINT };
    }

    let map = this.store.readContextMap();
    const heatByChunkId: Record<string, number> = {};
    for (const cluster of map.clusters) {
      for (const chunkId of cluster.chunkIds) heatByChunkId[chunkId] = cluster.heat;
    }

    const topK = Math.max(1, Math.floor(opts.topK ?? this.config.queryTopK));
    const hits = searchChunks(chunks, question, { topK, heat: heatByChunkId });
    if (hits.length === 0) {
      return { results: [], truncated: false, hint: EMPTY_QUERY_HINT };
    }

    const budget = clampBudget(opts.budget, this.config.queryDefaultBudget);
    const topScore = hits[0]?.score ?? 0;
    const lowConfidence = topScore < LOW_CONFIDENCE_THRESHOLD;
    const considered = lowConfidence ? hits.slice(0, 1) : hits;

    const results: QueryResult["results"] = [];
    let remaining = budget;
    let truncated = false;

    for (const hit of considered) {
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const chunk = hit.chunk;
      const fullTokens = tokensOf(chunk.text);
      if (fullTokens <= remaining) {
        results.push({
          text: chunk.text,
          tokens: fullTokens,
          source: {
            chunkId: chunk.chunkId,
            turnGroupId: chunk.turnGroupId,
            turnRange: { from: chunk.turnRange.from, to: chunk.turnRange.to },
          },
          score: hit.score,
          isExcerpt: false,
        });
        remaining -= fullTokens;
        continue;
      }
      const maxChars = remaining * 4;
      const excerpt = chunk.text.slice(0, maxChars);
      if (excerpt.length > 0) {
        const excerptTokens = tokensOf(excerpt);
        results.push({
          text: excerpt,
          tokens: excerptTokens,
          source: {
            chunkId: chunk.chunkId,
            turnGroupId: chunk.turnGroupId,
            turnRange: { from: chunk.turnRange.from, to: chunk.turnRange.to },
          },
          score: hit.score,
          isExcerpt: true,
        });
      }
      truncated = true;
      break;
    }

    if (results.length > 0) {
      for (const result of results) {
        map = bumpHeat(map, result.source.chunkId);
      }
      this.store.writeContextMap(map);
    }

    const hint = lowConfidence ? LOW_CONFIDENCE_QUERY_HINT : DEFAULT_QUERY_HINT;
    return { results, truncated, hint };
  }

  async handleQuery(args: { question: string; budget?: number }): Promise<string> {
    const result = await this.query(args.question, { budget: args.budget });
    return JSON.stringify(result);
  }
}
