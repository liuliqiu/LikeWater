import { messageText, type TurnGroupMessage } from "./turn.js";
import type { Chunk, TurnGroup } from "./types.js";

const DEFAULT_MAX_CHARS = 1200;

let chunkCounter = 0;
const usedChunkIds = new Set<string>();

function createChunkId(): string {
  let id = "";
  do {
    const randomPart = Math.floor(Math.random() * 36 ** 9)
      .toString(36)
      .padStart(9, "0");
    const counterPart = (chunkCounter++ % 36 ** 3).toString(36).padStart(3, "0");
    id = `chk-${randomPart}${counterPart}`;
  } while (usedChunkIds.has(id));
  usedChunkIds.add(id);
  return id;
}

interface Atom {
  text: string;
  fenced: boolean;
}

export const DEFAULT_ENTITY_PATTERNS: string[] = [
  "[A-Za-z_][A-Za-z0-9_]{2,}",
  "[\\w.]+\\.(?:ts|js|yaml|json)",
];

export function extractEntities(
  text: string,
  patterns: readonly string[] = DEFAULT_ENTITY_PATTERNS,
): string[] {
  const matches: string[] = [];
  for (const pattern of patterns) {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, "g");
    } catch {
      continue;
    }
    for (const match of text.matchAll(regex)) matches.push(match[0]);
  }
  return Array.from(new Set(matches)).slice(0, 20);
}

/**
 * Split text into atoms where fenced code blocks (``` ... ```) are indivisible.
 * Non-fenced stretches are split on blank lines into paragraphs.
 */
function parseAtoms(text: string): Atom[] {
  const lines = text.split("\n");
  const atoms: Atom[] = [];
  let buffer: string[] = [];

  const flushBuffer = () => {
    if (buffer.length === 0) return;
    const block = buffer.join("\n");
    buffer = [];
    for (const paragraph of block.split(/\n{2,}/)) {
      const trimmed = paragraph.trim();
      if (trimmed) atoms.push({ text: trimmed, fenced: false });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trimStart().startsWith("```")) {
      flushBuffer();
      const fenceLines: string[] = [line];
      i++;
      while (i < lines.length) {
        const next = lines[i] ?? "";
        fenceLines.push(next);
        i++;
        if (next.trimStart().startsWith("```")) break;
      }
      atoms.push({ text: fenceLines.join("\n"), fenced: true });
    } else {
      buffer.push(line);
      i++;
    }
  }
  flushBuffer();
  return atoms;
}

/**
 * Expand long non-fenced atoms into pieces no longer than maxChars.
 * Fenced atoms are never split, even when larger than maxChars.
 */
function expandAtoms(atoms: Atom[], maxChars: number): Atom[] {
  const expanded: Atom[] = [];
  for (const atom of atoms) {
    if (atom.fenced || atom.text.length <= maxChars) {
      expanded.push(atom);
      continue;
    }

    let current = "";
    const flush = () => {
      const trimmed = current.trim();
      if (trimmed) expanded.push({ text: trimmed, fenced: false });
      current = "";
    };

    for (const line of atom.text.split("\n")) {
      if (line.length > maxChars) {
        flush();
        for (let pos = 0; pos < line.length; pos += maxChars) {
          expanded.push({ text: line.slice(pos, pos + maxChars), fenced: false });
        }
      } else if (current.length > 0 && current.length + line.length + 1 > maxChars) {
        flush();
        current = line;
      } else {
        current = current.length > 0 ? `${current}\n${line}` : line;
      }
    }
    flush();
  }
  return expanded;
}

function packAtoms(atoms: Atom[], maxChars: number): string[] {
  const parts: string[] = [];
  let current = "";

  for (const atom of atoms) {
    if (current.length === 0) {
      current = atom.text;
    } else if (current.length + 1 + atom.text.length <= maxChars) {
      current = `${current}\n${atom.text}`;
    } else {
      parts.push(current);
      current = atom.text;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function splitMessageText(text: string, maxChars: number): string[] {
  if (!text.trim()) return [];
  const atoms = expandAtoms(parseAtoms(text), maxChars);
  return packAtoms(atoms, maxChars);
}

export interface ChunkTurnGroupOptions {
  startSeq?: number;
  maxChars?: number;
  entityRegex?: readonly string[];
}

export function chunkTurnGroup(
  group: TurnGroup,
  messages: readonly TurnGroupMessage[],
  startSeqOrOptions: number | ChunkTurnGroupOptions = 0,
): Chunk[] {
  const options: ChunkTurnGroupOptions =
    typeof startSeqOrOptions === "number" ? { startSeq: startSeqOrOptions } : startSeqOrOptions;
  const startSeq = options.startSeq ?? 0;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const entityPatterns = options.entityRegex ?? DEFAULT_ENTITY_PATTERNS;
  const createdAt = new Date().toISOString();
  const chunks: Chunk[] = [];

  const from = Math.max(0, group.startSeq);
  const to = Math.min(messages.length - 1, group.endSeq);

  for (let index = from; index <= to; index++) {
    const message = messages[index];
    if (!message) continue;
    const text = messageText(message.content);
    const parts = splitMessageText(text, maxChars);
    for (const part of parts) {
      const seq = startSeq + chunks.length;
      chunks.push({
        chunkId: createChunkId(),
        seq,
        turnGroupId: group.turnGroupId,
        text: part,
        tokens: Math.max(1, Math.round(part.length / 4)),
        createdAt,
        turnRange: { from: index, to: index },
        summary: part.slice(0, 80),
        clusterId: null,
        entities: extractEntities(part, entityPatterns),
        source: "conversation",
      });
    }
  }

  return chunks;
}
