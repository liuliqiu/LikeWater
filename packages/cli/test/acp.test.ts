import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  AcpServer,
  type AcpServerOptions,
  generateAcpSessionId,
  JsonRpcFrameParser,
  parseAcpFrames,
  resolveAcpRootDir,
  sessionUpdatesForTraceEvent,
} from "../src/acp.js";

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
  delete env.LW_FAKE_MODEL;
  env.LW_HOME = lwHome;
  env.LW_FAKE_MODEL = "1";
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private readonly waiters: Array<() => void> = [];
  private readonly messageQueue: RpcMessage[] = [];
  private buffer = "";
  public stderr = "";

  constructor(
    env: NodeJS.ProcessEnv,
    args: string[] = [],
    private readonly onMessage?: (message: RpcMessage, client: AcpClient) => void,
    spawnOptions: { cwd?: string; rootArgs?: string[] } = {},
  ) {
    const rootArgs = spawnOptions.rootArgs ?? ["--root", root];
    this.child = spawn(process.execPath, [cliPath, "acp", ...rootArgs, ...args], {
      cwd: spawnOptions.cwd ?? root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf("\n");
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (line.trim().length > 0) {
          this.lines.push(line);
          const message = JSON.parse(line) as RpcMessage;
          this.messageQueue.push(message);
          for (const w of this.waiters.splice(0)) w();
          this.onMessage?.(message, this);
        }
        idx = this.buffer.indexOf("\n");
      }
    });
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  sendRaw(line: string): void {
    this.child.stdin.write(line);
  }

  send(message: Record<string, unknown>): void {
    this.sendRaw(`${JSON.stringify(message)}\n`);
  }

  notifications(): RpcMessage[] {
    return this.messageQueue.filter((m) => m.method !== undefined && m.id === undefined);
  }

  clearUpdates(): void {
    for (let i = this.messageQueue.length - 1; i >= 0; i -= 1) {
      const m = this.messageQueue[i];
      if (m?.method === "session/update") this.messageQueue.splice(i, 1);
    }
  }

  async waitFor(
    predicate: (message: RpcMessage) => boolean,
    timeoutMs = 20000,
  ): Promise<RpcMessage> {
    const existing = this.messageQueue.find(predicate);
    if (existing) return existing;
    return new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timeout waiting for message; stderr=${this.stderr}`));
      }, timeoutMs);
      const check = () => {
        const found = this.messageQueue.find(predicate);
        if (found) {
          clearTimeout(timer);
          resolve(found);
        } else {
          this.waiters.push(check);
        }
      };
      this.waiters.push(check);
    });
  }

  async request(
    id: number | string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20000,
  ): Promise<RpcMessage> {
    this.send({ jsonrpc: "2.0", id, method, params });
    return this.waitFor((m) => m.id === id && m.method === undefined, timeoutMs);
  }

  async requestAsync(id: number | string, method: string, params: Record<string, unknown> = {}) {
    this.send({ jsonrpc: "2.0", id, method, params });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 5000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  get stdoutLines(): string[] {
    return this.lines;
  }
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-acp-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("ACP framing and event helpers", () => {
  it("parses newline-delimited JSON across chunks", () => {
    const parser = new JsonRpcFrameParser();
    expect(parser.push('{"jsonrpc":"2.0","id":1')).toEqual([]);
    expect(parser.push('}\n{"jsonrpc":"2.0","id":2}\r\n')).toEqual([
      '{"jsonrpc":"2.0","id":1}',
      '{"jsonrpc":"2.0","id":2}',
    ]);
    expect(parser.end()).toEqual([]);
  });

  it("parses Content-Length/LSP framing and mixed streams", () => {
    const body1 = JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1 });
    const body2 = JSON.stringify({ jsonrpc: "2.0", method: "session/new", id: 2 });
    const lsp = `Content-Length: ${Buffer.byteLength(body1)}\r\n\r\n${body1}`;
    const mixed = `${lsp}\n${body2}\n`;
    expect(parseAcpFrames(mixed)).toEqual([body1, body2]);
    const parser = new JsonRpcFrameParser();
    const raw = Buffer.from(lsp, "utf8");
    const out: string[] = [];
    for (const byte of raw) out.push(...parser.push(Buffer.from([byte])));
    out.push(...parser.end());
    expect(out).toEqual([body1]);
  });

  it("generates acp session ids", () => {
    expect(generateAcpSessionId(new Date("2026-01-02T03:04:05Z"))).toMatch(
      /^acp-20260102030405-[0-9a-f]{6}$/,
    );
  });

  it("maps tool.called and tool.rejected trace events to ACP updates", () => {
    const writeUpdates = sessionUpdatesForTraceEvent({
      seq: 3,
      ts: "",
      traceId: "t",
      type: "tool.called",
      name: "write_file",
      args: JSON.stringify({ path: "hello.txt", content: "hello" }),
      ok: true,
      latencyMs: 5,
    } as never);
    expect(writeUpdates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "tool-3",
      kind: "edit",
      status: "in_progress",
    });
    expect(writeUpdates[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-3",
      status: "completed",
    });
    expect((writeUpdates[1] as { content: unknown[] }).content[0]).toEqual({
      type: "diff",
      path: "hello.txt",
      oldText: "",
      newText: "hello",
    });

    const cmdUpdates = sessionUpdatesForTraceEvent({
      seq: 4,
      ts: "",
      traceId: "t",
      type: "tool.called",
      name: "run_command",
      args: JSON.stringify({ cmd: "echo hi" }),
      ok: false,
      error: "exit 1",
      latencyMs: 5,
    } as never);
    expect(cmdUpdates[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      status: "failed",
    });

    const rejected = sessionUpdatesForTraceEvent({
      seq: 5,
      ts: "",
      traceId: "t",
      type: "tool.rejected",
      name: "run_command",
      reason: "blocked",
    } as never);
    expect(rejected[1]).toMatchObject({ status: "failed" });

    expect(
      sessionUpdatesForTraceEvent({ seq: 1, ts: "", traceId: "t", type: "run.started" } as never),
    ).toEqual([]);
  });
});

describe("likewater acp over stdio (FakeModel)", () => {
  it("initialize returns capabilities, agentInfo and protocolVersion", async () => {
    const client = new AcpClient(cleanEnv());
    try {
      const res = await client.request(1, "initialize", { protocolVersion: 1 });
      expect(res.error).toBeUndefined();
      const result = res.result as {
        protocolVersion: number;
        agentCapabilities: { loadSession: boolean; promptCapabilities: { text: boolean } };
        agentInfo: { name: string; version: string };
      };
      expect(result.protocolVersion).toBe(1);
      expect(result.agentCapabilities.loadSession).toBe(true);
      expect(result.agentCapabilities.promptCapabilities.text).toBe(true);
      expect(result.agentInfo.name).toBe("likewater");
      expect(result.agentInfo.version).toBeTruthy();
    } finally {
      await client.close();
    }
  }, 30000);

  it("session/new + session/prompt streams updates, persists a resumable session and replies end_turn", async () => {
    // Provide a fake reference solution so the FakeModel performs a real write_file.
    fs.mkdirSync(path.join(root, "solution"), { recursive: true });
    fs.writeFileSync(path.join(root, "solution", "hello.txt"), "hello\n", "utf8");
    const client = new AcpClient(cleanEnv());
    try {
      const created = await client.request(2, "session/new", { cwd: root });
      expect(created.error).toBeUndefined();
      const sessionId = (created.result as { sessionId: string }).sessionId;
      expect(sessionId).toMatch(/^acp-/);
      const metadataPath = path.join(lwHome, "sessions", sessionId, "metadata.json");
      expect(fs.existsSync(metadataPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(metadataPath, "utf8")).cwd).toBe(path.resolve(root));

      const prompt = await client.request(
        3,
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text: "把 hello 写进 hello.txt" }] },
        30000,
      );
      expect(prompt.error).toBeUndefined();
      expect(prompt.result).toEqual({ stopReason: "end_turn" });

      const updates = client
        .notifications()
        .filter((m) => m.method === "session/update")
        .map((m) => (m.params as { update: Record<string, unknown> }).update);
      const chunk = updates.find((u) => u.sessionUpdate === "agent_message_chunk");
      expect(chunk).toBeDefined();
      expect(chunk).toBeTruthy();
      const chunkContent = (chunk as { content: { type: string; text: string } }).content;
      expect(chunkContent.type).toBe("text");
      expect(chunkContent.text.length).toBeGreaterThan(0);
      expect(updates.some((u) => u.sessionUpdate === "tool_call")).toBe(true);
      const editCall = updates.find((u) => u.sessionUpdate === "tool_call" && u.kind === "edit");
      expect(editCall).toBeDefined();
      const toolUpdate = updates.find(
        (u) =>
          u.sessionUpdate === "tool_call_update" &&
          Array.isArray(u.content) &&
          (u.content as Array<Record<string, unknown>>).some((c) => c.type === "diff"),
      );
      expect(toolUpdate).toBeDefined();
      expect(toolUpdate).toBeTruthy();
      expect((toolUpdate as { status: string }).status).toBe("completed");
      expect((toolUpdate as { content: Array<Record<string, unknown>> }).content[0]).toMatchObject({
        type: "diff",
        path: "hello.txt",
        newText: "hello\n",
      });

      // stdout must be pure JSON-RPC (every line parses).
      for (const line of client.stdoutLines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }

      // Session is persisted and readable by the regular sessions store.
      const sessionDir = path.join(lwHome, "sessions", sessionId);
      expect(fs.existsSync(path.join(sessionDir, "session.json"))).toBe(true);
      const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
      expect(metadata.status).toBe("finished");
      expect(metadata.outcome).toBe("success");

      // Resumable: sessions show can read it.
      const shown = execFileSync(
        process.execPath,
        [cliPath, "sessions", "show", sessionId, "--root", root],
        { cwd: root, env: cleanEnv(), encoding: "utf8" },
      );
      expect(shown).toContain(`id: ${sessionId}`);
    } finally {
      await client.close();
    }
  }, 60000);

  it("session/load succeeds for existing sessions and errors for missing ones", async () => {
    const client = new AcpClient(cleanEnv());
    try {
      const created = await client.request(4, "session/new", { cwd: root });
      const sessionId = (created.result as { sessionId: string }).sessionId;

      const loaded = await client.request(5, "session/load", { sessionId });
      expect(loaded.error).toBeUndefined();
      expect(loaded.result).toMatchObject({ sessionId, loadSession: true });

      const missing = await client.request(6, "session/load", { sessionId: "acp-does-not-exist" });
      expect(missing.error).toBeDefined();
      expect(missing.error?.code).not.toBe(0);
      expect(missing.error?.message).toContain("Session not found");
    } finally {
      await client.close();
    }
  }, 30000);

  it("returns -32601 for unknown methods and -32700 for invalid JSON", async () => {
    const client = new AcpClient(cleanEnv());
    try {
      const unknown = await client.request(7, "session/does_not_exist", {});
      expect(unknown.error?.code).toBe(-32601);

      client.sendRaw("{not valid json\n");
      const parseError = await client.waitFor(
        (m) => m.error !== undefined && m.error.code === -32700,
      );
      expect(parseError.error?.code).toBe(-32700);

      // Connection still works after a parse error.
      const init = await client.request(8, "initialize", { protocolVersion: 1 });
      expect(init.error).toBeUndefined();
    } finally {
      await client.close();
    }
  }, 30000);
});

describe("ACP in-place workspace and config root separation (FakeModel)", () => {
  it("runs session/prompt in-place in the target cwd without copying or writing runs/ there", async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-acp-target-"));
    try {
      // Non-LikeWater target repo. Provide a fake reference solution fixture.
      fs.writeFileSync(path.join(targetDir, "existing.txt"), "keep\n", "utf8");
      fs.mkdirSync(path.join(targetDir, "solution"), { recursive: true });
      fs.writeFileSync(path.join(targetDir, "solution", "hello.txt"), "hello in place\n", "utf8");

      // Launch ACP from a non-LikeWater cwd with the LikeWater root passed via --root.
      const client = new AcpClient(cleanEnv(), [], undefined, { cwd: targetDir });
      try {
        const created = await client.request(1, "session/new", { cwd: targetDir });
        expect(created.error).toBeUndefined();
        const sessionId = (created.result as { sessionId: string }).sessionId;

        const prompt = await client.request(
          2,
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text: "write hello to hello.txt" }] },
          30000,
        );
        expect(prompt.error).toBeUndefined();
        expect(prompt.result).toEqual({ stopReason: "end_turn" });

        // File edits happened directly in the real cwd.
        expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("hello in place\n");
        expect(fs.readFileSync(path.join(targetDir, "existing.txt"), "utf8")).toBe("keep\n");

        // No run/trace/session artifacts leaked into the target repo.
        expect(fs.existsSync(path.join(targetDir, "runs"))).toBe(false);
        expect(fs.existsSync(path.join(targetDir, "traces"))).toBe(false);
        expect(fs.existsSync(path.join(targetDir, "sessions"))).toBe(false);
        expect(fs.existsSync(path.join(targetDir, "data"))).toBe(false);

        // Session persisted in LW_HOME points at the real target workspace.
        const sessionFile = path.join(lwHome, "sessions", sessionId, "session.json");
        expect(fs.existsSync(sessionFile)).toBe(true);
        const session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
        expect(session.workspaceDir).toBe(path.resolve(targetDir));
        expect(fs.existsSync(path.join(lwHome, "sessions", sessionId, "workspace"))).toBe(false);
        const metadata = JSON.parse(
          fs.readFileSync(path.join(lwHome, "sessions", sessionId, "metadata.json"), "utf8"),
        );
        expect(metadata.status).toBe("finished");
        expect(metadata.outcome).toBe("success");
        expect(metadata.workspaceDir).toBe(path.resolve(targetDir));

        // Runs/traces/report data landed under the LikeWater config root, not cwd.
        expect(fs.existsSync(path.join(root, "runs"))).toBe(true);
        const runDirs = fs.readdirSync(path.join(root, "runs"));
        const runDir = path.join(root, "runs", runDirs[runDirs.length - 1]!);
        expect(fs.existsSync(path.join(runDir, "session.json"))).toBe(true);
        expect(fs.existsSync(path.join(runDir, "workspace"))).toBe(false);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  }, 60000);

  it("resolves the config root from --root > LW_ROOT > discovery > install > personal", () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-acp-root-"));
    try {
      // Explicit --root wins even from an unrelated cwd.
      expect(resolveAcpRootDir({ root, cwd: targetDir, env: {} })).toBe(root);
      // LW_ROOT is used when no --root is given.
      expect(resolveAcpRootDir({ cwd: targetDir, env: { LW_ROOT: root } })).toBe(root);
      // A cwd inside a LikeWater checkout discovers the root.
      const nested = path.join(root, "packages", "nested");
      fs.mkdirSync(nested, { recursive: true });
      expect(resolveAcpRootDir({ cwd: nested, env: {} })).toBe(root);
      // Otherwise falls back to install dir / personal config dir, never the target cwd.
      const fallback = resolveAcpRootDir({ cwd: targetDir, env: {} });
      expect(fallback).not.toBe(path.resolve(targetDir));
      // Install dir is preferred when it is a LikeWater root.
      const installDir = path.join(targetDir, "install");
      fs.mkdirSync(path.join(installDir, "models"), { recursive: true });
      fs.writeFileSync(path.join(installDir, "models", "models.yaml"), "models: []\n");
      expect(resolveAcpRootDir({ cwd: targetDir, env: {}, installDir })).toBe(installDir);
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("separates config root from target cwd using LW_ROOT (no --root flag)", async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-acp-lwroot-"));
    try {
      fs.mkdirSync(path.join(targetDir, "solution"), { recursive: true });
      fs.writeFileSync(path.join(targetDir, "solution", "hello.txt"), "from lw_root\n", "utf8");
      const client = new AcpClient(cleanEnv({ LW_ROOT: root }), [], undefined, {
        cwd: targetDir,
        rootArgs: [],
      });
      try {
        const created = await client.request(1, "session/new", { cwd: targetDir });
        const sessionId = (created.result as { sessionId: string }).sessionId;
        const prompt = await client.request(
          2,
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text: "write hello" }] },
          30000,
        );
        expect(prompt.result).toEqual({ stopReason: "end_turn" });
        expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("from lw_root\n");
        expect(fs.existsSync(path.join(targetDir, "runs"))).toBe(false);
        expect(fs.existsSync(path.join(targetDir, "traces"))).toBe(false);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("ACP cancel and permission handling (in-process server)", () => {
  function createHarness(options: { runPrompt?: AcpServerOptions["runPrompt"] } = {}) {
    const sent: Array<Record<string, unknown>> = [];
    const server = new AcpServer({
      env: cleanEnv(),
      cwd: root,
      rootDir: root,
      version: "test",
      send: (m) => sent.push(m),
      log: () => {},
      runPrompt: options.runPrompt,
    });
    return { server, sent };
  }

  it("cancels a running prompt via session/cancel and stops further updates", async () => {
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const { server, sent } = createHarness({
      runPrompt: async ({ signal, onEvent }) => {
        startedResolve?.();
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        onEvent({
          seq: 99,
          ts: "",
          traceId: "t",
          type: "tool.called",
          name: "write_file",
          args: JSON.stringify({ path: "late.txt", content: "x" }),
          ok: true,
          latencyMs: 1,
        } as never);
        return { answer: "should not be sent" };
      },
    });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: root },
    });
    const sessionId = (sent.find((m) => m.id === 1) as { result: { sessionId: string } }).result
      .sessionId;
    sent.length = 0;
    const slowPrompt = server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "slow task" }] },
    });
    await started;
    await server.handleMessage({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId },
    });
    await slowPrompt;
    const response = sent.find((m) => m.id === 2) as { result: { stopReason: string } };
    expect(response.result.stopReason).toBe("cancelled");
    // No agent_message_chunk or tool updates are emitted after cancellation.
    expect(sent.some((m) => m.method === "session/update")).toBe(false);
  });

  it("session/cancel with no running prompt is a safe no-op", async () => {
    const { server, sent } = createHarness();
    await server.handleMessage({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "unknown" },
    });
    expect(sent).toEqual([]);
  });

  it("asks session/request_permission for irreversible tasks and honors allow/reject", async () => {
    // Reject once.
    {
      const { server, sent } = createHarness({
        runPrompt: async () => {
          throw new Error("should not run when permission is rejected");
        },
      });
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { cwd: root },
      });
      const sessionId = (sent.find((m) => m.id === 1) as { result: { sessionId: string } }).result
        .sessionId;
      sent.length = 0;
      const prompt = server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text: "rm -rf build" }],
          _meta: { sideEffect: "irreversible" },
        },
      });
      const permReq = await waitForMessage(sent, (m) => m.method === "session/request_permission");
      expect(permReq.id).toBeTruthy();
      const params = permReq.params as {
        toolCall: { toolCallId: string; title: string };
        options: Array<{ optionId: string; kind: string }>;
      };
      expect(params.toolCall.title).toContain("rm -rf build");
      expect(params.options.map((o) => o.optionId)).toContain("reject_once");
      const requestId = permReq.id as string;
      await server.handleMessage({
        jsonrpc: "2.0",
        id: requestId,
        result: { outcome: { outcome: "selected", optionId: "reject_once" } },
      });
      await prompt;
      const response = sent.find((m) => m.id === 2) as { result: { stopReason: string } };
      expect(response.result.stopReason).toBe("refusal");
      const updates = sent
        .filter((m) => m.method === "session/update")
        .map((m) => (m.params as { update: Record<string, unknown> }).update);
      expect(
        updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"),
      ).toBe(true);
      const metadata = JSON.parse(
        fs.readFileSync(path.join(lwHome, "sessions", sessionId, "metadata.json"), "utf8"),
      );
      expect(metadata.status).toBe("rejected");
    }

    // Allow once.
    {
      let ran = false;
      const { server, sent } = createHarness({
        runPrompt: async ({ allowIrreversible }) => {
          ran = allowIrreversible;
          return { answer: "done" };
        },
      });
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { cwd: root },
      });
      const sessionId = (sent.find((m) => m.id === 1) as { result: { sessionId: string } }).result
        .sessionId;
      sent.length = 0;
      const prompt = server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text: "write outside" }],
          _meta: { sideEffect: "irreversible" },
        },
      });
      const permReq = await waitForMessage(sent, (m) => m.method === "session/request_permission");
      await server.handleMessage({
        jsonrpc: "2.0",
        id: permReq.id as string,
        result: { outcome: { outcome: "selected", optionId: "allow_once" } },
      });
      await prompt;
      expect(ran).toBe(true);
      const response = sent.find((m) => m.id === 2) as { result: { stopReason: string } };
      expect(response.result.stopReason).toBe("end_turn");
    }
  });

  it("does not ask permission for reversible tasks", async () => {
    let asked = false;
    const { server, sent } = createHarness({
      runPrompt: async () => {
        return { answer: "ok" };
      },
    });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: root },
    });
    const sessionId = (sent.find((m) => m.id === 1) as { result: { sessionId: string } }).result
      .sessionId;
    sent.length = 0;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "safe" }] },
    });
    asked = sent.some((m) => m.method === "session/request_permission");
    expect(asked).toBe(false);
    const response = sent.find((m) => m.id === 2) as { result: { stopReason: string } };
    expect(response.result.stopReason).toBe("end_turn");
    const updates = sent
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update: Record<string, unknown> }).update);
    expect(updates.some((u) => u.sessionUpdate === "agent_message_chunk")).toBe(true);
  });
});

async function waitForMessage(
  sent: Array<Record<string, unknown>>,
  predicate: (message: Record<string, unknown>) => boolean,
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = sent.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for message (sent=${JSON.stringify(sent)})`);
}
