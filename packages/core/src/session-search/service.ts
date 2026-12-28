import fs from "node:fs";
import path from "node:path";
import { resolveHomeDir, sessionsDir } from "../sessions.js";
import { resolveSessionSearchConfig } from "./config.js";
import {
  extractSessionDocuments,
  type IndexedDocRow,
  type IndexedSessionMeta,
  MAX_SESSION_FILE_BYTES,
} from "./extract.js";
import {
  finalizeSync,
  type IndexSyncResult,
  isSessionPathSafe,
  processSyncSlice,
  readSessionFileSafe,
  SessionIndexDatabase,
  SessionSyncState,
  syncSessionIndex,
} from "./index-db.js";
import {
  buildSnippetResult,
  canUseTrigramTerm,
  countTermOccurrences,
  resolveAuthorizedSessions,
  scoreSessionDocs,
} from "./query.js";
import { buildSessionQueryScope, isSessionAuthorized } from "./scope.js";
import { parseQueryTerms, truncateToBytes } from "./text.js";
import {
  SESSION_FIELD_WEIGHTS,
  SESSION_SEARCH_EXTRACT_VERSION,
  SESSION_SEARCH_FIELDS,
  type SessionIndexStats,
  type SessionQueryScope,
  type SessionReadInclude,
  type SessionSearchConfig,
  SessionSearchError,
  type SessionSearchField,
  type SessionSearchFieldMatch,
  type SessionSearchHit,
  type SessionSearchProgress,
  type SessionSearchResponse,
} from "./types.js";

export interface SessionSearchServiceOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Explicit LW_HOME override (tests). */
  homeDir?: string;
  /** Explicit sessions directory override (tests). */
  sessionsRoot?: string;
  config?: Partial<SessionSearchConfig>;
  /** Slice sizes for the background indexer. */
  backgroundBatchSize?: number;
  backgroundTimeBudgetMs?: number;
}

export interface SessionSearchRequest {
  query: string;
  limit?: number;
  defaultLimit?: number;
  fields?: SessionSearchField[];
  since?: string;
  until?: string;
  outcome?: string;
  status?: string;
  model?: string;
  harness?: string;
  /** Caller-derived authorization scope (never model-controlled). */
  scope: SessionQueryScope;
  /** Current session id excluded from cross-session search. */
  excludeSessionId?: string;
  /** Skip waiting for background indexing (CLI index tests). */
  waitForIndex?: boolean;
}

export interface SessionReadRequest {
  sessionId: string;
  scope: SessionQueryScope;
  include?: SessionReadInclude[];
  turnFrom?: number;
  turnTo?: number;
  seqFrom?: number;
  seqTo?: number;
  includeToolOutputs?: boolean;
  currentSessionId?: string;
}

export interface SessionReadResult {
  sessionId: string;
  text: string;
  meta: Record<string, unknown>;
}

export class SessionSearchService {
  readonly rootDir?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly sessionsRoot: string;
  readonly config: SessionSearchConfig;
  private database: SessionIndexDatabase | null = null;
  private backgroundState: "idle" | "running" | "done" | "failed" = "idle";
  private backgroundError: string | undefined;
  private syncState: SessionSyncState | null = null;
  private syncDone = false;
  private timer: NodeJS.Timeout | null = null;
  private waiters: Array<() => void> = [];
  private lastProgress: SessionSearchProgress = { indexed: 0, total: 0, done: false };
  private closed = false;
  private readonly backgroundBatchSize: number;
  private readonly backgroundTimeBudgetMs: number;

  constructor(options: SessionSearchServiceOptions = {}) {
    this.rootDir = options.rootDir;
    this.env = options.env ?? process.env;
    this.homeDir = path.resolve(options.homeDir ?? resolveHomeDir(this.env));
    this.sessionsRoot = path.resolve(
      options.sessionsRoot ??
        (options.homeDir ? path.join(this.homeDir, "sessions") : sessionsDir(this.env)),
    );
    this.config = resolveSessionSearchConfig(options.rootDir, this.env, options.config);
    this.backgroundBatchSize = options.backgroundBatchSize ?? 50;
    this.backgroundTimeBudgetMs = options.backgroundTimeBudgetMs ?? 25;
  }

