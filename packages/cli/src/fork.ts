import fs from "node:fs";
import path from "node:path";
import {
  dumpYaml,
  generateTraceId,
  loadYamlFile,
  type SessionCounters,
  type SessionMessage,
  type SessionState,
  SessionStateSchema,
  type TaskSpec,
  TaskSpecSchema,
  writeJsonFileAtomic,
  writeTextFile,
} from "@likewater/core";
import { copyWorkspaceSnapshot, type SessionMetadata, sessionsDir } from "./sessions.js";

export interface TruncateResult {
  messages: SessionMessage[];
  /** Number of assistant turns retained (equals the clamped --at value). */
  turns: number;
  /** Total assistant turns available in the source messages. */
  availableTurns: number;
  /** Present when the requested turn was outside [0, availableTurns]. */
  clamped?: { requested: number; effective: number; available: number };
}

/** Count assistant turns (each assistant message represents one completed turn). */
export function countAssistantTurns(messages: SessionMessage[]): number {
  return messages.filter((message) => message.role === "assistant").length;
}

/**
 * Truncate messages at the end of the Nth assistant turn.
 * Keeps every message through the Nth assistant message plus the contiguous
 * tool result messages that immediately follow it. Turn 0 keeps only the leading
 * non-assistant messages (e.g. the initial user prompt).
 */
export function truncateMessagesAtTurn(messages: SessionMessage[], turn: number): SessionMessage[] {
  if (turn <= 0) {
    const out: SessionMessage[] = [];
    for (const message of messages) {
      if (message.role === "assistant") break;
      out.push({ ...message });
    }
    return out;
  }
  const out: SessionMessage[] = [];
  let assistants = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    out.push({ ...message });
    if (message.role !== "assistant") continue;
    assistants += 1;
    if (assistants < turn) continue;
    let j = i + 1;
    while (j < messages.length && messages[j]!.role === "tool") {
      out.push({ ...messages[j]! });
      j += 1;
    }
    break;
  }
  return out;
}

/** Clamp a requested turn to the available assistant turns and truncate messages. */
export function truncateMessagesForTurn(
  messages: SessionMessage[],
  requested: number,
): TruncateResult {
  const availableTurns = countAssistantTurns(messages);
  const effective = Math.min(Math.max(requested, 0), availableTurns);
  return {
    messages: truncateMessagesAtTurn(messages, effective),
    turns: effective,
    availableTurns,
    ...(effective !== requested
      ? { clamped: { requested, effective, available: availableTurns } }
      : {}),
  };
}

