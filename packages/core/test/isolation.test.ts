import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDeterministicReport,
  buildDockerArgs,
  type CompiledHarnessView,
  DEFAULT_ISOLATION_CONFIG,
  type IsolationConfig,
  isolationModeFromEnv,
  loadIsolationConfig,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  makeContainerName,
  type ProcessRunner,
  type RuntimeDeps,
  resolveIsolationConfig,
  runTask,
  type ShellResult,
  type TaskSpec,
  ToolRegistry,
  ToolRejectedError,
} from "../src/index.js";

let root: string;
let workspace: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-isolation-"));
  workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function okResult(stdout = "", overrides: Partial<ShellResult> = {}): ShellResult {
  return {
    ok: true,
    exitCode: 0,
    signal: null,
    stdout,
    stderr: "",
    truncated: false,
    timedOut: false,
    latencyMs: 1,
    ...overrides,
  };
}

interface RunnerCall {
  file: string;
  args: string[];
}

function fakeRunner(
  handler: (file: string, args: string[]) => ShellResult | Promise<ShellResult>,
): { runner: ProcessRunner; calls: RunnerCall[] } {
  const calls: RunnerCall[] = [];
  const runner: ProcessRunner = async (file, args) => {
    calls.push({ file, args });
    return handler(file, args);
  };
  return { runner, calls };
}

describe("isolation config", () => {
  it("defaults to mode none with safe container defaults", () => {
    expect(DEFAULT_ISOLATION_CONFIG.mode).toBe("none");
    expect(DEFAULT_ISOLATION_CONFIG.image).toBe("node:22");
    expect(DEFAULT_ISOLATION_CONFIG.network).toBe("none");
    expect(DEFAULT_ISOLATION_CONFIG.fallback).toBe("error");
    const config = resolveIsolationConfig({});
    expect(config.mode).toBe("none");
  });

  it("resolves priority: modeOverride > task > root > defaults", () => {
    const rootCfg = { mode: "container" as const, image: "custom:1", memory: "2g" };
    const fromRoot = resolveIsolationConfig({ root: rootCfg });
    expect(fromRoot.mode).toBe("container");
    expect(fromRoot.image).toBe("custom:1");
    expect(fromRoot.memory).toBe("2g");

    const fromTaskString = resolveIsolationConfig({ root: rootCfg, task: "none" });
    expect(fromTaskString.mode).toBe("none");
    expect(fromTaskString.image).toBe("custom:1");

    const fromTaskObject = resolveIsolationConfig({
      root: rootCfg,
      task: { mode: "container", image: "task:2" },
    });
    expect(fromTaskObject.mode).toBe("container");
    expect(fromTaskObject.image).toBe("task:2");

    const fromOverride = resolveIsolationConfig({
      root: rootCfg,
      task: { mode: "container", image: "task:2" },
      modeOverride: "none",
    });
    expect(fromOverride.mode).toBe("none");
    expect(fromOverride.image).toBe("task:2");

    expect(resolveIsolationConfig({ root: rootCfg, modeOverride: "container" }).mode).toBe(
      "container",
    );
    expect(() => resolveIsolationConfig({ modeOverride: "bogus" })).toThrow(/Invalid isolation/);
  });

  it("parses LW_ISOLATION env override", () => {
    expect(isolationModeFromEnv({})).toBeUndefined();
    expect(isolationModeFromEnv({ LW_ISOLATION: "   " })).toBeUndefined();
    expect(isolationModeFromEnv({ LW_ISOLATION: "container" })).toBe("container");
    expect(isolationModeFromEnv({ LW_ISOLATION: "none" })).toBe("none");
    expect(() => isolationModeFromEnv({ LW_ISOLATION: "docker" })).toThrow(/Invalid isolation/);
  });

  it("loads isolation.yaml from root and rejects unknown fields", () => {
    expect(loadIsolationConfig(root).mode).toBe("none");
    fs.writeFileSync(
      path.join(root, "isolation.yaml"),
      ["mode: container", "image: node:22", "network: none", "memory: 512m", ""].join("\n"),
    );
    const loaded = loadIsolationConfig(root);
    expect(loaded.mode).toBe("container");
    expect(loaded.memory).toBe("512m");
    expect(loaded.cpus).toBe(DEFAULT_ISOLATION_CONFIG.cpus);

    fs.writeFileSync(path.join(root, "isolation.yaml"), "mode: container\nbogus: true\n");
    expect(() => loadIsolationConfig(root)).toThrow();
  });

  it("accepts task.yaml isolation as a mode string or object and rejects invalid values", async () => {
    const { TaskSpecSchema } = await import("../src/index.js");
    const base = {
      id: "t",
      kind: "code",
      input: "do",
      sideEffect: "reversible",
    };
    expect(TaskSpecSchema.parse({ ...base, isolation: "container" }).isolation).toBe("container");
    expect(
      TaskSpecSchema.parse({ ...base, isolation: { mode: "container", memory: "2g" } }),
    ).toMatchObject({
      isolation: { mode: "container", memory: "2g" },
    });
    expect(() => TaskSpecSchema.parse({ ...base, isolation: "vm" })).toThrow();
    expect(() => TaskSpecSchema.parse({ ...base, isolation: { nope: 1 } })).toThrow();
  });
});

