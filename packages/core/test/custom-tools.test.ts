import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  ALL_TOOL_NAMES,
  buildDeterministicReport,
  type CompiledHarnessView,
  CustomToolDefSchema,
  loadCustomTools,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type RuntimeDeps,
  runTask,
  type TaskSpec,
  ToolRegistry,
  ToolRejectedError,
} from "../src/index.js";

let root: string;
let workspace: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-custom-tools-"));
  workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeTool(fileName: string, content: string): void {
  const dir = path.join(root, "tools");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), content, "utf8");
}

describe("loadCustomTools", () => {
  it("returns [] when no tools directory exists", () => {
    expect(loadCustomTools(root)).toEqual([]);
  });

  it("loads the repo example word_count tool", () => {
    const tools = loadCustomTools(REPO_ROOT);
    const wordCount = tools.find((tool) => tool.name === "word_count");
    expect(wordCount).toBeDefined();
    expect(wordCount?.description.length).toBeGreaterThan(0);
    expect(wordCount?.parameters).toMatchObject({
      type: "object",
      required: ["path"],
      additionalProperties: false,
    });
    expect(wordCount?.timeoutMs).toBe(30000);
    expect(wordCount?.maxOutputBytes).toBe(4000);
  });

  it("loads yaml and json definitions and applies defaults", () => {
    writeTool(
      "alpha.yaml",
      ["name: alpha_tool", "description: First tool", "command: echo alpha"].join("\n"),
    );
    writeTool(
      "beta.json",
      JSON.stringify({
        name: "beta_tool",
        description: "Second tool",
        parameters: { type: "object", properties: { x: { type: "string" } } },
        command: "echo beta",
        timeoutMs: 1000,
        maxOutputBytes: 500,
      }),
    );
    const tools = loadCustomTools(root);
    expect(tools.map((tool) => tool.name)).toEqual(["alpha_tool", "beta_tool"]);
    expect(tools[0]?.parameters).toEqual({ type: "object", properties: {} });
    expect(tools[0]?.timeoutMs).toBe(30000);
    expect(tools[0]?.maxOutputBytes).toBe(4000);
    expect(tools[1]?.parameters).toMatchObject({ properties: { x: { type: "string" } } });
    expect(tools[1]?.timeoutMs).toBe(1000);
  });

  it("throws with the file name for invalid definitions", () => {
    writeTool("broken.yaml", ["name: BadName", "description: nope", "command: echo x"].join("\n"));
    expect(() => loadCustomTools(root)).toThrow(/broken\.yaml/);
  });

  it("throws on duplicate tool names across files", () => {
    writeTool("a.yaml", "name: dup_tool\ndescription: a\ncommand: echo a\n");
    writeTool("b.json", JSON.stringify({ name: "dup_tool", description: "b", command: "echo b" }));
    expect(() => loadCustomTools(root)).toThrow(/dup_tool/);
  });

  it("re-reads the tools directory on every call (hot reload)", () => {
    writeTool("hot.yaml", "name: hot_tool\ndescription: v1\ncommand: echo v1\n");
    expect(loadCustomTools(root)[0]?.description).toBe("v1");
    writeTool("hot.yaml", "name: hot_tool\ndescription: v2\ncommand: echo v2\n");
    expect(loadCustomTools(root)[0]?.description).toBe("v2");
    expect(CustomToolDefSchema.parse(loadCustomTools(root)[0]).command).toBe("echo v2");
  });
});

