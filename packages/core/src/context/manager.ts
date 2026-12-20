import type { ModelMessage } from "../model.js";
import { ContextScheduler, type SchedulerConfig } from "./scheduler.js";
import {
  CONTEXT_QUERY_TOOL_NAME,
  type ContextToolConfig,
  ContextToolService,
  DEFAULT_CONTEXT_TOOL_CONFIG,
} from "./tool.js";
import { buildTurnGroups } from "./turn.js";

export const CTX_INJECT_PREFIX = "[ctx-inject#";
export const CTX_BLUEPRINT_PREFIX = "[ctx-blueprint#";
export const CTX_QUERY_PREFIX = "[ctx-query#";

const INJECTED_PREFIXES = [CTX_INJECT_PREFIX, CTX_BLUEPRINT_PREFIX, CTX_QUERY_PREFIX] as const;

const ANCHOR_PATTERN = /^(\[ctx-(?:inject|blueprint|query)#[^\]\n]+\])/;
const BLUEPRINT_ANCHOR_PATTERN = /^\[ctx-blueprint#bp-(\d+)\]$/;

export interface ContextManagerConfig extends ContextToolConfig {
  /** Turns an injected block stays alive before it is evicted. */
  injectTtlTurns: number;
}

export const DEFAULT_CONTEXT_MANAGER_CONFIG: ContextManagerConfig = {
  ...DEFAULT_CONTEXT_TOOL_CONFIG,
  injectTtlTurns: 6,
};

/** True only for injected `user` messages carrying one of the three anchors. */
export function isInjectedMessage(message: ModelMessage): boolean {
  if (message.role !== "user") return false;
  if (typeof message.content !== "string") return false;
  return INJECTED_PREFIXES.some((prefix) => message.content.startsWith(prefix));
}

/** Extract the leading `[ctx-...#...]` anchor from a message, if any. */
export function extractAnchor(message: ModelMessage): string | null {
  if (typeof message.content !== "string") return null;
  const firstLine = message.content.split("\n", 1)[0]?.trim() ?? "";
  const match = ANCHOR_PATTERN.exec(firstLine);
  return match ? (match[1] as string) : null;
}

function isBlueprintMessage(message: ModelMessage): boolean {
  return (
    message.role === "user" &&
    typeof message.content === "string" &&
    message.content.startsWith(CTX_BLUEPRINT_PREFIX)
  );
}

interface AnchorRecord {
  injectedTurn: number;
  chunkIds: Set<string>;
}

export interface ContextCheckedEvent {
  ratio: number;
  probability: number;
  rolled: boolean;
  paybackOk: boolean;
  threshold?: number;
  groupCompressible: number;
  /** Cache-hit price ratio d of the active model (default 1/50). */
  cacheHitRatio?: number;
  /** Explicit cache-write premium w of the active model (default 0). */
  cacheWritePremium?: number;
  /** Explicit reason when the scheduler was skipped (e.g. "no-user-turn-groups"). */
  reason?: string;
}

export interface ContextCompactedEvent {
  groups: number;
  /** Turn group ids that were compacted (optional; used for trace event mapping). */
  groupIds?: string[];
  chunks: number;
  contextTokens: number;
  blueprintTokens: number;
  ratio: number;
  reason: string;
}

export interface ContextInjectedEvent {
  anchor: string;
  kind: "blueprint";
  tokens: number;
  chunkIds?: string[];
}

export interface ContextEvictedEvent {
  anchors: string[];
  reason: "ttl";
}

export interface ContextManagerEvents {
  context_checked?: ContextCheckedEvent;
  context_compacted?: ContextCompactedEvent;
  context_injected?: ContextInjectedEvent;
  context_evicted?: ContextEvictedEvent;
}

export interface ContextManagerOptions {
  runDir: string;
  config?: Partial<ContextManagerConfig>;
  schedulerConfig?: Partial<SchedulerConfig>;
  /** Optional active-model cache pricing overrides (default from schedulerConfig/ModelConfig). */
  cacheHitRatio?: number;
  cacheWritePremium?: number;
  rng?: () => number;
}

export interface CompactIfNeededArgs {
  messages: ModelMessage[];
  turn: number;
  estInputTokens: number;
  contextWindow: number;
  expectedTurns: number;
  u?: number;
}

export interface CompactIfNeededResult {
  messages: ModelMessage[];
  action: "none" | "compact";
  reason: string;
  events: ContextManagerEvents;
}

export interface QueryForToolArgs {
  question: string;
  budget?: number;
}

export interface QueryForToolResult {
  resultJson: string;
  anchor: string;
  messagesPatch: ModelMessage;
}

/**
 * Agent-side orchestration for context_tool: injecting blueprints, noting
 * injected chunk ids, evicting expired blocks, and deciding/compacting turns.
 */
export class ContextManager {
  readonly service: ContextToolService;
  readonly scheduler: ContextScheduler;
  readonly config: ContextManagerConfig;

  private readonly anchors = new Map<string, AnchorRecord>();
  private currentTurn = 0;
  private blueprintSeq = 0;
  private querySeq = 0;

  constructor(options: ContextManagerOptions) {
    this.config = { ...DEFAULT_CONTEXT_MANAGER_CONFIG, ...(options.config ?? {}) };
    this.service = new ContextToolService({
      runDir: options.runDir,
      config: this.config,
    });
    this.scheduler = new ContextScheduler(
      {
        ...(options.schedulerConfig ?? {}),
        ...(options.cacheHitRatio !== undefined ? { cacheHitRatio: options.cacheHitRatio } : {}),
        ...(options.cacheWritePremium !== undefined
          ? { cacheWritePremium: options.cacheWritePremium }
          : {}),
      },
      options.rng,
    );
  }

  /** Insert (or replace) the blueprint block at index 1, after the first user message. */
  injectBlueprint(
    messages: ModelMessage[],
    blueprintText: string,
    turn?: number,
  ): { messages: ModelMessage[]; anchor: string } {
    const injectedTurn = typeof turn === "number" ? turn : this.currentTurn;
    let existingIndex = -1;
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i] as ModelMessage;
      if (!isBlueprintMessage(message)) continue;
      const oldAnchor = extractAnchor(message);
      const match = oldAnchor ? BLUEPRINT_ANCHOR_PATTERN.exec(oldAnchor) : null;
      if (match) this.blueprintSeq = Math.max(this.blueprintSeq, Number(match[1]));
      if (existingIndex === -1) existingIndex = i;
    }

    this.blueprintSeq += 1;
    const anchor = `[ctx-blueprint#bp-${this.blueprintSeq}]`;
    const injected: ModelMessage = {
      role: "user",
      content: `${anchor}\n${blueprintText}`,
    };

    const hadBlueprint = existingIndex >= 0;
    let insertionIndex = Math.min(1, messages.length);
    const kept: ModelMessage[] = [];
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i] as ModelMessage;
      if (isBlueprintMessage(message)) {
        if (hadBlueprint && i === existingIndex) insertionIndex = kept.length;
        const oldAnchor = extractAnchor(message);
        if (oldAnchor) this.anchors.delete(oldAnchor);
        continue;
      }
      kept.push(message);
    }
    if (!hadBlueprint) insertionIndex = Math.min(1, kept.length);

    const out = [...kept.slice(0, insertionIndex), injected, ...kept.slice(insertionIndex)];
    this.anchors.set(anchor, { injectedTurn, chunkIds: new Set() });
    return { messages: out, anchor };
  }

  /** Delete injected blocks whose TTL has expired; original messages are untouched. */
  evictExpired(
    messages: ModelMessage[],
    turn: number,
  ): { messages: ModelMessage[]; evicted: string[] } {
    this.currentTurn = turn;
    const ttl = this.config.injectTtlTurns;
    const evicted: string[] = [];
    const kept: ModelMessage[] = [];

    for (const message of messages) {
      if (!isInjectedMessage(message)) {
        kept.push(message);
        continue;
      }
      const anchor = extractAnchor(message) ?? message.content.split("\n", 1)[0]?.trim() ?? "";
      let record = this.anchors.get(anchor);
      if (!record) {
        record = { injectedTurn: turn, chunkIds: new Set() };
        this.anchors.set(anchor, record);
      }
      if (turn - record.injectedTurn > ttl) {
        this.anchors.delete(anchor);
        if (!evicted.includes(anchor)) evicted.push(anchor);
        continue;
      }
      kept.push(message);
    }

    return { messages: kept, evicted };
  }

  /** Attach chunk ids to an anchor so they are considered alive while it exists. */
  noteInjectedChunkIds(chunkIds: string[], anchor: string): void {
    let record = this.anchors.get(anchor);
    if (!record) {
      record = { injectedTurn: this.currentTurn, chunkIds: new Set() };
      this.anchors.set(anchor, record);
    }
    for (const chunkId of chunkIds) record.chunkIds.add(chunkId);
  }

  /** Chunk ids still referenced by live (non-evicted) injected anchors. */
  aliveInjectedChunkIds(): Set<string> {
    const alive = new Set<string>();
    for (const record of this.anchors.values()) {
      for (const chunkId of record.chunkIds) alive.add(chunkId);
    }
    return alive;
  }

  /** False when `chunkId` is already alive in the context window. */
  canInjectChunk(chunkId: string): boolean {
    return !this.aliveInjectedChunkIds().has(chunkId);
  }

  async compactIfNeeded(args: CompactIfNeededArgs): Promise<CompactIfNeededResult> {
    const { messages, turn, estInputTokens, contextWindow, expectedTurns, u } = args;
    this.currentTurn = turn;

    const original = messages.filter((message) => !isInjectedMessage(message));

    // Option B: sessions with no real `user` message have no valid turn-group
    // boundaries to compact safely, so we never compact them and record an
    // explicit reason instead ("no-user-turn-groups").
    if (!original.some((message) => message.role === "user")) {
      const ratio = contextWindow > 0 ? estInputTokens / contextWindow : 0;
      const { messages: evictedMessages, evicted } = this.evictExpired(messages, turn);
      const events: ContextManagerEvents = {
        context_checked: {
          ratio,
          probability: 0,
          rolled: false,
          paybackOk: false,
          groupCompressible: 0,
          cacheHitRatio: this.scheduler.config.cacheHitRatio,
          cacheWritePremium: this.scheduler.config.cacheWritePremium,
          reason: "no-user-turn-groups",
        },
      };
      if (evicted.length > 0) events.context_evicted = { anchors: evicted, reason: "ttl" };
      return { messages: evictedMessages, action: "none", reason: "no-user-turn-groups", events };
    }

    const groups = buildTurnGroups(original);
    const decision = this.scheduler.decide({
      turn,
      estInputTokens,
      contextWindow,
      expectedTurns,
      groups,
      u,
    });

    const events: ContextManagerEvents = {
      context_checked: {
        ratio: decision.ratio,
        probability: decision.probability,
        rolled: decision.rolled,
        paybackOk: decision.paybackOk,
        threshold: decision.threshold,
        groupCompressible: decision.groupCompressible,
        cacheHitRatio: decision.cacheHitRatio,
        cacheWritePremium: decision.cacheWritePremium,
        reason: decision.reason === "payback" ? "payback" : undefined,
      },
    };

    if (decision.action === "none") {
      const { messages: evictedMessages, evicted } = this.evictExpired(messages, turn);
      if (evicted.length > 0) events.context_evicted = { anchors: evicted, reason: "ttl" };
      return { messages: evictedMessages, action: "none", reason: decision.reason, events };
    }

    const groupsToCompact = decision.groupsToCompact ?? [];
    if (groupsToCompact.length === 0) {
      const { messages: evictedMessages, evicted } = this.evictExpired(messages, turn);
      if (evicted.length > 0) events.context_evicted = { anchors: evicted, reason: "ttl" };
      return { messages: evictedMessages, action: "none", reason: decision.reason, events };
    }

    const saveResult = await this.service.save({ groups: groupsToCompact, messages: original });

    const removedIndices = new Set<number>();
    for (const group of groupsToCompact) {
      for (let i = group.startSeq; i <= group.endSeq; i++) removedIndices.add(i);
    }

    const kept: ModelMessage[] = [];
    let originalIndex = 0;
    for (const message of messages) {
      if (isInjectedMessage(message)) {
        kept.push(message);
        continue;
      }
      if (!removedIndices.has(originalIndex)) kept.push(message);
      originalIndex += 1;
    }

    const injected = this.injectBlueprint(kept, saveResult.blueprint.text);
    const anchor = injected.anchor;
    this.noteInjectedChunkIds(saveResult.savedChunkIds, anchor);

    const { messages: finalMessages, evicted } = this.evictExpired(injected.messages, turn);

    events.context_compacted = {
      groups: groupsToCompact.length,
      groupIds: groupsToCompact.map((group) => group.turnGroupId),
      chunks: saveResult.savedChunkIds.length,
      contextTokens: saveResult.contextTokens,
      blueprintTokens: saveResult.blueprint.tokens,
      ratio: decision.ratio,
      reason: decision.reason,
    };
    events.context_injected = {
      anchor,
      kind: "blueprint",
      tokens: saveResult.blueprint.tokens,
      chunkIds: saveResult.savedChunkIds,
    };
    if (evicted.length > 0) events.context_evicted = { anchors: evicted, reason: "ttl" };

    return { messages: finalMessages, action: "compact", reason: decision.reason, events };
  }

  async queryForTool(args: QueryForToolArgs): Promise<QueryForToolResult> {
    const result = await this.service.query(args.question, { budget: args.budget });
    const resultJson = JSON.stringify(result);
    this.querySeq += 1;
    const anchor = `[ctx-query#q-${this.querySeq}]`;
    const messagesPatch: ModelMessage = {
      role: "tool",
      name: CONTEXT_QUERY_TOOL_NAME,
      content: `${anchor}\n${resultJson}`,
    };
    this.noteInjectedChunkIds(
      result.results.map((item) => item.source.chunkId),
      anchor,
    );
    return { resultJson, anchor, messagesPatch };
  }
}