  get enabled(): boolean {
    return this.config.enabled && !this.closed;
  }

  get backgroundStatus(): "idle" | "running" | "done" | "failed" {
    return this.backgroundState;
  }

  get indexComplete(): boolean {
    if (this.backgroundState === "done" || this.syncDone) return true;
    if (this.backgroundState === "failed") return false;
    try {
      return this.database?.readIndexMeta().complete === true;
    } catch {
      return false;
    }
  }

  get progress(): SessionSearchProgress {
    return { ...this.lastProgress };
  }

  /** Open (or create) the SQLite index database. */
  private ensureDatabase(): SessionIndexDatabase {
    if (this.closed) throw new SessionSearchError("session search service is closed");
    if (!this.database) {
      try {
        this.database = new SessionIndexDatabase(this.homeDir);
      } catch (error) {
        this.backgroundState = "failed";
        this.backgroundError = (error as Error).message;
        throw new SessionSearchError(
          `session search index unavailable: ${(error as Error).message}`,
        );
      }
    }
    return this.database;
  }

  /** True when the index can be opened/used. */
  isAvailable(): boolean {
    if (!this.enabled) return false;
    try {
      this.ensureDatabase();
      return true;
    } catch {
      return false;
    }
  }

  get unavailableReason(): string | undefined {
    if (!this.config.enabled) return "session search is disabled";
    if (this.closed) return "session search service is closed";
    if (this.backgroundState === "failed" && this.backgroundError) {
      return this.backgroundError;
    }
    return undefined;
  }

  /**
   * Start (or continue) background chunked indexing. Returns immediately;
   * queries wait at most `config.queryWaitMs` for completion.
   */
  startBackgroundIndex(): void {
    if (!this.enabled || this.backgroundState === "running" || this.backgroundState === "done") {
      return;
    }
    let db: SessionIndexDatabase;
    try {
      db = this.ensureDatabase();
    } catch {
      return;
    }
    if (!this.syncState) {
      try {
        this.syncState = new SessionSyncState(db, {
          sessionsRoot: this.sessionsRoot,
          config: this.config,
          excludeSessionIds: this.excludedIds,
        });
        this.lastProgress = this.syncState.progress;
      } catch (error) {
        this.backgroundState = "failed";
        this.backgroundError = (error as Error).message;
        return;
      }
    }
    this.backgroundState = "running";
    this.scheduleNextSlice();
  }

  private excludedIds: string[] = [];

  setExcludedSessionIds(ids: string[]): void {
    this.excludedIds = [...ids];
  }