function recomputeCounters(messages: SessionMessage[]): SessionCounters {
  let toolCalls = 0;
  let toolFailures = 0;
  for (const message of messages) {
    if (message.role !== "tool") continue;
    toolCalls += 1;
    if (message.content.startsWith("ERROR:")) toolFailures += 1;
  }
  return {
    toolCalls,
    toolFailures,
    verificationsPassed: 0,
    verificationsFailed: 0,
    escalations: 0,
  };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function shortId(id: string): string {
  const sanitized = id.replace(/[^a-zA-Z0-9._-]/g, "-");
  return sanitized.slice(0, 12) || "session";
}

export interface CreateForkSessionOptions {
  source: SessionState;
  sourceId: string;
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  /** Truncate messages at this turn; omitted copies all messages as-is. */
  atTurn?: number;
  modelId?: string;
  harnessId?: string;
  /** Replacement task input; materialized as a task copy under the new session dir. */
  text?: string;
}

export interface ForkSessionInfo {
  id: string;
  traceId: string;
  sessionDir: string;
  sessionFile: string;
  metadataFile: string;
  session: SessionState;
  metadata: SessionMetadata;
  clamped?: { requested: number; effective: number; available: number };
}

/**
 * Create a forked session directory from an existing session. Only reads the
 * source session files; all writes target the new session directory.
 */
export function createForkSession(options: CreateForkSessionOptions): ForkSessionInfo {
  const env = options.env ?? process.env;
  const { source, sourceId, rootDir } = options;
  if (!source.estimate || !source.decision) {
    throw new Error(
      `Session ${sourceId} is missing estimate/decision and cannot be forked/resumed.`,
    );
  }

  const newId = generateTraceId(`fork-${shortId(sourceId)}`);
  const newTraceId = generateTraceId("run");
  const newSessionDir = path.join(sessionsDir(env), newId);
  const newSessionFile = path.join(newSessionDir, "session.json");
  const metadataFile = path.join(newSessionDir, "metadata.json");
  const newWorkspaceDir = path.join(newSessionDir, "workspace");
  const date = new Date().toISOString().slice(0, 10);
  const newTraceFile = path.join(rootDir, "traces", date, `${newTraceId}.jsonl`);

  let messages: SessionMessage[];
  let turns: number;
  let counters: SessionCounters;
  let clamped: { requested: number; effective: number; available: number } | undefined;
  if (options.atTurn !== undefined) {
    const truncated = truncateMessagesForTurn(source.messages, options.atTurn);
    messages = truncated.messages;
    turns = truncated.turns;
    counters = recomputeCounters(messages);
    clamped = truncated.clamped;
  } else {
    messages = source.messages.map((message) => ({ ...message }));
    turns = source.turns;
    counters = { ...source.counters };
  }

  // Workspace snapshot copy (excludes node_modules/dist; snapshot normally has none).
  const sourceWorkspace = path.resolve(source.workspaceDir);
  const fallbackWorkspace = path.join(sessionsDir(env), sourceId, "workspace");
  const workspaceToCopy = fs.existsSync(sourceWorkspace) ? sourceWorkspace : fallbackWorkspace;
  copyWorkspaceSnapshot(workspaceToCopy, newWorkspaceDir);

  // Task directory: reuse the original unless --text requires a modified copy.
  let taskDir = path.resolve(source.taskDir);
  if (options.text !== undefined) {
    if (options.text.trim().length === 0) {
      throw new Error("--text requires a non-empty task description");
    }
    const sourceTaskFile = path.join(source.taskDir, "task.yaml");
    if (!fs.existsSync(sourceTaskFile)) {
      throw new Error(`Cannot fork with --text: task file not found at ${sourceTaskFile}`);
    }
    const originalTask = TaskSpecSchema.parse(loadYamlFile<unknown>(sourceTaskFile));
    const updatedTask: TaskSpec = TaskSpecSchema.parse({ ...originalTask, input: options.text });
    const taskCopyDir = path.join(newSessionDir, "task");
    copyWorkspaceSnapshot(source.taskDir, taskCopyDir);
    writeTextFile(path.join(taskCopyDir, "task.yaml"), dumpYaml(updatedTask));
    taskDir = path.resolve(taskCopyDir);
  }

  const newModelId = options.modelId ?? source.modelId ?? source.decision.modelId;
  const newHarnessId = options.harnessId ?? source.harnessId ?? source.decision.harnessId;
  const decision = cloneJson(source.decision);
  if (options.modelId !== undefined) {
    decision.modelId = options.modelId;
    decision.reasons = [...decision.reasons, `fork: model override ${options.modelId}`];
  }
  if (options.harnessId !== undefined) {
    decision.harnessId = options.harnessId;
    decision.reasons = [...decision.reasons, `fork: harness override ${options.harnessId}`];
  }
  const estimate = cloneJson(source.estimate);

  // The forked workspace is a snapshot copy of the source workspace (with .git
  // excluded), so its provenance mode is "copy" while retaining the original
  // origin/baseline links for traceability.
  const sourceOrigin = source.workspaceOrigin;
  const forkedOrigin = sourceOrigin
    ? {
        mode: "copy" as const,
        workspaceDir: path.resolve(newWorkspaceDir),
        sourceWorkspaceDir: sourceWorkspace,
        ...(sourceOrigin.originWorkspaceDir
          ? { originWorkspaceDir: sourceOrigin.originWorkspaceDir }
          : {}),
        ...(sourceOrigin.baseCommit ? { baseCommit: sourceOrigin.baseCommit } : {}),
        ...(sourceOrigin.sourceDirty !== undefined
          ? { sourceDirty: sourceOrigin.sourceDirty }
          : {}),
      }
    : undefined;
  const newSession: SessionState = SessionStateSchema.parse({
    version: 1,
    traceId: newTraceId,
    taskId: source.taskId,
    taskDir,
    workspaceDir: path.resolve(newWorkspaceDir),
    ...(forkedOrigin ? { workspaceOrigin: forkedOrigin } : {}),
    modelId: newModelId,
    harnessId: newHarnessId,
    turns,
    maxTurns: source.maxTurns,
    messages,
    counters,
    estimate,
    decision,
    status: "running",
    traceFile: path.resolve(newTraceFile),
  });

  const now = new Date().toISOString();
  const metadata: SessionMetadata = {
    id: newId,
    traceId: newTraceId,
    taskId: newSession.taskId,
    createdAt: now,
    updatedAt: now,
    status: "running",
    modelId: newModelId,
    harnessId: newHarnessId,
    turns,
    costUsd: 0,
    estimate,
    traceFile: path.resolve(newTraceFile),
    sessionFile: newSessionFile,
    workspaceDir: path.resolve(newWorkspaceDir),
    ...(forkedOrigin ? { workspaceOrigin: forkedOrigin } : {}),
    summaryFile: path.join(newSessionDir, "summary.md"),
  };

  writeJsonFileAtomic(newSessionFile, newSession);
  // Snapshot of the forked baseline (pre-run), useful for inspecting what was forked.
  writeJsonFileAtomic(path.join(newSessionDir, "fork.json"), newSession);
  writeJsonFileAtomic(path.join(newSessionDir, "messages.json"), {
    sessionId: newId,
    traceId: newTraceId,
    messages: newSession.messages,
  });
  writeJsonFileAtomic(metadataFile, metadata);

  return {
    id: newId,
    traceId: newTraceId,
    sessionDir: newSessionDir,
    sessionFile: newSessionFile,
    metadataFile,
    session: newSession,
    metadata,
    ...(clamped ? { clamped } : {}),
  };
}
