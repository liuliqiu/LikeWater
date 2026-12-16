import fs from "node:fs";
import path from "node:path";
import { readTrace, type SessionState, SessionStateSchema } from "@likewater/core";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { type AdapterFactory, loadTaskFile, Pipeline, ruleEstimate } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-session-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

function readSession(traceId: string): SessionState {
  const file = path.join(root, "runs", traceId, "session.json");
  expect(fs.existsSync(file)).toBe(true);
  return SessionStateSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

function estimateAdapter(modelId: string, task: Parameters<typeof ruleEstimate>[0]): FakeAdapter {
  const step = { object: ruleEstimate(task) };
  return new FakeAdapter({ id: modelId, script: [step, step] });
}

describe("session persistence", () => {
  it("success path: session.json records finished state, turns and messages", async () => {
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const result = await pipeline.run({ taskPath: TASK_PATH() });
    expect(result.outcome).toBe("success");

    const loaded = loadTaskFile(TASK_PATH());
    const session = readSession(result.traceId);
    expect(session.version).toBe(1);
    expect(session.traceId).toBe(result.traceId);
    expect(session.taskId).toBe("cf-sum-range");
    expect(session.taskDir).toBe(path.resolve(root, "tasksets", "core-v0", "cf-sum-range"));
    expect(session.workspaceDir).toBe(path.resolve(result.workspaceDir));
    expect(session.traceFile).toBe(path.resolve(result.tracePath));
    expect(session.modelId).toBe("strong-a");
    expect(session.harnessId).toBe("execute-medium@1");
    expect(session.status).toBe("finished");
    expect(session.outcome).toBe("success");
    expect(session.turns).toBe(result.turns);

    const finished = result.events.find((e) => e.type === "run.finished");
    expect(finished && finished.type === "run.finished" && finished.turns).toBe(session.turns);

    expect(session.messages.length).toBeGreaterThan(0);
    expect(session.messages[0]).toEqual({ role: "user", content: loaded.task.input });
    expect(
      session.messages.some((m) => m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0),
    ).toBe(true);
    expect(session.messages.some((m) => m.role === "tool")).toBe(true);

    expect(session.estimate?.difficulty).toBeGreaterThanOrEqual(1);
    expect(session.decision?.modelId).toBe("strong-a");
    expect(session.maxTurns).toBeGreaterThanOrEqual(session.turns);
    expect(session.counters.toolCalls).toBeGreaterThan(0);
    expect(session.counters.verificationsPassed).toBe(1);
    expect(session.counters.verificationsFailed).toBe(0);
  });

  it("failure path: script exhaustion still persists session with failure outcome", async () => {
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") return estimateAdapter(modelId, task);
      if (stage === "execute") {
        // Only one tool-call step, so the second turn exhausts the FakeAdapter script.
        return new FakeAdapter({
          id: modelId,
          script: [{ toolCalls: [{ name: "list_dir", arguments: { path: "." } }] }],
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
    const result = await pipeline.run({ taskPath: TASK_PATH() });
    expect(result.outcome).toBe("failed");
    expect(result.turns).toBe(2);

    const session = readSession(result.traceId);
    expect(session.status).toBe("finished");
    expect(session.outcome).toBe("failed");
    expect(session.turns).toBe(result.turns);
    const trace = readTrace(result.tracePath);
    const finished = trace.find((e) => e.type === "run.finished");
    expect(finished && finished.type === "run.finished" && finished.turns).toBe(session.turns);

    const loaded = loadTaskFile(TASK_PATH());
    expect(session.messages[0]).toEqual({ role: "user", content: loaded.task.input });
    expect(session.messages.some((m) => m.role === "tool")).toBe(true);
    expect(session.counters.toolCalls).toBe(1);
  });

  it("records escalation counters when a weak model fails verification", async () => {
    const factory: AdapterFactory = (modelId, { stage, task }) => {
      if (stage === "estimate") return estimateAdapter(modelId, task);
      if (stage === "execute") {
        if (modelId === "cheap-b") {
          return new FakeAdapter({
            id: modelId,
            script: [{ text: "I could not finish the task." }],
          });
        }
        return new FakeAdapter({
          id: modelId,
          script: [{ text: "I could not finish the task either." }],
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
    const result = await pipeline.run({
      taskPath: TASK_PATH(),
      modelId: "cheap-b",
      noReport: true,
    });
    expect(result.outcome).toBe("failed");

    const session = readSession(result.traceId);
    expect(session.status).toBe("finished");
    expect(session.outcome).toBe("failed");
    expect(session.turns).toBe(result.turns);
    expect(session.counters.escalations).toBe(1);
    expect(session.counters.verificationsFailed).toBe(2);
    expect(
      session.messages.some((m) => m.role === "user" && /Verification failed/.test(m.content)),
    ).toBe(true);
  });
});
