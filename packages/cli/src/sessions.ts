import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExecutionReport, RunResult, SessionState, TaskEstimate } from "@likewater/core";
import { ensureDir, SessionStateSchema, writeJsonFileAtomic, writeTextFile } from "@likewater/core";

const EXCLUDED_DIRS = new Set(["node_modules", "dist"]);

export interface SessionMetadata {
  id: string;
  traceId: string;
  taskId: string;
  createdAt: string;
  updatedAt: string;
  status: string;
  outcome?: string;
  modelId: string;
  harnessId: string;
  turns: number;
  costUsd: number;
  estimate?: TaskEstimate;
  actual?: { turns: number; costUsd: number; latencyMs: number };
  traceFile: string;
  sessionFile: string;
  workspaceDir: string;
  reportFile?: string;
  summaryFile: string;
}

/** Root home directory for persisted sessions (`LW_HOME` or `~/.likewater`). */
export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.LW_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".likewater");
}

export function sessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHomeDir(env), "sessions");
}

function isExcludedPath(rootDir: string, src: string): boolean {
  const rel = path.relative(rootDir, src);
  if (!rel) return false;
  return rel.split(path.sep).some((segment) => EXCLUDED_DIRS.has(segment));
}

/** Copy a directory tree, skipping node_modules and dist anywhere beneath it. */
export function copyWorkspaceSnapshot(src: string, dest: string): void {
  const resolvedSrc = path.resolve(src);
  const resolvedDest = path.resolve(dest);
  if (resolvedSrc === resolvedDest) return;
  fs.rmSync(resolvedDest, { recursive: true, force: true });
  if (!fs.existsSync(resolvedSrc)) {
    ensureDir(resolvedDest);
    return;
  }
  fs.cpSync(resolvedSrc, resolvedDest, {
    recursive: true,
    filter: (source) => !isExcludedPath(resolvedSrc, source),
  });
}

function formatSummary(input: {
  id: string;
  metadata: SessionMetadata;
  session: SessionState;
  report?: ExecutionReport;
}): string {
  const { id, metadata, session, report } = input;
  const lines: string[] = [];
  lines.push(`# Session Summary: ${id}`);
  lines.push("");
  lines.push(`- task: ${metadata.taskId}`);
  lines.push(`- status: ${metadata.status}`);
  lines.push(`- outcome: ${metadata.outcome ?? session.outcome ?? "unknown"}`);
  lines.push(`- model: ${metadata.modelId}`);
  lines.push(`- harness: ${metadata.harnessId}`);
  lines.push(`- turns: ${metadata.turns}`);
  lines.push(`- costUsd: ${metadata.costUsd}`);
  lines.push(`- trace: ${metadata.traceFile}`);
  lines.push(`- workspace: ${metadata.workspaceDir}`);
  lines.push(`- session: ${metadata.sessionFile}`);
  lines.push("");
  if (report) {
    lines.push("## Estimate vs Actual");
    lines.push(`- difficulty: ${report.estimate.difficulty} → ${report.observedDifficulty}`);
    lines.push(`- turns: ${report.estimate.expectedTurns} → ${report.actual.turns}`);
    lines.push(`- cost: $${report.estimate.expectedCostUsd} → $${report.actual.costUsd}`);
    lines.push(`- latency: ${report.estimate.expectedLatencyMs}ms → ${report.actual.latencyMs}ms`);
    lines.push(`- confidence: ${report.estimate.confidence}`);
    lines.push("");
    lines.push("## Calibration");
    lines.push(`- ${JSON.stringify(report.calibration)}`);
    lines.push("");
    lines.push("## Attribution");
    const attribution = report.attribution.length > 0 ? report.attribution.join(", ") : "-";
    lines.push(`- ${attribution}`);
    lines.push("");
    lines.push("## Recommendations");
    for (const rec of report.recommendations) {
      lines.push(`- ${rec}`);
    }
  } else {
    const estimate = session.estimate;
    lines.push("## Estimate vs Actual");
    if (estimate) {
      lines.push(`- difficulty: ${estimate.difficulty}`);
      lines.push(`- expectedTurns: ${estimate.expectedTurns}`);
      lines.push(`- expectedCostUsd: ${estimate.expectedCostUsd}`);
    } else {
      lines.push("- (no estimate available)");
    }
    lines.push(`- turns: ${metadata.turns}`);
    lines.push(`- costUsd: ${metadata.costUsd}`);
    lines.push("");
    lines.push("## Attribution");
    lines.push("- (no report produced)");
  }
  lines.push("");
  return lines.join("\n");
}

export interface PersistSessionOptions {
  /** Run result from pipeline.run. */
  result: RunResult;
  /** Home directory containing sessions/ (defaults to LW_HOME or ~/.likewater). */
  env?: NodeJS.ProcessEnv;
  /** Override the session id (defaults to result.traceId). */
  sessionId?: string;
}

/**
 * Persist a completed/interrupted run into `<LW_HOME or ~/.likewater>/sessions/<id>/`.
 * Writes session.json (resumable SessionState), trace.jsonl, messages.json,
 * report.json, summary.md, workspace/ snapshot, and metadata.json.
 * A paused/failed run is persisted with status running/outcome failed so it can
 * be resumed later via `likewater sessions resume <id>`.
 */
