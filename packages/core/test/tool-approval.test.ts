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
  resumeTask,
  runTask,
  SessionStateSchema,
  type TaskSpec,
  type ToolApprovalRequest,
  toolRequiresApproval,
  toolSideEffect,
} from "../src/index.js";

let root: string;
let workspace: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-tool-approval-"));
  workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const harnessSpec = {
  id: "execute-approval",
  version: 1,
  level: "loose" as const,
  systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
  tools: { allow: ["read_file", "write_file", "edit_file", "run_command"] },
  maxTurns: 8,
  createdBy: "hand" as const,
};
const harness: CompiledHarnessView = {
  spec: harnessSpec,
  render: (vars) =>
    harnessSpec.systemTemplate.replace(
      /\{\{\s*(\w+)\s*\}\}/g,
      (_m, key: string) => vars[key] ?? "",
    ),
};

function scriptAdapter(
  script: Array<() => ModelResponse>,
  requests?: ModelRequest[],
): ModelAdapter {
  let index = 0;
  return {
    id: "fake-approval",
    capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
    async call(req: ModelRequest): Promise<ModelResponse> {
      requests?.push(req);
      const step = script[index];
      index += 1;
      if (!step) throw new Error("script exhausted");
      return step();
    },
  };
}

function toolCall(name: string, args: Record<string, unknown>, id = "call-1"): ModelResponse {
  return {
    text: "",
    toolCalls: [{ id, name, arguments: args }],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0 },
    latencyMs: 1,
    finishReason: "tool-calls",
  };
}

function finalText(text = "Done."): ModelResponse {
  return {
    text,
    toolCalls: [],
    usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16, costUsd: 0 },
    latencyMs: 1,
    finishReason: "stop",
  };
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
      modelId: "fake-approval",
      harnessId: "execute-approval@1",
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
}

function makeTask(verifierCmd: string): { task: TaskSpec; taskDir: string } {
  const taskDir = path.join(root, "task");
  fs.mkdirSync(taskDir, { recursive: true });
  const task: TaskSpec = {
    id: "approval-test",
    kind: "code-fix",
    input: "Write hello.txt and run a command.",
    sideEffect: "reversible",
    verifiers: [{ type: "command", cmd: verifierCmd }],
  };
  fs.writeFileSync(
    path.join(taskDir, "task.yaml"),
    [
      "id: approval-test",
      "kind: code-fix",
      "input: Write hello.txt and run a command.",
      "sideEffect: reversible",
      "verifiers:",
      "  - type: command",
      `    cmd: ${JSON.stringify(verifierCmd)}`,
      "",
    ].join("\n"),
    "utf8",
  );
  return { task, taskDir };
}

describe("tool approval helpers", () => {
  it("classifies read-only vs edit/command tools", () => {
    expect(toolRequiresApproval("read_file")).toBe(false);
    expect(toolRequiresApproval("list_dir")).toBe(false);
    expect(toolRequiresApproval("glob")).toBe(false);
    expect(toolRequiresApproval("grep")).toBe(false);
    expect(toolRequiresApproval("write_file")).toBe(true);
    expect(toolRequiresApproval("edit_file")).toBe(true);
    expect(toolRequiresApproval("run_command")).toBe(true);
    expect(toolRequiresApproval("custom_tool")).toBe(true);
    expect(toolSideEffect("read_file")).toBe("none");
    expect(toolSideEffect("write_file")).toBe("reversible");
    expect(toolSideEffect("edit_file")).toBe("reversible");
    expect(toolSideEffect("run_command")).toBe("irreversible");
  });
});

