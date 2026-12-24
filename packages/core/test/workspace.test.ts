import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertShellCommandAllowed,
  buildCopyWorkspaceOrigin,
  buildDeterministicReport,
  type CompiledHarnessView,
  collectWorkspaceDiff,
  createWorktreeWorkspace,
  formatReportSummary,
  git,
  gitHeadCommit,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type RuntimeDeps,
  removeWorktreeMetadata,
  resolveInsideWorkspace,
  rewriteShellCommand,
  runTask,
  SessionStateSchema,
  type TaskSpec,
  ToolRegistry,
  ToolRejectedError,
  type WorkspaceOrigin,
} from "../src/index.js";

let root: string;
let originDir: string;

function gitInit(dir: string): void {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "T"]);
}

function write(dir: string, rel: string, content: string): void {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-ws-"));
  originDir = path.join(root, "task_center");
  fs.mkdirSync(originDir, { recursive: true });
  write(originDir, "src/a.txt", "hello\n");
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const harnessSpec = {
  id: "execute-ws",
  version: 1,
  level: "loose" as const,
  systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nWorkspace: {{workspace}}",
  tools: { allow: ["read_file", "write_file", "run_command"] },
  maxTurns: 6,
  createdBy: "hand" as const,
};
const harness: CompiledHarnessView = {
  spec: harnessSpec,
  render: (vars) =>
    harnessSpec.systemTemplate.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k: string) => vars[k] ?? ""),
};

function scriptAdapter(steps: Array<() => ModelResponse>): ModelAdapter {
  let i = 0;
  return {
    id: "fake-ws",
    capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
    async call(_req: ModelRequest): Promise<ModelResponse> {
      const step = steps[i++];
      if (!step) throw new Error("script exhausted");
      return step();
    },
  };
}

function toolStep(name: string, args: Record<string, unknown>): () => ModelResponse {
  return () => ({
    text: "",
    toolCalls: [{ id: "c1", name, arguments: args }],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0 },
    latencyMs: 1,
    finishReason: "tool-calls",
  });
}
function textStep(text = "Done."): () => ModelResponse {
  return () => ({
    text,
    toolCalls: [],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0 },
    latencyMs: 1,
    finishReason: "stop",
  });
}

function makeDeps(adapter: ModelAdapter): RuntimeDeps {
  return {
    estimate: () => ({
      difficulty: 1,
      risk: "low",
      verifiability: "objective",
      expectedTurns: 2,
      neededCapabilities: ["tools"],
      expectedCostUsd: 0,
      expectedLatencyMs: 10,
      confidence: 0.5,
      reasons: ["test"],
      source: "fallback",
    }),
    route: () => ({
      modelId: "fake-ws",
      harnessId: "execute-ws@1",
      delegate: false,
      utility: 1,
      reasons: ["test"],
    }),
    loadHarness: () => harness,
    report: (ctx) =>
      buildDeterministicReport({
        traceId: ctx.traceId,
        task: ctx.task,
        modelId: ctx.modelId,
        harnessId: ctx.harnessId,
        outcome: ctx.outcome,
        estimate: ctx.estimate,
        actual: ctx.actual,
        maxTurns: ctx.maxTurns,
        events: ctx.events,
        ...(ctx.workspaceOrigin ? { workspaceOrigin: ctx.workspaceOrigin } : {}),
      }),
    getAdapter: () => adapter,
  };
}

function makeTask(overrides: Partial<TaskSpec> = {}): { task: TaskSpec; taskDir: string } {
  const taskDir = path.join(root, "task");
  fs.mkdirSync(taskDir, { recursive: true });
  const task: TaskSpec = {
    id: "ws-task",
    kind: "code-fix",
    input: "Do it.",
    sideEffect: "reversible",
    verifiers: [],
    ...overrides,
  };
  return { task, taskDir };
}

