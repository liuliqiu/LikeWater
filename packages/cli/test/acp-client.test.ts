import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import { runAcpDelegate, splitAcpCommand } from "../src/acp-client.js";

let root: string;
let cliPath: string;
let lwHome: string;

function ensureBuilt(): void {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  env.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete env.LW_CASSETTE;
  delete env.LW_CASSETTE_FILE;
  delete env.LW_BASE_URL;
  delete env.LW_API_KEY;
  delete env.LW_ACP_COMMAND;
  env.LW_HOME = lwHome;
  env.LW_FAKE_MODEL = "1";
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv(env),
    encoding: "utf8",
    timeout: 60000,
  });
}

const MOCK_AGENT = `import fs from "node:fs";

const mode = process.argv[2] ?? "standard";
if (process.env.LW_MOCK_PID_FILE) {
  fs.writeFileSync(process.env.LW_MOCK_PID_FILE, String(process.pid), "utf8");
}
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

if (mode === "badjson") {
  process.stdout.write("this is not json\\n");
}

const sessionId = "mock-session-1";
let buffer = "";
let promptId;
let cancelled = false;

function finishPrompt(suffix) {
  if (cancelled) return;
  const id = promptId;
  promptId = undefined;
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "world (" + suffix + ")" },
      },
    },
  });
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.method === "initialize") {
    if (mode === "init-error") {
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "mock init failure" },
      });
    }
    if (mode === "bad-init") {
      return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: {} } });
    }
    if (mode === "exit-init") process.exit(3);
    if (mode === "badjson") return;
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "mock-acp", version: "0.2.0" },
      },
    });
  }
  if (msg.method === "session/new") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
  }
  if (msg.method === "session/cancel") {
    cancelled = true;
    if (promptId !== undefined) {
      const id = promptId;
      promptId = undefined;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    if (mode === "exit-prompt") process.exit(4);
    if (mode === "prompt-error") {
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "mock prompt failure" },
      });
    }
    if (mode === "hang") {
      promptId = msg.id;
      return;
    }
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "step 1", priority: "high", status: "pending" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "unknown_kind_xyz", foo: 1 } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello " },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Edit hello.txt",
          kind: "edit",
          status: "pending",
          rawInput: { path: "hello.txt" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "completed",
          content: [
            {
              type: "diff",
              path: "hello.txt",
              oldText: "",
              newText: "hello world\\n",
            },
          ],
        },
      },
    });
    if (mode === "permission") {
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "call-1",
            title: "Run dangerous command",
            kind: "execute",
            status: "pending",
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    finishPrompt("done");
    return;
  }
  if (msg.id === "perm-1" && msg.method === undefined) {
    const outcome = msg.result && msg.result.outcome;
    const optionId = outcome && outcome.optionId;
    finishPrompt(optionId === "allow_once" ? "permission=allowed" : "permission=denied");
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) {
      try {
        handle(JSON.parse(line));
      } catch {
        // ignore malformed frames in the mock
      }
    }
    idx = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => {
  if (mode !== "hang") process.exit(0);
});
`;

let mockAgentPath: string;
let pidFile: string;

function mockCommand(mode = "standard"): string {
  return `"${process.execPath}" "${mockAgentPath}" ${mode}`;
}

