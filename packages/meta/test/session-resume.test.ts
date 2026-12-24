import fs from "node:fs";
import path from "node:path";
import { readTrace, type SessionState, SessionStateSchema } from "@likewater/core";
import { FakeAdapter, type FakeStep } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { type AdapterFactory, loadTaskFile, Pipeline, ruleEstimate } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-resume-");
  // Add a tiny harness (maxTurns 2) for exhaustion/resume testing.
  const harnessDir = path.join(root, "harnesses");
  const template = fs.readFileSync(path.join(harnessDir, "execute-medium@1.yaml"), "utf8");
  const tiny = template
    .replace(/^id: .*$/m, "id: execute-tiny")
    .replace(/^maxTurns: .*$/m, "maxTurns: 2")
    .replace(/^notes: .*$/m, "notes: Tiny harness for resume tests.");
  fs.writeFileSync(path.join(harnessDir, "execute-tiny@1.yaml"), tiny, "utf8");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

function solutionStep(): FakeStep {
  const solution = fs.readFileSync(
    path.join(root, "tasksets", "core-v0", "cf-sum-range", "solution", "sum.js"),
    "utf8",
  );
  return { toolCalls: [{ name: "write_file", arguments: { path: "sum.js", content: solution } }] };
}

function sessionPath(traceId: string): string {
  return path.join(root, "runs", traceId, "session.json");
}

function readSession(traceId: string): SessionState {
  return SessionStateSchema.parse(JSON.parse(fs.readFileSync(sessionPath(traceId), "utf8")));
}

function estimateAdapter(modelId: string, task: Parameters<typeof ruleEstimate>[0]): FakeAdapter {
  const step = { object: ruleEstimate(task) };
  return new FakeAdapter({ id: modelId, script: [step, step] });
}