describe("buildDockerArgs", () => {
  it("builds a locked-down docker run argv with workspace mount and no host secrets", () => {
    const config: IsolationConfig = {
      ...DEFAULT_ISOLATION_CONFIG,
      mode: "container",
      image: "node:22",
    };
    const args = buildDockerArgs(config, workspace, "echo hi", "lw-test");
    expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
    expect(args).toContain("--network");
    expect(args[args.indexOf("--network") + 1]).toBe("none");
    expect(args).toContain("-v");
    expect(args[args.indexOf("-v") + 1]).toBe(`${path.resolve(workspace)}:/workspace`);
    expect(args).toContain("-w");
    expect(args[args.indexOf("-w") + 1]).toBe("/workspace");
    expect(args).toContain("--memory");
    expect(args).toContain("--cpus");
    expect(args).toContain("--pids-limit");
    expect(args).toContain("--cap-drop");
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args).toContain("--security-opt");
    expect(args[args.indexOf("--security-opt") + 1]).toBe("no-new-privileges");
    expect(args[args.indexOf("--user") + 1]).toBe("node");
    // Only minimal -e flags; nothing from the host environment.
    const envFlags = args.filter((a) => a === "-e" || a.startsWith("--env"));
    expect(envFlags).toEqual(["-e", "-e"]);
    expect(args.slice(-4)).toEqual(["node:22", "sh", "-c", "echo hi"]);
  });

  it("honors opt-in network, custom image/memory/cpus and user override", () => {
    const config: IsolationConfig = {
      ...DEFAULT_ISOLATION_CONFIG,
      mode: "container",
      image: "node:22",
      network: "bridge",
      memory: "256m",
      cpus: 2,
      user: "",
    };
    const args = buildDockerArgs(config, workspace, "true", "lw-x");
    expect(args[args.indexOf("--network") + 1]).toBe("bridge");
    expect(args[args.indexOf("--memory") + 1]).toBe("256m");
    expect(args[args.indexOf("--cpus") + 1]).toBe("2");
    expect(args).not.toContain("--user");
    expect(args).toContain("node:22");
  });

  it("generates unique container names", () => {
    const names = new Set(Array.from({ length: 5 }, () => makeContainerName()));
    expect(names.size).toBe(5);
    for (const name of names) expect(name).toMatch(/^likewater-\d+-[0-9a-f]+$/);
  });
});

