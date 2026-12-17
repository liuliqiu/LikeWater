import type { Chunk, ContextMap } from "./types.js";

/** ------------------------------------------------------------------ */
/* Tokenization                                                        */
/** ------------------------------------------------------------------ */

const segmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "word" })
    : null;

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

function fallbackCjkTokens(run: string): string[] {
  const tokens: string[] = [];
  // Prefer overlapping bigrams; single chars for length-1 runs.
  if (run.length === 1) return [run];
  for (let i = 0; i < run.length; i++) {
    tokens.push(run[i] as string);
    if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

function segmentCjk(run: string): string[] {
  if (!segmenter) return fallbackCjkTokens(run);
  const out: string[] = [];
  for (const part of segmenter.segment(run)) {
    if (part.isWordLike && part.segment.trim()) out.push(part.segment);
  }
  return out.length > 0 ? out : fallbackCjkTokens(run);
}

/**
 * Lowercase, split latin/digit words, and segment CJK text with
 * Intl.Segmenter('zh', { granularity: "word" }) when available.
 */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  const asciiPattern = /[a-z0-9_]+/g;
  let lastIndex = 0;

  const flushNonAscii = (segment: string) => {
    if (!segment) return;
    for (const run of segment.match(CJK_RUN) ?? []) {
      tokens.push(...segmentCjk(run));
    }
  };

  for (const match of lower.matchAll(asciiPattern)) {
    const index = match.index ?? 0;
    flushNonAscii(lower.slice(lastIndex, index));
    tokens.push(match[0]);
    lastIndex = index + match[0].length;
  }
  flushNonAscii(lower.slice(lastIndex));
  return tokens;
}

/** ------------------------------------------------------------------ */
/* TF-IDF vectors + cosine                                             */
/** ------------------------------------------------------------------ */

export interface TfIdfModel {
  idf: Map<string, number>;
  docCount: number;
}

export interface TfIdfVector {
  weights: Map<string, number>;
  norm: number;
}

const chunkSource = (item: Chunk | string): string => (typeof item === "string" ? item : item.text);

export function buildTfIdfModel(docs: readonly (Chunk | string)[]): TfIdfModel {
  const df = new Map<string, number>();
  const docCount = docs.length;
  for (const doc of docs) {
    const unique = new Set(tokenize(chunkSource(doc)));
    for (const term of unique) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const idf = new Map<string, number>();
  for (const [term, count] of df) {
    idf.set(term, Math.log(1 + (docCount || 1) / (1 + count)));
  }
  return { idf, docCount };
}

const defaultIdf = 1;

export function vectorize(text: string, model?: TfIdfModel): TfIdfVector {
  const tokens = tokenize(text);
  const weights = new Map<string, number>();
  if (tokens.length === 0) return { weights, norm: 0 };
  const tf = new Map<string, number>();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  let sumSquares = 0;
  for (const [term, count] of tf) {
    const idf = model?.idf.get(term) ?? (model ? defaultIdf : 1);
    const weight = (count / tokens.length) * idf;
    weights.set(term, weight);
    sumSquares += weight * weight;
  }
  return { weights, norm: Math.sqrt(sumSquares) };
}

export function cos(a: TfIdfVector, b: TfIdfVector): number {
  if (a.norm === 0 || b.norm === 0) return 0;
  const [small, large] = a.weights.size <= b.weights.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [term, weight] of small.weights) {
    const other = large.weights.get(term);
    if (other !== undefined) dot += weight * other;
  }
  return Math.min(1, Math.max(0, dot / (a.norm * b.norm)));
}

/**
 * TF-IDF vector for `text`, with IDF statistics derived from `chunks`.
 * (For two-text similarity use `similarity` / `tfidfCosine`.)
 */
export function tfidf(chunks: readonly (Chunk | string)[], text: string): TfIdfVector {
  const model = buildTfIdfModel(chunks);
  return vectorize(text, model);
}

/** Cosine similarity between two texts using one shared TF-IDF model. */
export function tfidfCosine(
  a: string,
  b: string,
  corpus: readonly (Chunk | string)[] = [a, b],
): number {
  const model = buildTfIdfModel([...corpus, a, b]);
  return cos(vectorize(a, model), vectorize(b, model));
}

/** Similarity between two chunks using the same TF-IDF model. */
export function similarity(
  chunkA: Chunk | string,
  chunkB: Chunk | string,
  corpus?: readonly (Chunk | string)[],
): number {
  const a = chunkSource(chunkA);
  const b = chunkSource(chunkB);
  const model = buildTfIdfModel([...(corpus ?? []), a, b]);
  return cos(vectorize(a, model), vectorize(b, model));
}

/** ------------------------------------------------------------------ */
/* Scoring + search                                                    */
/** ------------------------------------------------------------------ */

export interface ScoreContext {
  maxSeq: number;
  heat: number;
  /** Optional corpus for IDF statistics (defaults to `[chunk, question]`). */
  corpus?: readonly (Chunk | string)[];
  model?: TfIdfModel;
}

export function entityBonus(entities: readonly string[], question: string): number {
  if (entities.length === 0) return 0;
  const lowered = question.toLowerCase();
  for (const entity of entities) {
    const normalized = entity.toLowerCase().trim();
    if (normalized && lowered.includes(normalized)) return 1;
  }
  return 0;
}

/** Normalize unbounded heat to [0, 1). */
export function normalizeHeat(heat: number): number {
  const nonNegative = Number.isFinite(heat) && heat > 0 ? heat : 0;
  return Math.log1p(nonNegative) / (1 + Math.log1p(nonNegative));
}

export function recencyBonus(seq: number, maxSeq: number): number {
  if (maxSeq <= 0) return 0;
  return Math.min(1, Math.max(0, seq / maxSeq));
}

export function score(chunk: Chunk, question: string, ctx: ScoreContext): number {
  const model = ctx.model ?? buildTfIdfModel(ctx.corpus ?? [chunk.text, question]);
  const cosScore = cos(vectorize(chunk.text, model), vectorize(question, model));
  const entity = entityBonus(chunk.entities, question);
  const heatScore = normalizeHeat(ctx.heat);
  const recency = recencyBonus(chunk.seq, ctx.maxSeq);
  return 0.6 * cosScore + 0.2 * entity + 0.1 * heatScore + 0.1 * recency;
}

export const LOW_CONFIDENCE_THRESHOLD = 0.15;
export const LOW_CONFIDENCE_HINT =
  "低置信度检索结果：仅返回最相关片段，请核对或换用更具体的关键词。";

export interface SearchHit {
  chunk: Chunk;
  score: number;
  lowConfidence: boolean;
  hint?: string;
}

export interface SearchOptions {
  topK?: number;
  heat?: Record<string, number>;
}

export function searchChunks(
  chunks: readonly Chunk[],
  question: string,
  opts: SearchOptions = {},
): SearchHit[] {
  if (chunks.length === 0) return [];
  const topK = Math.max(1, opts.topK ?? 5);
  const heatMap = opts.heat ?? {};
  const maxSeq = chunks.reduce((max, chunk) => Math.max(max, chunk.seq), 0);
  const model = buildTfIdfModel([...chunks.map((c) => c.text), question]);

  const scored = chunks.map((chunk) => ({
    chunk,
    score: score(chunk, question, {
      maxSeq,
      heat: heatMap[chunk.chunkId] ?? 0,
      model,
    }),
  }));
  scored.sort((a, b) => b.score - a.score || b.chunk.seq - a.chunk.seq);

  const lowConfidence = scored[0]!.score < LOW_CONFIDENCE_THRESHOLD;
  const top = scored.slice(0, topK);
  return top.map((entry, index) => {
    const hit: SearchHit = {
      chunk: entry.chunk,
      score: entry.score,
      lowConfidence,
    };
    if (lowConfidence && index === 0) hit.hint = LOW_CONFIDENCE_HINT;
    return hit;
  });
}

/** ------------------------------------------------------------------ */
/* Cluster map                                                         */
/** ------------------------------------------------------------------ */

export interface ClusterMapOptions {
  clusterJoinThreshold?: number;
  neighborThreshold?: number;
  maxNeighbors?: number;
}

function truncate(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function nextClusterNumber(clusters: ContextMap["clusters"]): number {
  let max = 0;
  for (const cluster of clusters) {
    const match = /^cl-(\d+)$/.exec(cluster.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

export function buildClusterMap(
  chunks: readonly Chunk[],
  existing?: ContextMap,
  opts: ClusterMapOptions = {},
): ContextMap {
  const joinThreshold = opts.clusterJoinThreshold ?? 0.75;
  const neighborThreshold = opts.neighborThreshold ?? 0.3;
  const maxNeighbors = opts.maxNeighbors ?? 5;
  const now = new Date().toISOString();

  const model = buildTfIdfModel(chunks.map((chunk) => chunk.text));
  const vectors = new Map<string, TfIdfVector>();
  const chunkById = new Map<string, Chunk>();
  for (const chunk of chunks) {
    vectors.set(chunk.chunkId, vectorize(chunk.text, model));
    chunkById.set(chunk.chunkId, chunk);
  }
  const simBetween = (aId: string, bId: string): number => {
    const a = vectors.get(aId);
    const b = vectors.get(bId);
    if (!a || !b) return 0;
    return cos(a, b);
  };

  const clusters: ContextMap["clusters"] = (existing?.clusters ?? []).map((cluster) => ({
    ...cluster,
    chunkIds: [...cluster.chunkIds],
  }));
  let idCounter = nextClusterNumber(clusters);

  for (const chunk of chunks) {
    if (clusters.some((cluster) => cluster.chunkIds.includes(chunk.chunkId))) continue;

    let bestCluster: ContextMap["clusters"][number] | null = null;
    let bestSim = 0;
    for (const cluster of clusters) {
      for (const memberId of cluster.chunkIds) {
        const sim = simBetween(chunk.chunkId, memberId);
        if (sim > joinThreshold && sim > bestSim) {
          bestSim = sim;
          bestCluster = cluster;
        }
      }
    }

    if (bestCluster) {
      bestCluster.chunkIds.push(chunk.chunkId);
      bestCluster.updatedAt = now;
    } else {
      clusters.push({
        id: `cl-${idCounter++}`,
        label: truncate(chunk.summary || chunk.text, 40),
        chunkIds: [chunk.chunkId],
        updatedAt: now,
        heat: 0,
      });
    }
  }

  const neighbors: ContextMap["neighbors"] = {};
  for (const chunk of chunks) {
    const candidates = chunks
      .filter((other) => other.chunkId !== chunk.chunkId)
      .map((other) => ({
        chunkId: other.chunkId,
        sim: simBetween(chunk.chunkId, other.chunkId),
      }))
      .filter((entry) => entry.sim > neighborThreshold)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, maxNeighbors);
    if (candidates.length > 0) neighbors[chunk.chunkId] = candidates;
  }

  // Preserve any existing neighbor entries for chunks not in the current batch.
  if (existing?.neighbors) {
    for (const [chunkId, entries] of Object.entries(existing.neighbors)) {
      if (!(chunkId in neighbors) && !chunkById.has(chunkId)) {
        neighbors[chunkId] = entries;
      }
    }
  }

  return { clusters, neighbors, updatedAt: now };
}

/** Increment heat of whichever cluster contains `chunkId`. Returns a new map. */
export function bumpHeat(map: ContextMap, chunkId: string): ContextMap {
  const now = new Date().toISOString();
  const clusters = map.clusters.map((cluster) => {
    if (!cluster.chunkIds.includes(chunkId)) return cluster;
    return { ...cluster, heat: cluster.heat + 1, updatedAt: now };
  });
  return { ...map, clusters, updatedAt: now };
}

/** Increment heat of a cluster by id. Returns a new map. */
export function clusterHeat(map: ContextMap, clusterId: string, delta = 1): ContextMap {
  const now = new Date().toISOString();
  const clusters = map.clusters.map((cluster) => {
    if (cluster.id !== clusterId) return cluster;
    return { ...cluster, heat: Math.max(0, cluster.heat + delta), updatedAt: now };
  });
  return { ...map, clusters, updatedAt: now };
}

export * from "./blueprint.js";
export * from "./chunker.js";
export * from "./config.js";
export * from "./manager.js";
export * from "./scheduler.js";
export * from "./store.js";
export * from "./tool.js";
export * from "./turn.js";
export * from "./types.js";
