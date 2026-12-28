import {
  SESSION_SEARCH_FIELDS,
  SessionSearchError,
  type SessionSearchField,
  type SessionSearchHighlight,
} from "./types.js";

/** NFKC + case folding used for both indexed doc text and query terms. */
export function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

export interface NormalizedText {
  norm: string;
  /** Maps normalized char index -> original UTF-16 offset. Null means identity. */
  map: number[] | null;
}

/**
 * Normalize text for matching and optionally keep an offset map back into the
 * original text (only needed when normalization changes the length).
 */
export function normalizeTextWithMap(text: string): NormalizedText {
  const norm = text.normalize("NFKC").toLowerCase();
  if (norm.length === text.length) return { norm, map: null };
  const map: number[] = [];
  let out = "";
  let offset = 0;
  for (const ch of text) {
    const piece = ch.normalize("NFKC").toLowerCase();
    out += piece;
    for (let i = 0; i < piece.length; i += 1) map.push(offset);
    offset += ch.length;
  }
  map.push(text.length);
  return { norm: out, map };
}

/** Number of Unicode code points (used for FTS5 trigram eligibility). */
export function codePointLength(text: string): number {
  return [...text].length;
}

export interface QueryTerm {
  raw: string;
  norm: string;
  phrase: boolean;
}

/**
 * Parse a query string into AND terms. Whitespace separates terms; double
 * quotes group a phrase (spaces preserved). Unclosed quotes are treated as a
 * plain term.
 */
export function parseQueryTerms(query: string): QueryTerm[] {
  const terms: QueryTerm[] = [];
  let current = "";
  let inQuote = false;
  let phrase = false;
  const push = (): void => {
    const raw = current.trim();
    current = "";
    if (!raw) {
      phrase = false;
      return;
    }
    const norm = normalizeText(raw).trim();
    if (norm.length > 0) terms.push({ raw, norm, phrase });
    phrase = false;
  };
  for (const ch of query) {
    if (ch === '"') {
      if (inQuote) {
        inQuote = false;
        push();
      } else {
        if (current.trim().length > 0) push();
        inQuote = true;
        phrase = true;
      }
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      push();
      continue;
    }
    current += ch;
  }
  push();
  return terms;
}

/** Parse/normalize a field name (accepts underscore/camelCase aliases). */
export function normalizeSearchField(raw: string): SessionSearchField | undefined {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/^toolcall$/, "tool-call")
    .replace(/^toolresult$/, "tool-result");
  if ((SESSION_SEARCH_FIELDS as readonly string[]).includes(normalized)) {
    return normalized as SessionSearchField;
  }
  return undefined;
}