describe("copy-mode provenance and origin path mapping", () => {
  it("records workspaceOrigin in session, trace and report", async () => {
    const { task, taskDir } = makeTask({ workspaceOrigin: originDir });
    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(scriptAdapter([textStep()])),
    );
    expect(result.workspaceMode).toBe("copy");
    expect(result.workspaceOrigin).toMatchObject({
      mode: "copy",
      sourceWorkspaceDir: path.resolve(taskDir, "workspace"),
      originWorkspaceDir: path.resolve(originDir),
    });
    const session = SessionStateSchema.parse(
      JSON.parse(fs.readFileSync(path.join(result.runDir, "session.json"), "utf8")),
    );
    expect(session.workspaceOrigin?.originWorkspaceDir).toBe(path.resolve(originDir));
    const started = result.events.find((e) => e.type === "run.started");
    expect(
      started && started.type === "run.started" ? started.workspaceOrigin?.mode : undefined,
    ).toBe("copy");
    expect(result.report?.workspaceOrigin?.originWorkspaceDir).toBe(path.resolve(originDir));
    const summary = formatReportSummary(result.report!);
    expect(summary).toContain(`originWorkspaceDir: ${path.resolve(originDir)}`);
    expect(summary).toContain("workspaceMode: copy");
  });

  it("remaps origin absolute paths in run_command and file tools without touching origin", async () => {
    // Fixture with content mirroring the logical origin.
    const taskDir = path.join(root, "task");
    write(taskDir, "workspace/src/a.txt", "hello\n");
    const task: TaskSpec = {
      id: "ws-map",
      kind: "code-fix",
      input: "Do it.",
      sideEffect: "reversible",
      verifiers: [],
      workspaceOrigin: originDir,
    };
    const adapter = scriptAdapter([
      toolStep("run_command", {
        cmd: `git -C ${originDir} status 2>&1 || true; cat ${originDir}/src/a.txt; echo hi > ${originDir}/src/a.txt`,
      }),
      toolStep("write_file", { path: `${originDir}/src/b.txt`, content: "mapped\n" }),
      textStep(),
    ]);
    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(adapter),
    );
    // Origin repo untouched; run copy updated.
    expect(fs.readFileSync(path.join(originDir, "src/a.txt"), "utf8")).toBe("hello\n");
    expect(fs.existsSync(path.join(originDir, "src/b.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(result.workspaceDir, "src/a.txt"), "utf8")).toBe("hi\n");
    expect(fs.readFileSync(path.join(result.workspaceDir, "src/b.txt"), "utf8")).toBe("mapped\n");
  });

  it("still rejects truly external absolute paths with a mapping hint", async () => {
    const { task, taskDir } = makeTask({ workspaceOrigin: originDir });
    const adapter = scriptAdapter([
      toolStep("run_command", { cmd: "cat /etc/hostname" }),
      textStep(),
    ]);
    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(adapter),
    );
    const rejected = result.events.filter((e) => e.type === "tool.rejected");
    expect(rejected).toHaveLength(1);
    if (rejected[0]!.type === "tool.rejected") {
      expect(rejected[0]!.reason).toMatch(/mapped origins/);
    }
    expect(result.report?.actual.toolFailures).toBe(1);
    expect(result.report?.actual.toolRejected).toBe(1);
    expect(result.report?.actual.commandFailed).toBe(0);
  });

  it("splits report counters into toolRejected vs commandFailed", async () => {
    const { task, taskDir } = makeTask({ workspaceOrigin: originDir });
    const adapter = scriptAdapter([
      toolStep("run_command", { cmd: "cat ../outside.txt" }),
      toolStep("run_command", { cmd: "exit 3" }),
      toolStep("read_file", { path: "missing.txt" }),
      textStep(),
    ]);
    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(adapter),
    );
    // 1 rejected (traversal), 2 executed-but-failed (exit 3 + missing file)
    expect(result.report?.actual.toolRejected).toBe(1);
    expect(result.report?.actual.commandFailed).toBe(2);
    expect(result.report?.actual.toolFailures).toBe(3);
    expect(result.report?.attribution).toContain("tool-rejected>0");
    expect(result.report?.attribution).toContain("command-failed>0");
    const summary = formatReportSummary(result.report!);
    expect(summary).toContain("rejected: 1, commandFailed: 2");
  });

  it("shell rewrite is quote-aware and maps cd targets; file tools map absolute paths", async () => {
    const ws = path.join(root, "copy");
    fs.mkdirSync(ws, { recursive: true });
    const mappings = [{ from: originDir, to: ws }];
    expect(rewriteShellCommand(`git -C ${originDir} status`, ws, mappings).command).toBe(
      `git -C ${ws} status`,
    );
    expect(rewriteShellCommand(`cd ${originDir} && cat src/a.txt`, ws, mappings).command).toBe(
      `cd ${ws} && cat src/a.txt`,
    );
    expect(() => assertShellCommandAllowed("cat /etc/passwd", ws, mappings)).toThrow(
      ToolRejectedError,
    );
    const registry = new ToolRegistry();
    const ctx = {
      workspaceDir: ws,
      allowedTools: ["read_file", "write_file"],
      workspaceMappings: mappings,
    };
    await registry.execute("write_file", { path: `${originDir}/x.txt`, content: "ok" }, ctx);
    expect(fs.readFileSync(path.join(ws, "x.txt"), "utf8")).toBe("ok");
    expect(fs.existsSync(path.join(originDir, "x.txt"))).toBe(false);
    const read = await registry.execute("read_file", { path: `${originDir}/x.txt` }, ctx);
    expect(read.output).toBe("ok");
    expect(() => resolveInsideWorkspace(ws, "/etc/passwd", { mappings })).toThrow(
      ToolRejectedError,
    );
    const cmd = await registry.execute(
      "run_command",
      { cmd: `cat ${originDir}/x.txt` },
      { workspaceDir: ws, allowedTools: ["run_command"], workspaceMappings: mappings },
    );
    expect(cmd.ok).toBe(true);
    expect(cmd.output).toContain("ok");
  });
});

