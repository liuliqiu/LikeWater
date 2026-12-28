import type { IndexedDocRow, SessionIndexDatabase } from "./index-db.js";
import { buildSnippet, codePointLength, type SnippetResult } from "./text.js";
import { SESSION_FIELD_WEIGHTS, type SessionSearchField } from "./types.js";

/** True when a normalized term can be looked up with FTS5 trigram (>= 3 code points). */
export function canUseTrigramTerm(term: string): boolean {
  return codePointLength(term) >= 3;
}

/** Field weight lookup. */
export function fieldWeight(field: SessionSearchField): number {
  return SESSION_FIELD_WEIGHTS[field] ?? 1;
}

/** Score a set of matched docs for one session: weight * occurrences. */
export function scoreSessionDocs(
  matches: Array<{ field: SessionSearchField; count: number }>,
): number {
  let score = 0;
  for (const match of matches) {
    score += fieldWeight(match.field) * Math.max(1, match.count);
  }
  return score;
}

/** Build a bounded snippet with highlight intervals for a field text. */
export function buildSnippetResult(
  text: string,
  terms: string[],
  snippetChars: number,
): SnippetResult {
  return buildSnippet(text, terms, snippetChars);
}

/**
 * Scan-based fallback used for short terms (1-2 chars / CJK bigrams), queries
 * mixing FTS-ineligible terms, or when FTS5 trigram is unavailable.
 */
export function resolveAuthorizedSessions(
  db: SessionIndexDatabase,
  authorizedSessionIds: string[],
  terms: string[],
  allowedFields: Set<string>,
): Set<string> {
  const out = new Set<string>();
  if (terms.length === 0 || authorizedSessionIds.length === 0) return out;
  const docsBySession = db.loadDocs(authorizedSessionIds);
  for (const sessionId of authorizedSessionIds) {
    const docs = docsBySession.get(sessionId);
    if (!docs) continue;
    const relevant = docs.filter((doc) => allowedFields.has(doc.field));
    if (relevant.length === 0) continue;
    const allMatch = terms.every((term) => relevant.some((doc) => doc.norm.includes(term)));
    if (allMatch) out.add(sessionId);
  }
  return out;
}

/** Count non-overlapping occurrences of each term across a list of docs. */
export function countTermOccurrences(norm: string, terms: string[]): number {
  let count = 0;
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    while (true) {
      const idx = norm.indexOf(term, from);
      if (idx === -1) break;
      count += 1;
      from = idx + Math.max(1, term.length);
    }
  }
  return count;
}

export type { IndexedDocRow };
