import type { ExecutionReport, TaskEstimate, TraceEvent, UiEvent } from "@likewater/core";
import { describe, expect, it } from "vitest";
import {
  type ApprovalState,
  applyResumeSummary,
  createWorkbenchState,
  detailsExpanded,
  formatActualLine,
  hydrateTurns,
  renderApprovalLines,
  renderFooterLines,
  renderHeaderLines,
  renderReportLines,
  renderRunCardLines,
  renderTranscriptLines,
  type WorkbenchAction,
  type WorkbenchState,
  workbenchReducer,
} from "../src/tui-state.js";
import { WorkbenchAutocompleteProvider, workbenchHelpLines } from "../src/workbench.js";

const baseEvent = (seq: number, at: string) => ({ seq, at, traceId: "trace-test" });
const at = (ms: number) => new Date(1_700_000_000_000 + ms).toISOString();

const estimate: TaskEstimate = {
  difficulty: 2,
  risk: "low",
  verifiability: "objective",
  expectedTurns: 2,
  neededCapabilities: ["code-edit"],
  expectedCostUsd: 0.01,
  expectedLatencyMs: 5000,
  confidence: 0.7,
  reasons: ["rules"],
};

function reduce(state: WorkbenchState, ...actions: WorkbenchAction[]): WorkbenchState {
  return actions.reduce((current, action) => workbenchReducer(current, action), state);
}

function fresh(extra: Partial<Parameters<typeof createWorkbenchState>[0]> = {}): WorkbenchState {
  return createWorkbenchState({ rootDir: "/repo/project", now: 1000, ...extra });
}

function startRun(state: WorkbenchState, text = "fix it"): WorkbenchState {
  return reduce(state, { type: "submit", text, now: 2000 });
}

function startWithTrace(text = "fix it"): WorkbenchState {
  let state = startRun(fresh(), text);
  state = reduce(
    state,
    {
      type: "run.event",
      event: { ...baseEvent(1, at(10)), type: "run.started", taskId: "t1" } as TraceEvent,
    },
    { type: "ui.event", event: { type: "assistant.call.started", turn: 1, modelId: "m" } },
  );
  return state;
}

const approvalRequest: ApprovalState = {
  toolName: "write_file",
  args: { path: "sum.js", content: "a\nb" },
  argsSummary: '{"path":"sum.js","content":"a\\nb"}',
  toolCallId: "call_1",
  sideEffect: "reversible",
  workspaceDir: "/tmp/ws",
  requestedAt: 10,
};