describe("ToolRegistry custom tools", () => {
  it("exposes custom tool definitions and executes with LW_TOOL_ARGS", async () => {
    writeTool(
      "args_echo.yaml",
      [
        "name: args_echo",
        "description: Echo the JSON args back",
        "parameters:",
        "  type: object",
        "  properties:",
        "    msg:",
        "      type: string",
        "command: printf '%s' \"$LW_TOOL_ARGS\"",
      ].join("\n"),
    );
    const registry = new ToolRegistry();
    for (const def of loadCustomTools(root)) registry.registerCustomTool(def);
    const names = registry.getDefinitions().map((def) => def.name);
    expect(names).toEqual([...ALL_TOOL_NAMES, "args_echo"]);
    expect(names).not.toContain("LW_TOOL_ARGS");

    const result = await registry.execute(
      "args_echo",
      { msg: "hi" },
      { workspaceDir: workspace, allowedTools: ["args_echo"] },
    );
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.output)).toEqual({ msg: "hi" });

    await expect(
      registry.execute("args_echo", { msg: "hi" }, { workspaceDir: workspace, allowedTools: [] }),
    ).rejects.toBeInstanceOf(ToolRejectedError);
  });

  it("returns ok=false with stderr and exit code on failure, and truncates output", async () => {
    writeTool(
      "fail_tool.yaml",
      ["name: fail_tool", "description: Always fails", "command: echo oops >&2; exit 3"].join("\n"),
    );
    writeTool(
      "big_tool.yaml",
      [
        "name: big_tool",
        "description: Writes lots of output",
        "command: node -e \"process.stdout.write('b'.repeat(500))\"",
        "maxOutputBytes: 100",
      ].join("\n"),
    );
    const registry = new ToolRegistry();
    for (const def of loadCustomTools(root)) registry.registerCustomTool(def);
    const ctx = { workspaceDir: workspace, allowedTools: ["fail_tool", "big_tool"] };

    const failed = await registry.execute("fail_tool", {}, ctx);
    expect(failed.ok).toBe(false);
    expect(failed.meta?.exitCode).toBe(3);
    expect(failed.error).toContain("3");
    expect(failed.output).toContain("oops");

    const big = await registry.execute("big_tool", {}, ctx);
    expect(big.ok).toBe(true);
    expect(big.meta?.truncated).toBe(true);
    expect(big.output).toContain("output truncated");
    expect(big.output.length).toBeLessThan(300);
  });

  it("runs the repo word_count tool in the workspace", async () => {
    const registry = new ToolRegistry();
    for (const def of loadCustomTools(REPO_ROOT)) registry.registerCustomTool(def);
    fs.writeFileSync(path.join(workspace, "sample.txt"), "one two three four\n", "utf8");
    const result = await registry.execute(
      "word_count",
      { path: "sample.txt" },
      { workspaceDir: workspace, allowedTools: ["word_count"] },
    );
    expect(result.ok).toBe(true);
    expect(result.output.trim()).toBe("4");
  });
});

describe("runtime custom tool integration", () => {
  it("model can call a custom tool allowed by the harness and the run succeeds", async () => {
    writeTool(
      "note_tool.yaml",
      [
        "name: note_tool",
        "description: Record the args into args.json",
        "parameters:",
        "  type: object",
        "  properties:",
        "    msg:",
        "      type: string",
        "  required: [msg]",
        "command: printf '%s' \"$LW_TOOL_ARGS\" > args.json; echo recorded",
      ].join("\n"),
    );
    const task: TaskSpec = {
      id: "custom-tool-task",
      kind: "code-fix",
      input: "Use note_tool to record the message, then finish.",
      sideEffect: "reversible",
      verifiers: [{ type: "command", cmd: "test -s args.json" }],
    };
    const taskDir = path.join(root, "task");
    fs.mkdirSync(taskDir, { recursive: true });

    const harnessSpec = {
      id: "execute-custom",
      version: 1,
      level: "loose" as const,
      systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
      tools: { allow: ["note_tool"] },
      maxTurns: 5,
      createdBy: "hand" as const,
    };
    const harness: CompiledHarnessView = {
      spec: harnessSpec,
      render: (vars) =>
        harnessSpec.systemTemplate.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => {
          return vars[key] ?? "";
        }),
    };

    const requests: ModelRequest[] = [];
    const script: Array<() => ModelResponse> = [
      () => ({
        text: "",
        toolCalls: [{ id: "call-1", name: "note_tool", arguments: { msg: "hello" } }],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0 },
        latencyMs: 1,
        finishReason: "tool-calls",
      }),
      () => ({
        text: "Done.",
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16, costUsd: 0 },
        latencyMs: 1,
        finishReason: "stop",
      }),
    ];
    let callIndex = 0;
    const adapter: ModelAdapter = {
      id: "fake-custom",
      capabilities: {
        tools: true,
        structuredOutput: true,
        contextWindow: 128_000,
      },
      async call(req: ModelRequest): Promise<ModelResponse> {
        requests.push(req);
        const step = script[callIndex];
        callIndex += 1;
        if (!step) throw new Error("script exhausted");
        return step();
      },
    };

    const deps: RuntimeDeps = {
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
      }),
      route: () => ({
        modelId: "fake-custom",
        harnessId: "execute-custom@1",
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
      getAdapter: () => adapter,
    };

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      deps,
    );
    expect(result.outcome).toBe("success");
    const toolCalled = result.events.find((event) => event.type === "tool.called");
    expect(toolCalled).toBeDefined();
    if (toolCalled && toolCalled.type === "tool.called") {
      expect(toolCalled.name).toBe("note_tool");
      expect(toolCalled.ok).toBe(true);
    }
    const toolMessage = requests[1]?.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain("recorded");
    expect(requests[0]?.tools?.map((def) => def.name)).toEqual(["note_tool"]);
    const recorded = JSON.parse(
      fs.readFileSync(path.join(result.workspaceDir, "args.json"), "utf8"),
    ) as { msg: string };
    expect(recorded).toEqual({ msg: "hello" });
  });
});
