import fs from "node:fs";
import path from "node:path";
import type { SessionMetadata } from "../sessions.js";
import { gitToplevel } from "../workspace.js";
import { normalizeWorkspacePaths } from "./scope.js";
import { normalizeText, truncateToBytes } from "./text.js";
import type { SessionSearchConfig, SessionSearchField, SessionSearchHit } from "./types.js";

/** Safety cap on how much content we are willing to read from one session's files. */
export const MAX_SESSION_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CONTEXT_CHARS = 600;
const MAX_TOOL_ARGS_CHARS = 400;
const MAX_SUMMARY_MD_CHARS = 4000;

const EXTRACT_FILES = [
  "metadata.json",
  "session.json",
  "messages.json",
  "trace.jsonl",
  "report.json",
  "summary.md",
] as const;

export interface IndexedSessionMeta {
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
  project?: string;
  projectKey?: string;
  workspacePaths: string[];
  originWorkspaceDir?: string;
  sourceWorkspaceDir?: string;
  cwd?: string;
  workspaceDir?: string;
  turns?: number;
  costUsd?: number;
  fingerprint: string;
  extractVersion: number;
  indexedAt: string;
  error?: string;
}

export interface IndexedDocRow {
  field: SessionSearchField;
  text: string;
  norm: string;
}

export interface ExtractedSessionDocs {
  sessionId: string;
  meta: IndexedSessionMeta;
  docs: Partial<Record<SessionSearchField, string>>;
  /** Non-fatal extraction issues (corrupt files skipped, etc.). */
  warnings: string[];
}

export interface FingerprintInfo {
  fingerprint: string;
  files: Array<{ name: string; size: number; mtimeMs: number }>;
  hasMetadata: boolean;
  hasSession: boolean;
}

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/** True when the entry is a real directory (not a symlink). */
export function isSafeSessionDir(sessionDir: string): boolean {
  const st = lstatOrNull(sessionDir);
  return Boolean(st?.isDirectory() && !st.isSymbolicLink());
}

/** True when the entry is a real file (not a symlink). */
export function isSafeSessionFile(file: string): boolean {
  const st = lstatOrNull(file);
  return Boolean(st?.isFile() && !st.isSymbolicLink());
}

function readJsonSafe<T>(
  file: string,
  maxBytes: number,
  warnings: string[],
  label: string,
): T | undefined {
  if (!isSafeSessionFile(file)) return undefined;
  const st = lstatOrNull(file);
  if (!st) return undefined;
  if (st.size > maxBytes) {
    warnings.push(`${label}: file exceeds ${maxBytes} bytes, skipped`);
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error) {
    warnings.push(`${label}: invalid JSON (${(error as Error).message})`);
    return undefined;
  }
}

function readTextSafe(
  file: string,
  maxBytes: number,
  warnings: string[],
  label: string,
): string | undefined {
  if (!isSafeSessionFile(file)) return undefined;
  const st = lstatOrNull(file);
  if (!st) return undefined;
  if (st.size > maxBytes) {
    warnings.push(`${label}: file exceeds ${maxBytes} bytes, skipped`);
    return undefined;
  }
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    warnings.push(`${label}: unreadable (${(error as Error).message})`);
    return undefined;
  }
}