describe("tui-state reducer: lifecycle", () => {
  it("creates initial state with header/footer defaults", () => {
    const state = fresh({ model: "strong-a", harness: "execute-medium@1", autoApprove: true });
    expect(state.running).toBe(false);
    expect(state.turns).toEqual([]);
    expect(state.header.selectedModel).toBe("strong-a");
    expect(state.header.selectedHarness).toBe("execute-medium@1");
    expect(state.header.autoApprove).toBe(true);
    expect(renderFooterLines(state, 120)[0]).toContain("AUTO");
  });

  it("submit starts a turn; submit while busy queues; queue can be withdrawn or cleared", () => {
    let state = startRun(fresh(), "first");
    expect(state.running).toBe(true);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]!.user).toBe("first");
    expect(state.turns[0]!.card.status).toBe("estimating");

    state = reduce(
      state,
      { type: "submit", text: "second", now: 2100 },
      { type: "queue.push", text: "third" },
    );
    expect(state.queue).toEqual(["second", "third"]);
    expect(state.turns).toHaveLength(1);

    state = reduce(state, { type: "queue.withdraw", index: 0 });
    expect(state.queue).toEqual(["third"]);

    state = reduce(state, { type: "queue.withdraw" });
    expect(state.queue).toEqual([]);

    state = reduce(state, { type: "queue.push", text: "a" }, { type: "queue.clear" });
    expect(state.queue).toEqual([]);
  });

  it("assistant deltas stream before completion and final answer is not duplicated", () => {
    let state = startWithTrace();
    state = reduce(
      state,
      { type: "ui.event", event: { type: "assistant.delta", text: "Hel" }, now: 1010 },
      { type: "ui.event", event: { type: "assistant.delta", text: "lo" }, now: 1020 },
    );
    let turn = state.turns[0]!;
    expect(turn.answer).toBe("Hello");
    expect(turn.answerStatus).toBe("streaming");

    // completed(streamed=true) must not duplicate the streamed text.
    state = reduce(state, {
      type: "ui.event",
      event: {
        type: "assistant.completed",
        turn: 1,
        modelId: "m",
        text: "Hello",
        streamed: true,
      },
    });
    turn = state.turns[0]!;
    expect(turn.answer).toBe("Hello");
    expect(turn.answerStatus).toBe("complete");

    // Non-streaming adapter: pending until completion, then rendered exactly once.
    let state2 = startWithTrace();
    state2 = reduce(state2, {
      type: "ui.event",
      event: { type: "assistant.completed", turn: 1, modelId: "m", text: "Final", streamed: false },
    });
    expect(state2.turns[0]!.answer).toBe("Final");
    expect(state2.turns[0]!.answerStatus).toBe("complete");
    const completedAgain = reduce(state2, {
      type: "ui.event",
      event: { type: "assistant.completed", turn: 1, modelId: "m", text: "Final", streamed: false },
    });
    expect(completedAgain.turns[0]!.answer).toBe("Final");
  });

  it("assistant.reset clears partial deltas (retry)", () => {
    let state = startWithTrace();
    state = reduce(
      state,
      { type: "ui.event", event: { type: "assistant.delta", text: "partial" }, now: 1010 },
      { type: "ui.event", event: { type: "assistant.reset" }, now: 1020 },
      { type: "ui.event", event: { type: "assistant.delta", text: "full" }, now: 1030 },
    );
    expect(state.turns[0]!.answer).toBe("full");
    expect(state.turns[0]!.answerStatus).toBe("streaming");
  });
});