describe("session resume", () => {
  it("resumes a turn-exhausted session, continues turn numbering and reuses the trace", async () => {
    let phase: "first" | "resume" = "first";
    const firstScript: FakeStep[] = [
      { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
      { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
    ];
    const resumeScript: FakeStep[] = [solutionStep(), { text: "Done." }];
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") return estimateAdapter(modelId, task);
      if (stage === "execute") {
        return new FakeAdapter({
          id: modelId,
          script: phase === "first" ? firstScript : resumeScript,
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };

    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const first = await pipeline.run({
      taskPath: TASK_PATH(),
      harnessId: "execute-tiny@1",
      noReport: true,
    });
    expect(first.outcome).toBe("failed");
    expect(first.turns).toBe(2);

    const failedSession = readSession(first.traceId);
    expect(failedSession.status).toBe("paused");
    expect(failedSession.pauseReason).toBe("max-turns");
    expect(failedSession.outcome).toBe("failed");
    expect(failedSession.turns).toBe(2);
    expect(failedSession.harnessId).toBe("execute-tiny@1");
    const firstTraceEvents = readTrace(first.tracePath);
    const firstEventCount = firstTraceEvents.length;

    phase = "resume";
    const resumed = await pipeline.run({
      resumePath: sessionPath(first.traceId),
      maxTurns: 4,
      noReport: true,
    });
    expect(resumed.outcome).toBe("success");
    expect(resumed.traceId).toBe(first.traceId);
    expect(resumed.tracePath).toBe(first.tracePath);
    expect(resumed.turns).toBe(4);

    const trace = readTrace(resumed.tracePath);
    expect(trace.length).toBeGreaterThan(firstEventCount);
    // seq is continuous and strictly increasing from 0
    expect(trace.map((e) => e.seq)).toEqual(trace.map((_, i) => i));
    const startedEvents = trace.filter(
      (e): e is Extract<typeof e, { type: "run.started" }> => e.type === "run.started",
    );
    expect(startedEvents).toHaveLength(2);
    expect(startedEvents[0]!.resumed).toBeUndefined();
    expect(startedEvents[1]!.resumed).toBe(true);
    expect(startedEvents[1]!.previousTurns).toBe(2);

    const turnNumbers = trace
      .filter((e): e is Extract<typeof e, { type: "turn.started" }> => e.type === "turn.started")
      .map((e) => e.turn);
    expect(turnNumbers).toEqual([1, 2, 3, 4]);

    const finalSession = readSession(first.traceId);
    expect(finalSession.status).toBe("finished");
    expect(finalSession.outcome).toBe("success");
    expect(finalSession.turns).toBe(4);
    expect(finalSession.traceFile).toBe(path.resolve(resumed.tracePath));
    expect(finalSession.messages.length).toBeGreaterThan(failedSession.messages.length);
  });

  it("resumes a finished+success session, appending turns to the same trace", async () => {
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const done = await pipeline.run({ taskPath: TASK_PATH(), noReport: true });
    expect(done.outcome).toBe("success");
    const session = readSession(done.traceId);
    expect(session.status).toBe("finished");
    expect(session.outcome).toBe("success");
    const previousTurns = session.turns;
    const previousMessageCount = session.messages.length;
    const traceBefore = readTrace(done.tracePath);
    const startedBefore = traceBefore.filter(
      (e): e is Extract<typeof e, { type: "run.started" }> => e.type === "run.started",
    );
    expect(startedBefore).toHaveLength(1);

    const resumed = await pipeline.run({
      resumePath: sessionPath(done.traceId),
      maxTurns: Math.max(previousTurns + 5, 10),
      noReport: true,
    });
    expect(resumed.outcome).toBe("success");
    expect(resumed.traceId).toBe(done.traceId);
    expect(resumed.turns).toBeGreaterThan(previousTurns);

    const traceAfter = readTrace(done.tracePath);
    const startedAfter = traceAfter.filter(
      (e): e is Extract<typeof e, { type: "run.started" }> => e.type === "run.started",
    );
    expect(startedAfter).toHaveLength(2);
    expect(startedAfter[1]!.resumed).toBe(true);
    const finalSession = readSession(done.traceId);
    expect(finalSession.status).toBe("finished");
    expect(finalSession.outcome).toBe("success");
    expect(finalSession.turns).toBe(resumed.turns);
    expect(finalSession.messages.length).toBeGreaterThan(previousMessageCount);
  });

  it("resumes a finished session whose outcome is failed", async () => {
    let phase: "first" | "resume" = "first";
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") return estimateAdapter(modelId, task);
      if (stage === "execute") {
        if (phase === "first") {
          return new FakeAdapter({
            id: modelId,
            script: [{ toolCalls: [{ name: "list_dir", arguments: { path: "." } }] }],
          });
        }
        return new FakeAdapter({
          id: modelId,
          script: [solutionStep(), { text: "Done." }],
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const first = await pipeline.run({
      taskPath: TASK_PATH(),
      harnessId: "execute-tiny@1",
      noReport: true,
    });
    expect(first.outcome).toBe("failed");
    expect(first.turns).toBe(2);
    const failedSession = readSession(first.traceId);
    expect(failedSession.status).toBe("finished");
    expect(failedSession.outcome).toBe("failed");

    phase = "resume";
    const resumed = await pipeline.run({
      resumePath: sessionPath(first.traceId),
      maxTurns: 4,
      noReport: true,
    });
    expect(resumed.outcome).toBe("success");
    expect(resumed.traceId).toBe(first.traceId);
    expect(resumed.turns).toBe(4);
    const finalSession = readSession(first.traceId);
    expect(finalSession.status).toBe("finished");
    expect(finalSession.outcome).toBe("success");
  });

  it("resumes a finished session whose outcome is aborted", async () => {
    const loaded = loadTaskFile(TASK_PATH());
    const task = {
      ...loaded.task,
      budget: { maxUsd: 0.01, maxTurns: 12, maxLatencyMs: 180000 },
    };
    let phase: "first" | "resume" = "first";
    const factory: AdapterFactory = (modelId, { stage, task: ctxTask }) => {
      if (stage === "estimate") return estimateAdapter(modelId, ctxTask);
      if (stage === "execute") {
        if (phase === "first") {
          return new FakeAdapter({
            id: modelId,
            script: [{ text: "expensive response", costUsd: 0.05 }],
          });
        }
        return new FakeAdapter({
          id: modelId,
          script: [solutionStep(), { text: "Done." }],
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const first = await pipeline.run({ task, taskDir: loaded.taskDir, noReport: true });
    expect(first.outcome).toBe("aborted");
    const abortedSession = readSession(first.traceId);
    expect(abortedSession.status).toBe("finished");
    expect(abortedSession.outcome).toBe("aborted");

    phase = "resume";
    const resumed = await pipeline.run({
      resumePath: sessionPath(first.traceId),
      noReport: true,
    });
    expect(resumed.outcome).toBe("success");
    expect(resumed.traceId).toBe(first.traceId);
    expect(resumed.turns).toBeGreaterThan(first.turns);
    const finalSession = readSession(first.traceId);
    expect(finalSession.status).toBe("finished");
    expect(finalSession.outcome).toBe("success");
  });

  it("uses session.turns + harness.maxTurns as default resume turn cap", async () => {
    let phase: "first" | "resume" = "first";
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") return estimateAdapter(modelId, task);
      if (stage === "execute") {
        if (phase === "first") {
          return new FakeAdapter({
            id: modelId,
            script: [
              { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
              { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
            ],
          });
        }
        return new FakeAdapter({
          id: modelId,
          script: [solutionStep(), { text: "Done." }],
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const first = await pipeline.run({
      taskPath: TASK_PATH(),
      harnessId: "execute-tiny@1",
      noReport: true,
    });
    expect(first.outcome).toBe("failed");
    expect(first.turns).toBe(2);

    phase = "resume";
    const resumed = await pipeline.run({
      resumePath: sessionPath(first.traceId),
      noReport: true,
    });
    expect(resumed.outcome).toBe("success");
    // tiny harness maxTurns = 2, resumed from turns 2 -> cap 4
    expect(resumed.turns).toBe(4);
  });

  it("rejects resume when maxTurns is not greater than session turns", async () => {
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") return estimateAdapter(modelId, task);
      if (stage === "execute") {
        return new FakeAdapter({
          id: modelId,
          script: [
            { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
            { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
          ],
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };
    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    const first = await pipeline.run({
      taskPath: TASK_PATH(),
      harnessId: "execute-tiny@1",
      noReport: true,
    });
    await expect(
      pipeline.run({ resumePath: sessionPath(first.traceId), maxTurns: 2, noReport: true }),
    ).rejects.toThrow(/must be greater than session turns/i);
  });
});
