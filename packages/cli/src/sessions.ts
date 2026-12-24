import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExecutionReport,
  ReportSummaryExtra,
  RunResult,
  SessionState,
  TaskEstimate,
  WorkspaceOrigin,
} from "@likewater/core";
import {
  ensureDir,
  formatReportSummary,
  SessionStateSchema,
  writeJsonFileAtomic,
  writeTextFile,
} from "@likewater/core";

const EXCLUDED_DIRS = new Set(["node_modules", "dist", ".git"]);

export interface SessionMetadata {
  id: string;
  traceId: string;
  taskId: string;
  createdAt: string;
  updatedAt: string;
  status: string;
  outcome?: string;
  pauseReason?: string;
  modelId: string;
  harnessId: string;
  turns: number;
  costUsd: number;
  estimate?: TaskEstimate;
  actual?: { turns: number; costUsd: number; latencyMs: number };
  traceFile: string;
  sessionFile: string;
  workspaceDir: string;
  /** Workspace provenance (mode, origin, git baseline) for the run. */
  workspaceOrigin?: WorkspaceOrigin;
  reportFile?: string;
  summaryFile: string;
  /** Working directory recorded by ACP session/new (optional). */
  cwd?: string;
  /** Optional session title set via ACP session/title. */
  title?: string;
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

/** Human-readable status label: paused sessions show their pause reason. */
export function formatSessionStatus(status: string, pauseReason?: string): string {
  if (status === "paused") return pauseReason ? `paused(${pauseReason})` : "paused";
  return status;
}

function formatSessionHeader(input: {
  id: string;
  metadata: SessionMetadata;
  session: SessionState;
}): string[] {
  const { id, metadata, session } = input;
  const pauseReason = metadata.pauseReason ?? session.pauseReason;
  const statusLabel = formatSessionStatus(metadata.status, pauseReason);
  const lines = [
    `# Session Summary: ${id}`,
    "",
    `- task: ${metadata.taskId}`,
    `- status: ${statusLabel}`,
    `- outcome: ${metadata.outcome ?? session.outcome ?? "unknown"}`,
    `- model: ${metadata.modelId}`,
    `- harness: ${metadata.harnessId}`,
    `- turns: ${metadata.turns}`,
    `- costUsd: ${metadata.costUsd}`,
    `- trace: ${metadata.traceFile}`,
    `- workspace: ${metadata.workspaceDir}`,
    ...(metadata.workspaceOrigin
      ? [
          `- workspaceMode: ${metadata.workspaceOrigin.mode}`,
          ...(metadata.workspaceOrigin.originWorkspaceDir
            ? [`- workspaceOrigin: ${metadata.workspaceOrigin.originWorkspaceDir}`]
            : []),
          ...(metadata.workspaceOrigin.baseCommit
            ? [`- baseCommit: ${metadata.workspaceOrigin.baseCommit}`]
            : []),
          ...(metadata.workspaceOrigin.baseSnapshot
            ? [`- baseSnapshot: ${metadata.workspaceOrigin.baseSnapshot}`]
            : []),
        ]
      : []),
    `- session: ${metadata.sessionFile}`,
    ...(metadata.status === "paused" ? [`- resume: likewater sessions resume ${id}`] : []),
    "",
  ];
  return lines;
}

function formatSummary(input: {
  id: string;
  metadata: SessionMetadata;
  session: SessionState;
  report?: ExecutionReport;
  extra?: ReportSummaryExtra;
}): string {
  const { id, metadata, session, report } = input;
  if (report) {
    const header = formatSessionHeader({ id, metadata, session }).join("\n");
    const body = formatReportSummary(report, {
      traceId: metadata.traceId,
      traceFile: metadata.traceFile,
      ...input.extra,
    });
    return `${header}\n${body}`;
  }
  const lines: string[] = formatSessionHeader({ id, metadata, session });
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
  lines.push("");
  return lines.join("\n");
}

function tokensFromEvents(events: RunResult["events"]): ReportSummaryExtra["tokens"] {
  let input = 0;
  let output = 0;
  let saw = false;
  for (const event of events) {
    if (event.type !== "model.called") continue;
    saw = true;
    input += event.tokens.input;
    output += event.tokens.output;
  }
  return saw ? { input, output, total: input + output } : undefined;
}

export interface PersistSessionOptions {
  /** Run result from pipeline.run. */
  result: RunResult;
  /** Home directory containing sessions/ (defaults to LW_HOME or ~/.likewater). */
  env?: NodeJS.ProcessEnv;
  /** Override the session id (defaults to result.traceId). */
  sessionId?: string;
  /** Working directory recorded by ACP session/new (preserved in metadata). */
  cwd?: string;
  /** Optional session title (preserved in metadata). */
  title?: string;
}

/**
 * Persist a completed/interrupted run into `<LW_HOME or ~/.likewater>/sessions/<id>/`.
 * Writes session.json (resumable SessionState), trace.jsonl, messages.json,
 * report.json, summary.md, workspace/ snapshot, and metadata.json.
 * A run that exhausts maxTurns is persisted with `status: "paused"`,
 * `pauseReason: "max-turns"` and `outcome: "failed"` so it stays consistent
 * with trace/report/metadata and can be resumed via `likewater sessions resume <id>`.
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

  // Workspace snapshot (exclude node_modules and dist). In-place runs mutate the
  // real target directory, so keep pointing at it instead of copying a snapshot.
  const inPlace = result.workspaceMode === "inPlace";
  const snapshotWorkspaceDir = inPlace
    ? path.resolve(result.workspaceDir)
    : path.join(sessionDir, "workspace");
  if (!inPlace) {
    copyWorkspaceSnapshot(result.workspaceDir, snapshotWorkspaceDir);
  }

  // Resumable session state pointing at the snapshot workspace.
  const traceFile = result.tracePath;
  const sessionFile = path.join(sessionDir, "session.json");
  const decision = result.decision ?? runSession?.decision;
  const modelId = decision?.modelId ?? runSession?.modelId ?? "unassigned";
  const harnessId = decision?.harnessId ?? runSession?.harnessId ?? "unassigned";
  const status = runSession?.status ?? "finished";
  const outcome = result.outcome;
  const pauseReason = status === "paused" ? runSession?.pauseReason : undefined;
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
  const runOrigin: WorkspaceOrigin | undefined =
    result.workspaceOrigin ?? runSession?.workspaceOrigin;
  // In-place runs keep pointing at the real target; copy/worktree runs persist
  // a snapshot copy (node_modules/dist/.git excluded), so the persisted session
  // workspace is a plain copy while retaining origin/baseline provenance.
  const workspaceOrigin: WorkspaceOrigin | undefined = runOrigin
    ? inPlace
      ? {
          ...runOrigin,
          workspaceDir: path.resolve(snapshotWorkspaceDir),
        }
      : {
          ...runOrigin,
          workspaceDir: path.resolve(snapshotWorkspaceDir),
          runWorkspaceDir: path.resolve(result.workspaceDir),
        }
    : undefined;
  const persistedSession: SessionState = SessionStateSchema.parse({
    ...baseState,
    workspaceDir: path.resolve(snapshotWorkspaceDir),
    ...(workspaceOrigin ? { workspaceOrigin } : {}),
    traceFile: path.resolve(traceFile),
    status,
    outcome,
    ...(pauseReason ? { pauseReason } : {}),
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

  // Report + summary (+ git diff summary when the run workspace is a repo).
  const reportFile = path.join(sessionDir, "report.json");
  if (result.report) {
    writeJsonFileAtomic(reportFile, result.report);
  } else if (fs.existsSync(reportFile)) {
    fs.rmSync(reportFile, { force: true });
  }
  const diffFile = path.join(sessionDir, "workspace-diff.json");
  if (result.report?.workspaceDiff?.available) {
    writeJsonFileAtomic(diffFile, result.report.workspaceDiff);
  } else if (fs.existsSync(diffFile)) {
    fs.rmSync(diffFile, { force: true });
  }
  const metadata: SessionMetadata = {
    id: sessionId,
    traceId: result.traceId,
    taskId: persistedSession.taskId,
    createdAt: previousMetadata?.createdAt ?? now,
    updatedAt: now,
    status,
    outcome,
    ...(pauseReason ? { pauseReason } : {}),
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
    ...(workspaceOrigin ? { workspaceOrigin } : {}),
    ...(result.report ? { reportFile } : {}),
    summaryFile: path.join(sessionDir, "summary.md"),
    ...((options.cwd ?? previousMetadata?.cwd)
      ? { cwd: options.cwd ?? previousMetadata?.cwd }
      : {}),
    ...((options.title ?? previousMetadata?.title)
      ? { title: options.title ?? previousMetadata?.title }
      : {}),
  };
  const summary = formatSummary({
    id: sessionId,
    metadata,
    session: persistedSession,
    report: result.report,
    extra: {
      traceId: result.traceId,
      traceFile: path.resolve(traceFile),
      tokens: tokensFromEvents(result.events),
    },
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
