import fs from "node:fs";
import path from "node:path";
import { type DatabaseSync, DatabaseSync as SqliteDatabase } from "node:sqlite";
import {
  extractSessionDocuments,
  fingerprintSessionDir,
  type IndexedDocRow,
  type IndexedSessionMeta,
  isSafeSessionDir,
  isSafeSessionFile,
} from "./extract.js";
import { normalizeText } from "./text.js";
import {
  SESSION_SEARCH_EXTRACT_VERSION,
  SESSION_SEARCH_FIELDS,
  SESSION_SEARCH_SCHEMA_VERSION,
  type SessionSearchConfig,
  SessionSearchError,
  type SessionSearchField,
} from "./types.js";

const ACTIVE_SESSION_WINDOW_MS = 5 * 60 * 60 * 1000;

export interface IndexSyncResult {
  total: number;
  indexed: number;
  skipped: number;
  removed: number;
  errors: number;
  rebuilt: boolean;
  elapsedMs: number;
  errorDetails: Array<{ sessionId?: string; reason: string }>;
}

export type { IndexedDocRow };

export interface StoredIndexMeta {
  schemaVersion: number;
  extractVersion: number;
  indexToolResults: boolean;
  complete: boolean;
  updatedAt: string;
}

export interface StoredSessionRow extends IndexedSessionMeta {
  projectKey?: string;
}

export interface SyncOptions {
  sessionsRoot: string;
  config: SessionSearchConfig;
  /** Optional explicit project label override (applies to all sessions, e.g. CLI --project). */
  project?: string;
  /** Force a full rebuild of the index. */
  rebuild?: boolean;
  /** Session ids to exclude (e.g. running sessions); current session id. */
  excludeSessionIds?: string[];
  /** Session ids the user explicitly wants (used by session_read fallback). */
  onlySessionIds?: string[];
  /** Progress callback invoked after each processed session. */
  onProgress?: (progress: { indexed: number; total: number; done: boolean }) => void;
}

function schemaSql(): string {
  return `
    CREATE TABLE IF NOT EXISTS docs (
      session_id TEXT NOT NULL,
      field TEXT NOT NULL,
      text TEXT NOT NULL,
      norm TEXT NOT NULL,
      PRIMARY KEY (session_id, field)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      trace_id TEXT,
      task_id TEXT,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      status TEXT,
      outcome TEXT,
      model_id TEXT,
      harness_id TEXT,
      project TEXT,
      project_key TEXT,
      workspace_paths TEXT NOT NULL DEFAULT '[]',
      origin_workspace_dir TEXT,
      source_workspace_dir TEXT,
      cwd TEXT,
      workspace_dir TEXT,
      turns INTEGER,
      cost_usd REAL,
      fingerprint TEXT NOT NULL,
      extract_version INTEGER NOT NULL,
      indexed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_project_key ON sessions(project_key);
    CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at);
  `;
}

/** Resolve the index database path inside `<LW_HOME>/cache/session-search/`. */
export function sessionSearchIndexPaths(homeDir: string): { dir: string; dbPath: string } {
  const dir = path.join(path.resolve(homeDir), "cache", "session-search");
  return { dir, dbPath: path.join(dir, "index.sqlite") };
}

function ensurePrivateDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort on filesystems without POSIX permissions.
  }
}

function ensurePrivateFile(file: string): void {
  try {
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  } catch {
    // Best effort.
  }
}

export class SessionIndexDatabase {
  private db: DatabaseSync | null;
  private ftsAvailable: boolean;
  readonly dbPath: string;
  readonly dir: string;
  readonly homeDir: string;

  constructor(homeDir: string) {
    this.homeDir = path.resolve(homeDir);
    const paths = sessionSearchIndexPaths(this.homeDir);
    this.dir = paths.dir;
    this.dbPath = paths.dbPath;
    ensurePrivateDir(this.dir);
    this.db = new SqliteDatabase(this.dbPath);
    ensurePrivateFile(this.dbPath);
    this.ftsAvailable = false;
    this.configure();
    this.initializeSchema();
  }

  get available(): boolean {
    return this.db !== null;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new SessionSearchError("session search index is not open");
    return this.db;
  }