/** Files used for fingerprinting. Never descends into workspace/ or symlinks. */
export function fingerprintSessionDir(sessionDir: string, extractVersion: number): FingerprintInfo {
  const files: Array<{ name: string; size: number; mtimeMs: number }> = [];
  let updatedAt: string | undefined;
  let hasMetadata = false;
  let hasSession = false;
  for (const name of EXTRACT_FILES) {
    const full = path.join(sessionDir, name);
    if (!isSafeSessionFile(full)) continue;
    const st = lstatOrNull(full);
    if (!st) continue;
    files.push({ name, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    if (name === "metadata.json") {
      hasMetadata = true;
      try {
        const raw = fs.readFileSync(full, "utf8");
        if (Buffer.byteLength(raw, "utf8") <= MAX_SESSION_FILE_BYTES) {
          const parsed = JSON.parse(raw) as { updatedAt?: string };
          updatedAt = parsed.updatedAt;
        }
      } catch {
        // Fingerprint remains file-based.
      }
    }
    if (name === "session.json") hasSession = true;
  }
  const fingerprint = JSON.stringify({
    extractVersion,
    updatedAt: updatedAt ?? null,
    files: files.map((f) => [f.name, f.size, f.mtimeMs]),
  });
  return { fingerprint, files, hasMetadata, hasSession };
}

function dedupeJoin(parts: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.join("\n");
}

function summarizeArguments(args: unknown): string {
  if (args === undefined || args === null) return "";
  try {
    const text = typeof args === "string" ? args : JSON.stringify(args);
    if (!text) return "";
    return text.length > MAX_TOOL_ARGS_CHARS ? `${text.slice(0, MAX_TOOL_ARGS_CHARS)}…` : text;
  } catch {
    return String(args);
  }
}

function summarizePartial(partial: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(partial)) {
    if (value === undefined || value === null) continue;
    let text: string;
    if (typeof value === "string") text = value;
    else if (typeof value === "number" || typeof value === "boolean") text = String(value);
    else {
      try {
        text = JSON.stringify(value);
      } catch {
        text = String(value);
      }
    }
    if (!text) continue;
    const capped = text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}…` : text;
    parts.push(`${key}: ${capped}`);
  }
  return parts.join("; ");
}

const GIT_CACHE = new Map<string, string | undefined>();

function gitToplevelCached(dir: string): string | undefined {
  if (GIT_CACHE.has(dir)) return GIT_CACHE.get(dir);
  let top: string | undefined;
  try {
    if (fs.existsSync(dir)) top = gitToplevel(dir);
  } catch {
    top = undefined;
  }
  if (GIT_CACHE.size > 512) GIT_CACHE.clear();
  GIT_CACHE.set(dir, top);
  return top;
}

function isSessionSnapshotWorkspace(abs: string): boolean {
  const parts = abs.split(path.sep);
  const idx = parts.lastIndexOf("sessions");
  return idx >= 0 && idx + 2 < parts.length && parts[idx + 2] === "workspace";
}

/**
 * Resolve the indexed project key:
 * 1) explicit project label, 2) git root of the logical workspace,
 * 3) the logical workspace path itself. Session snapshot copies are ignored.
 */
export function resolveIndexedProjectKey(input: {
  explicitProject?: string;
  originWorkspaceDir?: string;
  sourceWorkspaceDir?: string;
  workspaceDir?: string;
  cwd?: string;
}): string | undefined {
  const explicit = input.explicitProject?.trim();
  if (explicit) return `project:${explicit}`;
  const candidates = [
    input.originWorkspaceDir,
    input.sourceWorkspaceDir,
    input.cwd,
    input.workspaceDir,
  ].filter((value): value is string => Boolean(value?.trim()));
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (isSessionSnapshotWorkspace(resolved)) continue;
    const top = gitToplevelCached(resolved);
    if (top) return `git:${top}`;
    return `path:${resolved}`;
  }
  const fallback = candidates[0];
  return fallback ? `path:${path.resolve(fallback)}` : undefined;
}

interface SessionJsonShape {
  traceId?: string;
  taskId?: string;
  workspaceDir?: string;
  workspaceOrigin?: {
    mode?: string;
    workspaceDir?: string;
    runWorkspaceDir?: string;
    sourceWorkspaceDir?: string;
    originWorkspaceDir?: string;
  };
  modelId?: string;
  harnessId?: string;
  turns?: number;
  status?: string;
  outcome?: string;
  messages?: SessionMessageShape[];
}

interface SessionMessageShape {
  role?: string;
  content?: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: Array<{ id?: string; name?: string; arguments?: unknown }>;
}

/** Extract per-field documents from a persisted session directory. */
export function extractSessionDocuments(
  sessionDir: string,
  options: {
    config: SessionSearchConfig;
    project?: string;
    extractVersion: number;
    indexedAt?: string;
  },
): ExtractedSessionDocs {
  const warnings: string[] = [];
  const sessionId = path.basename(sessionDir);
  const cfg = options.config;
  // File reads use the safety cap (16MB); per-field text is capped separately
  // by config.maxMessageBytes / config.maxToolResultBytes.
  const fileLimit = MAX_SESSION_FILE_BYTES;

  const metadata = readJsonSafe<SessionMetadata>(
    path.join(sessionDir, "metadata.json"),
    fileLimit,
    warnings,
    "metadata.json",
  );
  const session = readJsonSafe<SessionJsonShape>(
    path.join(sessionDir, "session.json"),
    fileLimit,
    warnings,
    "session.json",
  );

  const traceId = metadata?.traceId ?? session?.traceId;
  const taskId = metadata?.taskId ?? session?.taskId;
  const workspaceOrigin = metadata?.workspaceOrigin ?? session?.workspaceOrigin;
  const cwd = metadata?.cwd;
  const workspaceDir = metadata?.workspaceDir ?? session?.workspaceDir;
  const originWorkspaceDir = workspaceOrigin?.originWorkspaceDir;
  const sourceWorkspaceDir = workspaceOrigin?.sourceWorkspaceDir;
  const runWorkspaceDir = workspaceOrigin?.runWorkspaceDir;
  const originModeWorkspaceDir = workspaceOrigin?.workspaceDir;

  const workspacePaths = normalizeWorkspacePaths(
    [
      originWorkspaceDir,
      sourceWorkspaceDir,
      runWorkspaceDir,
      cwd,
      workspaceDir,
      originModeWorkspaceDir,
    ],
    "/",
  );

  const project = options.project?.trim() || metadata?.project?.trim() || undefined;
  const projectKey = resolveIndexedProjectKey({
    ...(project ? { explicitProject: project } : {}),
    ...(originWorkspaceDir ? { originWorkspaceDir } : {}),
    ...(sourceWorkspaceDir ? { sourceWorkspaceDir } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(cwd ? { cwd } : {}),
  });

  const titleParts: string[] = [];
  if (metadata?.title) titleParts.push(metadata.title);
  if (taskId) titleParts.push(taskId);
  const firstWorkspace = workspacePaths[0];
  if (firstWorkspace) titleParts.push(path.basename(firstWorkspace));
  if (project) titleParts.push(project);
  const title = dedupeJoin(titleParts);

  const promptParts: string[] = [];
  const responseParts: string[] = [];
  const toolCallParts: string[] = [];
  const toolResultParts: string[] = [];

  const collectMessages = (messages: SessionMessageShape[] | undefined): void => {
    if (!Array.isArray(messages)) return;
    for (const message of messages) {
      const content = typeof message.content === "string" ? message.content : "";
      if (message.role === "user") {
        if (content.trim()) promptParts.push(content);
      } else if (message.role === "assistant") {
        if (content.trim()) responseParts.push(content);
        if (Array.isArray(message.toolCalls)) {
          for (const call of message.toolCalls) {
            const name = call.name ?? "tool";
            const args = summarizeArguments(call.arguments);
            toolCallParts.push(args ? `${name} ${args}` : name);
          }
        }
      } else if (message.role === "tool") {
        if (cfg.indexToolResults && content.trim()) {
          const capped = truncateToBytes(content, cfg.maxToolResultBytes);
          toolResultParts.push(message.name ? `${message.name}: ${capped}` : capped);
        }
      }
    }
  };

  collectMessages(session?.messages);
  if (
    promptParts.length === 0 &&
    responseParts.length === 0 &&
    toolCallParts.length === 0 &&
    session?.messages === undefined
  ) {
    const messagesFile = readJsonSafe<{ messages?: SessionMessageShape[] }>(
      path.join(sessionDir, "messages.json"),
      fileLimit,
      warnings,
      "messages.json",
    );
    collectMessages(messagesFile?.messages);
  }

  const summaryParts: string[] = [];
  const report = readJsonSafe<{
    attribution?: string[];
    recommendations?: string[];
    partial?: Record<string, unknown>;
  }>(path.join(sessionDir, "report.json"), fileLimit, warnings, "report.json");
  if (report) {
    if (Array.isArray(report.attribution)) {
      summaryParts.push(...report.attribution.filter((x) => typeof x === "string"));
    }
    if (Array.isArray(report.recommendations)) {
      summaryParts.push(...report.recommendations.filter((x) => typeof x === "string"));
    }
    if (report.partial) summaryParts.push(summarizePartial(report.partial));
  }
  const summaryMd = readTextSafe(
    path.join(sessionDir, "summary.md"),
    fileLimit,
    warnings,
    "summary.md",
  );
  if (summaryMd?.trim()) {
    summaryParts.push(truncateToBytes(summaryMd, Math.min(fileLimit, MAX_SUMMARY_MD_CHARS)));
  }

  const docs: Partial<Record<SessionSearchField, string>> = {};
  const assign = (field: SessionSearchField, text: string): void => {
    const trimmed = text.trim();
    if (trimmed.length > 0) docs[field] = truncateToBytes(trimmed, cfg.maxMessageBytes);
  };
  assign("title", title);
  assign("prompt", promptParts.map((p) => truncateToBytes(p, cfg.maxMessageBytes)).join("\n"));
  assign("response", responseParts.map((p) => truncateToBytes(p, cfg.maxMessageBytes)).join("\n"));
  assign("tool-call", toolCallParts.join("\n"));
  if (cfg.indexToolResults) assign("tool-result", toolResultParts.join("\n"));
  assign("summary", dedupeJoin(summaryParts));

  const meta: IndexedSessionMeta = {
    sessionId,
    ...(traceId ? { traceId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(title ? { title } : {}),
    ...(metadata?.createdAt ? { createdAt: metadata.createdAt } : {}),
    ...(metadata?.updatedAt
      ? { updatedAt: metadata.updatedAt }
      : metadata?.createdAt
        ? { updatedAt: metadata.createdAt }
        : {}),
    ...(metadata?.status || session?.status ? { status: metadata?.status ?? session?.status } : {}),
    ...(metadata?.outcome || session?.outcome
      ? { outcome: metadata?.outcome ?? session?.outcome }
      : {}),
    ...(metadata?.modelId || session?.modelId
      ? { modelId: metadata?.modelId ?? session?.modelId }
      : {}),
    ...(metadata?.harnessId || session?.harnessId
      ? { harnessId: metadata?.harnessId ?? session?.harnessId }
      : {}),
    ...(project ? { project } : {}),
    ...(projectKey ? { projectKey } : {}),
    workspacePaths,
    ...(originWorkspaceDir ? { originWorkspaceDir } : {}),
    ...(sourceWorkspaceDir ? { sourceWorkspaceDir } : {}),
    ...(cwd ? { cwd } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(typeof metadata?.turns === "number"
      ? { turns: metadata.turns }
      : typeof session?.turns === "number"
        ? { turns: session.turns }
        : {}),
    ...(typeof metadata?.costUsd === "number" ? { costUsd: metadata.costUsd } : {}),
    fingerprint: "",
    extractVersion: options.extractVersion,
    indexedAt: options.indexedAt ?? new Date().toISOString(),
  };
  meta.fingerprint = fingerprintSessionDir(sessionDir, options.extractVersion).fingerprint;

  return { sessionId, meta, docs, warnings };
}

export interface SessionDocMatch {
  field: SessionSearchField;
  text: string;
  norm: string;
  count: number;
}

/** Find matching docs for all terms (AND), returning per-field occurrence counts. */
export function matchExtractedDocs(
  docs: Partial<Record<SessionSearchField, string>>,
  terms: string[],
  fields?: SessionSearchField[],
): SessionDocMatch[] {
  const activeFields = fields && fields.length > 0 ? new Set(fields) : null;
  const cleanTerms = terms.filter((t) => t.length > 0);
  if (cleanTerms.length === 0) return [];
  const matches: SessionDocMatch[] = [];
  for (const [field, text] of Object.entries(docs) as Array<
    [SessionSearchField, string | undefined]
  >) {
    if (!text) continue;
    if (activeFields && !activeFields.has(field)) continue;
    const norm = normalizeText(text);
    if (!cleanTerms.every((term) => norm.includes(term))) continue;
    let count = 0;
    for (const term of cleanTerms) {
      let from = 0;
      while (true) {
        const idx = norm.indexOf(term, from);
        if (idx === -1) break;
        count += 1;
        from = idx + Math.max(1, term.length);
      }
    }
    matches.push({ field, text, norm, count });
  }
  return matches;
}

export type { SessionSearchHit };
