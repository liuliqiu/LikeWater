import { z } from "zod";

export const TurnGroupSchema = z.object({
  turnGroupId: z.string(),
  userMessageId: z.string(),
  userText: z.string(),
  startSeq: z.number().int(),
  endSeq: z.number().int(),
  tokenCount: z.number().int(),
  turnCount: z.number().int(),
  archived: z.boolean(),
});
export type TurnGroup = z.infer<typeof TurnGroupSchema>;

export const ChunkSchema = z.object({
  chunkId: z.string(),
  seq: z.number().int().nonnegative(),
  turnGroupId: z.string().nullable(),
  text: z.string(),
  tokens: z.number().int().positive(),
  createdAt: z.string(),
  turnRange: z.object({
    from: z.number().int(),
    to: z.number().int(),
  }),
  summary: z.string(),
  clusterId: z.string().nullable(),
  entities: z.array(z.string()).default([]),
  source: z.enum(["conversation", "query-result", "manual"]),
});
export type Chunk = z.infer<typeof ChunkSchema>;
export type ChunkInput = z.input<typeof ChunkSchema>;

export const BlueprintSchema = z.object({
  text: z.string(),
  tokens: z.number().int().nonnegative(),
  compressionRatio: z.number().positive(),
  totalContextTokens: z.number().int().nonnegative(),
  range: z.object({
    fromSeq: z.number(),
    toSeq: z.number(),
  }),
  groups: z.array(
    z.object({
      turnGroupId: z.string(),
      label: z.string(),
      turnCount: z.number().int(),
      tokenCount: z.number().int(),
    }),
  ),
  topics: z.array(
    z.object({
      label: z.string(),
      tokenCount: z.number(),
      hot: z.number(),
    }),
  ),
  hint: z.string(),
});
export type Blueprint = z.infer<typeof BlueprintSchema>;

export const SaveResultSchema = z.object({
  blueprint: BlueprintSchema,
  savedChunkIds: z.array(z.string()),
  usedTurnGroups: z.array(z.string()),
  contextTokens: z.number(),
  deduped: z.number().default(0),
});
export type SaveResult = z.infer<typeof SaveResultSchema>;
export type SaveResultInput = z.input<typeof SaveResultSchema>;

export const QueryResultSchema = z.object({
  results: z.array(
    z.object({
      text: z.string(),
      tokens: z.number(),
      source: z.object({
        chunkId: z.string(),
        turnGroupId: z.string().nullable(),
        turnRange: z.object({
          from: z.number(),
          to: z.number(),
        }),
      }),
      score: z.number(),
      isExcerpt: z.boolean(),
    }),
  ),
  truncated: z.boolean(),
  hint: z.string(),
});
export type QueryResult = z.infer<typeof QueryResultSchema>;

export const ContextMapSchema = z.object({
  clusters: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      chunkIds: z.array(z.string()),
      updatedAt: z.string(),
      heat: z.number().nonnegative(),
    }),
  ),
  neighbors: z.record(
    z.string(),
    z.array(
      z.object({
        chunkId: z.string(),
        sim: z.number(),
      }),
    ),
  ),
  updatedAt: z.string(),
});
export type ContextMap = z.infer<typeof ContextMapSchema>;