/** Parse a `fields` argument from tool/CLI input (array or comma/space string). */
export function parseSearchFields(value: unknown): SessionSearchField[] | undefined {
  if (value === undefined || value === null) return undefined;
  let raw: string[];
  if (typeof value === "string") {
    raw = value
      .split(/[,\s]+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  } else if (Array.isArray(value)) {
    raw = value.map((item) => String(item));
  } else {
    throw new SessionSearchError("fields must be an array or comma-separated string");
  }
  const fields: SessionSearchField[] = [];
  for (const item of raw) {
    const field = normalizeSearchField(item);
    if (!field) {
      throw new SessionSearchError(
        `invalid field "${item}" (expected one of: ${SESSION_SEARCH_FIELDS.join(", ")})`,
      );
    }
    if (!fields.includes(field)) fields.push(field);
  }
  return fields.length > 0 ? fields : undefined;
}

/** Parse `include` argument for session_read. */
export function parseIncludeList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  let raw: string[];
  if (typeof value === "string") {
    raw = value
      .split(/[,\s]+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  } else if (Array.isArray(value)) {
    raw = value.map((item) => String(item));
  } else {
    throw new SessionSearchError("include must be an array or comma-separated string");
  }
  if (raw.length === 0) return undefined;
  return [...new Set(raw.map((item) => item.trim().toLowerCase()))];
}

/**
 * Parse a since/until boundary into an ISO timestamp string comparable to
 * `updatedAt`. Dates (YYYY-MM-DD) cover the whole UTC day.
 */
export function parseDateBoundary(value: string, kind: "since" | "until"): string {
  const trimmed = value.trim();
  if (!trimmed) throw new SessionSearchError(`empty ${kind} date`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ts = Date.parse(`${trimmed}T00:00:00.000Z`);
    if (Number.isNaN(ts) || new Date(ts).toISOString().slice(0, 10) !== trimmed) {
      throw new SessionSearchError(`invalid ${kind} date: ${value}`);
    }
    return kind === "since" ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
  }
  const ts = Date.parse(trimmed);
  if (Number.isNaN(ts)) throw new SessionSearchError(`invalid ${kind} date: ${value}`);
  return new Date(ts).toISOString();
}

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting code points. */
export function truncateToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = text.slice(0, mid);
    if (Buffer.byteLength(slice, "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  // Avoid leaving a dangling high surrogate.
  const code = text.charCodeAt(lo - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? lo - 1 : lo;
  return text.slice(0, Math.max(0, end));
}

export interface SnippetResult {
  snippet: string;
  highlights: SessionSearchHighlight[];
  marked: string;
}

function mergeHighlights(highlights: SessionSearchHighlight[]): SessionSearchHighlight[] {
  const sorted = [...highlights].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SessionSearchHighlight[] = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && item.start <= last.end) {
      last.end = Math.max(last.end, item.end);
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

export function applyMarkers(snippet: string, highlights: SessionSearchHighlight[]): string {
  let out = "";
  let cursor = 0;
  for (const h of highlights) {
    if (h.start < cursor || h.start >= snippet.length) continue;
    const end = Math.min(snippet.length, Math.max(h.start, h.end));
    out += snippet.slice(cursor, h.start);
    out += `[[${snippet.slice(h.start, end)}]]`;
    cursor = end;
  }
  out += snippet.slice(cursor);
  return out;
}

function findHighlightsInSnippet(
  snippet: string,
  terms: string[],
  maxOccurrencesPerTerm = 20,
): SessionSearchHighlight[] {
  const { norm, map } = normalizeTextWithMap(snippet);
  const highlights: SessionSearchHighlight[] = [];
  const origStart = (index: number): number => {
    if (index >= norm.length) return snippet.length;
    return map ? (map[index] ?? snippet.length) : index;
  };
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    let found = 0;
    while (found < maxOccurrencesPerTerm) {
      const idx = norm.indexOf(term, from);
      if (idx === -1) break;
      const start = origStart(idx);
      const end = Math.max(start, origStart(idx + term.length));
      if (end > start) {
        highlights.push({ start, end });
        found += 1;
      }
      from = idx + Math.max(1, term.length);
    }
  }
  return mergeHighlights(highlights);
}

/** Build a bounded snippet around the first matched term, with highlight offsets. */
export function buildSnippet(text: string, terms: string[], snippetChars: number): SnippetResult {
  const limit = Math.max(40, Math.floor(snippetChars));
  const cleanTerms = terms.map((t) => t.trim()).filter((t) => t.length > 0);
  const { norm, map } = normalizeTextWithMap(text);
  let firstIndex = -1;
  let firstLength = 0;
  for (const term of cleanTerms) {
    const idx = norm.indexOf(term);
    if (idx === -1) continue;
    if (firstIndex === -1 || idx < firstIndex) {
      firstIndex = idx;
      firstLength = term.length;
    }
  }
  const origOffset = (normIndex: number): number => {
    if (normIndex >= norm.length) return text.length;
    return map ? (map[normIndex] ?? text.length) : normIndex;
  };
  if (text.length <= limit) {
    const highlights = findHighlightsInSnippet(text, cleanTerms);
    return {
      snippet: text,
      highlights,
      marked: applyMarkers(text, highlights),
    };
  }
  let windowStart = 0;
  if (firstIndex >= 0) {
    const matchStart = origOffset(firstIndex);
    const matchEnd = Math.max(matchStart, origOffset(firstIndex + firstLength));
    const matchLen = matchEnd - matchStart;
    const context = Math.max(0, Math.floor((limit - matchLen) / 2));
    windowStart = Math.max(0, matchStart - context);
  }
  const windowEnd = Math.min(text.length, windowStart + limit);
  if (windowEnd - windowStart < limit) {
    windowStart = Math.max(0, windowEnd - limit);
  }
  const prefix = windowStart > 0 ? "…" : "";
  const suffix = windowEnd < text.length ? "…" : "";
  const core = text.slice(windowStart, windowEnd);
  const snippet = `${prefix}${core}${suffix}`;
  const highlights = findHighlightsInSnippet(snippet, cleanTerms);
  return { snippet, highlights, marked: applyMarkers(snippet, highlights) };
}