describe("git worktree workspace mode", () => {
  it("creates a detached worktree at baseCommit and records provenance/diff", async () => {
    write(originDir, "README.md", "origin\n");
    gitInit(originDir);
    git(originDir, ["add", "-A"]);
    git(originDir, ["commit", "-qm", "init"]);
    const head = gitHeadCommit(originDir)!;
    const taskDir = path.join(root, "task");
    fs.mkdirSync(taskDir, { recursive: true });
    const task: TaskSpec = {
      id: "wt",
      kind: "code-fix",
      input: "Edit a.txt",
      sideEffect: "reversible",
      verifiers: [],
      workspace: originDir,
    };
    const adapter = scriptAdapter([
      toolStep("write_file", { path: "src/a.txt", content: "changed\n" }),
      textStep(),
    ]);
    const result = await runTask(
      { rootDir: root, task, taskDir, workspaceMode: "worktree", reporterMode: "deterministic" },
      makeDeps(adapter),
    );
    expect(result.workspaceMode).toBe("worktree");
    expect(result.workspaceOrigin).toMatchObject({
      mode: "worktree",
      sourceWorkspaceDir: path.resolve(originDir),
      baseCommit: head,
      sourceDirty: false,
    });
    // Detached HEAD at baseCommit.
    const headInWs = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: result.workspaceDir,
      encoding: "utf8",
    }).trim();
    expect(headInWs).toBe(head);
    // Origin unchanged.
    expect(fs.readFileSync(path.join(originDir, "src/a.txt"), "utf8")).toBe("hello\n");
    // Report diff summary reflects the change.
    expect(result.report?.workspaceDiff?.available).toBe(true);
    expect(result.report?.workspaceDiff?.changedFiles).toContain("src/a.txt");
    expect(result.report?.workspaceDiff?.diff).toContain("+changed");
    // Cleanup removes worktree metadata.
    removeWorktreeMetadata(result.workspaceDir, originDir);
    expect(git(originDir, ["worktree", "list", "--porcelain"]).stdout).not.toContain(
      result.workspaceDir,
    );
  });

  it("snapshots a dirty source via temporary index without modifying the source", async () => {
    write(originDir, "README.md", "origin\n");
    gitInit(originDir);
    git(originDir, ["add", "-A"]);
    git(originDir, ["commit", "-qm", "init"]);
    const head = gitHeadCommit(originDir)!;
    // Dirty source: modified + untracked file.
    write(originDir, "src/a.txt", "dirty\n");
    write(originDir, "untracked.txt", "new\n");
    const statusBefore = git(originDir, ["status", "--porcelain"]).stdout;
    const indexBefore = fs.readFileSync(path.join(originDir, ".git", "index"));

    const created = createWorktreeWorkspace({
      sourceDir: originDir,
      worktreeDir: path.join(root, "wt-dirty"),
    });
    expect(created.origin.baseCommit).toBe(head);
    expect(created.origin.baseSnapshot).toBeTruthy();
    expect(created.origin.baseSnapshot).not.toBe(head);
    expect(created.origin.sourceDirty).toBe(true);
    // Source repo index/worktree/HEAD untouched (only .git/worktrees metadata added).
    expect(git(originDir, ["status", "--porcelain"]).stdout).toBe(statusBefore);
    expect(gitHeadCommit(originDir)).toBe(head);
    expect(fs.readFileSync(path.join(originDir, ".git", "index")).equals(indexBefore)).toBe(true);
    expect(fs.readFileSync(path.join(originDir, "src/a.txt"), "utf8")).toBe("dirty\n");
    // Worktree sees the snapshotted dirty state.
    expect(fs.readFileSync(path.join(created.workspaceDir, "src/a.txt"), "utf8")).toBe("dirty\n");
    expect(fs.existsSync(path.join(created.workspaceDir, "untracked.txt"))).toBe(true);
    // Diff against the snapshot starts empty, and provenance is recorded.
    const diff = collectWorkspaceDiff(created.workspaceDir, created.origin);
    expect(diff.available).toBe(true);
    expect(diff.baseSnapshot).toBe(created.origin.baseSnapshot);
    expect(diff.changedFiles).toEqual([]);
    removeWorktreeMetadata(created.workspaceDir, originDir);
    const worktreeList = git(originDir, ["worktree", "list", "--porcelain"]).stdout;
    expect(worktreeList).not.toContain(created.workspaceDir);
    // Snapshot commit is not referenced by any branch/HEAD.
    expect(gitHeadCommit(originDir)).toBe(head);
  });

  it("fails clearly for non-git fixtures in worktree mode", () => {
    expect(() =>
      createWorktreeWorkspace({
        sourceDir: originDir,
        worktreeDir: path.join(root, "wt-fail"),
      }),
    ).toThrow(/git repository fixture/i);
  });

  it("buildCopyWorkspaceOrigin records git baseline for git fixtures and non-git without it", () => {
    expect(
      buildCopyWorkspaceOrigin({
        workspaceDir: root,
        sourceWorkspaceDir: originDir,
      }),
    ).toEqual({
      mode: "copy",
      workspaceDir: path.resolve(root),
      sourceWorkspaceDir: path.resolve(originDir),
      originWorkspaceDir: path.resolve(originDir),
    });
    write(originDir, "README.md", "x\n");
    gitInit(originDir);
    git(originDir, ["add", "-A"]);
    git(originDir, ["commit", "-qm", "init"]);
    const origin = buildCopyWorkspaceOrigin({
      workspaceDir: root,
      sourceWorkspaceDir: originDir,
    });
    expect(origin.baseCommit).toBe(gitHeadCommit(originDir));
    expect(origin.sourceDirty).toBe(false);
  });
});

