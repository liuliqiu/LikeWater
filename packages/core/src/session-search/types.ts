/** Fields extracted from a persisted session and indexed for full-text search. */
export type SessionSearchField =
  "title" | "prompt" | "response" | "tool-call" | "tool-result" | "summary";

export const SESSION_SEARCH_FIELDS: readonly SessionSearchField[] = [
  "title",
  "prompt",
  "response",
  "summary",
  "tool-call",
  "tool-result",
];

/** Field weights: title 4 > prompt 3 > response/summary 2 > tool-call 1.5 > tool-result 0.5. */
export const SESSION_FIELD_WEIGHTS: Record<SessionSearchField, number> = {
  title: 4,
  prompt: 3,
  response: 2,
  summary: 2,
  "tool-call": 1.5,
  "tool-result": 0.5,
};

export type SessionSearchScopeMode = "workspace" | "all";

/** Effective authorization scope derived from the caller context (never from model args). */
export interface SessionQueryScope {
  mode: SessionSearchScopeMode;
  /** Normalized absolute workspace paths authorized for this query. */
  workspacePaths: string[];
  /** Project key derived from explicit project / git root / main workspace path. */
  projectKey?: string;
  /** Explicit project label (task.project / CLI --project / metadata.project). */
  project?: string;
}

export interface SessionSearchConfig {
  enabled: boolean;
  scope: SessionSearchScopeMode;
  indexToolResults: boolean;
  maxResults: number;
  maxLimit: number;
  snippetChars: number;
  queryWaitMs: number;
  maxMessageBytes: number;
  maxToolResultBytes: number;
}

export const DEFAULT_SESSION_SEARCH_CONFIG: SessionSearchConfig = {
  enabled: true,
  scope: "workspace",
  indexToolResults: false,
  maxResults: 10,
  maxLimit: 20,
  snippetChars: 240,
  queryWaitMs: 250,
  maxMessageBytes: 1024 * 1024,
  maxToolResultBytes: 4096,
};

export const SESSION_SEARCH_SCHEMA_VERSION = 1;
export const SESSION_SEARCH_EXTRACT_VERSION = 1;

export interface SessionSearchHighlight {
  start: number;
  end: number;
}

export interface SessionSearchFieldMatch {
  field: SessionSearchField;
  count: number;
  snippet: string;
  /** Highlight intervals relative to `snippet` (UTF-16 offsets). */
  highlights: SessionSearchHighlight[];
  /** Snippet with `[[` / `]]` markers around matched terms. */
  marked: string;
}

export interface SessionSearchHit {
  sessionId: string;
  traceId?: string;
  taskId?: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  status?: string;
  outcome?: string;
  modelId?: string;
  harnessId?: string;
  score: number;
  fields: SessionSearchField[];
  snippet: string;
  highlights: SessionSearchHighlight[];
  marked: string;
  matches: SessionSearchFieldMatch[];
}

export interface SessionSearchProgress {
  indexed: number;
  total: number;
  done: boolean;
}

export interface SessionSearchResponse {
  query: string;
  results: SessionSearchHit[];
  totalMatches: number;
  hasMore: boolean;
  complete: boolean;
  progress: SessionSearchProgress;
  scope: SessionSearchScopeMode;
  note?: string;
}

export interface SessionIndexStats {
  enabled: boolean;
  totalSessions: number;
  indexed: number;
  skipped: number;
  removed: number;
  errors: number;
  docs: number;
  dbBytes: number;
  complete: boolean;
  elapsedMs: number;
  rebuilt: boolean;
  errorDetails?: Array<{ sessionId?: string; reason: string }>;
}

export type SessionReadInclude = "metadata" | "summary" | "messages" | "trace";
export const SESSION_READ_INCLUDES: readonly SessionReadInclude[] = [
  "metadata",
  "summary",
  "messages",
  "trace",
];

export class SessionSearchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionSearchError";
  }
}