export function persistSession(options: PersistSessionOptions): SessionMetadata {
  const env = options.env ?? process.env;
  const { result } = options;
  const sessionId = options.sessionId ?? result.traceId;
  const sessionDir = path.join(sessionsDir(env), sessionId);
  ensureDir(sessionDir);

  const runSessionFile = path.join(result.runDir, "session.json");
  let runSession: SessionState | undefined;
  if (fs.existsSync(runSessionFile)) {
    runSession = SessionStateSchema.parse(JSON.parse(fs.readFileSync(runSessionFile, "utf8")));
  }
  const now = new Date().toISOString();
  const metadataPath = path.join(sessionDir, "metadata.json");
  let previousMetadata: Partial<SessionMetadata> | undefined;
  if (fs.existsSync(metadataPath)) {
    try {
      previousMetadata = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as SessionMetadata;
    } catch {
      previousMetadata = undefined;
    }
  }

  // Workspace snapshot (exclude node_modules and dist).
  const snapshotWorkspaceDir = path.join(sessionDir, "workspace");
  copyWorkspaceSnapshot(result.workspaceDir, snapshotWorkspaceDir);

  // Resumable session state pointing at the snapshot workspace.
  const traceFile = result.tracePath;
  const sessionFile = path.join(sessionDir, "session.json");
  const decision = result.decision ?? runSession?.decision;
  const modelId = decision?.modelId ?? runSession?.modelId ?? "unassigned";
  const harnessId = decision?.harnessId ?? runSession?.harnessId ?? "unassigned";
  const status = runSession?.status ?? "finished";
  const outcome = result.outcome;
  const baseState: SessionState = runSession ?? {
    version: 1,
    traceId: result.traceId,
    taskId: "unknown",
    taskDir: "",
    workspaceDir: snapshotWorkspaceDir,
    modelId,
    harnessId,
    turns: result.turns,
    maxTurns: result.turns,
    messages: [],
    counters: {
      toolCalls: 0,
      toolFailures: 0,
      verificationsPassed: 0,
      verificationsFailed: 0,
      escalations: 0,
    },
    estimate: result.estimate,
    status,
    outcome,
    traceFile,
  };
  const persistedSession: SessionState = SessionStateSchema.parse({
    ...baseState,
    workspaceDir: path.resolve(snapshotWorkspaceDir),
    traceFile: path.resolve(traceFile),
    status,
    outcome,
  });
  writeJsonFileAtomic(sessionFile, persistedSession);
  writeJsonFileAtomic(path.join(sessionDir, "messages.json"), {
    sessionId,
    traceId: result.traceId,
    messages: persistedSession.messages,
  });

  // Copy trace.
  if (fs.existsSync(result.tracePath)) {
    const traceDest = path.join(sessionDir, "trace.jsonl");
    const resolvedSrc = path.resolve(result.tracePath);
    const resolvedDest = path.resolve(traceDest);
    if (resolvedSrc !== resolvedDest) {
      fs.copyFileSync(resolvedSrc, resolvedDest);
    }
  }

  // Report + summary.
  const reportFile = path.join(sessionDir, "report.json");
  if (result.report) {
    writeJsonFileAtomic(reportFile, result.report);
  } else if (fs.existsSync(reportFile)) {
    fs.rmSync(reportFile, { force: true });
  }
  const metadata: SessionMetadata = {
    id: sessionId,
    traceId: result.traceId,
    taskId: persistedSession.taskId,
    createdAt: previousMetadata?.createdAt ?? now,
    updatedAt: now,
    status,
    outcome,
    modelId,
    harnessId,
    turns: result.turns,
    costUsd: result.costUsd,
    estimate: result.estimate,
    actual: {
      turns: result.turns,
      costUsd: result.costUsd,
      latencyMs: result.latencyMs,
    },
    traceFile: path.resolve(traceFile),
    sessionFile,
    workspaceDir: path.resolve(snapshotWorkspaceDir),
    ...(result.report ? { reportFile } : {}),
    summaryFile: path.join(sessionDir, "summary.md"),
  };
  const summary = formatSummary({
    id: sessionId,
    metadata,
    session: persistedSession,
    report: result.report,
  });
  writeTextFile(metadata.summaryFile, summary);
  writeJsonFileAtomic(metadataPath, metadata);
  return metadata;
}

export function listSessionMetadata(env: NodeJS.ProcessEnv = process.env): SessionMetadata[] {
  const root = sessionsDir(env);
  if (!fs.existsSync(root)) return [];
  const entries: SessionMetadata[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metadataPath = path.join(root, entry.name, "metadata.json");
    if (!fs.existsSync(metadataPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as SessionMetadata;
      entries.push({ ...parsed, id: parsed.id ?? entry.name });
    } catch {
      // Skip malformed metadata files.
    }
  }
  return entries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export function findSession(
  idRef: string,
  env: NodeJS.ProcessEnv = process.env,
): SessionMetadata | undefined {
  const root = sessionsDir(env);
  const direct = path.join(root, idRef, "metadata.json");
  if (fs.existsSync(direct)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(direct, "utf8")) as SessionMetadata;
      return { ...parsed, id: parsed.id ?? idRef };
    } catch {
      // Fall through to scan.
    }
  }
  return listSessionMetadata(env).find((entry) => entry.id === idRef || entry.traceId === idRef);
}