describe("workspace provenance in deterministic report", () => {
  it("includes workspaceOrigin/diff and split counters in schema parse", () => {
    const origin: WorkspaceOrigin = {
      mode: "copy",
      workspaceDir: "/tmp/ws",
      sourceWorkspaceDir: "/tmp/src",
      originWorkspaceDir: "/tmp/origin",
    };
    const report = buildDeterministicReport({
      traceId: "tr",
      task: {
        id: "t",
        kind: "code-fix",
        input: "x",
        sideEffect: "reversible",
        verifiers: [],
      },
      modelId: "m",
      harnessId: "h@1",
      outcome: "failed",
      estimate: {
        difficulty: 1,
        risk: "low",
        verifiability: "objective",
        expectedTurns: 1,
        neededCapabilities: [],
        expectedCostUsd: 0,
        expectedLatencyMs: 1,
        confidence: 0.5,
        reasons: [],
      },
      actual: {
        turns: 1,
        toolCalls: 2,
        toolFailures: 2,
        toolRejected: 1,
        commandFailed: 1,
        verificationsPassed: 0,
        verificationsFailed: 0,
        escalations: 0,
        costUsd: 0,
        latencyMs: 1,
      },
      maxTurns: 1,
      events: [],
      workspaceOrigin: origin,
    });
    expect(report.workspaceOrigin).toEqual(origin);
    expect(report.attribution).toContain("tool-rejected>0");
    expect(report.attribution).toContain("command-failed>0");
  });
});
