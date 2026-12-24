import fs from "node:fs";
import path from "node:path";
import {
  createWorktreeWorkspace,
  git,
  gitHeadCommit,
  readTrace,
  SessionStateSchema,
  TaskSpecSchema,
} from "@likewater/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { loadTaskFile, Pipeline } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-ws-pipeline-");
});
afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

describe("workspace provenance in pipeline", () => {
  it("copy mode records provenance in session, trace and report and leaves origin untouched", async () => {
    const originDir = path.join(root, "origin-repo");
    fs.mkdirSync(path.join(originDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(originDir, "src", "a.txt"), "origin\n", "utf8");
    const loaded = loadTaskFile(TASK_PATH());
    // Fixture: copy the real fixture + declare a logical origin directory.
    const task = TaskSpecSchema.parse({
      ...loaded.task,
      workspaceOrigin: originDir,
      verifiers: [],
    });
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const result = await pipeline.run({
      task,
      taskDir: loaded.taskDir,
      reporterMode: "deterministic",
    });
    expect(result.outcome).toBe("success");
    expect(result.workspaceMode).toBe("copy");
    expect(result.workspaceOrigin).toMatchObject({
      mode: "copy",
      originWorkspaceDir: path.resolve(originDir),
    });
    expect(result.report?.workspaceOrigin?.originWorkspaceDir).toBe(path.resolve(originDir));

    const runSession = SessionStateSchema.parse(
      JSON.parse(fs.readFileSync(path.join(result.runDir, "session.json"), "utf8")),
    );
    expect(runSession.workspaceOrigin?.mode).toBe("copy");
    expect(runSession.workspaceOrigin?.sourceWorkspaceDir).toBe(
      path.resolve(loaded.taskDir, "workspace"),
    );

    const trace = readTrace(result.tracePath);
    const started = trace.find((e) => e.type === "run.started");
    expect(
      started && started.type === "run.started" ? started.workspaceOrigin?.originWorkspaceDir : "",
    ).toBe(path.resolve(originDir));
    // Origin directory was never modified.
    expect(fs.readFileSync(path.join(originDir, "src", "a.txt"), "utf8")).toBe("origin\n");
    expect(fs.readdirSync(originDir)).toEqual(["src"]);
  });

  it("worktree mode uses a detached git folder fixture and records baseCommit/diff", async () => {
    // Build a git repo fixture as the task workspace.
    const repoDir = path.join(root, "tasksets", "core-v0", "git-sum");
    fs.mkdirSync(path.join(repoDir, "workspace"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "workspace", "sum.js"), "export const sum = 0;\n");
    git(path.join(repoDir, "workspace"), ["init", "-q"]);
    git(path.join(repoDir, "workspace"), ["config", "user.email", "t@example.com"]);
    git(path.join(repoDir, "workspace"), ["config", "user.name", "T"]);
    git(path.join(repoDir, "workspace"), ["add", "-A"]);
    git(path.join(repoDir, "workspace"), ["commit", "-qm", "init"]);
    const baseCommit = gitHeadCommit(path.join(repoDir, "workspace"))!;
    const solution = fs.readFileSync(
      path.join(root, "tasksets", "core-v0", "cf-sum-range", "solution", "sum.js"),
      "utf8",
    );
    fs.mkdirSync(path.join(repoDir, "solution"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "solution", "sum.js"), solution, "utf8");
    const taskYaml = [
      "id: git-sum",
      "kind: code-fix",
      "input: Fix sum.js",
      "sideEffect: reversible",
      "workspace: workspace",
      "workspaceMode: worktree",
      "verifiers: []",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(repoDir, "task.yaml"), taskYaml, "utf8");

    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    const result = await pipeline.run({
      taskPath: path.join(repoDir, "task.yaml"),
      reporterMode: "deterministic",
    });
    expect(result.outcome).toBe("success");
    expect(result.workspaceMode).toBe("worktree");
    expect(result.workspaceOrigin).toMatchObject({
      mode: "worktree",
      sourceWorkspaceDir: path.resolve(repoDir, "workspace"),
      baseCommit,
      sourceDirty: false,
    });
    expect(result.report?.workspaceDiff?.available).toBe(true);
    expect(result.report?.workspaceDiff?.changedFiles).toContain("sum.js");
    // Source repo still clean at baseCommit.
    expect(gitHeadCommit(path.join(repoDir, "workspace"))).toBe(baseCommit);
    expect(git(path.join(repoDir, "workspace"), ["status", "--porcelain"]).stdout.trim()).toBe("");
  });

  it("parses task schema workspaceOrigin/workspaceMode including in-place alias", () => {
    const parsed = TaskSpecSchema.parse({
      id: "t",
      kind: "code-fix",
      input: "x",
      sideEffect: "reversible",
      workspaceOrigin: "/tmp/origin",
      workspaceMode: "in-place",
    });
    expect(parsed.workspaceOrigin).toBe("/tmp/origin");
    expect(parsed.workspaceMode).toBe("inPlace");
    expect(
      TaskSpecSchema.parse({
        id: "t2",
        kind: "code-fix",
        input: "x",
        sideEffect: "reversible",
        workspaceMode: "worktree",
      }).workspaceMode,
    ).toBe("worktree");
    expect(() =>
      TaskSpecSchema.parse({
        id: "t3",
        kind: "code-fix",
        input: "x",
        sideEffect: "reversible",
        workspaceMode: "bogus",
      }),
    ).toThrow();
  });

  it("createWorktreeWorkspace rejects non-git fixtures and cleans metadata", () => {
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain, { recursive: true });
    expect(() =>
      createWorktreeWorkspace({ sourceDir: plain, worktreeDir: path.join(root, "wt") }),
    ).toThrow(/git repository fixture/i);
  });
});