describe("run_command isolation backends", () => {
  it("mode none keeps local execution and never invokes docker", async () => {
    const { runner, calls } = fakeRunner(() => {
      throw new Error("fake docker should not be called");
    });
    const registry = new ToolRegistry({ runProcess: runner });
    const result = await registry.execute(
      "run_command",
      { cmd: "echo local-ok" },
      { workspaceDir: workspace, allowedTools: ["run_command"] },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("local-ok");
    expect(result.meta?.isolation).toBe("none");
    expect(calls).toHaveLength(0);
  });

  it("container mode probes docker, runs docker with correct args and reports container meta", async () => {
    const { runner, calls } = fakeRunner((_file, args) => {
      if (args[0] === "version") return okResult("29.1.3\n");
      if (args[0] === "image") return okResult("sha256:abc\n");
      return okResult("hello from container\n");
    });
    const registry = new ToolRegistry({ runProcess: runner });
    const result = await registry.execute(
      "run_command",
      { cmd: "echo hello from container" },
      {
        workspaceDir: workspace,
        allowedTools: ["run_command"],
        isolation: { ...DEFAULT_ISOLATION_CONFIG, mode: "container" },
      },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("hello from container");
    expect(result.meta?.isolation).toBe("container");
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({
      file: "docker",
      args: ["version", "--format", "{{.Server.Version}}"],
    });
    expect(calls[1]).toMatchObject({
      file: "docker",
      args: ["image", "inspect", "--format", "{{.Id}}", "node:22"],
    });
    const runArgs = calls[2]?.args ?? [];
    expect(calls[2]?.file).toBe("docker");
    expect(runArgs.slice(0, 3)).toEqual(["run", "--rm", "--name"]);
    expect(runArgs).toContain("--network");
    expect(runArgs[runArgs.indexOf("--network") + 1]).toBe("none");
    expect(runArgs[runArgs.indexOf("-v") + 1]).toBe(`${path.resolve(workspace)}:/workspace`);
    expect(runArgs[runArgs.indexOf("-w") + 1]).toBe("/workspace");
    expect(runArgs).toContain("node:22");
    expect(runArgs.slice(-3)).toEqual(["sh", "-c", "echo hello from container"]);
  });

  it("container mode reports a clear error by default when docker is unavailable", async () => {
    const { runner, calls } = fakeRunner((_file, args) => {
      if (args[0] === "version") {
        return {
          ...okResult("", {
            exitCode: 1,
            ok: false,
            stderr: "Cannot connect to the Docker daemon",
          }),
        };
      }
      return okResult();
    });
    const registry = new ToolRegistry({ runProcess: runner });
    const result = await registry.execute(
      "run_command",
      { cmd: "echo should-not-run" },
      {
        workspaceDir: workspace,
        allowedTools: ["run_command"],
        isolation: { ...DEFAULT_ISOLATION_CONFIG, mode: "container" },
      },
    );
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/container isolation unavailable/i);
    expect(result.output).toMatch(/Cannot connect to the Docker daemon/);
    expect(result.meta?.isolation).toBe("unavailable");
    expect(result.meta?.isolationReason).toMatch(/Cannot connect to the Docker daemon/);
    expect(calls).toHaveLength(1);
    expect(fs.existsSync(path.join(workspace, "should-not-run"))).toBe(false);
  });

  it("container mode reports a clear error when the image is missing", async () => {
    const { runner, calls } = fakeRunner((_file, args) => {
      if (args[0] === "version") return okResult("29.1.3\n");
      return {
        ...okResult("", { exitCode: 1, ok: false, stderr: "Error: No such image: node:22" }),
      };
    });
    const registry = new ToolRegistry({ runProcess: runner });
    const result = await registry.execute(
      "run_command",
      { cmd: "echo nope" },
      {
        workspaceDir: workspace,
        allowedTools: ["run_command"],
        isolation: { ...DEFAULT_ISOLATION_CONFIG, mode: "container" },
      },
    );
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/No such image: node:22/);
    expect(result.meta).toMatchObject({ isolation: "unavailable" });
    expect(calls.map((c) => c.args[0])).toEqual(["version", "image"]);
  });

  it("container mode falls back to local execution when fallback=local, recording reason", async () => {
    const { runner, calls } = fakeRunner((_file, args) => {
      if (args[0] === "version") {
        return { ...okResult("", { exitCode: 1, ok: false, stderr: "docker daemon not running" }) };
      }
      throw new Error("unexpected docker call");
    });
    const registry = new ToolRegistry({ runProcess: runner });
    fs.writeFileSync(path.join(workspace, "in.txt"), "payload");
    const result = await registry.execute(
      "run_command",
      { cmd: "cat in.txt && echo fell-back > out.txt" },
      {
        workspaceDir: workspace,
        allowedTools: ["run_command"],
        isolation: { ...DEFAULT_ISOLATION_CONFIG, mode: "container", fallback: "local" },
      },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("payload");
    expect(result.output).toContain("isolation fallback to local: docker");
    expect(result.output).toContain("docker daemon not running]");
    expect(result.meta?.isolation).toBe("fallback");
    expect(result.meta?.isolationReason).toMatch(/docker daemon not running/);
    expect(fs.readFileSync(path.join(workspace, "out.txt"), "utf8")).toContain("fell-back");
    expect(calls).toHaveLength(1);
  });

  it("container timeout cleans up the named container with docker rm -f", async () => {
    const { runner, calls } = fakeRunner((_file, args) => {
      if (args[0] === "version") return okResult("29.1.3\n");
      if (args[0] === "image") return okResult("sha256:abc\n");
      if (args[0] === "run") {
        return {
          ...okResult("", { ok: false, exitCode: null, signal: "SIGKILL", timedOut: true }),
        };
      }
      return okResult("");
    });
    const registry = new ToolRegistry({ runProcess: runner, commandTimeoutMs: 200 });
    const result = await registry.execute(
      "run_command",
      { cmd: "sleep 5" },
      {
        workspaceDir: workspace,
        allowedTools: ["run_command"],
        isolation: { ...DEFAULT_ISOLATION_CONFIG, mode: "container" },
      },
    );
    expect(result.ok).toBe(false);
    expect(result.meta?.timedOut).toBe(true);
    expect(result.output).toContain("[timed out after 200ms]");
    expect(result.meta?.isolation).toBe("container");
    const runCall = calls.find((c) => c.args[0] === "run");
    const name = runCall?.args[runCall.args.indexOf("--name") + 1];
    expect(name).toMatch(/^likewater-/);
    const cleanup = calls.find((c) => c.args[0] === "rm");
    expect(cleanup?.args).toEqual(["rm", "-f", name]);
  });

  it("container mode still rejects out-of-workspace absolute paths before probing docker", async () => {
    const { runner, calls } = fakeRunner(() => okResult());
    const registry = new ToolRegistry({
      runProcess: runner,
      isolation: { ...DEFAULT_ISOLATION_CONFIG, mode: "container" },
    });
    await expect(
      registry.execute(
        "run_command",
        { cmd: "cat /etc/passwd" },
        { workspaceDir: workspace, allowedTools: ["run_command"] },
      ),
    ).rejects.toBeInstanceOf(ToolRejectedError);
    expect(calls).toHaveLength(0);
  });
});

describe("runtime trace isolation field", () => {
  function makeTask(isolation?: TaskSpec["isolation"]): { task: TaskSpec; taskDir: string } {
    const taskDir = path.join(root, "task");
    fs.mkdirSync(taskDir, { recursive: true });
    const task: TaskSpec = {
      id: "isolation-trace",
      kind: "code-fix",
      input: "run echo",
      sideEffect: "reversible",
      ...(isolation !== undefined ? { isolation } : {}),
      verifiers: [{ type: "command", cmd: "test -f done.txt" }],
    };
    fs.writeFileSync(
      path.join(taskDir, "task.yaml"),
      [
        "id: isolation-trace",
        "kind: code-fix",
        "input: run echo",
        "sideEffect: reversible",
        ...(isolation !== undefined ? [`isolation: ${JSON.stringify(isolation)}`] : []),
        "verifiers:",
        "  - type: command",
        '    cmd: "test -f done.txt"',
        "",
      ].join("\n"),
      "utf8",
    );
    return { task, taskDir };
  }

  const harnessSpec = {
    id: "execute-iso",
    version: 1,
    level: "loose" as const,
    systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
    tools: { allow: ["run_command"] },
    maxTurns: 4,
    createdBy: "hand" as const,
  };
  const harness: CompiledHarnessView = {
    spec: harnessSpec,
    render: (vars) =>
      harnessSpec.systemTemplate.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k: string) => vars[k] ?? ""),
  };

  function adapter(script: Array<() => ModelResponse>): ModelAdapter {
    let index = 0;
    return {
      id: "fake-iso",
      capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
      async call(_req: ModelRequest): Promise<ModelResponse> {
        const step = script[index];
        index += 1;
        if (!step) throw new Error("script exhausted");
        return step();
      },
    };
  }

  const toolCall = (cmd: string): ModelResponse => ({
    text: "",
    toolCalls: [{ id: "call-iso", name: "run_command", arguments: { cmd } }],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0 },
    latencyMs: 1,
    finishReason: "tool-calls",
  });
  const finalText = (): ModelResponse => ({
    text: "Done.",
    toolCalls: [],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0 },
    latencyMs: 1,
    finishReason: "stop",
  });

  function deps(model: ModelAdapter): RuntimeDeps {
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
        modelId: "fake-iso",
        harnessId: "execute-iso@1",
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
        }),
      getAdapter: () => model,
    };
  }

  it("records isolation=none on tool.called for default runs and legacy traces still parse", async () => {
    const { task, taskDir } = makeTask();
    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      deps(adapter([() => toolCall("echo ok > done.txt"), finalText])),
    );
    expect(result.outcome).toBe("success");
    const called = result.events.find((e) => e.type === "tool.called");
    expect(called && called.type === "tool.called" ? called.isolation : undefined).toBe("none");

    const { TraceEventSchema } = await import("../src/index.js");
    const legacy = TraceEventSchema.parse({
      traceId: "t",
      seq: 1,
      at: new Date().toISOString(),
      type: "tool.called",
      name: "run_command",
      args: "{}",
      ok: true,
      latencyMs: 1,
    });
    expect(legacy.type).toBe("tool.called");
  });

  it("records fallback isolation in trace when container requested but image missing", async () => {
    const { task, taskDir } = makeTask("container");
    const result = await runTask(
      {
        rootDir: root,
        task,
        taskDir,
        reporterMode: "deterministic",
        isolation: {
          mode: "container",
          image: "likewater-missing-image:test",
          fallback: "local",
        },
      },
      deps(adapter([() => toolCall("echo ok > done.txt"), finalText])),
    );
    expect(result.outcome).toBe("success");
    const called = result.events.find((e) => e.type === "tool.called");
    expect(called && called.type === "tool.called" ? called.isolation : undefined).toBe("fallback");
    expect(result.events.some((e) => e.type === "tool.called" && e.name === "run_command")).toBe(
      true,
    );
  });

  it("modeOverride=none wins over task isolation=container in runTask", async () => {
    const { task, taskDir } = makeTask("container");
    const result = await runTask(
      {
        rootDir: root,
        task,
        taskDir,
        reporterMode: "deterministic",
        isolation: { mode: "container", image: "likewater-missing-image:test" },
        isolationMode: "none",
      },
      deps(adapter([() => toolCall("echo ok > done.txt"), finalText])),
    );
    expect(result.outcome).toBe("success");
    const called = result.events.find((e) => e.type === "tool.called");
    expect(called && called.type === "tool.called" ? called.isolation : undefined).toBe("none");
  });
});
