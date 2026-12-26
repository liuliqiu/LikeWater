import type {
  ExecutionReport,
  ModelMessage,
  RunResult,
  SessionMessage,
  TaskEstimate,
  TraceEvent,
  UiEvent,
} from "@likewater/core";
import { truncateVisible } from "./tui.js";

export type ToolStatus = "awaiting-approval" | "running" | "success" | "failed" | "rejected";

export interface ToolRowState {
  id: string;
  name: string;
  target: string;
  argsSummary: string;
  argsValue?: unknown;
  status: ToolStatus;
  startedAt?: number;
  endedAt?: number;
  elapsedMs?: number;
  output?: string;
  error?: string;
  diffAdded?: number;
  diffRemoved?: number;
  exitCode?: number | null;
  rejectedReason?: string;
}

export type NoticeTone = "info" | "warn" | "error" | "success";

export interface NoticeState {
  id: string;
  text: string;
  tone: NoticeTone;
}

export interface VerificationState {
  pass: boolean;
  checks: Array<{ type: string; pass: boolean; detail?: string; logPath?: string }>;
}

export interface RunCardState {
  status: "estimating" | "dispatched" | "running" | "completed" | "aborted" | "failed";
  estimate?: TaskEstimate;
  decision?: { modelId: string; harnessId: string; reasons: string[] };
  actual?: { costUsd: number; turns: number; latencyMs: number };
  outcome?: string;
  verification?: VerificationState;
  report?: ExecutionReport;
  sessionId?: string;
}