describe("runtime onToolApproval", () => {
  it("runs edit/command tools when approved and passes requests with metadata", async () => {
    const requests: ModelRequest[] = [];
    const script = [
      () => toolCall("read_file", { path: "missing.txt" }),
      () => toolCall("write_file", { path: "hello.txt", content: "hi" }, "call-write"),
      () => toolCall("run_command", { cmd: "echo ran > ran.txt" }, "call-run"),
      () => finalText(),
    ];
    const approvals: ToolApprovalRequest[] = [];
    const { task, taskDir } = makeTask("test -f hello.txt && test -f ran.txt");
    const result = await runTask(
      {
        rootDir: root,
        task,
        taskDir,
        reporterMode: "deterministic",
        onToolApproval: (request) => {
          approvals.push(request);
          return true;
        },
      },
      makeDeps(scriptAdapter(script, requests)),
    );

    expect(result.outcome).toBe("success");
    expect(approvals.map((a) => a.toolName)).toEqual(["write_file", "run_command"]);
    expect(approvals[0]).toMatchObject({
      toolName: "write_file",
      args: { path: "hello.txt", content: "hi" },
      toolCallId: "call-write",
      sideEffect: "reversible",
    });
    expect(approvals[1]).toMatchObject({
      toolName: "run_command",
      args: { cmd: "echo ran > ran.txt" },
      toolCallId: "call-run",
      sideEffect: "irreversible",
    });
    // read_file was not gated.
    expect(approvals.some((a) => a.toolName === "read_file")).toBe(false);
    expect(fs.readFileSync(path.join(result.workspaceDir, "hello.txt"), "utf8")).toBe("hi");
    const called = result.events.filter((e) => e.type === "tool.called");
    expect(called).toHaveLength(3);
    const writeEvent = called.find((e) => e.type === "tool.called" && e.name === "write_file");
    expect(
      writeEvent && writeEvent.type === "tool.called" ? writeEvent.toolCallId : undefined,
    ).toBe("call-write");
    // Model receives the tool result after approval and continues.
    const toolMessages = requests[2]?.messages.filter((m) => m.role === "tool") ?? [];
    expect(toolMessages.some((m) => m.content === "wrote hello.txt")).toBe(true);
  });

  it("denies tools without executing them, emits tool.rejected user-denied, and continues the loop", async () => {
    const requests: ModelRequest[] = [];
    const script = [
      () => toolCall("write_file", { path: "blocked.txt", content: "nope" }, "call-denied"),
      () => toolCall("run_command", { cmd: "echo never > ran.txt" }, "call-denied-run"),
      () => finalText("Stopped after denials."),
    ];
    const approvals: ToolApprovalRequest[] = [];
    const { task, taskDir } = makeTask("test ! -e blocked.txt && test ! -e ran.txt");
    const result = await runTask(
      {
        rootDir: root,
        task,
        taskDir,
        reporterMode: "deterministic",
        onToolApproval: (request) => {
          approvals.push(request);
          return false;
        },
      },
      makeDeps(scriptAdapter(script, requests)),
    );

    expect(result.outcome).toBe("success");
    expect(approvals.map((a) => a.toolName)).toEqual(["write_file", "run_command"]);
    expect(fs.existsSync(path.join(result.workspaceDir, "blocked.txt"))).toBe(false);
    expect(fs.existsSync(path.join(result.workspaceDir, "ran.txt"))).toBe(false);
    const rejected = result.events.filter((e) => e.type === "tool.rejected");
    expect(rejected).toHaveLength(2);
    for (const event of rejected) {
      if (event.type !== "tool.rejected") continue;
      expect(event.reason).toBe("user-denied");
      expect(event.toolCallId).toBeTruthy();
    }
    expect(result.events.some((e) => e.type === "tool.called" && e.name === "write_file")).toBe(
      false,
    );
    const toolMessages = requests[1]?.messages.filter((m) => m.role === "tool") ?? [];
    expect(toolMessages.some((m) => m.content.includes("user-denied"))).toBe(true);
    // The loop kept going and produced a final answer.
    const finalAssistant = requests[2]?.messages.filter((m) => m.role === "assistant") ?? [];
    expect(finalAssistant.some((m) => m.content === "Stopped after denials.")).toBe(false);
    expect(result.turns).toBe(3);
  });

  it("treats a throwing approval callback as denied and keeps running", async () => {
    const script = [
      () => toolCall("write_file", { path: "x.txt", content: "x" }),
      () => finalText("ok"),
    ];
    const { task, taskDir } = makeTask("test ! -e x.txt");
    const result = await runTask(
      {
        rootDir: root,
        task,
        taskDir,
        reporterMode: "deterministic",
        onToolApproval: () => {
          throw new Error("prompt failed");
        },
      },
      makeDeps(scriptAdapter(script)),
    );
    expect(result.outcome).toBe("success");
    expect(
      result.events.some((e) => e.type === "tool.rejected" && e.reason === "user-denied"),
    ).toBe(true);
  });

  it("resumeTask also honors onToolApproval", async () => {
    const first = await runTask(
      {
        rootDir: root,
        task: makeTask("false").task,
        taskDir: path.join(root, "task"),
        reporterMode: "deterministic",
        onToolApproval: () => true,
      },
      makeDeps(scriptAdapter([() => finalText("not verified")])),
    );
    expect(first.outcome).toBe("failed");
    const sessionFile = path.join(root, "runs", first.traceId, "session.json");
    const session = SessionStateSchema.parse(JSON.parse(fs.readFileSync(sessionFile, "utf8")));
    const approved: string[] = [];
    const resumed = await resumeTask(
      {
        rootDir: root,
        session,
        noReport: true,
        maxTurns: 4,
        onToolApproval: (request) => {
          approved.push(request.toolName);
          return false;
        },
      },
      makeDeps(
        scriptAdapter([
          () => toolCall("write_file", { path: "resumed.txt", content: "nope" }),
          () => finalText("done"),
        ]),
      ),
    );
    expect(approved).toEqual(["write_file"]);
    expect(
      resumed.events.some((e) => e.type === "tool.rejected" && e.reason === "user-denied"),
    ).toBe(true);
    expect(fs.existsSync(path.join(resumed.workspaceDir, "resumed.txt"))).toBe(false);
  });
});
