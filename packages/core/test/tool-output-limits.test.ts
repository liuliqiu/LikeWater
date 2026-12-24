import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDeterministicReport,
  type CompiledHarnessView,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type RuntimeDeps,
  runTask,
  type TaskSpec,
  ToolRegistry,
} from "../src/index.js";

let root: string;
let workspace: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-tool-limits-"));
  workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("grep output limits", () => {
  it("caps a huge single-line match and marks it truncated", async () => {
    const hugeLine = `needle ${"x".repeat(200_000)}`;
    fs.writeFileSync(path.join(workspace, "big.json"), `${hugeLine}\n`);
    const registry = new ToolRegistry({ maxOutputChars: 4096, maxLineChars: 500 });
    const result = await registry.execute(
      "grep",
      { pattern: "needle" },
      { workspaceDir: workspace, allowedTools: ["grep"] },
    );
    expect(result.ok).toBe(true);
    expect(result.output.length).toBeLessThanOrEqual(4096);
    expect(result.output).toContain("big.json:1:");
    expect(result.output).toContain("line truncated");
    expect(result.meta?.truncated).toBe(true);
    expect(result.meta?.lineTruncated).toBe(true);
    expect(result.output).not.toContain("x".repeat(2000));
  });

  it("caps total output across many matching lines", async () => {
    const lines = Array.from({ length: 80 }, (_, i) => `match line ${i} ${"y".repeat(200)}`);
    fs.writeFileSync(path.join(workspace, "many.txt"), `${lines.join("\n")}\n`);
    const registry = new ToolRegistry({ maxOutputChars: 2000 });
    const result = await registry.execute(
      "grep",
      { pattern: "match" },
      { workspaceDir: workspace, allowedTools: ["grep"] },
    );
    expect(result.ok).toBe(true);
    expect(result.output.length).toBeLessThanOrEqual(2000);
    expect(result.output).toContain("truncated");
    expect(result.meta?.truncated).toBe(true);
    expect(result.meta?.matches).toBeLessThan(80);
  });

  it("reports oversized files as skipped instead of returning their contents", async () => {
    const huge = `needle ${"z".repeat(2 * 1024 * 1024 + 10)}`;
    fs.writeFileSync(path.join(workspace, "session.json"), huge);
    fs.writeFileSync(path.join(workspace, "small.txt"), "needle here\n");
    const registry = new ToolRegistry();
    const result = await registry.execute(
      "grep",
      { pattern: "needle" },
      { workspaceDir: workspace, allowedTools: ["grep"] },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("small.txt:1: needle here");
    expect(result.output).toContain("skipped 1 file");
    expect(result.output).toContain("session.json");
    expect(result.output).not.toContain("z".repeat(500));
    const skipped = result.meta?.skippedFiles as
      | Array<{ path: string; reason: string }>
      | undefined;
    expect(skipped?.[0]?.path).toBe("session.json");
    expect(skipped?.[0]?.reason).toBe("size-limit");
  });

  it("leaves ordinary small results unchanged", async () => {
    fs.writeFileSync(path.join(workspace, "a.txt"), "needle one\nother\nneedle two\n");
    const registry = new ToolRegistry();
    const result = await registry.execute(
      "grep",
      { pattern: "needle" },
      { workspaceDir: workspace, allowedTools: ["grep"] },
    );
    expect(result.output).toBe("a.txt:1: needle one\na.txt:3: needle two");
    expect(result.meta?.truncated).toBe(false);
  });
});

describe("read_file output limits", () => {
  it("truncates large files to the output cap with a notice", async () => {
    const content = Array.from({ length: 2000 }, (_, i) => `line ${i} ${"a".repeat(100)}`).join(
      "\n",
    );
    fs.writeFileSync(path.join(workspace, "large.txt"), content);
    const registry = new ToolRegistry({ maxOutputChars: 4000 });
    const result = await registry.execute(
      "read_file",
      { path: "large.txt" },
      { workspaceDir: workspace, allowedTools: ["read_file"] },
    );
    expect(result.ok).toBe(true);
    expect(result.output.length).toBeLessThanOrEqual(4000);
    expect(result.output).toContain("truncated");
    expect(result.meta?.truncated).toBe(true);
    expect(result.meta?.originalSize).toBe(Buffer.byteLength(content, "utf8"));
    expect(Number(result.meta?.shownSize)).toBeLessThanOrEqual(4000);
  });

  it("truncates a single huge line and reports line truncation", async () => {
    const huge = `prefix ${"b".repeat(50_000)}`;
    fs.writeFileSync(path.join(workspace, "one-line.json"), huge);
    const registry = new ToolRegistry({ maxLineChars: 500 });
    const result = await registry.execute(
      "read_file",
      { path: "one-line.json" },
      { workspaceDir: workspace, allowedTools: ["read_file"] },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("prefix");
    expect(result.output).toContain("line truncated");
    expect(result.output.length).toBeLessThan(1500);
    expect(result.meta?.truncated).toBe(true);
    expect(result.meta?.lineTruncated).toBe(true);
  });

  it("leaves small files unchanged", async () => {
    fs.writeFileSync(path.join(workspace, "small.txt"), "hello\nworld");
    const registry = new ToolRegistry();
    const result = await registry.execute(
      "read_file",
      { path: "small.txt" },
      { workspaceDir: workspace, allowedTools: ["read_file"] },
    );
    expect(result.output).toBe("hello\nworld");
    expect(result.meta?.truncated).toBe(false);
  });
});

describe("runtime truncation trace metadata", () => {
  it("records truncation metadata on tool.called without breaking existing fields", async () => {
    const fixtureWorkspace = path.join(root, "task", "workspace");
    fs.mkdirSync(fixtureWorkspace, { recursive: true });
    fs.writeFileSync(path.join(fixtureWorkspace, "big.txt"), `needle ${"q".repeat(20_000)}\n`);
    const harnessSpec = {
      id: "execute-limits",
      version: 1,
      level: "loose" as const,
      systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
      tools: { allow: ["grep"] },
      maxTurns: 4,
      createdBy: "hand" as const,
    };
    const harness: CompiledHarnessView = {
      spec: harnessSpec,
      render: (vars) =>
        harnessSpec.systemTemplate.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => {
          return vars[key] ?? "";
        }),
    };
    const script: Array<() => ModelResponse> = [
      () => ({
        text: "",
        toolCalls: [{ id: "call-grep", name: "grep", arguments: { pattern: "needle" } }],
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
    let index = 0;
    const adapter: ModelAdapter = {
      id: "fake-limits",
      capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
      async call(_req: ModelRequest): Promise<ModelResponse> {
        const step = script[index];
        index += 1;
        if (!step) throw new Error("script exhausted");
        return step();
      },
    };
    const task: TaskSpec = {
      id: "limits-task",
      kind: "code-fix",
      input: "grep big.txt",
      sideEffect: "reversible",
      verifiers: [{ type: "command", cmd: "true" }],
    };
    const taskDir = path.join(root, "task");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.yaml"),
      "id: limits-task\nkind: code-fix\ninput: grep big.txt\nsideEffect: reversible\n",
      "utf8",
    );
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
        modelId: "fake-limits",
        harnessId: "execute-limits@1",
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
    const called = result.events.find((e) => e.type === "tool.called");
    expect(called?.type).toBe("tool.called");
    if (called && called.type === "tool.called") {
      expect(called.name).toBe("grep");
      expect(called.ok).toBe(true);
      expect(called.truncation?.truncated).toBe(true);
      expect(called.truncation?.lineTruncated).toBe(true);
      expect(called.output?.length).toBeLessThanOrEqual(2000);
      expect(called.output).toContain("line truncated");
    }
  });
});
