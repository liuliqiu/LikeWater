import type { TurnGroup } from "./types.js";

/**
 * Loose message shape accepted by grouping/chunking helpers.
 * Compatible with core `ModelMessage` plus optional id and non-string content.
 */
export interface TurnGroupMessage {
  id?: string;
  role: string;
  content?: unknown;
  toolCalls?: unknown;
  toolCallId?: string;
  name?: string;
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  try {
    return JSON.stringify(content) ?? String(content);
  } catch {
    return String(content);
  }
}

function approximateTokens(texts: string[]): number {
  const totalChars = texts.reduce((sum, text) => sum + text.length, 0);
  return Math.max(1, Math.floor(totalChars / 4));
}

interface GroupRange {
  start: number;
  end: number;
  userIndex: number | null;
}

export function buildTurnGroups(messages: readonly TurnGroupMessage[]): TurnGroup[] {
  if (messages.length === 0) return [];

  const ranges: GroupRange[] = [];
  let currentStart: number | null = null;
  let currentUserIndex: number | null = null;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "user") {
      if (currentStart !== null) {
        ranges.push({ start: currentStart, end: i - 1, userIndex: currentUserIndex });
      }
      currentStart = i;
      currentUserIndex = i;
    } else if (currentStart === null) {
      currentStart = i;
      currentUserIndex = null;
    }
  }
  if (currentStart !== null) {
    ranges.push({ start: currentStart, end: messages.length - 1, userIndex: currentUserIndex });
  }

  return ranges.map((range, index) => {
    const anchorIndex = range.userIndex ?? range.start;
    const anchor = messages[anchorIndex];
    const slice = messages.slice(range.start, range.end + 1).filter(Boolean) as TurnGroupMessage[];
    const texts = slice.map((message) => messageText(message.content));
    const turnCount = slice.filter((message) => message.role === "assistant").length;
    const userMessageId = anchor?.id ?? `msg-${anchorIndex}`;

    return {
      turnGroupId: `tg-${index + 1}`,
      userMessageId,
      userText: messageText(anchor?.content),
      startSeq: range.start,
      endSeq: range.end,
      tokenCount: approximateTokens(texts),
      turnCount,
      archived: false,
    };
  });
}