  private configure(): void {
    const db = this.requireDb();
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
    } catch {
      // Pragmas are best-effort (e.g. read-only filesystem).
    }
  }

  private createBaseTables(): void {
    this.requireDb().exec(
      `CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
       ${schemaSql()}`,
    );
  }

  private createFtsTable(drop = false): boolean {
    const db = this.requireDb();
    if (drop) {
      try {
        db.exec("DROP TABLE IF EXISTS docs_fts");
      } catch {
        // ignore
      }
    }
    try {
      db.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(session_id UNINDEXED, field UNINDEXED, norm, tokenize='trigram')",
      );
      return true;
    } catch {
      return false;
    }
  }

  private initializeSchema(): void {
    const db = this.requireDb();
    let existingSchema: number | undefined;
    try {
      const row = db.prepare("SELECT value FROM index_meta WHERE key = 'schemaVersion'").get();
      if (row && typeof row.value === "string") existingSchema = Number(row.value);
    } catch {
      existingSchema = undefined; // index_meta table missing -> fresh db
    }
    const ftsCreated = this.createFtsTable(false);
    this.createBaseTables();
    if (existingSchema === undefined || existingSchema !== SESSION_SEARCH_SCHEMA_VERSION) {
      this.resetSchema(ftsCreated);
    } else {
      this.ftsAvailable = ftsCreated;
      this.setMetaValue("schemaVersion", String(SESSION_SEARCH_SCHEMA_VERSION));
    }
  }

  private resetSchema(ftsCreated: boolean): void {
    const db = this.requireDb();
    for (const table of ["docs", "sessions", "index_meta"]) {
      try {
        db.exec(`DROP TABLE IF EXISTS ${table}`);
      } catch {
        // ignore
      }
    }
    this.ftsAvailable = ftsCreated ? true : this.createFtsTable(true);
    if (ftsCreated) {
      // Recreate to discard any rows from an older schema.
      this.ftsAvailable = this.createFtsTable(true);
    }
    this.createBaseTables();
    this.setMetaValue("schemaVersion", String(SESSION_SEARCH_SCHEMA_VERSION));
  }

  hasFts(): boolean {
    return this.ftsAvailable;
  }

  dropAllData(): void {
    const db = this.requireDb();
    db.exec("DELETE FROM docs");
    db.exec("DELETE FROM sessions");
    if (this.ftsAvailable) {
      try {
        db.exec("DELETE FROM docs_fts");
      } catch {
        // ignore
      }
    }
  }

  getMetaValue(key: string): string | undefined {
    try {
      const row = this.requireDb().prepare("SELECT value FROM index_meta WHERE key = ?").get(key);
      return row && typeof row.value === "string" ? row.value : undefined;
    } catch {
      return undefined;
    }
  }

  setMetaValue(key: string, value: string): void {
    this.requireDb()
      .prepare(
        "INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  readIndexMeta(): StoredIndexMeta {
    return {
      schemaVersion: Number(this.getMetaValue("schemaVersion") ?? "0"),
      extractVersion: Number(this.getMetaValue("extractVersion") ?? "0"),
      indexToolResults: this.getMetaValue("indexToolResults") === "1",
      complete: this.getMetaValue("complete") === "1",
      updatedAt: this.getMetaValue("updatedAt") ?? new Date(0).toISOString(),
    };
  }

  writeIndexMeta(meta: Partial<StoredIndexMeta>): void {
    if (meta.schemaVersion !== undefined) {
      this.setMetaValue("schemaVersion", String(meta.schemaVersion));
    }
    if (meta.extractVersion !== undefined) {
      this.setMetaValue("extractVersion", String(meta.extractVersion));
    }
    if (meta.indexToolResults !== undefined) {
      this.setMetaValue("indexToolResults", meta.indexToolResults ? "1" : "0");
    }
    if (meta.complete !== undefined) {
      this.setMetaValue("complete", meta.complete ? "1" : "0");
    }
    if (meta.updatedAt !== undefined) {
      this.setMetaValue("updatedAt", meta.updatedAt);
    }
  }

  loadStoredSessions(): Map<string, StoredSessionRow> {
    const out = new Map<string, StoredSessionRow>();
    const rows = this.requireDb()
      .prepare(
        `SELECT session_id, trace_id, task_id, title, created_at, updated_at, status, outcome,
                model_id, harness_id, project, project_key, workspace_paths, origin_workspace_dir,
                source_workspace_dir, cwd, workspace_dir, turns, cost_usd, fingerprint,
                extract_version, indexed_at
         FROM sessions`,
      )
      .all();
    for (const row of rows) {
      const parsed = rowFromDb(row);
      out.set(parsed.sessionId, parsed);
    }
    return out;
  }

  loadAllDocs(): Map<string, IndexedDocRow[]> {
    const out = new Map<string, IndexedDocRow[]>();
    const rows = this.requireDb().prepare("SELECT session_id, field, text, norm FROM docs").all();
    for (const row of rows) {
      const sessionId = String(row.session_id);
      let list = out.get(sessionId);
      if (!list) {
        list = [];
        out.set(sessionId, list);
      }
      list.push({
        field: String(row.field) as SessionSearchField,
        text: String(row.text ?? ""),
        norm: String(row.norm ?? ""),
      });
    }
    return out;
  }

  loadDocs(sessionIds: string[]): Map<string, IndexedDocRow[]> {
    const out = new Map<string, IndexedDocRow[]>();
    if (sessionIds.length === 0) return out;
    const stmt = this.requireDb().prepare(
      "SELECT field, text, norm FROM docs WHERE session_id = ?",
    );
    for (const sessionId of sessionIds) {
      const docs: IndexedDocRow[] = [];
      for (const row of stmt.all(sessionId)) {
        docs.push({
          field: String(row.field) as SessionSearchField,
          text: String(row.text ?? ""),
          norm: String(row.norm ?? ""),
        });
      }
      out.set(sessionId, docs);
    }
    return out;
  }

  /** Replace one session's metadata + docs inside a transaction. */
  replaceSession(sessionId: string, meta: IndexedSessionMeta, docs: IndexedDocRow[]): void {
    const db = this.requireDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM docs WHERE session_id = ?").run(sessionId);
      if (this.ftsAvailable) {
        db.prepare("DELETE FROM docs_fts WHERE session_id = ?").run(sessionId);
      }
      db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
      db.prepare(
        `INSERT INTO sessions (
          session_id, trace_id, task_id, title, created_at, updated_at, status, outcome,
          model_id, harness_id, project, project_key, workspace_paths, origin_workspace_dir,
          source_workspace_dir, cwd, workspace_dir, turns, cost_usd, fingerprint,
          extract_version, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        meta.sessionId,
        meta.traceId ?? null,
        meta.taskId ?? null,
        meta.title ?? null,
        meta.createdAt ?? null,
        meta.updatedAt ?? null,
        meta.status ?? null,
        meta.outcome ?? null,
        meta.modelId ?? null,
        meta.harnessId ?? null,
        meta.project ?? null,
        meta.projectKey ?? null,
        JSON.stringify(meta.workspacePaths),
        meta.originWorkspaceDir ?? null,
        meta.sourceWorkspaceDir ?? null,
        meta.cwd ?? null,
        meta.workspaceDir ?? null,
        meta.turns ?? null,
        meta.costUsd ?? null,
        meta.fingerprint,
        meta.extractVersion,
        meta.indexedAt,
      );
      const insertDoc = db.prepare(
        "INSERT INTO docs (session_id, field, text, norm) VALUES (?, ?, ?, ?)",
      );
      const insertFts = this.ftsAvailable
        ? db.prepare("INSERT INTO docs_fts (session_id, field, norm) VALUES (?, ?, ?)")
        : null;
      for (const doc of docs) {
        insertDoc.run(sessionId, doc.field, doc.text, doc.norm);
        insertFts?.run(sessionId, doc.field, doc.norm);
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failures
      }
      throw error;
    }
  }

  removeSession(sessionId: string): void {
    const db = this.requireDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM docs WHERE session_id = ?").run(sessionId);
      if (this.ftsAvailable) {
        db.prepare("DELETE FROM docs_fts WHERE session_id = ?").run(sessionId);
      }
      db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    }
  }

  countSessions(): number {
    const row = this.requireDb().prepare("SELECT COUNT(*) AS c FROM sessions").get();
    return Number(row?.c ?? 0);
  }

  countDocs(): number {
    const row = this.requireDb().prepare("SELECT COUNT(*) AS c FROM docs").get();
    return Number(row?.c ?? 0);
  }

  /** Query FTS5 trigram for literal phrases; returns matching (session, field) pairs. */
  queryFtsPhrases(phrases: string[]): Array<{ sessionId: string; field: string }> {
    if (!this.ftsAvailable || phrases.length === 0) return [];
    const db = this.requireDb();
    const results = new Map<string, { sessionId: string; field: string }>();
    for (const phrase of phrases) {
      const matchExpr = `"${phrase.replace(/"/g, '""')}"`;
      let rows: Array<Record<string, unknown>>;
      try {
        rows = db
          .prepare("SELECT session_id, field FROM docs_fts WHERE docs_fts MATCH ?")
          .all(matchExpr);
      } catch {
        continue;
      }
      for (const row of rows) {
        const sessionId = String(row.session_id);
        const field = String(row.field);
        results.set(`${sessionId}\u0000${field}`, { sessionId, field });
      }
    }
    return [...results.values()];
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // ignore
    }
    this.db = null;
  }
}