describe("tui-state reducer: run card & trace events", () => {
  it("estimate, dispatch, actuals and verification are tracked on the run card", () => {
    let state = startWithTrace();
    state = reduce(
      state,
      {
        type: "run.event",
        event: {
          ...baseEvent(2, at(20)),
          type: "estimate.produced",
          estimate,
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(3, at(30)),
          type: "dispatch.decided",
          decision: {
            modelId: "strong-a",
            harnessId: "execute-medium@1",
            delegate: false,
            utility: 1,
            reasons: ["cheapest passing"],
          },
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(4, at(40)),
          type: "turn.started",
          turn: 2,
          modelId: "strong-a",
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(5, at(50)),
          type: "model.called",
          modelId: "strong-a",
          tokens: { input: 100, output: 50 },
          costUsd: 0.002,
          latencyMs: 100,
          finishReason: "stop",
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: { ...baseEvent(6, at(60)), type: "context.checked", ratio: 0.42 } as TraceEvent,
      },
    );
    const card = state.turns[0]!.card;
    expect(card.estimate?.expectedCostUsd).toBe(0.01);
    expect(card.decision).toEqual({
      modelId: "strong-a",
      harnessId: "execute-medium@1",
      reasons: ["cheapest passing"],
    });
    expect(card.status).toBe("running");
    expect(state.header.turns).toBe(2);
    expect(state.header.costUsd).toBeCloseTo(0.002);
    expect(state.header.tokensIn).toBe(100);
    expect(state.header.tokensOut).toBe(50);
    expect(state.header.contextPct).toBe(42);
    expect(state.header.lastModelId).toBe("strong-a");

    // Before completion the card shows estimate + decision.
    const runningLines = renderRunCardLines(state.turns[0]!.card, 120);
    expect(runningLines.join("\n")).toContain("est difficulty 2/5");
    expect(runningLines.join("\n")).toContain("dispatch strong-a × execute-medium@1");
    expect(formatActualLine(state.turns[0]!.card)).toBe("");

    state = reduce(
      state,
      {
        type: "run.event",
        event: {
          ...baseEvent(7, at(70)),
          type: "verification.result",
          pass: true,
          checks: [{ type: "command", pass: true }],
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(8, at(80)),
          type: "run.finished",
          outcome: "success",
          costUsd: 0.008,
          latencyMs: 4200,
          turns: 3,
        } as TraceEvent,
      },
      {
        type: "run.finish",
        now: 9000,
        result: {
          traceId: "trace-test",
          tracePath: "/tmp/trace.jsonl",
          runDir: "/tmp/run",
          workspaceDir: "/tmp/ws",
          outcome: "success",
          estimate,
          costUsd: 0.008,
          latencyMs: 4200,
          turns: 3,
          events: [
            { ...baseEvent(7, at(70)), type: "verification.result", pass: true, checks: [] },
          ] as TraceEvent[],
        },
      },
    );
    const finished = state.turns[0]!;
    expect(state.running).toBe(false);
    expect(finished.card.status).toBe("completed");
    expect(finished.card.actual).toEqual({ costUsd: 0.008, turns: 3, latencyMs: 4200 });
    expect(finished.card.verification?.pass).toBe(true);
    expect(finished.finishedAt).toBe(9000);
    const actualLine = formatActualLine(finished.card);
    expect(actualLine).toContain("turns 2→3");
    expect(actualLine).toContain("outcome success");
    expect(actualLine).toContain("verify pass");
    expect(state.header.sessionId).toBe("trace-test");
    expect(state.header.elapsedMs).toBe(4200);
  });

  it("runtime notices render as inline system lines, not assistant speech", () => {
    let state = startWithTrace();
    state = reduce(
      state,
      {
        type: "run.event",
        event: {
          ...baseEvent(2, at(20)),
          type: "model.retry",
          modelId: "strong-a",
          attempt: 1,
          delayMs: 250,
          reason: "timeout",
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(3, at(30)),
          type: "budget.warning",
          modelId: "strong-a",
          threshold: 0.8,
          spentUsd: 0.8,
          limitUsd: 1,
          remainingUsd: 0.2,
          message: "warn",
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(4, at(40)),
          type: "budget.wrapup",
          modelId: "strong-a",
          spentUsd: 0.9,
          limitUsd: 1,
          remainingUsd: 0.1,
          toolsDisabled: true,
          message: "wrap",
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(5, at(50)),
          type: "context.compacted",
          chunks: 2,
          ratio: 0.5,
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(6, at(60)),
          type: "escalated",
          fromModelId: "cheap-b",
          toModelId: "strong-a",
          reason: "verification failed",
        } as TraceEvent,
      },
      {
        type: "run.event",
        event: {
          ...baseEvent(7, at(70)),
          type: "budget.exceeded",
          kind: "cost",
          limit: 1,
          actual: 1.2,
        } as TraceEvent,
      },
    );
    const notices = state.turns[0]!.notices;
    expect(notices.map((n) => n.tone)).toEqual(["warn", "warn", "warn", "info", "warn", "error"]);
    expect(notices[0]!.text).toContain("model retry strong-a");
    const rendered = renderTranscriptLines(state, { color: false });
    expect(rendered.some((line) => line.includes("· model retry"))).toBe(true);
    expect(rendered.some((line) => line.trimStart().startsWith("you>"))).toBe(true);
  });
});

describe("tui-state reducer: tools & approvals", () => {
  it("tool rows go running -> success/failed with timing and diff stats", () => {
    let state = startWithTrace();
    state = reduce(
      state,
      {
        type: "ui.event",
        event: {
          type: "tool.started",
          name: "write_file",
          args: '{"path":"sum.js","content":"a\\nb"}',
          argsSummary: '{"path":"sum.js","content":"a\\nb"}',
          argsValue: { path: "sum.js", content: "a\nb" },
          toolCallId: "c1",
        } as UiEvent,
        now: 3000,
      },
      { type: "tick", now: 3250 },
    );
    let row = state.turns[0]!.tools[0]!;
    expect(row.status).toBe("running");
    expect(row.target).toBe("sum.js");
    expect(row.diffAdded).toBe(2);
    expect(row.diffRemoved).toBe(0);
    expect(renderTranscriptLines(state, { color: false }).join("\n")).toContain(
      "[run] write_file sum.js +2 -0 (250ms)",
    );

    state = reduce(state, {
      type: "ui.event",
      event: {
        type: "tool.finished",
        name: "write_file",
        args: '{"path":"sum.js","content":"a\\nb"}',
        argsSummary: "{}",
        argsValue: { path: "sum.js", content: "a\nb" },
        ok: true,
        latencyMs: 120,
        output: "wrote sum.js",
        toolCallId: "c1",
      } as UiEvent,
      now: 3500,
    });
    row = state.turns[0]!.tools[0]!;
    expect(row.status).toBe("success");
    expect(row.elapsedMs).toBe(120);
    expect(row.output).toBe("wrote sum.js");
  });

  it("run_command rows capture exit code and output tail; Ctrl+O toggles details", () => {
    let state = startWithTrace();
    state = reduce(state, {
      type: "ui.event",
      event: {
        type: "tool.finished",
        name: "run_command",
        args: '{"cmd":"npm test"}',
        argsSummary: '{"cmd":"npm test"}',
        argsValue: { cmd: "npm test" },
        ok: false,
        error: "exit 1",
        latencyMs: 800,
        output: "line1\nline2\nline3\nline4\nline5\n[exit code 1]",
        toolCallId: "c2",
      } as UiEvent,
      now: 3600,
    });
    const row = state.turns[0]!.tools[0]!;
    expect(row.status).toBe("failed");
    expect(row.exitCode).toBe(1);
    // Collapsed by default: tail truncated with Ctrl+O hint.
    expect(detailsExpanded(state)).toBe(false);
    let lines = renderTranscriptLines(state, { color: false }).join("\n");
    expect(lines).toContain("npm test");
    expect(lines).toContain("exit 1");
    expect(lines).toContain("Ctrl+O expand");
    expect(lines).not.toContain("line1");

    state = reduce(state, { type: "toggle.details" });
    expect(detailsExpanded(state)).toBe(true);
    lines = renderTranscriptLines(state, { color: false }).join("\n");
    expect(lines).toContain("line1");
    expect(lines).toContain("line5");
    state = reduce(state, { type: "toggle.details" });
    expect(detailsExpanded(state)).toBe(false);
  });

  it("approval.requested shows awaiting row + panel; allow once / all / deny behave correctly", () => {
    let state = startWithTrace();
    state = reduce(state, {
      type: "ui.event",
      event: {
        type: "tool.approval.requested",
        toolName: "write_file",
        args: approvalRequest.args,
        argsSummary: approvalRequest.argsSummary,
        toolCallId: "call_1",
        sideEffect: "reversible",
        workspaceDir: "/tmp/ws",
      } as UiEvent,
      now: 1000,
    });
    expect(state.approval?.toolName).toBe("write_file");
    expect(state.turns[0]!.tools[0]!.status).toBe("awaiting-approval");
    const panel = renderApprovalLines(state.approval!, 120).join("\n");
    expect(panel).toContain("APPROVAL REQUIRED · write_file");
    expect(panel).toContain("target: sum.js");
    expect(panel).toContain("cwd: /tmp/ws");
    expect(panel).toContain("+ a");
    expect(panel).toContain("[Enter] allow once · [a] allow all for this task · [d] deny");

    // deny
    const denied = reduce(state, { type: "approval.decision", decision: "deny" });
    expect(denied.approval).toBeUndefined();
    expect(denied.turns[0]!.tools[0]!.status).toBe("rejected");
    expect(denied.turns[0]!.tools[0]!.rejectedReason).toBe("user-denied");
    expect(denied.allowAllForTask).toBe(false);

    // once
    const once = reduce(state, { type: "approval.decision", decision: "once" });
    expect(once.approval).toBeUndefined();
    expect(once.turns[0]!.tools[0]!.status).toBe("running");
    expect(once.turns[0]!.tools[0]!.startedAt).toBe(1000);
    expect(once.allowAllForTask).toBe(false);

    // all -> allowAllForTask persists for the rest of the task only
    let all = reduce(state, { type: "approval.decision", decision: "all" });
    expect(all.allowAllForTask).toBe(true);
    expect(renderFooterLines(all, 120)[0]).toContain("AUTO(task)");
    // Subsequent approval.requested is auto-approved without a panel.
    all = reduce(all, {
      type: "ui.event",
      event: {
        type: "tool.approval.requested",
        toolName: "run_command",
        args: { cmd: "echo hi" },
        argsSummary: '{"cmd":"echo hi"}',
        toolCallId: "call_2",
      } as UiEvent,
      now: 1100,
    });
    expect(all.approval).toBeUndefined();
    expect(all.turns[0]!.tools[1]!.status).toBe("running");
    // Finishing the run resets task-scoped allow-all (must not leak into later tasks).
    const afterFinish = reduce(all, { type: "run.finish", now: 2000, error: "boom" });
    expect(afterFinish.allowAllForTask).toBe(false);
    expect(afterFinish.turns[0]!.card.status).toBe("failed");
    expect(afterFinish.turns[0]!.error).toBe("boom");
  });

  it("header AUTO skips the approval panel; tool.rejected + finished records denial and continues", () => {
    let state = startWithTrace();
    state = reduce(state, { type: "auto", enabled: true });
    state = reduce(state, {
      type: "ui.event",
      event: {
        type: "tool.approval.requested",
        toolName: "write_file",
        args: { path: "a.txt", content: "x" },
        argsSummary: "{}",
        toolCallId: "a1",
      } as UiEvent,
      now: 100,
    });
    expect(state.approval).toBeUndefined();
    expect(state.turns[0]!.tools[0]!.status).toBe("running");

    let manual = startWithTrace();
    manual = reduce(manual, {
      type: "run.event",
      event: {
        ...baseEvent(2, at(20)),
        type: "tool.rejected",
        name: "write_file",
        args: '{"path":"b.txt"}',
        reason: "user-denied",
        toolCallId: "c9",
      } as TraceEvent,
    });
    expect(manual.turns[0]!.tools[0]!.status).toBe("rejected");
    expect(manual.turns[0]!.tools[0]!.rejectedReason).toBe("user-denied");
    expect(manual.running).toBe(true);
  });
});

describe("tui-state reducer: layout, scroll, overlays, selection, resume", () => {
  it("resize updates dimensions and footer/header drop secondary metadata at narrow widths", () => {
    let state = reduce(startRun(fresh(), "hello"), {
      type: "header.patch",
      patch: { tokensIn: 1200, tokensOut: 300, contextPct: 42, bgCount: 2, turns: 3 },
    });
    state = reduce(state, { type: "resize", width: 160, height: 40 });
    expect(state.width).toBe(160);
    const wideFooter = renderFooterLines(state, 160);
    expect(wideFooter).toHaveLength(1);
    expect(wideFooter[0]).toContain("ctx 42%");
    expect(wideFooter[0]).toContain("bg 2");

    const narrowFooter = renderFooterLines(state, 60);
    expect(narrowFooter).toHaveLength(2);
    expect(narrowFooter[0]).not.toContain("ctx 42%");
    expect(narrowFooter[1]).toContain("ctx 42%");

    const tinyFooter = renderFooterLines(state, 30);
    expect(tinyFooter).toHaveLength(1);
    expect(tinyFooter[0]).not.toContain("ctx");

    const wideHeader = renderHeaderLines(state, 120)[0]!;
    expect(wideHeader).toContain("/repo/project");
    expect(wideHeader).toContain("model auto × harness auto");
    const narrowHeader = renderHeaderLines(state, 40)[0]!;
    expect(narrowHeader.length).toBeLessThanOrEqual(40);
    expect(narrowHeader).toContain("likewater");
  });

  it("scroll stops following when user moves up and resumes at bottom; new output flagged", () => {
    let state = startWithTrace();
    expect(state.scroll.following).toBe(true);

    state = reduce(state, { type: "scroll", action: "up" });
    expect(state.scroll.following).toBe(false);
    expect(state.scroll.offset).toBe(1);

    // New output while scrolled up flags the "new output" affordance.
    state = reduce(state, {
      type: "ui.event",
      event: { type: "assistant.delta", text: "more" },
      now: 2000,
    });
    expect(state.scroll.hasNewOutput).toBe(true);

    state = reduce(state, { type: "scroll", action: "pageDown" });
    expect(state.scroll.offset).toBe(0);
    expect(state.scroll.following).toBe(true);
    expect(state.scroll.hasNewOutput).toBe(false);

    state = reduce(state, { type: "scroll", action: "top" });
    expect(state.scroll.following).toBe(false);
    expect(state.scroll.offset).toBeGreaterThan(0);
    state = reduce(state, { type: "scroll", action: "end" });
    expect(state.scroll.following).toBe(true);
    expect(state.scroll.offset).toBe(0);
  });

  it("overlay open/close and report rendering", () => {
    let state = reduce(fresh(), { type: "overlay.open", overlay: { kind: "report" } });
    expect(state.overlay?.kind).toBe("report");
    expect(renderReportLines(undefined).join("\n")).toContain("No report available");

    const report = {
      traceId: "trace-1",
      taskId: "t1",
      modelId: "strong-a",
      harnessId: "execute-medium@1",
      outcome: "success",
      estimate,
      actual: {
        turns: 3,
        toolCalls: 2,
        toolFailures: 0,
        verificationsPassed: 1,
        verificationsFailed: 0,
        escalations: 0,
        costUsd: 0.008,
        latencyMs: 4000,
      },
      observedDifficulty: 2,
      calibration: { difficultyError: 0 },
      attribution: ["command verifier passed"],
      recommendations: ["keep cheap-b"],
      reporter: "deterministic",
      pricing: { version: "v1", source: "models.yaml" },
    } as unknown as ExecutionReport;
    const lines = renderReportLines(report, { traceId: "trace-1", sessionId: "sess-1" }).join("\n");
    expect(lines).toContain("Report · t1 · outcome success");
    expect(lines).toContain("Attribution");
    expect(lines).toContain("Recommendations");
    expect(lines).toContain("Candidate routing");
    expect(lines).toContain("selected strong-a × execute-medium@1");
    expect(lines).toContain("traceId: trace-1");
    expect(lines).toContain("session: sess-1");

    state = reduce(
      state,
      { type: "header.patch", patch: { selectedModel: "cheap-b" } },
      { type: "selection", model: "strong-a", harness: "execute-medium@1" },
      { type: "overlay.close" },
    );
    expect(state.overlay).toBeUndefined();
    expect(state.header.selectedModel).toBe("strong-a");
    expect(state.header.selectedHarness).toBe("execute-medium@1");
    // Selection only affects the next run; it does not rewrite the last/active dispatch.
    expect(state.turns).toHaveLength(0);
    expect(renderHeaderLines(state, 120)[0]).toContain("model strong-a × harness execute-medium@1");

    state = reduce(state, { type: "selection", model: null, harness: null });
    expect(state.header.selectedModel).toBeUndefined();
    expect(state.header.selectedHarness).toBeUndefined();
  });

  it("system.answer turns are rendered as compact system lines", () => {
    const state = reduce(fresh(), {
      type: "system.answer",
      user: "status",
      answer: "outcome: success",
      now: 500,
    });
    expect(state.turns[0]!.system).toBe(true);
    expect(renderTranscriptLines(state, { color: false }).join("\n")).toContain(
      "· status: outcome: success",
    );
  });

  it("hydrate restores turns/header/report for -c/-s resume", () => {
    const events = [
      { ...baseEvent(1, at(1)), type: "estimate.produced", estimate } as TraceEvent,
      {
        ...baseEvent(2, at(2)),
        type: "dispatch.decided",
        decision: {
          modelId: "strong-a",
          harnessId: "execute-medium@1",
          delegate: false,
          utility: 1,
          reasons: [],
        },
      } as TraceEvent,
      {
        ...baseEvent(3, at(3)),
        type: "tool.called",
        name: "write_file",
        args: '{"path":"sum.js","content":"x\\ny"}',
        ok: true,
        latencyMs: 5,
      } as TraceEvent,
      {
        ...baseEvent(4, at(4)),
        type: "run.finished",
        outcome: "success",
        costUsd: 0.001,
        latencyMs: 100,
        turns: 2,
      } as TraceEvent,
    ];
    const turns = hydrateTurns(
      [
        { role: "user", content: "fix sum" },
        { role: "assistant", content: "Done." },
      ],
      events,
    );
    expect(turns).toHaveLength(1);
    expect(turns[0]!.card.estimate?.expectedTurns).toBe(2);
    expect(turns[0]!.card.outcome).toBe("success");
    expect(turns[0]!.tools[0]!.diffAdded).toBe(2);

    let state = reduce(fresh(), {
      type: "hydrate",
      turns,
      sessionId: "sess-1",
      outcome: "success",
      turnsCount: 2,
      costUsd: 0.001,
      modelId: "strong-a",
      harnessId: "execute-medium@1",
      estimate,
      now: 5000,
    });
    expect(state.header.sessionId).toBe("sess-1");
    expect(state.header.outcome).toBe("success");
    expect(state.header.costUsd).toBe(0.001);
    expect(state.header.lastModelId).toBe("strong-a");
    expect(state.running).toBe(false);

    state = applyResumeSummary(state, {
      sessionId: "sess-2",
      outcome: "aborted",
      modelId: "cheap-b",
    });
    expect(state.header.sessionId).toBe("sess-2");
    expect(state.header.outcome).toBe("aborted");
    expect(state.header.lastModelId).toBe("cheap-b");
  });
});

describe("workbench menus and help", () => {
  it("autocomplete filters slash commands, /model args and @ workspace files", async () => {
    const provider = new WorkbenchAutocompleteProvider({
      basePath: "/repo",
      modelIds: () => ["strong-a", "cheap-b"],
      harnessIds: () => ["execute-medium@1"],
      fileEntries: () => [
        { value: "README.md", label: "README.md" },
        { value: "src/", label: "src/" },
        { value: "src/app.ts", label: "app.ts" },
      ],
    });
    const opts = { signal: new AbortController().signal };
    const slash = await provider.getSuggestions(["/"], 0, 1, opts);
    expect(slash?.items.map((i) => i.value)).toEqual(
      expect.arrayContaining([
        "help",
        "status",
        "report",
        "sessions",
        "model",
        "harness",
        "fork",
        "quit",
      ]),
    );
    const filtered = await provider.getSuggestions(["/mod"], 0, 4, opts);
    expect(filtered?.items.map((i) => i.value)).toEqual(["model"]);

    const modelArg = await provider.getSuggestions(["/model st"], 0, 9, opts);
    expect(modelArg?.items.map((i) => i.value)).toEqual(["strong-a"]);
    // Complete arg closes the menu so Enter submits.
    expect(await provider.getSuggestions(["/model strong-a"], 0, 16, opts)).toBeNull();

    const at = await provider.getSuggestions(["look at @src"], 0, 12, opts);
    expect(at?.items.map((i) => i.value)).toContain("src/app.ts");

    const applied = provider.applyCompletion(
      ["/que"],
      0,
      4,
      { value: "queue", label: "queue" },
      "/que",
    );
    expect(applied.lines[0]).toBe("/queue ");
    const fileApplied = provider.applyCompletion(
      ["open @RE"],
      0,
      8,
      { value: "README.md", label: "README.md" },
      "@RE",
    );
    expect(fileApplied.lines[0]).toBe("open README.md ");
  });

  it("help lists discoverable commands, keybindings and approval behavior", () => {
    const help = workbenchHelpLines().join("\n");
    for (const cmd of [
      "/help",
      "/status",
      "/report",
      "/sessions",
      "/model",
      "/harness",
      "/btw",
      "/bg",
      "/fork",
      "/quit",
    ]) {
      expect(help).toContain(cmd);
    }
    expect(help).toContain("Ctrl+O");
    expect(help).toContain("Ctrl+X");
    expect(help).toContain("Esc");
    expect(help).toContain("allow once");
    expect(help).toContain("deny");
    expect(help).toContain("no task-level y/N prompt");
  });
});