  private scheduleNextSlice(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runBackgroundSlice();
    }, 0);
    this.timer.unref?.();
  }

  private runBackgroundSlice(): void {
    if (!this.enabled || !this.syncState || !this.database) return;
    try {
      const finished = processSyncSlice(this.database, this.syncState, {
        maxSessions: this.backgroundBatchSize,
        timeBudgetMs: this.backgroundTimeBudgetMs,
      });
      this.lastProgress = this.syncState.progress;
      if (finished) {
        finalizeSync(this.database, this.syncState);
        this.syncState = null;
        this.syncDone = true;
        this.backgroundState = "done";
        this.lastProgress = {
          indexed: this.lastProgress.indexed,
          total: this.lastProgress.total,
          done: true,
        };
        this.notifyWaiters();
        return;
      }
      this.scheduleNextSlice();
    } catch (error) {
      this.backgroundState = "failed";
      this.backgroundError = (error as Error).message;
      this.notifyWaiters();
    }
  }

  private notifyWaiters(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  /** Wait until background indexing completes (or timeout). Returns true if complete. */
  async waitForIndex(timeoutMs: number): Promise<boolean> {
    if (!this.enabled) return false;
    if (this.backgroundState === "idle") this.startBackgroundIndex();
    if (this.backgroundState === "done" || this.syncDone) return true;
    if (this.backgroundState === "failed") return false;
    if (timeoutMs <= 0) return this.syncDone;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(
        () => done(this.syncDone || this.backgroundState === "done"),
        timeoutMs,
      );
      timer.unref?.();
      this.waiters.push(() => done(true));
    });
  }

  /** Run a full synchronous incremental sync (CLI `sessions index`). */
  runSync(options: { rebuild?: boolean; project?: string } = {}): SessionIndexStats {
    if (!this.config.enabled) {
      throw new SessionSearchError("session search is disabled");
    }
    const db = this.ensureDatabase();
    const result = syncSessionIndex(db, {
      sessionsRoot: this.sessionsRoot,
      config: this.config,
      ...(options.rebuild ? { rebuild: true } : {}),
      ...(options.project ? { project: options.project } : {}),
    });
    this.syncDone = true;
    this.backgroundState = "done";
    this.lastProgress = { indexed: result.total, total: result.total, done: true };
    return this.statsFromResult(result, db);
  }

  private statsFromResult(result: IndexSyncResult, db: SessionIndexDatabase): SessionIndexStats {
    let dbBytes = 0;
    try {
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = `${db.dbPath}${suffix}`;
        if (fs.existsSync(file)) dbBytes += fs.statSync(file).size;
      }
    } catch {
      dbBytes = 0;
    }
    return {
      enabled: true,
      totalSessions: result.total,
      indexed: result.indexed,
      skipped: result.skipped,
      removed: result.removed,
      errors: result.errors,
      docs: db.countDocs(),
      dbBytes,
      complete: result.errorDetails.every((e) => !e.reason.startsWith("cannot read")),
      elapsedMs: result.elapsedMs,
      rebuilt: result.rebuilt,
      ...(result.errorDetails.length > 0 ? { errorDetails: result.errorDetails.slice(0, 50) } : {}),
    };
  }

  /** Read current index stats without syncing (optionally sync first). */
  getStats(
    options: { sync?: boolean; rebuild?: boolean; project?: string } = {},
  ): SessionIndexStats {
    if (!this.config.enabled) {
      return {
        enabled: false,
        totalSessions: 0,
        indexed: 0,
        skipped: 0,
        removed: 0,
        errors: 0,
        docs: 0,
        dbBytes: 0,
        complete: false,
        elapsedMs: 0,
        rebuilt: false,
      };
    }
    const db = this.ensureDatabase();
    if (options.sync !== false) {
      return this.runSync({
        ...(options.rebuild ? { rebuild: true } : {}),
        ...(options.project ? { project: options.project } : {}),
      });
    }
    let dbBytes = 0;
    try {
      if (fs.existsSync(db.dbPath)) dbBytes = fs.statSync(db.dbPath).size;
    } catch {
      dbBytes = 0;
    }
    const meta = db.readIndexMeta();
    return {
      enabled: true,
      totalSessions: db.countSessions(),
      indexed: db.countSessions(),
      skipped: 0,
      removed: 0,
      errors: 0,
      docs: db.countDocs(),
      dbBytes,
      complete: meta.complete,
      elapsedMs: 0,
      rebuilt: false,
    };
  }

  /** Execute a cross-session search for an authorized scope. */
  async search(request: SessionSearchRequest): Promise<SessionSearchResponse> {
    if (!this.config.enabled) {
      throw new SessionSearchError("session search is disabled");
    }
    const query = request.query.trim();
    if (!query) throw new SessionSearchError("query must not be empty");
    const terms = parseQueryTerms(query);
    if (terms.length === 0) throw new SessionSearchError("query has no searchable terms");

    const scope = this.effectiveScope(request.scope);
    const db = this.ensureDatabase();

    const waitMs = request.waitForIndex === false ? 0 : this.config.queryWaitMs;
    const completeIndex = await this.waitForIndex(waitMs);
    const progress = this.effectiveProgress(completeIndex);

    const fields = request.fields && request.fields.length > 0 ? request.fields : undefined;
    const limit = this.resolveLimit(request.limit, request.defaultLimit ?? this.config.maxResults);
    const since = request.since ? parseBoundary(request.since, "since") : undefined;
    const until = request.until ? parseBoundary(request.until, "until") : undefined;

    const stored = db.loadStoredSessions();
    const authorized: StoredMeta[] = [];
    for (const row of stored.values()) {
      if (
        request.excludeSessionId &&
        (row.sessionId === request.excludeSessionId || row.traceId === request.excludeSessionId)
      ) {
        continue;
      }
      if (!isSessionAuthorized(row, scope)) continue;
      if (since && (!row.updatedAt || row.updatedAt < since)) continue;
      if (until && (!row.updatedAt || row.updatedAt > until)) continue;
      if (request.outcome && row.outcome !== request.outcome) continue;
      if (request.status && row.status !== request.status) continue;
      if (request.model && row.modelId !== request.model) continue;
      if (request.harness && row.harnessId !== request.harness) continue;
      authorized.push(row as StoredMeta);
    }

    const allowedFieldNames = new Set<string>(fields ?? SESSION_SEARCH_FIELDS);
    const normalizedTerms = terms.map((t) => t.norm);

    // Resolve candidate sessions: FTS5 trigram narrows long terms (>= 3 code
    // points); short terms (1-2 chars / CJK two-char words) and the no-FTS
    // fallback use a candidate scan verified below against loaded docs.
    const ftsTerms = normalizedTerms.filter((term) => canUseTrigramTerm(term));
    let candidateSessionIds: Set<string>;
    if (db.hasFts() && ftsTerms.length > 0) {
      const perTerm = ftsTerms.map((term) => {
        const pairs = db.queryFtsPhrases([term]);
        const set = new Set<string>();
        for (const pair of pairs) {
          if (!allowedFieldNames.has(pair.field)) continue;
          set.add(pair.sessionId);
        }
        return set;
      });
      candidateSessionIds = new Set<string>();
      const [first, ...rest] = perTerm;
      if (first) {
        for (const id of first) {
          if (rest.every((set) => set.has(id))) candidateSessionIds.add(id);
        }
      }
    } else {
      candidateSessionIds = resolveAuthorizedSessions(
        db,
        authorized.map((row) => row.sessionId),
        normalizedTerms,
        allowedFieldNames,
      );
    }

    const allowedIds = new Set(authorized.map((row) => row.sessionId));
    const finalIds = [...candidateSessionIds].filter((id) => allowedIds.has(id));
    // Verify all terms (and short terms) against loaded docs for the final candidates.
    const docsBySession = db.loadDocs(finalIds);
    const metaById = new Map(authorized.map((row) => [row.sessionId, row]));

    const matches: Array<{
      row: StoredMeta;
      docs: IndexedDocRow[];
      matchedDocs: Array<{ field: SessionSearchField; count: number; text: string }>;
      score: number;
    }> = [];
    for (const sessionId of finalIds) {
      const docs = docsBySession.get(sessionId);
      if (!docs || docs.length === 0) continue;
      const allowedDocs = docs.filter((doc) => allowedFieldNames.has(doc.field));
      if (allowedDocs.length === 0) continue;
      const allMatch = normalizedTerms.every((term) =>
        allowedDocs.some((doc) => doc.norm.includes(term)),
      );
      if (!allMatch) continue;
      const matchedDocs: Array<{ field: SessionSearchField; count: number; text: string }> = [];
      for (const doc of allowedDocs) {
        const matchedTerms = normalizedTerms.filter((term) => doc.norm.includes(term));
        if (matchedTerms.length === 0) continue;
        const count = countTermOccurrences(doc.norm, matchedTerms);
        matchedDocs.push({ field: doc.field, count, text: doc.text });
      }
      if (matchedDocs.length === 0) continue;
      const score = scoreSessionDocs(matchedDocs);
      const row = metaById.get(sessionId);
      if (!row) continue;
      matches.push({ row, docs, matchedDocs, score });
    }

    matches.sort(
      (a, b) =>
        b.score - a.score ||
        (b.row.updatedAt ?? "").localeCompare(a.row.updatedAt ?? "") ||
        a.row.sessionId.localeCompare(b.row.sessionId),
    );

    const totalMatches = matches.length;
    const hasMore = totalMatches > limit;
    const selected = matches.slice(0, limit);
    const results: SessionSearchHit[] = selected.map((match) =>
      this.buildHit(match.row, match.matchedDocs, match.score, normalizedTerms),
    );

    let note: string | undefined;
    if (hasMore) {
      note = `showing top ${limit} of ${totalMatches} matching sessions; narrow the query or add filters for more precise results`;
    }
    if (!completeIndex) {
      const partialNote = `index is still building (${progress.indexed}/${progress.total}); results may be incomplete, retry shortly`;
      note = note ? `${note}; ${partialNote}` : partialNote;
    }

    return {
      query,
      results,
      totalMatches,
      hasMore,
      complete: completeIndex,
      progress,
      scope: scope.mode,
      ...(note ? { note } : {}),
    };
  }

  private buildHit(
    row: StoredMeta,
    matchedDocs: Array<{ field: SessionSearchField; count: number; text: string }>,
    score: number,
    terms: string[],
  ): SessionSearchHit {
    const orderedFields = [...matchedDocs].sort(
      (a, b) =>
        (SESSION_FIELD_WEIGHTS[b.field] ?? 1) - (SESSION_FIELD_WEIGHTS[a.field] ?? 1) ||
        b.count - a.count,
    );
    const primary = orderedFields[0]!;
    const primaryMatch = buildSnippetResult(primary.text, terms, this.config.snippetChars);
    const matchEntries: SessionSearchFieldMatch[] = orderedFields.map((doc) => {
      const snip =
        doc === primary
          ? primaryMatch
          : buildSnippetResult(doc.text, terms, this.config.snippetChars);
      return {
        field: doc.field,
        count: doc.count,
        snippet: snip.snippet,
        highlights: snip.highlights,
        marked: snip.marked,
      };
    });
    return {
      sessionId: row.sessionId,
      ...(row.traceId ? { traceId: row.traceId } : {}),
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.title ? { title: row.title } : {}),
      ...(row.createdAt ? { createdAt: row.createdAt } : {}),
      ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
      ...(row.status ? { status: row.status } : {}),
      ...(row.outcome ? { outcome: row.outcome } : {}),
      ...(row.modelId ? { modelId: row.modelId } : {}),
      ...(row.harnessId ? { harnessId: row.harnessId } : {}),
      score: roundScore(score),
      fields: orderedFields.map((doc) => doc.field),
      snippet: primaryMatch.snippet,
      highlights: primaryMatch.highlights,
      marked: primaryMatch.marked,
      matches: matchEntries,
    };
  }

  private effectiveScope(scope: SessionQueryScope): SessionQueryScope {
    if (scope.mode === "all") return scope;
    return scope;
  }

  private effectiveProgress(completeIndex: boolean): SessionSearchProgress {
    const progress = this.lastProgress;
    return {
      indexed: progress.indexed,
      total: Math.max(progress.total, progress.indexed),
      done: completeIndex || progress.done,
    };
  }

  private resolveLimit(limit: number | undefined, defaultLimit: number): number {
    const max = Math.min(this.config.maxLimit, 20);
    const raw =
      typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : defaultLimit;
    if (raw < 1) return 1;
    return Math.min(raw, max);
  }

  /** Read a session for `session_read` or CLI; enforces authorization. */
  readSession(request: SessionReadRequest): SessionReadResult {
    if (!this.config.enabled) throw new SessionSearchError("session search is disabled");
    const sessionId = request.sessionId;
    if (
      !sessionId ||
      sessionId.includes("/") ||
      sessionId.includes("\\") ||
      sessionId.includes("\0")
    ) {
      throw new SessionSearchError(`session not found: ${sessionId}`);
    }
    const scope = this.effectiveScope(request.scope);
    const db = this.ensureDatabase();
    let meta: IndexedSessionMeta | undefined = db.loadStoredSessions().get(sessionId);
    if (!meta) {
      // Try to extract directly (session not yet indexed) if the directory exists safely.
      if (!isSessionPathSafe(this.sessionsRoot, sessionId)) {
        throw new SessionSearchError(`session not found: ${sessionId}`);
      }
      const sessionDir = path.join(this.sessionsRoot, sessionId);
      const extracted = extractSessionDocuments(sessionDir, {
        config: this.config,
        extractVersion: SESSION_SEARCH_EXTRACT_VERSION,
      });
      meta = extracted.meta;
    }
    if (
      request.currentSessionId &&
      (sessionId === request.currentSessionId || meta?.traceId === request.currentSessionId)
    ) {
      throw new SessionSearchError(`session not found: ${sessionId}`);
    }
    if (!meta || !isSessionAuthorized(meta, scope)) {
      throw new SessionSearchError(`session not found: ${sessionId}`);
    }
    return buildSessionReadResult({
      sessionId,
      meta,
      sessionsRoot: this.sessionsRoot,
      config: this.config,
      include: request.include,
      turnFrom: request.turnFrom,
      turnTo: request.turnTo,
      seqFrom: request.seqFrom,
      seqTo: request.seqTo,
      includeToolOutputs: request.includeToolOutputs === true,
    });
  }

  /** Extract one session's documents (used by tests and `sessions index`). */
  extractSession(sessionId: string): ReturnType<typeof extractSessionDocuments> {
    if (!isSessionPathSafe(this.sessionsRoot, sessionId)) {
      throw new SessionSearchError(`session not found: ${sessionId}`);
    }
    return extractSessionDocuments(path.join(this.sessionsRoot, sessionId), {
      config: this.config,
      extractVersion: SESSION_SEARCH_EXTRACT_VERSION,
    });
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.notifyWaiters();
    this.database?.close();
    this.database = null;
  }
}