export interface TurnState {
  id: string;
  user: string;
  /** True for local system/command messages (rendered as compact system lines). */
  system?: boolean;
  card: RunCardState;
  answer: string;
  answerStatus: "pending" | "streaming" | "complete";
  tools: ToolRowState[];
  notices: NoticeState[];
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface HeaderState {
  rootDir: string;
  branch?: string;
  selectedModel?: string;
  selectedHarness?: string;
  lastModelId?: string;
  lastHarnessId?: string;
  autoApprove: boolean;
  color: boolean;
  sessionId?: string;
  outcome?: string;
  turns: number;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  contextPct: number;
  elapsedMs: number;
  bgCount: number;
  budgetUsd?: number;
}

export interface ApprovalState {
  toolName: string;
  args: unknown;
  argsSummary: string;
  toolCallId?: string;
  sideEffect?: string;
  workspaceDir?: string;
  requestedAt: number;
}

export interface ScrollState {
  following: boolean;
  offset: number;
  hasNewOutput: boolean;
}

export type OverlayState =
  | { kind: "report"; report?: ExecutionReport; traceId?: string; sessionId?: string }
  | { kind: "help" }
  | { kind: "sessions" }
  | { kind: "model" }
  | { kind: "harness" }
  | { kind: "menu"; title: string; lines: string[] };

export interface WorkbenchState {
  width: number;
  height: number;
  now: number;
  turns: TurnState[];
  activeTurnId?: string;
  running: boolean;
  queue: string[];
  approval?: ApprovalState;
  overlay?: OverlayState;
  scroll: ScrollState;
  header: HeaderState;
  composerText: string;
  allowAllForTask: boolean;
  detailsExpanded: boolean;
  lastReport?: ExecutionReport;
}

export type ApprovalDecision = "once" | "all" | "deny";

export type WorkbenchAction =
  | { type: "resize"; width: number; height: number }
  | { type: "tick"; now: number }
  | { type: "submit"; text: string; now: number }
  | { type: "queue.withdraw"; index?: number }
  | { type: "run.start"; text: string; now: number }
  | { type: "run.event"; event: TraceEvent }
  | { type: "ui.event"; event: UiEvent; now?: number }
  | {
      type: "run.finish";
      result?: RunResult;
      error?: string;
      sessionId?: string;
      now: number;
    }
  | { type: "approval.request"; request: ApprovalState }
  | { type: "approval.decision"; decision: ApprovalDecision }
  | { type: "scroll"; action: "up" | "down" | "pageUp" | "pageDown" | "top" | "bottom" | "end" }
  | { type: "toggle.details"; id?: string }
  | { type: "notice"; text: string; tone?: NoticeTone }
  | { type: "header.patch"; patch: Partial<HeaderState> }
  | { type: "overlay.open"; overlay: OverlayState }
  | { type: "overlay.close" }
  | { type: "auto"; enabled?: boolean }
  | { type: "selection"; model?: string | null; harness?: string | null }
  | {
      type: "hydrate";
      turns: TurnState[];
      sessionId?: string;
      outcome?: string;
      turnsCount?: number;
      costUsd?: number;
      modelId?: string;
      harnessId?: string;
      report?: ExecutionReport;
      estimate?: TaskEstimate;
      now?: number;
    }
  | { type: "queue.push"; text: string }
  | { type: "queue.clear" }
  | { type: "system.answer"; user: string; answer: string; now: number };

export interface WorkbenchInit {
  rootDir: string;
  branch?: string;
  model?: string;
  harness?: string;
  autoApprove?: boolean;
  color?: boolean;
  sessionId?: string;
  width?: number;
  height?: number;
  now?: number;
  budgetUsd?: number;
  bgCount?: number;
}

let turnCounter = 0;

function nextTurnId(now: number): string {
  turnCounter += 1;
  return `turn-${now}-${turnCounter}`;
}

export function createWorkbenchState(init: WorkbenchInit): WorkbenchState {
  const now = init.now ?? Date.now();
  return {
    width: init.width ?? 100,
    height: init.height ?? 30,
    now,
    turns: [],
    running: false,
    queue: [],
    scroll: { following: true, offset: 0, hasNewOutput: false },
    header: {
      rootDir: init.rootDir,
      ...(init.branch ? { branch: init.branch } : {}),
      ...(init.model ? { selectedModel: init.model } : {}),
      ...(init.harness ? { selectedHarness: init.harness } : {}),
      autoApprove: init.autoApprove ?? false,
      color: init.color ?? true,
      ...(init.sessionId ? { sessionId: init.sessionId } : {}),
      turns: 0,
      costUsd: 0,
      tokensIn: 0,
      tokensOut: 0,
      contextPct: 0,
      elapsedMs: 0,
      bgCount: init.bgCount ?? 0,
      ...(init.budgetUsd !== undefined ? { budgetUsd: init.budgetUsd } : {}),
    },
    composerText: "",
    allowAllForTask: false,
    detailsExpanded: false,
  };
}

function activeTurn(state: WorkbenchState): TurnState | undefined {
  if (!state.activeTurnId) return state.turns[state.turns.length - 1];
  return state.turns.find((turn) => turn.id === state.activeTurnId);
}

function cloneState(state: WorkbenchState): WorkbenchState {
  return {
    ...state,
    turns: state.turns.map((turn) => ({
      ...turn,
      card: { ...turn.card },
      tools: turn.tools.map((tool) => ({ ...tool })),
      notices: [...turn.notices],
    })),
    queue: [...state.queue],
    scroll: { ...state.scroll },
    header: { ...state.header },
  };
}

function appendNotice(
  turn: TurnState | undefined,
  text: string,
  tone: NoticeTone,
  now: number,
): void {
  if (!turn) return;
  if (turn.notices.some((notice) => notice.text === text)) return;
  turn.notices.push({ id: `notice-${now}-${turn.notices.length}`, text, tone });
}

function parseArgsValue(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export interface DiffStats {
  added: number;
  removed: number;
}

export function diffStatsForTool(name: string, argsValue: unknown): DiffStats | undefined {
  const args = parseArgsValue(argsValue);
  if (!args) return undefined;
  if (name === "write_file") {
    const content = asString(args.content);
    if (content === undefined) return undefined;
    const added = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    return { added, removed: 0 };
  }
  if (name === "edit_file") {
    const oldString = asString(args.old_string);
    const newString = asString(args.new_string);
    if (oldString === undefined || newString === undefined) return undefined;
    const added = newString.length === 0 ? 0 : newString.split(/\r?\n/).length;
    const removed = oldString.length === 0 ? 0 : oldString.split(/\r?\n/).length;
    return { added, removed };
  }
  return undefined;
}

export function toolTarget(name: string, argsValue: unknown, argsSummary: string): string {
  const args = parseArgsValue(argsValue);
  if (args) {
    const target =
      asString(args.path) ??
      asString(args.file) ??
      asString(args.cmd) ??
      asString(args.command) ??
      asString(args.paths);
    if (target) return target;
    if (name === "glob") {
      const pattern = asString(args.pattern);
      if (pattern) return pattern;
    }
    if (name === "grep") {
      const pattern = asString(args.pattern);
      if (pattern) return pattern;
    }
  }
  const trimmed = argsSummary.trim();
  return trimmed.length > 48 ? `${trimmed.slice(0, 48)}…` : trimmed;
}

function exitCodeFrom(
  output: string | undefined,
  error: string | undefined,
): number | null | undefined {
  if (output) {
    const match = /\[exit code (-?\d+)\]/.exec(output);
    if (match) return Number(match[1]);
    const exitMatch = /\[exit (-?\d+)\]/.exec(output);
    if (exitMatch) return Number(exitMatch[1]);
  }
  if (error) {
    const match = /^exit (-?\d+)$/.exec(error.trim());
    if (match) return Number(match[1]);
    if (error === "timeout") return null;
  }
  return undefined;
}

function applyModelCalled(state: WorkbenchState, event: TraceEvent): void {
  if (event.type !== "model.called") return;
  state.header.tokensIn += event.tokens.input;
  state.header.tokensOut += event.tokens.output;
  state.header.costUsd += event.costUsd;
}

function applyTraceEvent(state: WorkbenchState, event: TraceEvent): void {
  const turn = activeTurn(state);
  switch (event.type) {
    case "run.started": {
      if (turn) turn.card.status = turn.card.decision ? "running" : "estimating";
      break;
    }
    case "estimate.produced": {
      if (turn) turn.card.estimate = event.estimate;
      break;
    }
    case "dispatch.decided": {
      if (turn) {
        turn.card.decision = {
          modelId: event.decision.modelId,
          harnessId: event.decision.harnessId,
          reasons: event.decision.reasons,
        };
        turn.card.status = "running";
        state.header.lastModelId = event.decision.modelId;
        state.header.lastHarnessId = event.decision.harnessId;
      }
      break;
    }
    case "turn.started": {
      state.header.turns = Math.max(state.header.turns, event.turn);
      break;
    }
    case "model.called": {
      applyModelCalled(state, event);
      break;
    }
    case "context.checked": {
      state.header.contextPct = Math.round(event.ratio * 100);
      break;
    }
    case "model.retry": {
      appendNotice(
        turn,
        `model retry ${event.modelId} attempt ${event.attempt} in ${Math.round(event.delayMs)}ms: ${event.reason}`,
        "warn",
        state.now,
      );
      break;
    }
    case "budget.warning": {
      appendNotice(
        turn,
        `budget warning ${Math.round(event.threshold * 100)}%: $${event.spentUsd.toFixed(4)} / $${event.limitUsd.toFixed(4)}`,
        "warn",
        state.now,
      );
      break;
    }
    case "budget.wrapup": {
      appendNotice(turn, "budget wrap-up: tools disabled for final turn", "warn", state.now);
      break;
    }
    case "budget.exceeded": {
      appendNotice(
        turn,
        `budget exceeded (${event.kind}): ${event.actual} > ${event.limit}`,
        "error",
        state.now,
      );
      break;
    }
    case "context.compacted": {
      appendNotice(
        turn,
        `context compacted (${event.chunks} chunks, ratio ${event.ratio})`,
        "info",
        state.now,
      );
      break;
    }
    case "escalated": {
      appendNotice(
        turn,
        `model escalated ${event.fromModelId} -> ${event.toModelId}: ${event.reason}`,
        "warn",
        state.now,
      );
      break;
    }
    case "verification.result": {
      if (turn) turn.card.verification = { pass: event.pass, checks: event.checks };
      break;
    }
    case "report.produced": {
      if (turn) turn.card.report = event.report;
      state.lastReport = event.report;
      break;
    }
    case "run.finished": {
      if (turn) {
        turn.card.outcome = event.outcome;
        turn.card.status =
          event.outcome === "success" || event.outcome === "escalated-success"
            ? "completed"
            : event.outcome === "failed"
              ? "failed"
              : event.outcome === "aborted"
                ? "aborted"
                : turn.card.status;
      }
      state.header.outcome = event.outcome;
      state.header.costUsd = event.costUsd;
      state.header.elapsedMs = event.latencyMs;
      if (event.turns !== undefined) state.header.turns = event.turns;
      break;
    }
    case "tool.rejected": {
      const row = findOrCreateToolRow(turn, {
        id: event.toolCallId ?? `trace-${event.name}-${turn?.tools.length ?? 0}`,
        name: event.name,
        argsSummary: event.args ?? "",
        argsValue: event.args,
      });
      if (row) {
        row.status = "rejected";
        row.rejectedReason = event.reason;
        row.error = event.reason;
        row.endedAt = state.now;
      }
      break;
    }
    case "tool.called": {
      const row = findOrCreateToolRow(turn, {
        id: event.toolCallId ?? `trace-${event.name}-${turn?.tools.length ?? 0}`,
        name: event.name,
        argsSummary: event.args,
        argsValue: event.args,
      });
      if (row) {
        row.status = event.ok ? "success" : "failed";
        row.elapsedMs = event.latencyMs;
        row.endedAt = state.now;
        if (!event.ok && event.error) row.error = event.error;
        if (event.output) row.output = event.output;
      }
      break;
    }
    default:
      break;
  }
}

function findOrCreateToolRow(
  turn: TurnState | undefined,
  seed: { id: string; name: string; argsSummary: string; argsValue?: unknown },
): ToolRowState | undefined {
  if (!turn) return undefined;
  const existing = turn.tools.find((tool) => tool.id === seed.id);
  if (existing) return existing;
  const target = toolTarget(seed.name, seed.argsValue, seed.argsSummary);
  const stats = diffStatsForTool(seed.name, seed.argsValue);
  turn.tools.push({
    id: seed.id,
    name: seed.name,
    target,
    argsSummary: seed.argsSummary,
    argsValue: seed.argsValue,
    status: "running",
    ...(stats ? { diffAdded: stats.added, diffRemoved: stats.removed } : {}),
  });
  return turn.tools[turn.tools.length - 1];
}

function applyUiEvent(state: WorkbenchState, event: UiEvent, now: number): void {
  const turn = activeTurn(state);
  if (!turn) return;
  switch (event.type) {
    case "assistant.call.started": {
      turn.answer = "";
      turn.answerStatus = "pending";
      break;
    }
    case "assistant.delta": {
      turn.answer += event.text;
      turn.answerStatus = "streaming";
      break;
    }
    case "assistant.reset": {
      turn.answer = "";
      turn.answerStatus = "pending";
      break;
    }
    case "assistant.completed": {
      if (!event.streamed && event.text.trim().length > 0) {
        turn.answer = event.text;
      } else if (event.text.trim().length > 0 && turn.answer.trim().length === 0) {
        turn.answer = event.text;
      }
      turn.answerStatus = "complete";
      break;
    }
    case "tool.approval.requested": {
      const id = event.toolCallId ?? `approval-${event.toolName}-${turn.tools.length}`;
      const existing = turn.tools.find((tool) => tool.id === id);
      const stats = diffStatsForTool(event.toolName, event.args);
      const target = toolTarget(event.toolName, event.args, event.argsSummary);
      // Auto-approval (header AUTO or allow-all for this task) never shows a panel.
      const auto = state.header.autoApprove || state.allowAllForTask;
      const initialStatus: ToolStatus = auto ? "running" : "awaiting-approval";
      if (existing) {
        existing.status = initialStatus;
        existing.argsValue = event.args;
        existing.target = target;
        if (auto && existing.startedAt === undefined) existing.startedAt = now;
      } else {
        turn.tools.push({
          id,
          name: event.toolName,
          target,
          argsSummary: event.argsSummary,
          argsValue: event.args,
          status: initialStatus,
          ...(auto ? { startedAt: now } : {}),
          ...(stats ? { diffAdded: stats.added, diffRemoved: stats.removed } : {}),
        });
      }
      if (auto) {
        state.approval = undefined;
      } else {
        state.approval = {
          toolName: event.toolName,
          args: event.args,
          argsSummary: event.argsSummary,
          ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
          ...(event.sideEffect ? { sideEffect: event.sideEffect } : {}),
          ...(event.workspaceDir ? { workspaceDir: event.workspaceDir } : {}),
          requestedAt: now,
        };
      }
      break;
    }
    case "tool.approval.resolved": {
      if (
        !state.approval ||
        state.approval.toolCallId === event.toolCallId ||
        state.approval.toolName === event.toolName
      ) {
        state.approval = undefined;
      }
      if (!event.approved) {
        const row = turn.tools.find(
          (tool) => tool.id === (event.toolCallId ?? "") && tool.name === event.toolName,
        );
        if (row && row.status === "awaiting-approval") {
          row.status = "rejected";
          row.rejectedReason = "user-denied";
          row.error = "user-denied";
          row.endedAt = now;
        }
      }
      break;
    }
    case "tool.started": {
      const id = event.toolCallId ?? `tool-${event.name}-${turn.tools.length}`;
      const seedValue =
        event.argsValue ??
        (() => {
          try {
            return JSON.parse(event.args) as unknown;
          } catch {
            return event.args;
          }
        })();
      const row = findOrCreateToolRow(turn, {
        id,
        name: event.name,
        argsSummary: event.argsSummary,
        argsValue: seedValue,
      });
      if (row) {
        row.status = "running";
        row.startedAt = now;
        row.argsValue = seedValue;
        const stats = diffStatsForTool(event.name, seedValue);
        if (stats) {
          row.diffAdded = stats.added;
          row.diffRemoved = stats.removed;
        }
      }
      break;
    }
    case "tool.finished": {
      const id = event.toolCallId ?? `tool-${event.name}`;
      const seedValue =
        event.argsValue ??
        (() => {
          try {
            return JSON.parse(event.args) as unknown;
          } catch {
            return event.args;
          }
        })();
      let row = turn.tools.find((tool) => tool.id === id);
      if (!row) {
        row = findOrCreateToolRow(turn, {
          id,
          name: event.name,
          argsSummary: event.argsSummary,
          argsValue: seedValue,
        });
      }
      if (row) {
        row.endedAt = now;
        row.elapsedMs = event.latencyMs;
        if (event.output !== undefined) row.output = event.output;
        if (event.error === "user-denied") {
          row.status = "rejected";
          row.rejectedReason = "user-denied";
          row.error = "user-denied";
        } else if (event.ok) {
          row.status = "success";
        } else {
          row.status = "failed";
          if (event.error) row.error = event.error;
        }
        const stats = diffStatsForTool(event.name, seedValue);
        if (stats) {
          row.diffAdded = stats.added;
          row.diffRemoved = stats.removed;
        }
        if (event.name === "run_command") {
          const code = exitCodeFrom(event.output, event.error);
          if (code !== undefined) row.exitCode = code;
        }
      }
      break;
    }
    default:
      break;
  }
}

function summarizeEvents(events: TraceEvent[]): {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  contextPct: number;
  turns: number;
  outcome?: string;
  elapsedMs: number;
} {
  let tokensIn = 0;
  let tokensOut = 0;
  let costUsd = 0;
  let contextPct = 0;
  let turns = 0;
  let outcome: string | undefined;
  let elapsedMs = 0;
  for (const event of events) {
    if (event.type === "model.called") {
      tokensIn += event.tokens.input;
      tokensOut += event.tokens.output;
      costUsd += event.costUsd;
    } else if (event.type === "context.checked") {
      contextPct = Math.round(event.ratio * 100);
    } else if (event.type === "turn.started") {
      turns = Math.max(turns, event.turn);
    } else if (event.type === "run.finished") {
      outcome = event.outcome;
      elapsedMs = event.latencyMs;
      if (event.turns !== undefined) turns = event.turns;
      costUsd = event.costUsd;
    }
  }
  return {
    tokensIn,
    tokensOut,
    costUsd,
    contextPct,
    turns,
    ...(outcome ? { outcome } : {}),
    elapsedMs,
  };
}

export function workbenchReducer(state: WorkbenchState, action: WorkbenchAction): WorkbenchState {
  switch (action.type) {
    case "resize": {
      const next = cloneState(state);
      next.width = action.width;
      next.height = action.height;
      return next;
    }
    case "tick": {
      return { ...state, now: action.now };
    }
    case "submit": {
      const next = cloneState(state);
      const text = action.text.trim();
      if (text.length === 0) return next;
      if (next.running) {
        next.queue.push(text);
        return next;
      }
      const turn: TurnState = {
        id: nextTurnId(action.now),
        user: text,
        card: { status: "estimating" },
        answer: "",
        answerStatus: "pending",
        tools: [],
        notices: [],
        startedAt: action.now,
      };
      next.turns.push(turn);
      next.activeTurnId = turn.id;
      next.running = true;
      next.now = action.now;
      next.allowAllForTask = false;
      next.scroll = { ...next.scroll, hasNewOutput: next.scroll.following ? false : true };
      return next;
    }
    case "queue.push": {
      const next = cloneState(state);
      next.queue.push(action.text);
      return next;
    }
    case "queue.withdraw": {
      const next = cloneState(state);
      if (next.queue.length === 0) return next;
      const index =
        action.index === undefined
          ? next.queue.length - 1
          : Math.max(0, Math.min(next.queue.length - 1, action.index));
      next.queue.splice(index, 1);
      return next;
    }
    case "queue.clear": {
      const next = cloneState(state);
      next.queue = [];
      return next;
    }
    case "run.start": {
      const next = cloneState(state);
      const turn: TurnState = {
        id: nextTurnId(action.now),
        user: action.text.trim(),
        card: { status: "estimating" },
        answer: "",
        answerStatus: "pending",
        tools: [],
        notices: [],
        startedAt: action.now,
      };
      next.turns.push(turn);
      next.activeTurnId = turn.id;
      next.running = true;
      next.now = action.now;
      next.allowAllForTask = false;
      next.scroll = { ...next.scroll, hasNewOutput: next.scroll.following ? false : true };
      return next;
    }
    case "run.event": {
      const next = cloneState(state);
      next.now = Date.parse(action.event.at) || next.now;
      applyTraceEvent(next, action.event);
      if (!next.scroll.following) next.scroll.hasNewOutput = true;
      return next;
    }
    case "ui.event": {
      const next = cloneState(state);
      if (action.now !== undefined) next.now = action.now;
      applyUiEvent(next, action.event, action.now ?? next.now);
      if (!next.scroll.following) next.scroll.hasNewOutput = true;
      return next;
    }
    case "run.finish": {
      const next = cloneState(state);
      next.now = action.now;
      next.running = false;
      next.approval = undefined;
      next.allowAllForTask = false;
      const turn = activeTurn(next);
      if (turn) {
        turn.finishedAt = action.now;
        if (action.error) {
          turn.error = action.error;
          turn.card.status = "failed";
        }
        if (action.result) {
          const result = action.result;
          turn.card.actual = {
            costUsd: result.costUsd,
            turns: result.turns,
            latencyMs: result.latencyMs,
          };
          turn.card.outcome = result.outcome;
          turn.card.status =
            result.outcome === "success" || result.outcome === "escalated-success"
              ? "completed"
              : result.outcome === "failed"
                ? "failed"
                : result.outcome === "aborted"
                  ? "aborted"
                  : turn.card.status;
          if (result.decision) {
            turn.card.decision = {
              modelId: result.decision.modelId,
              harnessId: result.decision.harnessId,
              reasons: result.decision.reasons,
            };
          }
          if (result.estimate) turn.card.estimate = result.estimate;
          if (result.report) {
            turn.card.report = result.report;
            next.lastReport = result.report;
          }
          const verification = [...result.events]
            .reverse()
            .find((event) => event.type === "verification.result");
          if (verification && verification.type === "verification.result") {
            turn.card.verification = { pass: verification.pass, checks: verification.checks };
          }
          if (action.sessionId) {
            turn.card.sessionId = action.sessionId;
            next.header.sessionId = action.sessionId;
          } else {
            turn.card.sessionId = result.traceId;
            next.header.sessionId = result.traceId;
          }
          const summary = summarizeEvents(result.events);
          next.header.tokensIn = summary.tokensIn;
          next.header.tokensOut = summary.tokensOut;
          next.header.costUsd = summary.costUsd;
          next.header.contextPct = summary.contextPct;
          next.header.elapsedMs = result.latencyMs;
          next.header.turns = summary.turns || result.turns;
          next.header.outcome = result.outcome;
        }
        if (turn.answerStatus !== "complete" && (action.result || action.error)) {
          turn.answerStatus = "complete";
        }
      }
      // Update background count best-effort supplied via header.patch elsewhere.
      return next;
    }
    case "approval.request": {
      const next = cloneState(state);
      next.approval = action.request;
      return next;
    }
    case "approval.decision": {
      const next = cloneState(state);
      const approval = next.approval;
      next.approval = undefined;
      if (action.decision === "all") next.allowAllForTask = true;
      const turn = activeTurn(next);
      if (turn && approval) {
        const row = turn.tools.find(
          (tool) =>
            (approval.toolCallId ? tool.id === approval.toolCallId : false) ||
            tool.name === approval.toolName,
        );
        if (row && row.status === "awaiting-approval") {
          if (action.decision === "deny") {
            row.status = "rejected";
            row.rejectedReason = "user-denied";
            row.error = "user-denied";
            row.endedAt = next.now;
          } else {
            row.status = "running";
            row.startedAt = next.now;
          }
        }
      }
      return next;
    }
    case "scroll": {
      const next = cloneState(state);
      const page = Math.max(1, next.height - 6);
      switch (action.action) {
        case "up":
          next.scroll.following = false;
          next.scroll.offset = Math.max(0, next.scroll.offset + 1);
          break;
        case "down":
          next.scroll.offset = Math.max(0, next.scroll.offset - 1);
          if (next.scroll.offset === 0) {
            next.scroll.following = true;
            next.scroll.hasNewOutput = false;
          }
          break;
        case "pageUp":
          next.scroll.following = false;
          next.scroll.offset += page;
          break;
        case "pageDown":
          next.scroll.offset = Math.max(0, next.scroll.offset - page);
          if (next.scroll.offset === 0) {
            next.scroll.following = true;
            next.scroll.hasNewOutput = false;
          }
          break;
        case "top":
          next.scroll.following = false;
          next.scroll.offset = 1_000_000;
          break;
        case "bottom":
        case "end":
          next.scroll.following = true;
          next.scroll.offset = 0;
          next.scroll.hasNewOutput = false;
          break;
      }
      return next;
    }
    case "toggle.details": {
      const next = cloneState(state);
      next.detailsExpanded = !next.detailsExpanded;
      return next;
    }
    case "system.answer": {
      const next = cloneState(state);
      const turn: TurnState = {
        id: nextTurnId(action.now),
        user: action.user,
        system: true,
        card: { status: "completed" },
        answer: action.answer,
        answerStatus: "complete",
        tools: [],
        notices: [],
        startedAt: action.now,
        finishedAt: action.now,
      };
      next.turns.push(turn);
      // Keep a running turn active so its trace/UI events keep landing on the right turn.
      if (!next.running) next.activeTurnId = turn.id;
      next.now = action.now;
      return next;
    }
    case "notice": {
      const next = cloneState(state);
      const turn = activeTurn(next);
      appendNotice(turn, action.text, action.tone ?? "info", next.now);
      return next;
    }
    case "header.patch": {
      const next = cloneState(state);
      next.header = { ...next.header, ...action.patch };
      return next;
    }
    case "overlay.open": {
      const next = cloneState(state);
      next.overlay = action.overlay;
      return next;
    }
    case "overlay.close": {
      const next = cloneState(state);
      next.overlay = undefined;
      return next;
    }
    case "auto": {
      const next = cloneState(state);
      next.header.autoApprove = action.enabled ?? !next.header.autoApprove;
      return next;
    }
    case "selection": {
      const next = cloneState(state);
      if (action.model !== undefined) {
        if (action.model === null || action.model.length === 0) delete next.header.selectedModel;
        else next.header.selectedModel = action.model;
      }
      if (action.harness !== undefined) {
        if (action.harness === null || action.harness.length === 0) {
          delete next.header.selectedHarness;
        } else {
          next.header.selectedHarness = action.harness;
        }
      }
      return next;
    }
    case "hydrate": {
      const next = cloneState(state);
      next.turns = action.turns.map((turn) => ({
        ...turn,
        card: { ...turn.card },
        tools: turn.tools.map((tool) => ({ ...tool })),
        notices: [...turn.notices],
      }));
      next.activeTurnId = next.turns[next.turns.length - 1]?.id;
      next.running = false;
      next.approval = undefined;
      next.queue = [];
      next.allowAllForTask = false;
      next.scroll = { following: true, offset: 0, hasNewOutput: false };
      next.overlay = undefined;
      if (action.now !== undefined) next.now = action.now;
      const hydrated = applyResumeSummary(next, {
        sessionId: action.sessionId ?? next.header.sessionId ?? "",
        ...(action.outcome ? { outcome: action.outcome } : {}),
        ...(action.turnsCount !== undefined ? { turns: action.turnsCount } : {}),
        ...(action.costUsd !== undefined ? { costUsd: action.costUsd } : {}),
        ...(action.modelId ? { modelId: action.modelId } : {}),
        ...(action.harnessId ? { harnessId: action.harnessId } : {}),
        ...(action.report ? { report: action.report } : {}),
        ...(action.estimate ? { estimate: action.estimate } : {}),
      });
      return hydrated;
    }
    default:
      return state;
  }
}

/** True when tool detail rows (diff + output excerpt) are expanded (Ctrl+O). */
export function detailsExpanded(state: WorkbenchState): boolean {
  return state.detailsExpanded;
}

function statusMarker(status: ToolStatus): string {
  switch (status) {
    case "awaiting-approval":
      return "[?]";
    case "running":
      return "[run]";
    case "success":
      return "[ok]";
    case "failed":
      return "[fail]";
    case "rejected":
      return "[deny]";
  }
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${minutes}m${String(rem).padStart(2, "0")}s`;
}

export function formatCost(value: number): string {
  if (!Number.isFinite(value)) return "$0.0000";
  return `$${value.toFixed(4)}`;
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

export function toolRowSummary(row: ToolRowState, now: number): string {
  const marker = statusMarker(row.status);
  const elapsed =
    row.status === "running"
      ? row.startedAt !== undefined
        ? formatDuration(Math.max(0, now - row.startedAt))
        : ""
      : row.elapsedMs !== undefined
        ? formatDuration(row.elapsedMs)
        : "";
  const parts = [`${marker} ${row.name}`, row.target].filter((part) => part.length > 0);
  let line = parts.join(" ");
  if (row.name === "write_file" || row.name === "edit_file") {
    if (row.diffAdded !== undefined || row.diffRemoved !== undefined) {
      line += ` +${row.diffAdded ?? 0} -${row.diffRemoved ?? 0}`;
    }
  }
  if (row.name === "run_command" && row.exitCode !== undefined && row.exitCode !== null) {
    line += ` exit ${row.exitCode}`;
  }
  if (row.status === "rejected") {
    line += ` (${row.rejectedReason ?? row.error ?? "rejected"})`;
  } else if (row.status === "failed" && row.error) {
    line += ` · ${row.error}`;
  }
  if (elapsed) line += ` (${elapsed})`;
  return line;
}

export function formatEstimateLine(estimate: TaskEstimate): string {
  const conf = Math.round(estimate.confidence * 100);
  return `est difficulty ${estimate.difficulty}/5 · risk ${estimate.risk} · turns ~${estimate.expectedTurns} · cost ~${formatCost(estimate.expectedCostUsd)} · latency ~${formatDuration(estimate.expectedLatencyMs)} · conf ${conf}%`;
}

export function formatDecisionLine(decision: {
  modelId: string;
  harnessId: string;
  reasons: string[];
}): string {
  const reason = decision.reasons[0]?.trim();
  return `dispatch ${decision.modelId} × ${decision.harnessId}${reason ? ` · ${reason}` : ""}`;
}

export function formatActualLine(card: RunCardState): string {
  const parts: string[] = [];
  const estimate = card.estimate;
  const actual = card.actual;
  if (actual) {
    if (estimate) {
      parts.push(
        `turns ${estimate.expectedTurns}→${actual.turns} · cost ${formatCost(estimate.expectedCostUsd)}→${formatCost(actual.costUsd)} · latency ${formatDuration(estimate.expectedLatencyMs)}→${formatDuration(actual.latencyMs)}`,
      );
    } else {
      parts.push(
        `turns ${actual.turns} · cost ${formatCost(actual.costUsd)} · latency ${formatDuration(actual.latencyMs)}`,
      );
    }
  }
  if (card.outcome) parts.push(`outcome ${card.outcome}`);
  if (card.verification) {
    parts.push(`verify ${card.verification.pass ? "pass" : "fail"}`);
  }
  return parts.join(" · ");
}

export function renderRunCardLines(card: RunCardState, width = 100): string[] {
  const lines: string[] = [];
  if (card.status === "estimating" && !card.estimate) {
    lines.push("run card · estimating…");
    return lines;
  }
  if (card.estimate) lines.push(`run card · ${formatEstimateLine(card.estimate)}`);
  if (card.decision) lines.push(`run card · ${formatDecisionLine(card.decision)}`);
  if (card.actual || card.outcome || card.verification) {
    const actual = formatActualLine(card);
    if (actual) lines.push(`run card · ${actual}`);
  }
  if (card.status === "completed" && card.report) {
    lines.push("verdict · completed · open report: /report");
  } else if (card.status === "failed" && card.report) {
    lines.push("verdict · failed · open report: /report");
  } else if (card.status === "aborted" && card.report) {
    lines.push("verdict · aborted (resumable) · open report: /report");
  } else if (card.status === "completed" && !card.report) {
    lines.push("verdict · completed");
  }
  return lines.map((line) => truncateVisible(line, width));
}

export function renderFooterLines(state: WorkbenchState, widthOverride?: number): string[] {
  const header = state.header;
  const auto = header.autoApprove ? "AUTO " : state.allowAllForTask ? "AUTO(task) " : "";
  const cost = formatCost(header.costUsd);
  const budget = header.budgetUsd !== undefined ? `/${formatCost(header.budgetUsd)}` : "";
  const tokens = `${formatTokens(header.tokensIn)}/${formatTokens(header.tokensOut)}`;
  const elapsed = formatDuration(
    header.elapsedMs ||
      (state.running ? state.now - (activeTurn(state)?.startedAt ?? state.now) : 0),
  );
  const session = header.sessionId ? header.sessionId.slice(0, 18) : "no-session";
  const activity = state.running ? "running" : state.queue.length > 0 ? "queued" : "idle";
  const width = widthOverride ?? state.width;
  // Primary line: always visible activity + budget/usage + turns + elapsed + AUTO badge.
  const primary = `${auto}${activity} · ${cost}${budget} · turns ${header.turns} · ${elapsed}`;
  if (width >= 100) {
    return [
      `${auto}${activity} · ${cost}${budget} · turns ${header.turns} · ctx ${header.contextPct}% · tok ${tokens} · ${elapsed} · ${session} · bg ${header.bgCount}`,
    ];
  }
  if (width >= 44) {
    // Secondary line keeps context %, tokens, session id and background count at narrow widths.
    return [
      primary,
      `ctx ${header.contextPct}% · tok ${tokens} · ${session} · bg ${header.bgCount}`,
    ];
  }
  // Extremely narrow: drop secondary metadata, keep activity/status readable.
  return [`${auto}${activity} ${cost}${budget} t${header.turns} ${elapsed}`];
}

export function renderHeaderLines(state: WorkbenchState, widthOverride?: number): string[] {
  const header = state.header;
  const width = widthOverride ?? state.width;
  const selectedModel = header.selectedModel ?? "auto";
  const selectedHarness = header.selectedHarness ?? "auto";
  const last =
    !header.selectedModel && !header.selectedHarness && header.lastModelId && header.lastHarnessId
      ? ` (last ${header.lastModelId} × ${header.lastHarnessId})`
      : "";
  const branch = header.branch ? ` (${header.branch})` : "";
  const auto = header.autoApprove ? " · AUTO" : "";
  if (width < 60) {
    const root = pathTail(header.rootDir, Math.max(8, width - 24));
    return [`likewater · ${root}${branch} · ${selectedModel}×${selectedHarness}${auto}`];
  }
  const maxRoot = Math.max(12, width - 60);
  const root =
    header.rootDir.length > maxRoot ? `…${header.rootDir.slice(-(maxRoot - 1))}` : header.rootDir;
  const line = `likewater · ${root}${branch} · model ${selectedModel} × harness ${selectedHarness}${last}${auto}`;
  return [truncateVisible(line, width)];
}

function pathTail(value: string, max: number): string {
  if (value.length <= max) return value;
  return `…${value.slice(-Math.max(1, max - 1))}`;
}

export function renderApprovalLines(approval: ApprovalState, width: number): string[] {
  const lines: string[] = [];
  lines.push(
    `APPROVAL REQUIRED · ${approval.toolName}${approval.sideEffect ? ` · ${approval.sideEffect}` : ""}`,
  );
  const args = parseArgsValue(approval.args);
  const target = toolTarget(approval.toolName, approval.args, approval.argsSummary);
  if (target) lines.push(`target: ${target}`);
  if (approval.workspaceDir) lines.push(`cwd: ${approval.workspaceDir}`);
  if (approval.toolName === "run_command" && args) {
    const cmd = asString(args.cmd) ?? asString(args.command);
    if (cmd) lines.push(`$ ${cmd}`);
  } else if (approval.toolName === "edit_file" || approval.toolName === "write_file") {
    const oldString = args ? asString(args.old_string) : undefined;
    const newString = args ? asString(args.new_string) : undefined;
    const content = args ? asString(args.content) : undefined;
    if (oldString !== undefined) {
      for (const l of oldString.split(/\r?\n/).slice(0, 4)) lines.push(`- ${l}`);
    }
    if (newString !== undefined) {
      for (const l of newString.split(/\r?\n/).slice(0, 4)) lines.push(`+ ${l}`);
    }
    if (content !== undefined) {
      for (const l of content.split(/\r?\n/).slice(0, 4)) lines.push(`+ ${l}`);
    }
  } else if (approval.argsSummary) {
    lines.push(`args: ${approval.argsSummary}`);
  }
  lines.push("[Enter] allow once · [a] allow all for this task · [d] deny");
  return lines.map((line) => truncateVisible(line, width));
}

export function renderReportLines(
  report: ExecutionReport | undefined,
  extra: { traceId?: string; sessionId?: string } = {},
): string[] {
  if (!report) {
    return ["Report", "", "No report available yet. Run a task first, then use /report."];
  }
  const lines: string[] = [];
  lines.push(`Report · ${report.taskId} · outcome ${report.outcome}`);
  lines.push(
    `model ${report.modelId} × ${report.harnessId} · observedDifficulty ${report.observedDifficulty}/5`,
  );
  if (report.reporter) lines.push(`reporter: ${report.reporter}`);
  lines.push("");
  lines.push("Estimate vs Actual");
  lines.push(
    `  turns ${report.estimate.expectedTurns} → ${report.actual.turns} · cost ${formatCost(report.estimate.expectedCostUsd)} → ${formatCost(report.actual.costUsd)} · latency ${formatDuration(report.estimate.expectedLatencyMs)} → ${formatDuration(report.actual.latencyMs)}`,
  );
  lines.push(
    `  confidence ${report.estimate.confidence} · difficulty ${report.estimate.difficulty} → ${report.observedDifficulty} · calibration difficultyError ${report.calibration.difficultyError}`,
  );
  lines.push("");
  lines.push("Verification");
  if (report.verificationLogs && report.verificationLogs.length > 0) {
    for (const log of report.verificationLogs) lines.push(`  log: ${log}`);
  } else {
    lines.push(
      `  passed ${report.actual.verificationsPassed} · failed ${report.actual.verificationsFailed}`,
    );
  }
  const eventsVerification = report.actual.verificationsPassed + report.actual.verificationsFailed;
  lines.push(`  checks observed: ${eventsVerification}`);
  lines.push("");
  lines.push("Attribution");
  if (report.attribution.length === 0) lines.push("  (none)");
  for (const item of report.attribution) lines.push(`  - ${item}`);
  lines.push("");
  lines.push("Recommendations");
  if (report.recommendations.length === 0) lines.push("  (none)");
  for (const item of report.recommendations) lines.push(`  - ${item}`);
  lines.push("");
  lines.push("Candidate routing");
  if (report.pricing) lines.push(`  pricing version ${report.pricing.version}`);
  lines.push(`  selected ${report.modelId} × ${report.harnessId}`);
  if (report.estimate.reasons.length > 0) {
    lines.push(`  estimate reasons: ${report.estimate.reasons.join("; ")}`);
  }
  if (report.taskClass) lines.push(`  taskClass: ${report.taskClass}`);
  lines.push("");
  lines.push("Links");
  lines.push(`  traceId: ${extra.traceId ?? report.traceId}`);
  if (extra.sessionId) lines.push(`  session: ${extra.sessionId}`);
  lines.push(`  report: data/reports.jsonl`);
  if (report.needsThoroughReview) {
    lines.push("");
    lines.push(
      `Thorough review recommended: ${(report.thoroughReasons ?? []).join("; ") || "deviation"}`,
    );
  }
  return lines;
}

export interface RenderTranscriptOptions {
  width?: number;
  now?: number;
  color?: boolean;
  /** Maximum lines shown per tool output/diff detail; undefined = expanded. */
  details?: boolean;
  toolOutputs?: string[];
}

function paintLine(text: string, code: string, color: boolean): string {
  if (!color) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

function clipLine(text: string, width: number): string {
  if (width <= 0) return text;
  return truncateVisible(text, width);
}

function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.length <= width) {
      out.push(rawLine);
      continue;
    }
    let rest = rawLine;
    while (rest.length > width) {
      let cut = rest.lastIndexOf(" ", width);
      if (cut <= 0) cut = width;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^ /, "");
    }
    if (rest.length > 0) out.push(rest);
  }
  return out;
}

function toolDetailLines(row: ToolRowState, width: number, expanded: boolean): string[] {
  const out: string[] = [];
  const clip = (line: string): string => clipLine(line, width);
  if (row.name === "edit_file" || row.name === "write_file") {
    const args = parseArgsValue(row.argsValue);
    if (!args) return out;
    const oldString = asString(args.old_string);
    const newString = asString(args.new_string);
    const content = asString(args.content);
    const diffLines: string[] = [];
    if (oldString !== undefined) {
      for (const l of oldString.split(/\r?\n/)) diffLines.push(`- ${l}`);
    }
    if (newString !== undefined) {
      for (const l of newString.split(/\r?\n/)) diffLines.push(`+ ${l}`);
    }
    if (content !== undefined) {
      for (const l of content.split(/\r?\n/)) diffLines.push(`+ ${l}`);
    }
    if (diffLines.length === 0) return out;
    if (!expanded) {
      out.push(clip(`    … ${diffLines.length} diff lines (Ctrl+O expand)`));
      return out;
    }
    const limit = Math.min(diffLines.length, 200);
    for (const line of diffLines.slice(0, limit)) out.push(clip(`    ${line}`));
    if (diffLines.length > limit) {
      out.push(clip(`    … ${diffLines.length - limit} more lines`));
    }
    return out;
  }
  if (row.name === "run_command") {
    const args = parseArgsValue(row.argsValue);
    const cmd = args ? (asString(args.cmd) ?? asString(args.command)) : undefined;
    if (cmd) out.push(clip(`    $ ${cmd}`));
    const output = row.output ?? "";
    const outputLines = output.split(/\r?\n/).filter((line) => line.length > 0);
    if (outputLines.length > 0) {
      const limit = expanded ? Math.min(outputLines.length, 40) : 3;
      for (const line of outputLines.slice(-limit)) {
        out.push(clip(`    │ ${line}`));
      }
      if (outputLines.length > limit) {
        out.push(clip(`    … ${outputLines.length - limit} more lines (Ctrl+O expand)`));
      }
    }
    return out;
  }
  if (row.output) {
    const outputLines = row.output.split(/\r?\n/).filter((line) => line.length > 0);
    if (outputLines.length === 0) return out;
    const limit = expanded ? Math.min(outputLines.length, 80) : 2;
    for (const line of outputLines.slice(-limit)) out.push(clip(`    │ ${line}`));
    if (outputLines.length > limit) {
      out.push(clip(`    … ${outputLines.length - limit} more lines (Ctrl+O expand)`));
    }
  }
  return out;
}

/**
 * Render the transcript to plain text lines. Used for tests, snapshots and the
 * final scrollback summary after leaving the alternate screen.
 */
export function renderTranscriptLines(
  state: WorkbenchState,
  options: RenderTranscriptOptions = {},
): string[] {
  const width = options.width ?? state.width;
  const now = options.now ?? state.now;
  const color = options.color ?? state.header.color;
  const expanded = options.details ?? detailsExpanded(state);
  const lines: string[] = [];
  for (const turn of state.turns) {
    if (turn.system) {
      const label = turn.user.trim().length > 0 ? `${turn.user}: ` : "";
      const text = `${label}${turn.answer}`.trim();
      const systemLines = text.length > 0 ? wrapText(text, Math.max(10, width - 4)) : [];
      for (const systemLine of systemLines) {
        lines.push(paintLine(clipLine(`  · ${systemLine}`, width), "2", color));
      }
      continue;
    }
    lines.push(paintLine(clipLine(`you> ${turn.user}`, width), "36", color));
    for (const cardLine of renderRunCardLines(turn.card, width)) {
      lines.push(paintLine(clipLine(`  ${cardLine}`, width), "2", color));
    }
    if (turn.answer.trim().length > 0) {
      for (const answerLine of wrapText(turn.answer, Math.max(10, width - 2))) {
        lines.push(paintLine(clipLine(`  ${answerLine}`, width), "1", color));
      }
    } else if (turn.answerStatus === "pending") {
      lines.push(paintLine("  assistant · waiting…", "2", color));
    }
    for (const notice of turn.notices) {
      const code = notice.tone === "error" ? "31" : notice.tone === "warn" ? "33" : "2";
      lines.push(paintLine(clipLine(`  · ${notice.text}`, width), code, color));
    }
    for (const tool of turn.tools) {
      const code =
        tool.status === "failed" || tool.status === "rejected"
          ? "31"
          : tool.status === "success"
            ? "32"
            : tool.status === "awaiting-approval"
              ? "33"
              : "36";
      lines.push(paintLine(clipLine(`  ${toolRowSummary(tool, now)}`, width), code, color));
      for (const detail of toolDetailLines(tool, width, expanded)) {
        lines.push(paintLine(detail, "2", color));
      }
    }
    if (turn.error) {
      lines.push(paintLine(clipLine(`  error: ${turn.error}`, width), "31", color));
    }
  }
  if (state.turns.length === 0) {
    lines.push(paintLine("Type a message to run a task. / help · @ files", "2", color));
  }
  return lines;
}

/** Hydrate stored conversation messages + trace events into turns for resume. */
export function hydrateTurns(
  messages: Array<Pick<SessionMessage, "role" | "content" | "name" | "toolCallId">>,
  events: TraceEvent[],
): TurnState[] {
  const turns: TurnState[] = [];
  let current: TurnState | undefined;
  let lastTimer = 0;
  for (const message of messages) {
    if (message.role === "user") {
      const text = (message.content ?? "").trim();
      if (!text) continue;
      current = {
        id: nextTurnId(lastTimer),
        user: text,
        card: { status: "completed" },
        answer: "",
        answerStatus: "pending",
        tools: [],
        notices: [],
        startedAt: lastTimer,
      };
      turns.push(current);
    } else if (message.role === "assistant") {
      const text = (message.content ?? "").trim();
      if (!current) {
        current = {
          id: nextTurnId(lastTimer),
          user: "(session)",
          card: { status: "completed" },
          answer: "",
          answerStatus: "complete",
          tools: [],
          notices: [],
          startedAt: lastTimer,
        };
        turns.push(current);
      }
      if (text) current.answer = current.answer ? `${current.answer}\n${text}` : text;
      current.answerStatus = "complete";
    }
  }
  if (turns.length === 0 && events.length > 0) {
    current = {
      id: nextTurnId(0),
      user: "(restored session)",
      card: { status: "completed" },
      answer: "",
      answerStatus: "complete",
      tools: [],
      notices: [],
      startedAt: 0,
    };
    turns.push(current);
  }
  const target = turns[turns.length - 1];
  if (!target) return turns;
  for (const event of events) {
    lastTimer = Date.parse(event.at) || lastTimer;
    if (event.type === "estimate.produced") target.card.estimate = event.estimate;
    else if (event.type === "dispatch.decided") {
      target.card.decision = {
        modelId: event.decision.modelId,
        harnessId: event.decision.harnessId,
        reasons: event.decision.reasons,
      };
    } else if (event.type === "verification.result") {
      target.card.verification = { pass: event.pass, checks: event.checks };
    } else if (event.type === "report.produced") {
      target.card.report = event.report;
    } else if (event.type === "run.finished") {
      target.card.outcome = event.outcome;
      target.card.actual = {
        costUsd: event.costUsd,
        turns: event.turns ?? 0,
        latencyMs: event.latencyMs,
      };
      target.finishedAt = lastTimer;
    } else if (event.type === "tool.called" || event.type === "tool.rejected") {
      const seed =
        event.type === "tool.called"
          ? {
              id: event.toolCallId ?? `hist-${event.name}-${target.tools.length}`,
              name: event.name,
              argsSummary: event.args,
              argsValue: (() => {
                try {
                  return JSON.parse(event.args) as unknown;
                } catch {
                  return event.args;
                }
              })(),
            }
          : {
              id: event.toolCallId ?? `hist-${event.name}-${target.tools.length}`,
              name: event.name,
              argsSummary: event.args ?? "",
              argsValue: event.args,
            };
      const stats = diffStatsForTool(seed.name, seed.argsValue);
      target.tools.push({
        id: seed.id,
        name: seed.name,
        target: toolTarget(seed.name, seed.argsValue, seed.argsSummary),
        argsSummary: seed.argsSummary,
        argsValue: seed.argsValue,
        status: event.type === "tool.called" ? (event.ok ? "success" : "failed") : "rejected",
        ...(event.type === "tool.called"
          ? { elapsedMs: event.latencyMs, ...(event.error ? { error: event.error } : {}) }
          : { rejectedReason: event.reason, error: event.reason, elapsedMs: 0 }),
        ...(stats ? { diffAdded: stats.added, diffRemoved: stats.removed } : {}),
      });
    }
  }
  return turns;
}

/** Update header/state from persisted run metadata (used on -c / -s resume). */
export function applyResumeSummary(
  state: WorkbenchState,
  input: {
    sessionId: string;
    outcome?: string;
    turns?: number;
    costUsd?: number;
    estimate?: TaskEstimate;
    modelId?: string;
    harnessId?: string;
    report?: ExecutionReport;
  },
): WorkbenchState {
  const next = cloneState(state);
  if (input.sessionId) next.header.sessionId = input.sessionId;
  if (input.outcome) next.header.outcome = input.outcome;
  if (input.turns !== undefined) next.header.turns = input.turns;
  if (input.costUsd !== undefined) next.header.costUsd = input.costUsd;
  if (input.modelId) next.header.lastModelId = input.modelId;
  if (input.harnessId) next.header.lastHarnessId = input.harnessId;
  const last = next.turns[next.turns.length - 1];
  if (last && input.estimate && !last.card.estimate) last.card.estimate = input.estimate;
  if (input.report) {
    next.lastReport = input.report;
    if (last) last.card.report = input.report;
  }
  return next;
}

/** Message type re-exported for callers that build model request previews. */
export type PreviewMessage = ModelMessage;