function rowFromDb(row: Record<string, unknown>): StoredSessionRow {
  let workspacePaths: string[] = [];
  try {
    const parsed = JSON.parse(String(row.workspace_paths ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      workspacePaths = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    workspacePaths = [];
  }
  const meta: StoredSessionRow = {
    sessionId: String(row.session_id),
    workspacePaths,
    fingerprint: String(row.fingerprint ?? ""),
    extractVersion: Number(row.extract_version ?? 0),
    indexedAt: String(row.indexed_at ?? ""),
  };
  if (typeof row.trace_id === "string") meta.traceId = row.trace_id;
  if (typeof row.task_id === "string") meta.taskId = row.task_id;
  if (typeof row.title === "string") meta.title = row.title;
  if (typeof row.created_at === "string") meta.createdAt = row.created_at;
  if (typeof row.updated_at === "string") meta.updatedAt = row.updated_at;
  if (typeof row.status === "string") meta.status = row.status;
  if (typeof row.outcome === "string") meta.outcome = row.outcome;
  if (typeof row.model_id === "string") meta.modelId = row.model_id;
  if (typeof row.harness_id === "string") meta.harnessId = row.harness_id;
  if (typeof row.project === "string") meta.project = row.project;
  if (typeof row.project_key === "string") meta.projectKey = row.project_key;
  if (typeof row.origin_workspace_dir === "string") {
    meta.originWorkspaceDir = row.origin_workspace_dir;
  }
  if (typeof row.source_workspace_dir === "string") {
    meta.sourceWorkspaceDir = row.source_workspace_dir;
  }
  if (typeof row.cwd === "string") meta.cwd = row.cwd;
  if (typeof row.workspace_dir === "string") meta.workspaceDir = row.workspace_dir;
  if (typeof row.turns === "number") meta.turns = row.turns;
  if (typeof row.cost_usd === "number") meta.costUsd = row.cost_usd;
  return meta;
}

function isRunningSession(meta: IndexedSessionMeta, now: number): boolean {
  if (meta.status !== "running") return false;
  const updated = meta.updatedAt ? Date.parse(meta.updatedAt) : Number.NaN;
  if (Number.isNaN(updated)) return true;
  return now - updated < ACTIVE_SESSION_WINDOW_MS;
}

/** State kept between incremental sync slices (background indexing). */
export class SessionSyncState {
  readonly sessionsRoot: string;
  readonly config: SessionSearchConfig;
  readonly exclude: Set<string>;
  readonly only: Set<string> | null;
  readonly project?: string;
  readonly onProgress?: SyncOptions["onProgress"];
  readonly startedAt = Date.now();
  readonly now = Date.now();
  readonly needsRebuild: boolean;
  candidateIds: string[] = [];
  position = 0;
  processed = 0;
  total = 0;
  indexed = 0;
  skipped = 0;
  errors = 0;
  removed = 0;
  done = false;
  stored: Map<string, StoredSessionRow>;
  errorDetails: Array<{ sessionId?: string; reason: string }> = [];

  constructor(database: SessionIndexDatabase, options: SyncOptions) {
    this.sessionsRoot = options.sessionsRoot;
    this.config = options.config;
    this.exclude = new Set(options.excludeSessionIds ?? []);
    this.only = options.onlySessionIds ? new Set(options.onlySessionIds) : null;
    this.project = options.project;
    this.onProgress = options.onProgress;
    const indexMeta = database.readIndexMeta();
    this.needsRebuild =
      options.rebuild === true ||
      indexMeta.schemaVersion !== SESSION_SEARCH_SCHEMA_VERSION ||
      indexMeta.extractVersion !== SESSION_SEARCH_EXTRACT_VERSION ||
      indexMeta.indexToolResults !== this.config.indexToolResults;
    if (this.needsRebuild) database.dropAllData();
    this.stored = this.needsRebuild
      ? new Map<string, StoredSessionRow>()
      : database.loadStoredSessions();
    let entries: fs.Dirent[] = [];
    try {
      if (fs.existsSync(this.sessionsRoot)) {
        entries = fs.readdirSync(this.sessionsRoot, { withFileTypes: true });
      }
    } catch (error) {
      this.errorDetails.push({ reason: `cannot read sessions dir: ${(error as Error).message}` });
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (this.only && !this.only.has(entry.name)) continue;
      this.candidateIds.push(entry.name);
    }
    this.candidateIds.sort();
    this.total = this.candidateIds.length;
  }

  get progress(): { indexed: number; total: number; done: boolean } {
    return { indexed: this.processed, total: this.total, done: this.done };
  }

  markProgress(): void {
    this.onProgress?.(this.progress);
  }
}

/**
 * Process up to `maxSessions` (or `timeBudgetMs`) of the sync. Returns true
 * when the candidate loop has finished (finalizeSync still needs to run).
 */
export function processSyncSlice(
  database: SessionIndexDatabase,
  state: SessionSyncState,
  limits: { maxSessions?: number; timeBudgetMs?: number } = {},
): boolean {
  const maxSessions = limits.maxSessions ?? Number.POSITIVE_INFINITY;
  const deadline =
    limits.timeBudgetMs !== undefined ? Date.now() + limits.timeBudgetMs : Number.POSITIVE_INFINITY;
  let processedInSlice = 0;
  while (state.position < state.candidateIds.length) {
    if (processedInSlice >= maxSessions) return false;
    if (processedInSlice > 0 && Date.now() >= deadline) return false;
    const sessionId = state.candidateIds[state.position] as string;
    state.position += 1;
    state.processed += 1;
    processedInSlice += 1;
    processOneSession(database, state, sessionId);
    state.markProgress();
  }
  return true;
}

function processOneSession(
  database: SessionIndexDatabase,
  state: SessionSyncState,
  sessionId: string,
): void {
  if (state.exclude.has(sessionId)) {
    state.skipped += 1;
    return;
  }
  const sessionDir = path.join(state.sessionsRoot, sessionId);
  if (!isSafeSessionDir(sessionDir)) {
    state.skipped += 1;
    state.errorDetails.push({ sessionId, reason: "unsafe directory entry (symlink?)" });
    return;
  }
  let fingerprintInfo = fingerprintSessionDir(sessionDir, SESSION_SEARCH_EXTRACT_VERSION);
  if (!fingerprintInfo.hasMetadata && !fingerprintInfo.hasSession) {
    state.skipped += 1;
    state.errorDetails.push({ sessionId, reason: "missing metadata.json/session.json" });
    if (state.stored.has(sessionId)) {
      try {
        database.removeSession(sessionId);
        state.stored.delete(sessionId);
        state.removed += 1;
      } catch {
        // ignore cleanup failure
      }
    }
    return;
  }
  const existing = state.stored.get(sessionId);
  if (
    existing &&
    existing.fingerprint === fingerprintInfo.fingerprint &&
    existing.extractVersion === SESSION_SEARCH_EXTRACT_VERSION &&
    !state.needsRebuild
  ) {
    state.skipped += 1;
    return;
  }
  try {
    const extracted = extractSessionDocuments(sessionDir, {
      config: state.config,
      ...(state.project ? { project: state.project } : {}),
      extractVersion: SESSION_SEARCH_EXTRACT_VERSION,
    });
    fingerprintInfo = fingerprintSessionDir(sessionDir, SESSION_SEARCH_EXTRACT_VERSION);
    extracted.meta.fingerprint = fingerprintInfo.fingerprint;
    if (isRunningSession(extracted.meta, state.now)) {
      state.skipped += 1;
      if (existing) {
        database.removeSession(sessionId);
        state.stored.delete(sessionId);
        state.removed += 1;
      }
      return;
    }
    const docs: IndexedDocRow[] = [];
    for (const field of SESSION_SEARCH_FIELDS) {
      const text = extracted.docs[field];
      if (!text) continue;
      docs.push({ field, text, norm: normalizeText(text) });
    }
    database.replaceSession(sessionId, extracted.meta, docs);
    state.stored.set(sessionId, { ...extracted.meta });
    state.indexed += 1;
    for (const warning of extracted.warnings.slice(0, 5)) {
      state.errorDetails.push({ sessionId, reason: warning });
    }
  } catch (error) {
    state.errors += 1;
    state.errorDetails.push({ sessionId, reason: (error as Error).message });
  }
}

/** Remove deleted sessions and persist index metadata; returns the sync result. */
export function finalizeSync(
  database: SessionIndexDatabase,
  state: SessionSyncState,
): IndexSyncResult {
  if (!state.done) {
    if (!state.only) {
      const candidates = new Set(state.candidateIds);
      for (const sessionId of [...state.stored.keys()]) {
        if (candidates.has(sessionId)) continue;
        if (state.exclude.has(sessionId)) continue;
        try {
          database.removeSession(sessionId);
          state.stored.delete(sessionId);
          state.removed += 1;
        } catch (error) {
          state.errors += 1;
          state.errorDetails.push({ sessionId, reason: (error as Error).message });
        }
      }
    }
    state.done = true;
    state.markProgress();
  }
  database.writeIndexMeta({
    schemaVersion: SESSION_SEARCH_SCHEMA_VERSION,
    extractVersion: SESSION_SEARCH_EXTRACT_VERSION,
    indexToolResults: state.config.indexToolResults,
    complete: true,
    updatedAt: new Date().toISOString(),
  });
  return {
    total: state.total,
    indexed: state.indexed,
    skipped: state.skipped,
    removed: state.removed,
    errors: state.errors,
    rebuilt: state.needsRebuild,
    elapsedMs: Date.now() - state.startedAt,
    errorDetails: state.errorDetails,
  };
}

/**
 * Incrementally synchronize the index with the sessions directory in one go:
 * skip unchanged by fingerprint, rebuild changed, remove deleted, skip broken.
 */
export function syncSessionIndex(
  database: SessionIndexDatabase,
  options: SyncOptions,
): IndexSyncResult {
  const state = new SessionSyncState(database, options);
  processSyncSlice(database, state);
  return finalizeSync(database, state);
}

/** Read a raw session file with symlink safety and size bounds (used by session_read). */
export function readSessionFileSafe(
  sessionsRoot: string,
  sessionId: string,
  fileName: string,
  maxBytes: number,
): string | undefined {
  if (!isSessionPathSafe(sessionsRoot, sessionId)) return undefined;
  const file = path.join(path.resolve(sessionsRoot), sessionId, fileName);
  if (!isSafeSessionFile(file)) return undefined;
  try {
    const st = fs.lstatSync(file);
    if (st.size > maxBytes) return undefined;
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Validate a session id (no path traversal, no separators) and directory safety. */
export function isSessionPathSafe(sessionsRoot: string, sessionId: string): boolean {
  if (
    !sessionId ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId.includes("\0")
  ) {
    return false;
  }
  if (sessionId === "." || sessionId === ".." || sessionId.startsWith("..")) return false;
  if (path.isAbsolute(sessionId)) return false;
  const rootAbs = path.resolve(sessionsRoot);
  const dir = path.join(rootAbs, sessionId);
  if (!isSafeSessionDir(dir)) return false;
  try {
    const realRoot = fs.realpathSync(rootAbs);
    const real = fs.realpathSync(dir);
    if (real !== path.join(realRoot, sessionId)) return false;
  } catch {
    return false;
  }
  return true;
}