function readTraceEvents(tracePath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(tracePath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(file: string, timeoutMs = 5000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(file)) {
      const content = fs.readFileSync(file, "utf8").trim();
      if (content.length > 0) return content;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${file}`);
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-acp-client-");
  lwHome = path.join(root, "home");
  mockAgentPath = path.join(root, "mock-acp-agent.mjs");
  fs.writeFileSync(mockAgentPath, MOCK_AGENT, "utf8");
  pidFile = path.join(root, "mock-agent.pid");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("ACP client helpers", () => {
  it("splits command strings with quotes and plain space-separated argv", () => {
    expect(splitAcpCommand("node agent.mjs --flag value")).toEqual([
      "node",
      "agent.mjs",
      "--flag",
      "value",
    ]);
    expect(splitAcpCommand(`node "/tmp/my agent.mjs" 'x y'`)).toEqual([
      "node",
      "/tmp/my agent.mjs",
      "x y",
    ]);
    expect(splitAcpCommand('node "a \\"b\\""')).toEqual(["node", 'a "b"']);
    expect(splitAcpCommand("   ")).toEqual([]);
  });
});

describe("likewater run --acp (ACP client delegation)", () => {
  it("delegates to an external ACP agent, streams answer/tool summary, and writes trace + result", () => {
    const res = runCli(
      ["run", "--root", root, "--text", "write hello.txt", "--acp", mockCommand("standard")],
      { LW_MOCK_PID_FILE: pidFile },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Hello world (done)");
    expect(res.stdout).toContain("outcome: success");
    expect(res.stdout).toContain("stopReason: end_turn");
    expect(res.stdout).toContain("traceId: acp-");
    expect(res.stdout).toContain("toolCalls: 1");
    expect(res.stdout).toContain("costUsd: 0");
    expect(res.stdout).toContain("externalAgent:");
    expect(res.stderr).toContain("[acp] tool");
    expect(res.stderr).toContain("Edit hello.txt");
    expect(res.stderr).toContain("hello.txt");

    const traceMatch = /^trace:\s+(.+)$/m.exec(res.stdout);
    expect(traceMatch?.[1]).toBeTruthy();
    const traceFile = traceMatch![1]!.trim();
    expect(fs.existsSync(traceFile)).toBe(true);
    const events = readTraceEvents(traceFile);
    const started = events.find((e) => e.type === "run.started");
    expect(started?.taskKind).toBe("acp");
    const toolEvents = events.filter((e) => e.type === "tool.called");
    expect(toolEvents.length).toBeGreaterThanOrEqual(2);
    expect(toolEvents.some((e) => String(e.args).includes("hello.txt"))).toBe(true);
    expect(events.some((e) => e.type === "report.produced")).toBe(true);
    const finished = events.find((e) => e.type === "run.finished");
    expect(finished?.outcome).toBe("success");

    const traceIdMatch = /^traceId:\s+(.+)$/m.exec(res.stdout);
    const resultFile = path.join(root, "runs", traceIdMatch![1]!.trim(), "result.json");
    const result = JSON.parse(fs.readFileSync(resultFile, "utf8")) as {
      outcome: string;
      stopReason: string;
      answer: string;
      toolCalls: Array<{ title: string; status: string; diff?: { path: string } }>;
      externalAgent: { name: string; version: string; protocolVersion: number; sessionId: string };
    };
    expect(result.outcome).toBe("success");
    expect(result.stopReason).toBe("end_turn");
    expect(result.answer).toBe("Hello world (done)");
    expect(result.toolCalls[0]?.title).toBe("Edit hello.txt");
    expect(result.toolCalls[0]?.status).toBe("completed");
    expect(result.toolCalls[0]?.diff?.path).toBe("hello.txt");
    expect(result.externalAgent.name).toBe("mock-acp");
    expect(result.externalAgent.version).toBe("0.2.0");
    expect(result.externalAgent.protocolVersion).toBe(1);
    expect(result.externalAgent.sessionId).toBe("mock-session-1");

    // stats must tolerate the ACP trace without breaking.
    const stats = runCli(["stats", "--root", root, "--by", "kind", "--json"]);
    expect(stats.status, stats.stderr).toBe(0);
    const payload = JSON.parse(stats.stdout) as {
      totals: { runs: number; success: number };
      groups: Array<{ key: string; success: number }>;
    };
    expect(payload.totals.runs).toBe(1);
    expect(payload.totals.success).toBe(1);
    expect(payload.groups.some((g) => g.key === "acp")).toBe(true);

    // External agent process is cleaned up.
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    expect(isProcessAlive(pid)).toBe(false);
  }, 30000);

  it("emits parseable JSON with --json", () => {
    const res = runCli(
      [
        "run",
        "--root",
        root,
        "--text",
        "write hello.txt",
        "--acp",
        mockCommand("standard"),
        "--json",
      ],
      { LW_MOCK_PID_FILE: pidFile },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain("Hello world");
    const payload = JSON.parse(res.stdout) as {
      outcome: string;
      stopReason: string;
      answer: string;
      traceId: string;
      traceFile: string;
      resultFile: string;
      costUsd: number;
      externalAgent: { name: string };
      toolCalls: Array<{ title: string }>;
      report: { outcome: string; modelId: string };
    };
    expect(payload.outcome).toBe("success");
    expect(payload.stopReason).toBe("end_turn");
    expect(payload.answer).toBe("Hello world (done)");
    expect(payload.traceId).toMatch(/^acp-/);
    expect(fs.existsSync(payload.traceFile)).toBe(true);
    expect(fs.existsSync(payload.resultFile)).toBe(true);
    expect(payload.costUsd).toBe(0);
    expect(payload.externalAgent.name).toBe("mock-acp");
    expect(payload.toolCalls.length).toBe(1);
    expect(payload.report.modelId).toBe("acp-client");
    expect(payload.report.outcome).toBe("success");
  }, 30000);

  it("supports the delegate alias and LW_ACP_COMMAND env var", () => {
    const res = runCli(["delegate", "--root", root, "--text", "do it"], {
      LW_ACP_COMMAND: mockCommand("standard"),
      LW_MOCK_PID_FILE: pidFile,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Hello world (done)");
    expect(res.stdout).toContain("outcome: success");
  }, 30000);

  it("auto-allows session/request_permission by default and records the decision", () => {
    const res = runCli(
      [
        "delegate",
        "--root",
        root,
        "--text",
        "run tool",
        "--acp",
        mockCommand("permission"),
        "--json",
      ],
      { LW_MOCK_PID_FILE: pidFile },
    );
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout) as {
      outcome: string;
      answer: string;
      permissions: Array<{ allowed: boolean; optionId?: string }>;
    };
    expect(payload.outcome).toBe("success");
    expect(payload.answer).toContain("permission=allowed");
    expect(payload.permissions).toHaveLength(1);
    expect(payload.permissions[0]?.allowed).toBe(true);
    expect(payload.permissions[0]?.optionId).toBe("allow_once");
  }, 30000);

  it("denies session/request_permission when --acp-deny-permission is set", () => {
    const res = runCli(
      [
        "run",
        "--root",
        root,
        "--text",
        "run tool",
        "--acp",
        mockCommand("permission"),
        "--acp-deny-permission",
        "--json",
      ],
      { LW_MOCK_PID_FILE: pidFile },
    );
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout) as {
      outcome: string;
      answer: string;
      permissions: Array<{ allowed: boolean; optionId?: string }>;
    };
    expect(payload.outcome).toBe("success");
    expect(payload.answer).toContain("permission=denied");
    expect(payload.permissions).toHaveLength(1);
    expect(payload.permissions[0]?.allowed).toBe(false);
    expect(payload.permissions[0]?.optionId).toBe("reject_once");
  }, 30000);

  it("fails with a readable error when the external command does not exist", () => {
    const res = runCli(
      ["run", "--root", root, "--text", "hi", "--acp", "/nonexistent/lw-acp-agent-xyz"],
      {},
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/Failed to start ACP agent|Error:/);
    const traceMatch = /^trace:\s+(.+)$/m.exec(res.stdout);
    expect(traceMatch?.[1]).toBeTruthy();
    expect(fs.existsSync(traceMatch![1]!.trim())).toBe(true);
  }, 30000);

  it("reports protocol errors for invalid initialize responses and invalid JSON", () => {
    const badInit = runCli(
      ["run", "--root", root, "--text", "hi", "--acp", mockCommand("bad-init"), "--json"],
      {},
    );
    expect(badInit.status).not.toBe(0);
    const badInitPayload = JSON.parse(badInit.stdout) as {
      outcome: string;
      stopReason: string;
      error: string;
    };
    expect(badInitPayload.outcome).toBe("failed");
    expect(badInitPayload.error).toContain("protocolVersion");

    const badJson = runCli(
      ["run", "--root", root, "--text", "hi", "--acp", mockCommand("badjson")],
      {},
    );
    expect(badJson.status).not.toBe(0);
    expect(badJson.stderr).toContain("Invalid JSON from ACP agent");
  }, 30000);

  it("reports JSON-RPC errors and non-zero agent exits as failures", () => {
    const initError = runCli(
      ["run", "--root", root, "--text", "hi", "--acp", mockCommand("init-error"), "--json"],
      {},
    );
    expect(initError.status).not.toBe(0);
    const initPayload = JSON.parse(initError.stdout) as { outcome: string; error: string };
    expect(initPayload.outcome).toBe("failed");
    expect(initPayload.error).toContain("mock init failure");

    const promptError = runCli(
      ["run", "--root", root, "--text", "hi", "--acp", mockCommand("prompt-error"), "--json"],
      {},
    );
    expect(promptError.status).not.toBe(0);
    const promptPayload = JSON.parse(promptError.stdout) as { outcome: string; error: string };
    expect(promptPayload.outcome).toBe("failed");
    expect(promptPayload.error).toContain("session/prompt failed");

    const exitPrompt = runCli(
      [
        "run",
        "--root",
        root,
        "--text",
        "hi",
        "--acp",
        mockCommand("exit-prompt"),
        "--json",
        "--acp-timeout-ms",
        "5000",
      ],
      {},
    );
    expect(exitPrompt.status).not.toBe(0);
    const exitPayload = JSON.parse(exitPrompt.stdout) as { outcome: string; error: string };
    expect(exitPayload.outcome).toBe("failed");
    expect(exitPayload.error).toContain("exited unexpectedly");
    expect(exitPayload.error).toContain("code=4");
  }, 40000);

  it("times out a hanging agent, sends session/cancel, and kills the subprocess", () => {
    const res = runCli(
      [
        "run",
        "--root",
        root,
        "--text",
        "hang",
        "--acp",
        mockCommand("hang"),
        "--acp-timeout-ms",
        "400",
        "--json",
      ],
      { LW_MOCK_PID_FILE: pidFile },
    );
    expect(res.status).not.toBe(0);
    const payload = JSON.parse(res.stdout) as { outcome: string; error: string };
    expect(payload.outcome).toBe("failed");
    expect(payload.error).toContain("timed out after 400ms");
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    expect(isProcessAlive(pid)).toBe(false);
  }, 30000);

  it("cancels the external agent on SIGINT and cleans up the subprocess", async () => {
    const child = spawn(
      process.execPath,
      [cliPath, "run", "--root", root, "--text", "hang", "--acp", mockCommand("hang"), "--json"],
      {
        cwd: root,
        env: cleanEnv({ LW_MOCK_PID_FILE: pidFile }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const pidText = await waitForFile(pidFile);
    const agentPid = Number(pidText);
    expect(agentPid).toBeGreaterThan(0);
    // Wait until the prompt is actually in flight before interrupting.
    await new Promise((resolve) => setTimeout(resolve, 250));
    child.kill("SIGINT");
    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(-1);
      }, 15000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    expect(exitCode).not.toBe(0);
    expect(exitCode).not.toBe(-1);
    const payload = JSON.parse(stdout) as { outcome: string; stopReason: string };
    expect(payload.stopReason).toBe("cancelled");
    expect(payload.outcome).toBe("aborted");
    expect(stderr.length).toBeGreaterThanOrEqual(0);
    expect(isProcessAlive(agentPid)).toBe(false);
  }, 30000);

  it("runAcpDelegate can be invoked programmatically", async () => {
    const result = await runAcpDelegate({
      command: mockCommand("standard"),
      text: "programmatic",
      cwd: root,
      rootDir: root,
      env: cleanEnv({ LW_MOCK_PID_FILE: pidFile }),
      timeoutMs: 10000,
    });
    expect(result.outcome).toBe("success");
    expect(result.stopReason).toBe("end_turn");
    expect(result.answer).toBe("Hello world (done)");
    expect(fs.existsSync(result.traceFile)).toBe(true);
    expect(fs.existsSync(result.resultFile)).toBe(true);
  }, 30000);
});