type StoredMeta = IndexedSessionMeta;

function roundScore(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function parseBoundary(value: string, kind: "since" | "until"): string {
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

export interface BuildSessionReadInput {
  sessionId: string;
  meta: IndexedSessionMeta;
  sessionsRoot: string;
  config: SessionSearchConfig;
  include?: SessionReadInclude[];
  turnFrom?: number;
  turnTo?: number;
  seqFrom?: number;
  seqTo?: number;
  includeToolOutputs: boolean;
}

function summarizeArgsForRead(args: unknown): string {
  if (args === undefined || args === null) return "";
  try {
    const text = typeof args === "string" ? args : JSON.stringify(args);
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return String(args);
  }
}

/** Render the bounded textual representation returned by `session_read`. */
export function buildSessionReadResult(input: BuildSessionReadInput): SessionReadResult {
  const includes: SessionReadInclude[] =
    input.include && input.include.length > 0 ? input.include : ["metadata", "summary", "messages"];
  // Whole-file safety cap; rendered field text is capped by maxMessageBytes/
  // maxToolResultBytes below so large session.json files are still readable.
  const maxFileBytes = MAX_SESSION_FILE_BYTES;
  const maxMessageBytes = input.config.maxMessageBytes;
  const maxToolResultBytes = input.config.maxToolResultBytes;
  const capText = (text: string, maxBytes: number): string => {
    const totalBytes = Buffer.byteLength(text, "utf8");
    if (totalBytes <= maxBytes) return text;
    return `${truncateToBytes(text, maxBytes)}…[truncated ${totalBytes} bytes]`;
  };
  const lines: string[] = [];
  const meta = input.meta;
  lines.push(`# Session ${input.sessionId}`);
  const sections: string[] = [];

  if (includes.includes("metadata")) {
    const metaLines: string[] = [];
    metaLines.push(`- sessionId: ${meta.sessionId}`);
    if (meta.traceId) metaLines.push(`- traceId: ${meta.traceId}`);
    if (meta.taskId) metaLines.push(`- taskId: ${meta.taskId}`);
    if (meta.title) metaLines.push(`- title: ${meta.title}`);
    if (meta.status) metaLines.push(`- status: ${meta.status}`);
    if (meta.outcome) metaLines.push(`- outcome: ${meta.outcome}`);
    if (meta.modelId) metaLines.push(`- modelId: ${meta.modelId}`);
    if (meta.harnessId) metaLines.push(`- harnessId: ${meta.harnessId}`);
    if (meta.createdAt) metaLines.push(`- createdAt: ${meta.createdAt}`);
    if (meta.updatedAt) metaLines.push(`- updatedAt: ${meta.updatedAt}`);
    if (meta.workspaceDir) metaLines.push(`- workspaceDir: ${meta.workspaceDir}`);
    if (meta.cwd) metaLines.push(`- cwd: ${meta.cwd}`);
    if (meta.project) metaLines.push(`- project: ${meta.project}`);
    if (meta.turns !== undefined) metaLines.push(`- turns: ${meta.turns}`);
    if (meta.costUsd !== undefined) metaLines.push(`- costUsd: ${meta.costUsd}`);
    sections.push(`## Metadata\n${metaLines.join("\n")}`);
  }

  if (includes.includes("summary")) {
    const reportRaw = readSessionFileSafe(
      input.sessionsRoot,
      input.sessionId,
      "report.json",
      maxFileBytes,
    );
    let reportSection = "";
    if (reportRaw) {
      try {
        const report = JSON.parse(reportRaw) as {
          outcome?: string;
          attribution?: string[];
          recommendations?: string[];
          partial?: unknown;
        };
        const reportLines: string[] = [];
        if (report.outcome) reportLines.push(`- outcome: ${report.outcome}`);
        if (Array.isArray(report.attribution) && report.attribution.length > 0) {
          reportLines.push(
            `- attribution:\n${report.attribution.map((a) => `  - ${a}`).join("\n")}`,
          );
        }
        if (Array.isArray(report.recommendations) && report.recommendations.length > 0) {
          reportLines.push(
            `- recommendations:\n${report.recommendations.map((r) => `  - ${r}`).join("\n")}`,
          );
        }
        if (report.partial) {
          reportLines.push(`- partial: ${JSON.stringify(report.partial)}`);
        }
        if (reportLines.length > 0) reportSection = `## Report\n${reportLines.join("\n")}`;
      } catch {
        // Ignore malformed report files.
      }
    }
    const summaryRaw = readSessionFileSafe(
      input.sessionsRoot,
      input.sessionId,
      "summary.md",
      maxFileBytes,
    );
    const summaryText = summaryRaw
      ? capText(summaryRaw.slice(0, 4000), Math.min(maxMessageBytes, 4000))
      : "";
    const parts = [reportSection, summaryText ? `## Summary\n${summaryText}` : ""].filter(Boolean);
    if (parts.length > 0) sections.push(parts.join("\n\n"));
  }

  if (includes.includes("messages")) {
    const raw = readSessionFileSafe(
      input.sessionsRoot,
      input.sessionId,
      "session.json",
      maxFileBytes,
    );
    let messages: Array<{
      role?: string;
      content?: string;
      name?: string;
      toolCalls?: Array<{ name?: string; arguments?: unknown }>;
    }> = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { messages?: typeof messages };
        if (Array.isArray(parsed.messages)) messages = parsed.messages;
      } catch {
        messages = [];
      }
    }
    if (messages.length === 0) {
      const msgRaw = readSessionFileSafe(
        input.sessionsRoot,
        input.sessionId,
        "messages.json",
        maxFileBytes,
      );
      if (msgRaw) {
        try {
          const parsed = JSON.parse(msgRaw) as { messages?: typeof messages };
          if (Array.isArray(parsed.messages)) messages = parsed.messages;
        } catch {
          messages = [];
        }
      }
    }
    const messageLines: string[] = [];
    let turn = 0;
    let seq = 0;
    for (const message of messages) {
      seq += 1;
      if (message.role === "user") turn += 1;
      if (input.turnFrom !== undefined && message.role !== "tool" && message.role !== "assistant") {
        // filtered below by effective turn
      }
      const effectiveTurn = message.role === "user" ? turn : Math.max(turn, 1);
      if (input.turnFrom !== undefined && effectiveTurn < input.turnFrom) continue;
      if (input.turnTo !== undefined && effectiveTurn > input.turnTo) continue;
      if (input.seqFrom !== undefined && seq < input.seqFrom) continue;
      if (input.seqTo !== undefined && seq > input.seqTo) continue;
      const content = typeof message.content === "string" ? message.content : "";
      const label = message.role ?? "message";
      if (message.role === "tool") {
        if (input.includeToolOutputs) {
          const capped = capText(content, maxToolResultBytes);
          messageLines.push(
            `[${seq}] ${label}${message.name ? ` (${message.name})` : ""}: ${capped}`,
          );
        } else {
          messageLines.push(
            `[${seq}] ${label}${message.name ? ` (${message.name})` : ""}: [tool output omitted: ${content.length} chars]`,
          );
        }
      } else if (message.role === "assistant") {
        const callLines: string[] = [];
        if (Array.isArray(message.toolCalls)) {
          for (const call of message.toolCalls) {
            const args = summarizeArgsForRead(call.arguments);
            callLines.push(`  -> ${call.name ?? "tool"} ${args}`);
          }
        }
        const body = content.trim() ? `\n${capText(content, maxMessageBytes)}` : "";
        messageLines.push(
          `[${seq}] ${label} (turn ${effectiveTurn}):${body}${callLines.length > 0 ? `\n${callLines.join("\n")}` : ""}`,
        );
      } else {
        const capped = capText(content, maxMessageBytes);
        messageLines.push(`[${seq}] ${label} (turn ${effectiveTurn}): ${capped}`);
      }
    }
    sections.push(
      `## Messages${input.turnFrom !== undefined || input.turnTo !== undefined || input.seqFrom !== undefined || input.seqTo !== undefined ? " (filtered)" : ""}\n${messageLines.join("\n") || "(no messages)"}`,
    );
  }

  if (includes.includes("trace")) {
    const raw = readSessionFileSafe(
      input.sessionsRoot,
      input.sessionId,
      "trace.jsonl",
      maxFileBytes,
    );
    const traceLines: string[] = [];
    if (raw) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const event = JSON.parse(trimmed) as {
            seq?: number;
            type?: string;
            [key: string]: unknown;
          };
          if (typeof event.seq === "number") {
            if (input.seqFrom !== undefined && event.seq < input.seqFrom) continue;
            if (input.seqTo !== undefined && event.seq > input.seqTo) continue;
          }
          let summary = event.type ?? "event";
          if (event.type === "tool.called") {
            summary = `tool.called ${String(event.name ?? "")} ok=${String(event.ok ?? "")}${event.error ? ` error=${String(event.error)}` : ""}`;
          } else if (event.type === "model.called") {
            summary = `model.called ${String(event.modelId ?? "")} costUsd=${String(event.costUsd ?? "")}`;
          } else if (event.type === "turn.started") {
            summary = `turn.started turn=${String(event.turn ?? "")}`;
          } else if (event.type === "run.finished") {
            summary = `run.finished outcome=${String(event.outcome ?? "")}`;
          } else if (event.type === "dispatch.decided") {
            summary = `dispatch.decided model=${String((event.decision as { modelId?: string } | undefined)?.modelId ?? "")} harness=${String((event.decision as { harnessId?: string } | undefined)?.harnessId ?? "")}`;
          }
          traceLines.push(`[${event.seq ?? traceLines.length}] ${summary}`);
        } catch {
          // Skip malformed trace lines.
        }
      }
    }
    sections.push(`## Trace\n${traceLines.join("\n") || "(no trace events)"}`);
  }

  const text = `${lines.join("\n")}\n\n${sections.join("\n\n")}`;
  return {
    sessionId: input.sessionId,
    text,
    meta: {
      sessionId: input.sessionId,
      ...(meta.taskId ? { taskId: meta.taskId } : {}),
      ...(meta.outcome ? { outcome: meta.outcome } : {}),
      ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
      includes,
    },
  };
}

export { buildSessionQueryScope, resolveHomeDir };
