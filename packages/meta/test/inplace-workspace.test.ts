import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  dumpYaml,
  readTrace,
  type SessionState,
  SessionStateSchema,
  type TaskSpec,
} from "@likewater/core";
import { FakeAdapter, type FakeStep } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { type AdapterFactory, loadTaskFile, Pipeline, ruleEstimate } from "../src/index.js";

let root: string;
let targetDir: string;

beforeEach(() => {
  root = createTempRoot("lw-inplace-");
  targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-inplace-target-"));
  fs.writeFileSync(path.join(targetDir, "existing.txt"), "keep\n", "utf8");
});

afterEach(() => {
  cleanupTempRoot(root);
  fs.rmSync(targetDir, { recursive: true, force: true });
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

function inPlaceTask(): { task: TaskSpec; taskDir: string } {
  const loaded = loadTaskFile(TASK_PATH());
  // No verifiers: the real target cwd has no sibling verifiers directory.
  return { task: { ...loaded.task, verifiers: [] }, taskDir: loaded.taskDir };
}

function readRunSession(traceId: string): SessionState {
  const file = path.join(root, "runs", traceId, "session.json");
  return SessionStateSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

describe("in-place workspace mode", () => {
  it("edits the real target directory and keeps run records out of it", async () => {
    const { task, taskDir } = inPlaceTask();
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const result = await pipeline.run({
      task,
      taskDir,
      workspaceMode: "inPlace",
      workspaceDir: targetDir,
      noReport: true,
    });
    expect(result.outcome).toBe("success");
    expect(result.workspaceMode).toBe("inPlace");
    expect(result.workspaceDir).toBe(path.resolve(targetDir));
    // Fake model applies the task solution directly into targetDir.
    expect(fs.existsSync(path.join(targetDir, "sum.js"))).toBe(true);
    expect(fs.readFileSync(path.join(targetDir, "existing.txt"), "utf8")).toBe("keep\n");

    // No workspace copy in the runDir; session.json points at the real cwd.
    expect(fs.existsSync(path.join(result.runDir, "workspace"))).toBe(false);
    expect(fs.existsSync(path.join(result.runDir, "session.json"))).toBe(true);
    const session = readRunSession(result.traceId);
    expect(session.workspaceDir).toBe(path.resolve(targetDir));
    const started = result.events.find((e) => e.type === "run.started");
    expect(started && started.type === "run.started" && started.workspaceDir).toBe(
      path.resolve(targetDir),
    );
    // Target directory stays free of runs/traces.
    expect(fs.existsSync(path.join(targetDir, "runs"))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "traces"))).toBe(false);
    // Traces still land under the LikeWater root.
    expect(readTrace(result.tracePath).length).toBe(result.events.length);
    expect(path.resolve(result.tracePath).startsWith(path.resolve(root))).toBe(true);
  });

  it("resumes an in-place session against the same real workspace", async () => {
    const { task: baseTask } = inPlaceTask();
    // Persist a task.yaml with a simple verifier checked against the in-place target.
    const taskDir = path.join(root, "inplace-task");
    fs.mkdirSync(taskDir, { recursive: true });
    const task: TaskSpec = {
      ...baseTask,
      id: "inplace-resume",
      verifiers: [{ type: "command", cmd: "test -f resumed.txt" }],
    };
    fs.writeFileSync(path.join(taskDir, "task.yaml"), dumpYaml(task), "utf8");
    let phase: "first" | "resume" = "first";
    const resumeStep: FakeStep = {
      toolCalls: [{ name: "write_file", arguments: { path: "resumed.txt", content: "ok\n" } }],
    };
    const factory: AdapterFactory = (modelId, { stage, task: ctxTask }) => {
      if (stage === "estimate") {
        const step = { object: ruleEstimate(ctxTask) };
        return new FakeAdapter({ id: modelId, script: [step, step] });
      }
      if (stage === "execute") {
        if (phase === "first") {
          return new FakeAdapter({
            id: modelId,
            script: [{ text: "I could not finish the task." }],
          });
        }
        return new FakeAdapter({ id: modelId, script: [resumeStep, { text: "Done." }] });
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
      task,
      taskDir,
      workspaceMode: "inPlace",
      workspaceDir: targetDir,
      noReport: true,
    });
    expect(first.outcome).toBe("failed");
    const sessionFile = path.join(root, "runs", first.traceId, "session.json");

    phase = "resume";
    const resumed = await pipeline.run({
      resumePath: sessionFile,
      maxTurns: 5,
      noReport: true,
    });
    expect(resumed.outcome).toBe("success");
    expect(resumed.workspaceMode).toBe("inPlace");
    expect(resumed.workspaceDir).toBe(path.resolve(targetDir));
    expect(fs.readFileSync(path.join(targetDir, "resumed.txt"), "utf8")).toBe("ok\n");
    expect(fs.existsSync(path.join(targetDir, "runs"))).toBe(false);
    expect(fs.existsSync(path.join(resumed.runDir, "workspace"))).toBe(false);
    expect(readRunSession(first.traceId).workspaceDir).toBe(path.resolve(targetDir));
  });
});
