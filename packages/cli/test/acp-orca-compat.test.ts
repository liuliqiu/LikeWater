import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  AcpServer,
  buildAcpTaskInput,
  loadAcpInstructions,
  MAX_ACP_INSTRUCTIONS_CHARS,
  PERMISSION_OPTIONS,
  parsePermissionOutcome,
  sessionUpdatesForTraceEvent,
} from "../src/acp.js";

let root: string;
let cliPath: string;
let lwHome: string;
let targetDir: string;

function ensureBuilt(): void {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function baseEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  env.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete env.LW_CASSETTE;
  delete env.LW_CASSETTE_FILE;
  delete env.LW_BASE_URL;
  delete env.LW_API_KEY;
  delete env.LW_FAKE_MODEL;
  delete env.LW_ROOT;
  delete env.LW_ACP_INSTRUCTIONS;
  delete env.LW_ACP_INSTRUCTIONS_FILE;
  env.LW_HOME = lwHome;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function fakeEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return baseEnv({ LW_FAKE_MODEL: "1", ...extra });
}

/** Seed an offline FakeModel reference solution into the target workspace. */
function seedSolution(dir: string, files: Record<string, string>): void {
  const solutionDir = path.join(dir, "solution");
  fs.mkdirSync(solutionDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(solutionDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, "utf8");
  }
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

type ServerRequestHandler = (message: RpcMessage, client: OrcaMockClient) => void;

/**
 * Orca-style mock ACP client: spawns `likewater acp --root <root>`, speaks
 * newline-delimited JSON-RPC, answers server-initiated requests such as
 * `session/request_permission`, and records every stdout line for protocol checks.
 */
class OrcaMockClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private readonly messages: RpcMessage[] = [];
  private readonly waiters: Array<() => void> = [];
  private readonly onServerRequest?: ServerRequestHandler;
  private buffer = "";
  private readonly pending = new Map<string | number, RpcMessage>();
  public stderr = "";

  constructor(
    env: NodeJS.ProcessEnv,
    options: { cwd?: string; rootArgs?: string[]; onServerRequest?: ServerRequestHandler } = {},
  ) {
    this.onServerRequest = options.onServerRequest;
    const rootArgs = options.rootArgs ?? ["--root", root];
    this.child = spawn(process.execPath, [cliPath, "acp", ...rootArgs], {
      cwd: options.cwd ?? targetDir,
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
          this.messages.push(message);
          if (message.method === undefined && message.id !== undefined) {
            this.pending.set(message.id as string | number, message);
          }
          for (const w of this.waiters.splice(0)) w();
          if (message.method !== undefined && message.id !== undefined) {
            this.onServerRequest?.(message, this);
          }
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

  respond(id: string | number | null | undefined, result: unknown): void {
    this.send({ jsonrpc: "2.0", id: id ?? null, result });
  }

  respondError(id: string | number | null | undefined, code: number, message: string): void {
    this.send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  }

  async waitFor(
    predicate: (message: RpcMessage) => boolean,
    timeoutMs = 20000,
  ): Promise<RpcMessage> {
    const existing = this.messages.find(predicate);
    if (existing) return existing;
    return new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timeout waiting for message; stderr=${this.stderr}`));
      }, timeoutMs);
      const check = () => {
        const found = this.messages.find(predicate);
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
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20000,
  ): Promise<RpcMessage> {
    const id = this.nextId();
    this.send({ jsonrpc: "2.0", id, method, params });
    const response = await this.waitFor((m) => m.id === id && m.method === undefined, timeoutMs);
    return response;
  }

  requestWithId(id: string | number, method: string, params: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: "2.0", id, method, params });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private requestSeq = 0;

  private nextId(): number {
    return ++this.requestSeq + 1000;
  }

  stdoutLines(): string[] {
    return this.lines;
  }

  allMessages(): RpcMessage[] {
    return this.messages;
  }

  updates(sessionId?: string): Array<Record<string, unknown>> {
    return this.messages
      .filter((m) => m.method === "session/update")
      .filter((m) => !sessionId || (m.params as { sessionId?: string }).sessionId === sessionId)
      .map((m) => (m.params as { update: Record<string, unknown> }).update);
  }

  permissionRequests(sessionId?: string): RpcMessage[] {
    return this.messages.filter(
      (m) =>
        m.method === "session/request_permission" &&
        m.id !== undefined &&
        (!sessionId || (m.params as { sessionId?: string }).sessionId === sessionId),
    );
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
}

function expectPureJsonRpc(client: OrcaMockClient): void {
  const lines = client.stdoutLines();
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    const parsed = JSON.parse(line) as RpcMessage;
    expect(parsed.jsonrpc).toBe("2.0");
  }
}

interface StrictConfigOptionChoice {
  value: string;
  name: string;
  description?: string | null;
}

interface StrictConfigOption {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: StrictConfigOptionChoice[];
}

/**
 * Strict validator mirroring Orca 1.4.308's ACP schema for `configOptions`:
 * must be an array of option objects with id/name/type/currentValue and, for
 * `select`, a non-empty `options` array of `{ value, name }` choices.
 */
function expectStrictConfigOptions(raw: unknown): StrictConfigOption[] {
  expect(Array.isArray(raw)).toBe(true);
  const options = raw as StrictConfigOption[];
  for (const option of options) {
    expect(option).toBeTruthy();
    expect(typeof option.id).toBe("string");
    expect(option.id.length).toBeGreaterThan(0);
    expect(typeof option.name).toBe("string");
    expect(option.name.length).toBeGreaterThan(0);
    if (option.description !== undefined) {
      expect(option.description === null || typeof option.description === "string").toBe(true);
    }
    if (option.category !== undefined) {
      expect(option.category === null || typeof option.category === "string").toBe(true);
    }
    expect(["select", "boolean"]).toContain(option.type);
    if (option.type === "select") {
      expect(typeof option.currentValue).toBe("string");
      expect(Array.isArray(option.options)).toBe(true);
      expect((option.options ?? []).length).toBeGreaterThan(0);
      for (const choice of option.options ?? []) {
        expect(typeof choice.value).toBe("string");
        expect(choice.value.length).toBeGreaterThan(0);
        expect(typeof choice.name).toBe("string");
        expect(choice.name.length).toBeGreaterThan(0);
        if (choice.description !== undefined) {
          expect(choice.description === null || typeof choice.description === "string").toBe(true);
        }
      }
      const values = (option.options ?? []).map((choice) => choice.value);
      expect(values).toContain(option.currentValue as string);
    } else {
      expect(typeof option.currentValue).toBe("boolean");
    }
  }
  return options;
}

function optionById(
  configOptions: StrictConfigOption[],
  id: string,
): StrictConfigOption | undefined {
  return configOptions.find((option) => option.id === id);
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-acp-orca-");
  lwHome = path.join(root, "home");
  targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-acp-orca-target-"));
});

afterEach(() => {
  cleanupTempRoot(root);
  fs.rmSync(targetDir, { recursive: true, force: true });
});

describe("ACP Orca compatibility helpers", () => {
  it("maps tool.called/tool.rejected events with richer tool_call content and rawOutput", () => {
    const cmdUpdates = sessionUpdatesForTraceEvent({
      seq: 7,
      ts: "",
      traceId: "t",
      type: "tool.called",
      name: "run_command",
      args: JSON.stringify({ cmd: "echo hello" }),
      ok: true,
      latencyMs: 5,
      output: "hello\n",
      toolCallId: "call-cmd",
    } as never);
    expect(cmdUpdates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "call-cmd",
      kind: "execute",
      status: "in_progress",
    });
    expect(cmdUpdates[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-cmd",
      status: "completed",
      rawOutput: { ok: true, output: "hello\n" },
    });
    const cmdText = (cmdUpdates[1] as { content: Array<{ text: string }> }).content[0]?.text ?? "";
    expect(cmdText).toContain("$ echo hello");
    expect(cmdText).toContain("hello");

    const readUpdates = sessionUpdatesForTraceEvent({
      seq: 8,
      ts: "",
      traceId: "t",
      type: "tool.called",
      name: "read_file",
      args: JSON.stringify({ path: "README.md" }),
      ok: true,
      latencyMs: 1,
      output: "# Readme",
      toolCallId: "call-read",
    } as never);
    expect(readUpdates[0]).toMatchObject({ kind: "read", title: "Read README.md" });
    expect((readUpdates[1] as { content: Array<{ text: string }> }).content[0]?.text).toContain(
      "# Readme",
    );

    const grepUpdates = sessionUpdatesForTraceEvent({
      seq: 9,
      ts: "",
      traceId: "t",
      type: "tool.called",
      name: "grep",
      args: JSON.stringify({ pattern: "foo" }),
      ok: false,
      latencyMs: 1,
      error: "exit 1",
      toolCallId: "call-grep",
    } as never);
    expect(grepUpdates[0]).toMatchObject({ kind: "search" });
    expect(grepUpdates[1]).toMatchObject({ status: "failed" });

    const rejected = sessionUpdatesForTraceEvent({
      seq: 10,
      ts: "",
      traceId: "t",
      type: "tool.rejected",
      name: "write_file",
      args: JSON.stringify({ path: "a.txt", content: "x" }),
      reason: "user-denied",
      toolCallId: "call-denied",
    } as never);
    expect(rejected[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "call-denied",
      kind: "edit",
      status: "pending",
    });
    expect(rejected[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-denied",
      status: "failed",
    });
  });

  it("parses permission outcomes (selected/cancelled/unknown/malformed)", () => {
    expect(PERMISSION_OPTIONS.map((o) => o.kind)).toEqual([
      "allow_once",
      "reject_once",
      "allow_always",
      "reject_always",
    ]);
    expect(
      parsePermissionOutcome({ outcome: { outcome: "selected", optionId: "allow_once" } }),
    ).toMatchObject({ allowed: true, cancelled: false });
    expect(
      parsePermissionOutcome({ outcome: { outcome: "selected", optionId: "allow_always" } }),
    ).toMatchObject({ allowed: true, always: true });
    expect(
      parsePermissionOutcome({ outcome: { outcome: "selected", optionId: "reject_once" } }),
    ).toMatchObject({ allowed: false, always: undefined });
    expect(
      parsePermissionOutcome({ outcome: { outcome: "selected", optionId: "reject_always" } }),
    ).toMatchObject({ allowed: false, always: true });
    expect(parsePermissionOutcome({ outcome: { outcome: "cancelled" } })).toMatchObject({
      allowed: false,
      cancelled: true,
    });
    expect(
      parsePermissionOutcome({
        outcome: { outcome: "selected", optionId: "allow_all_the_things" },
      }),
    ).toMatchObject({ allowed: false, unknown: true });
    expect(parsePermissionOutcome({})).toMatchObject({ allowed: false, unknown: true });
    expect(parsePermissionOutcome(null)).toMatchObject({ allowed: false, unknown: true });
  });

  it("loads AGENTS.md / env instructions and merges them into task input with a size cap", () => {
    const instructions = loadAcpInstructions({
      cwd: targetDir,
      env: {
        LW_ACP_INSTRUCTIONS: "ENV_RULE",
        LW_ACP_INSTRUCTIONS_FILE: path.join(targetDir, "x.md"),
      },
      clientInstructions: "CLIENT_RULE",
    });
    expect(instructions).toBe("CLIENT_RULE\n\nENV_RULE");
    fs.writeFileSync(path.join(targetDir, "AGENTS.md"), "AGENTS_RULE", "utf8");
    const withAgents = loadAcpInstructions({
      cwd: targetDir,
      env: {},
      clientInstructions: "CLIENT_RULE",
    });
    expect(withAgents).toContain("CLIENT_RULE");
    expect(withAgents).toContain("AGENTS_RULE");
    expect(withAgents).toContain("AGENTS.md");

    const merged = buildAcpTaskInput("Do the task", withAgents);
    expect(merged).toContain("Do the task");
    expect(merged).toContain("AGENTS_RULE");

    fs.writeFileSync(
      path.join(targetDir, "AGENTS.md"),
      "x".repeat(MAX_ACP_INSTRUCTIONS_CHARS + 500),
      "utf8",
    );
    const capped = loadAcpInstructions({ cwd: targetDir, env: {} });
    expect(capped).toBeDefined();
    expect((capped ?? "").length).toBeLessThanOrEqual(MAX_ACP_INSTRUCTIONS_CHARS + 100);
    expect(buildAcpTaskInput("task", capped)).toContain("task");
  });
});

describe("likewater acp with an Orca-style mock client", () => {
  it("initialize returns capabilities/agentInfo and stdout is pure JSON-RPC", async () => {
    const client = new OrcaMockClient(fakeEnv());
    try {
      const res = await client.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "orca-mock", version: "0.0.1" },
        clientCapabilities: { fs: true, terminal: false },
      });
      expect(res.error).toBeUndefined();
      const result = res.result as {
        protocolVersion: number;
        agentCapabilities: {
          loadSession: boolean;
          promptCapabilities: { text: boolean };
          sessionCapabilities: Record<string, unknown>;
        };
        agentInfo: { name: string; title?: string; version: string };
        authMethods: unknown[];
      };
      expect(result.protocolVersion).toBe(1);
      expect(result.agentCapabilities.loadSession).toBe(true);
      expect(result.agentCapabilities.promptCapabilities.text).toBe(true);
      expect(result.agentCapabilities.sessionCapabilities).toHaveProperty("list");
      expect(result.agentCapabilities.sessionCapabilities).toHaveProperty("resume");
      expect(result.agentCapabilities.sessionCapabilities).toHaveProperty("close");
      expect(result.agentCapabilities.sessionCapabilities).toHaveProperty("delete");
      expect(result.agentInfo).toMatchObject({ name: "likewater", title: "LikeWater" });
      expect(result.agentInfo.version.length).toBeGreaterThan(0);
      expect(Array.isArray(result.authMethods)).toBe(true);
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 30000);

  it("session/new + session/prompt streams agent_message_chunk, tool_call and tool_call_update diff", async () => {
    seedSolution(targetDir, { "hello.txt": "hello from orca\n" });
    const client = new OrcaMockClient(fakeEnv());
    try {
      const created = await client.request("session/new", { cwd: targetDir });
      expect(created.error).toBeUndefined();
      const sessionId = (created.result as { sessionId: string }).sessionId;
      expect(sessionId).toMatch(/^acp-/);

      const prompt = await client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Write hello.txt" }],
      });
      expect(prompt.error).toBeUndefined();
      expect(prompt.result).toEqual({ stopReason: "end_turn" });

      const updates = client.updates(sessionId);
      const chunks = updates.filter((u) => u.sessionUpdate === "agent_message_chunk");
      expect(chunks.length).toBeGreaterThan(0);
      const lastChunk = chunks[chunks.length - 1] as { content: { type: string; text: string } };
      expect(lastChunk.content.type).toBe("text");
      expect(lastChunk.content.text.length).toBeGreaterThan(0);

      const editCall = updates.find(
        (u) => u.sessionUpdate === "tool_call" && u.kind === "edit",
      ) as {
        toolCallId: string;
        title: string;
        status: string;
        rawInput?: Record<string, unknown>;
      };
      expect(editCall).toBeDefined();
      expect(editCall.status).toBe("in_progress");
      expect(editCall.title).toContain("hello.txt");
      expect(editCall.rawInput).toMatchObject({ path: "hello.txt" });

      const diffUpdate = updates.find(
        (u) =>
          u.sessionUpdate === "tool_call_update" &&
          u.toolCallId === editCall.toolCallId &&
          Array.isArray(u.content),
      ) as { status: string; content: Array<Record<string, unknown>>; rawOutput?: unknown };
      expect(diffUpdate.status).toBe("completed");
      expect(diffUpdate.content[0]).toMatchObject({
        type: "diff",
        path: "hello.txt",
        oldText: "",
        newText: "hello from orca\n",
      });
      expect(diffUpdate.rawOutput).toBeDefined();

      expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("hello from orca\n");
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 60000);

  it("asks session/request_permission for irreversible tasks and honors allow/reject", async () => {
    seedSolution(targetDir, { "hello.txt": "irreversible\n" });
    let mode: "allow" | "deny" = "allow";
    const client = new OrcaMockClient(fakeEnv(), {
      onServerRequest: (message, self) => {
        if (message.method !== "session/request_permission") return;
        const optionId = mode === "allow" ? "allow_once" : "reject_once";
        self.respond(message.id, { outcome: { outcome: "selected", optionId } });
      },
    });
    try {
      // Allow.
      const allowed = await client.request("session/new", { cwd: targetDir });
      const allowSessionId = (allowed.result as { sessionId: string }).sessionId;
      const allowPrompt = await client.request("session/prompt", {
        sessionId: allowSessionId,
        prompt: [{ type: "text", text: "write hello" }],
        _meta: { sideEffect: "irreversible" },
      });
      expect(allowPrompt.result).toEqual({ stopReason: "end_turn" });
      const allowPerm = client.permissionRequests(allowSessionId)[0];
      expect(allowPerm).toBeDefined();
      const allowParams = allowPerm?.params as {
        toolCall: { toolCallId: string; title: string; kind: string; status: string };
        options: Array<{ optionId: string; kind: string }>;
      };
      expect(allowParams.toolCall.toolCallId).toMatch(/^permission-/);
      expect(allowParams.toolCall.title).toContain("irreversible");
      expect(allowParams.toolCall.kind).toBe("execute");
      expect(allowParams.toolCall.status).toBe("pending");
      expect(allowParams.options.map((o) => o.kind)).toEqual([
        "allow_once",
        "reject_once",
        "allow_always",
        "reject_always",
      ]);
      expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("irreversible\n");

      // Deny.
      mode = "deny";
      fs.rmSync(path.join(targetDir, "hello.txt"), { force: true });
      const denied = await client.request("session/new", { cwd: targetDir });
      const denySessionId = (denied.result as { sessionId: string }).sessionId;
      const denyPrompt = await client.request("session/prompt", {
        sessionId: denySessionId,
        prompt: [{ type: "text", text: "write hello" }],
        _meta: { sideEffect: "irreversible" },
      });
      expect(denyPrompt.result).toEqual({ stopReason: "refusal" });
      const denyUpdates = client.updates(denySessionId);
      expect(
        denyUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"),
      ).toBe(true);
      expect(
        denyUpdates.some(
          (u) =>
            u.sessionUpdate === "agent_message_chunk" &&
            String((u.content as { text?: string }).text).includes("Permission denied"),
        ),
      ).toBe(true);
      expect(fs.existsSync(path.join(targetDir, "hello.txt"))).toBe(false);
      const metadata = JSON.parse(
        fs.readFileSync(path.join(lwHome, "sessions", denySessionId, "metadata.json"), "utf8"),
      );
      expect(metadata.status).toBe("rejected");
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 60000);

  it("set_mode ask requests per-tool permission and denied tools are reported as failed", async () => {
    seedSolution(targetDir, { "hello.txt": "ask-mode\n" });
    let mode: "allow" | "deny" = "allow";
    const client = new OrcaMockClient(fakeEnv(), {
      onServerRequest: (message, self) => {
        if (message.method !== "session/request_permission") return;
        const optionId = mode === "allow" ? "allow_once" : "reject_once";
        self.respond(message.id, { outcome: { outcome: "selected", optionId } });
      },
    });
    try {
      // Allow once.
      const created = await client.request("session/new", { cwd: targetDir });
      const allowSessionId = (created.result as { sessionId: string }).sessionId;
      const setMode = await client.request("session/set_mode", {
        sessionId: allowSessionId,
        mode: "ask",
      });
      expect(setMode.error).toBeUndefined();
      expect(setMode.result).toMatchObject({ mode: "ask", applied: true });

      const allowPrompt = await client.request("session/prompt", {
        sessionId: allowSessionId,
        prompt: [{ type: "text", text: "write hello" }],
      });
      expect(allowPrompt.result).toEqual({ stopReason: "end_turn" });
      const toolPerm = client.permissionRequests(allowSessionId)[0];
      expect(toolPerm).toBeDefined();
      const toolParams = toolPerm?.params as {
        toolCall: { toolCallId: string; title: string; kind: string; rawInput?: unknown };
        options: Array<{ optionId: string }>;
      };
      expect(toolParams.toolCall.kind).toBe("edit");
      expect(toolParams.toolCall.title).toContain("hello.txt");
      expect(toolParams.toolCall.rawInput).toMatchObject({ path: "hello.txt" });
      expect(toolParams.options.map((o) => o.optionId)).toContain("allow_once");
      expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("ask-mode\n");
      const completedUpdates = client
        .updates(allowSessionId)
        .filter(
          (u) =>
            u.sessionUpdate === "tool_call_update" &&
            u.toolCallId === toolParams.toolCall.toolCallId,
        );
      expect(completedUpdates.some((u) => u.status === "completed")).toBe(true);
      expect(
        completedUpdates.some(
          (u) =>
            Array.isArray(u.content) &&
            (u.content as Array<Record<string, unknown>>).some((c) => c.type === "diff"),
        ),
      ).toBe(true);

      // Deny once: the write is rejected, reported as failed with the same toolCallId,
      // and the FakeModel loop continues to finish without creating the file.
      mode = "deny";
      fs.rmSync(path.join(targetDir, "hello.txt"), { force: true });
      const created2 = await client.request("session/new", { cwd: targetDir });
      const denySessionId = (created2.result as { sessionId: string }).sessionId;
      await client.request("session/set_mode", { sessionId: denySessionId, mode: "ask" });
      const denyPrompt = await client.request("session/prompt", {
        sessionId: denySessionId,
        prompt: [{ type: "text", text: "write hello" }],
      });
      expect(denyPrompt.error).toBeUndefined();
      expect(denyPrompt.result).toEqual({ stopReason: "end_turn" });
      expect(fs.existsSync(path.join(targetDir, "hello.txt"))).toBe(false);
      const denyPerm = client.permissionRequests(denySessionId)[0];
      expect(denyPerm).toBeDefined();
      const denyToolCallId =
        (denyPerm as { params?: { toolCall?: { toolCallId?: string } } }).params?.toolCall
          ?.toolCallId ?? "";
      expect(denyToolCallId).not.toBe("");
      const denyUpdates = client.updates(denySessionId);
      const failedUpdate = denyUpdates.find(
        (u) =>
          u.sessionUpdate === "tool_call_update" &&
          u.toolCallId === denyToolCallId &&
          u.status === "failed",
      );
      expect(failedUpdate).toBeDefined();
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 60000);

  it("session/cancel aborts a running prompt and returns cancelled without extra updates", async () => {
    seedSolution(targetDir, { "hello.txt": "cancelled\n" });
    const client = new OrcaMockClient(fakeEnv());
    try {
      const created = await client.request("session/new", { cwd: targetDir });
      const sessionId = (created.result as { sessionId: string }).sessionId;

      // Send prompt and cancel in the same stdin write so the cancel is observed
      // while the prompt is active (before the FakeModel microtask loop drains).
      const promptId = 4242;
      const promptLine = `${JSON.stringify({
        jsonrpc: "2.0",
        id: promptId,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "write hello" }] },
      })}\n`;
      const cancelLine = `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      })}\n`;
      client.sendRaw(promptLine + cancelLine);

      const response = await client.waitFor(
        (m) => m.id === promptId && m.method === undefined,
        20000,
      );
      expect(response.error).toBeUndefined();
      expect(response.result).toEqual({ stopReason: "cancelled" });

      const updates = client.updates(sessionId);
      expect(
        updates.some(
          (u) =>
            u.sessionUpdate === "agent_message_chunk" &&
            String((u.content as { text?: string }).text).includes("Done"),
        ),
      ).toBe(false);
      expect(fs.existsSync(path.join(targetDir, "hello.txt"))).toBe(false);

      // session/cancel as a request is also accepted and safe when idle.
      const cancelRequest = await client.request("session/cancel", { sessionId });
      expect(cancelRequest.error).toBeUndefined();
      expect(cancelRequest.result).toBeNull();
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 60000);

  it("session/load restores a resumable session in-place and continues prompting", async () => {
    seedSolution(targetDir, { "hello.txt": "resume\n" });
    const client = new OrcaMockClient(fakeEnv());
    try {
      // Create a resumable (aborted) session by cancelling the first prompt.
      const created = await client.request("session/new", { cwd: targetDir });
      const sessionId = (created.result as { sessionId: string }).sessionId;
      client.sendRaw(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: "write hello" }] },
        })}\n${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId },
        })}\n`,
      );
      const first = await client.waitFor((m) => m.id === 11 && m.method === undefined);
      expect(first.result).toEqual({ stopReason: "cancelled" });

      const sessionFile = path.join(lwHome, "sessions", sessionId, "session.json");
      expect(fs.existsSync(sessionFile)).toBe(true);
      const partial = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
      expect(partial.outcome).toBe("aborted");

      const loaded = await client.request("session/load", { sessionId, cwd: targetDir });
      expect(loaded.error).toBeUndefined();
      expect(loaded.result).toMatchObject({ sessionId, loadSession: true });
      // Existing conversation is replayed to rebuilding clients.
      const replay = client.updates(sessionId);
      expect(replay.some((u) => u.sessionUpdate === "user_message_chunk")).toBe(true);

      const resumed = await client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "continue" }],
      });
      expect(resumed.error).toBeUndefined();
      expect(resumed.result).toEqual({ stopReason: "end_turn" });
      const resumedUpdates = client.updates(sessionId);
      expect(resumedUpdates.some((u) => u.sessionUpdate === "agent_message_chunk")).toBe(true);

      // Session id, in-place workspace and persisted metadata are preserved.
      const finalSession = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
      expect(finalSession.workspaceDir).toBe(path.resolve(targetDir));
      expect(finalSession.outcome).toBe("success");
      const metadata = JSON.parse(
        fs.readFileSync(path.join(lwHome, "sessions", sessionId, "metadata.json"), "utf8"),
      );
      expect(metadata.cwd).toBe(path.resolve(targetDir));
      expect(metadata.workspaceDir).toBe(path.resolve(targetDir));
      expect(metadata.sessionId ?? metadata.id).toBe(sessionId);

      // Missing/incompatible session yields a clear JSON-RPC error.
      const missing = await client.request("session/load", { sessionId: "acp-does-not-exist" });
      expect(missing.error?.code).toBe(-32002);
      expect(missing.error?.message).toContain("Session not found");

      // session/resume is accepted as an alias.
      const resumedAlias = await client.request("session/resume", { sessionId });
      expect(resumedAlias.error).toBeUndefined();
      expect(resumedAlias.result).toMatchObject({ sessionId, loadSession: true });
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 60000);

  it("supports session/list/set_model/set_mode/set_config_option/title/close/delete and reports protocol errors", async () => {
    seedSolution(targetDir, { "hello.txt": "methods\n" });
    const client = new OrcaMockClient(fakeEnv());
    try {
      const created = await client.request("session/new", { cwd: targetDir });
      const sessionId = (created.result as { sessionId: string }).sessionId;

      const title = await client.request("session/title", { sessionId, title: "Orca Task" });
      expect(title.error).toBeUndefined();
      expect(title.result).toMatchObject({ sessionId, title: "Orca Task", persisted: true });

      const listed = await client.request("session/list", { cwd: targetDir });
      expect(listed.error).toBeUndefined();
      const sessions = (listed.result as { sessions: Array<Record<string, unknown>> }).sessions;
      const entry = sessions.find((s) => s.sessionId === sessionId);
      expect(entry).toMatchObject({
        sessionId,
        cwd: path.resolve(targetDir),
        title: "Orca Task",
      });

      const setModel = await client.request("session/set_model", {
        sessionId,
        modelId: "strong-a",
      });
      expect(setModel.error).toBeUndefined();
      expect(setModel.result).toMatchObject({ modelId: "strong-a", applied: true });
      const badModel = await client.request("session/set_model", {
        sessionId,
        modelId: "no-such-model",
      });
      expect(badModel.error?.code).toBe(-32602);
      expect(badModel.error?.message).toContain("Unknown modelId");

      const setMode = await client.request("session/set_mode", { sessionId, mode: "auto" });
      expect(setMode.result).toMatchObject({ mode: "auto", applied: true });
      const badMode = await client.request("session/set_mode", { sessionId, mode: "warp-speed" });
      expect(badMode.error?.code).toBe(-32602);

      const setConfig = await client.request("session/set_config_option", {
        sessionId,
        key: "mode",
        value: "ask",
      });
      expect(setConfig.error).toBeUndefined();
      const setConfigResult = setConfig.result as {
        key: string;
        value: string;
        applied: boolean;
        configOptions: Array<{ id: string; currentValue: string }>;
      };
      expect(setConfigResult).toMatchObject({ key: "mode", value: "ask", applied: true });
      expect(Array.isArray(setConfigResult.configOptions)).toBe(true);
      expect(
        setConfigResult.configOptions.find((option) => option.id === "mode")?.currentValue,
      ).toBe("ask");

      // Model override selected via set_model is used by the next prompt.
      await client.request("session/set_mode", { sessionId, mode: "auto" });
      const prompt = await client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "write hello" }],
      });
      expect(prompt.result).toEqual({ stopReason: "end_turn" });
      const metadata = JSON.parse(
        fs.readFileSync(path.join(lwHome, "sessions", sessionId, "metadata.json"), "utf8"),
      );
      expect(metadata.modelId).toBe("strong-a");
      expect(metadata.title).toBe("Orca Task");

      // close clears in-memory state; later prompt gets session not found.
      const closed = await client.request("session/close", { sessionId });
      expect(closed.error).toBeUndefined();
      expect(closed.result).toMatchObject({ closed: true, sessionId });
      const afterClose = await client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "again" }],
      });
      expect(afterClose.error?.code).toBe(-32002);

      // delete removes persisted session directory.
      const created2 = await client.request("session/new", { cwd: targetDir });
      const deleteId = (created2.result as { sessionId: string }).sessionId;
      const deleted = await client.request("session/delete", { sessionId: deleteId });
      expect(deleted.error).toBeUndefined();
      expect(deleted.result).toMatchObject({ deleted: true, sessionId: deleteId });
      expect(fs.existsSync(path.join(lwHome, "sessions", deleteId))).toBe(false);
      const deleteMissing = await client.request("session/delete", { sessionId: deleteId });
      expect(deleteMissing.error?.code).toBe(-32002);
      const deleteTraversal = await client.request("session/delete", { sessionId: "../escape" });
      expect(deleteTraversal.error?.code).toBe(-32602);

      // session/fork is explicitly unsupported with a clear error.
      const fork = await client.request("session/fork", { sessionId, cwd: targetDir });
      expect(fork.error?.code).toBe(-32601);
      expect(fork.error?.message).toContain("session/fork");

      // Unknown method -> -32601; malformed JSON -> -32700; process stays alive.
      const unknown = await client.request("session/does_not_exist", {});
      expect(unknown.error?.code).toBe(-32601);
      client.sendRaw("{broken json\n");
      const parseError = await client.waitFor(
        (m) => m.error !== undefined && m.error.code === -32700,
      );
      expect(parseError.error?.code).toBe(-32700);
      const init = await client.request("initialize", { protocolVersion: 1 });
      expect(init.error).toBeUndefined();
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 60000);

  it("merges workspace AGENTS.md and uses config-root credentials (target repo needs no .env)", async () => {
    seedSolution(targetDir, { "hello.txt": "agents\n" });
    const marker = "AGENTS_MARKER_7f3a: always reply in one short paragraph";
    fs.writeFileSync(path.join(targetDir, "AGENTS.md"), `# Rules\n\n${marker}\n`, "utf8");
    // Target repo .env must never be consulted; config root .env supplies fake mode.
    fs.writeFileSync(
      path.join(targetDir, ".env"),
      "LW_FAKE_MODEL=0\nALIYUN_TP_API_KEY=must-not-be-used-from-target\n",
      "utf8",
    );
    fs.writeFileSync(path.join(root, ".env"), "LW_FAKE_MODEL=1\n", "utf8");

    // No LW_FAKE_MODEL in the process env: it comes from the config root .env.
    const client = new OrcaMockClient(baseEnv());
    try {
      const created = await client.request("session/new", {
        cwd: targetDir,
        instructions: "CLIENT_INSTRUCTION_MARKER",
      });
      expect(created.error).toBeUndefined();
      const sessionId = (created.result as { sessionId: string }).sessionId;

      const prompt = await client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Write hello.txt" }],
      });
      expect(prompt.error).toBeUndefined();
      expect(prompt.result).toEqual({ stopReason: "end_turn" });
      expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("agents\n");

      const session = JSON.parse(
        fs.readFileSync(path.join(lwHome, "sessions", sessionId, "session.json"), "utf8"),
      );
      const firstUser = session.messages.find((m: { role: string }) => m.role === "user") as {
        content: string;
      };
      expect(firstUser.content).toContain(marker);
      expect(firstUser.content).toContain("CLIENT_INSTRUCTION_MARKER");
      expect(firstUser.content).toContain("Write hello.txt");
      // Target repo artifacts never appear; workspace stays in-place.
      expect(fs.existsSync(path.join(targetDir, "runs"))).toBe(false);
      expect(session.workspaceDir).toBe(path.resolve(targetDir));
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 60000);

  it("session/new returns strict configOptions (mode + model) and session/load/resume keep them in sync", async () => {
    const client = new OrcaMockClient(fakeEnv());
    try {
      const created = await client.request("session/new", { cwd: targetDir });
      expect(created.error).toBeUndefined();
      const createdResult = created.result as {
        sessionId: string;
        configOptions: unknown;
      };
      const sessionId = createdResult.sessionId;
      const options = expectStrictConfigOptions(createdResult.configOptions);

      const modeOption = optionById(options, "mode");
      expect(modeOption).toBeDefined();
      expect(modeOption?.category).toBe("mode");
      expect(modeOption?.type).toBe("select");
      expect(modeOption?.currentValue).toBe("default");
      const modeValues = (modeOption?.options ?? []).map((choice) => choice.value);
      // Values Orca's Kimi slot sends: default (ask) / yolo (auto) / auto (full-access) + plan.
      expect(modeValues).toEqual(expect.arrayContaining(["default", "yolo", "auto", "plan"]));

      const modelOption = optionById(options, "model");
      expect(modelOption).toBeDefined();
      expect(modelOption?.category).toBe("model");
      expect(modelOption?.type).toBe("select");
      expect(modelOption?.currentValue).toBe("strong-a");
      expect((modelOption?.options ?? []).map((choice) => choice.value)).toEqual(
        expect.arrayContaining(["strong-a", "cheap-b"]),
      );

      // session/load returns the same canonical array.
      const loaded = await client.request("session/load", { sessionId, cwd: targetDir });
      expect(loaded.error).toBeUndefined();
      const loadedOptions = expectStrictConfigOptions(
        (loaded.result as { configOptions?: unknown }).configOptions,
      );
      expect(optionById(loadedOptions, "mode")?.currentValue).toBe("default");
      expect(optionById(loadedOptions, "model")?.currentValue).toBe("strong-a");

      // Orca 1.4.308 real shape: { sessionId, configId, value, type? }.
      const setModelConfig = await client.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "cheap-b",
        type: "select",
      });
      expect(setModelConfig.error).toBeUndefined();
      const setModelResult = setModelConfig.result as { configOptions: unknown };
      const afterModel = expectStrictConfigOptions(setModelResult.configOptions);
      expect(optionById(afterModel, "model")?.currentValue).toBe("cheap-b");

      const setModeConfig = await client.request("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: "yolo",
        type: "select",
      });
      expect(setModeConfig.error).toBeUndefined();
      const afterMode = expectStrictConfigOptions(
        (setModeConfig.result as { configOptions: unknown }).configOptions,
      );
      expect(optionById(afterMode, "mode")?.currentValue).toBe("yolo");
      // Model selection survives a mode change (full array returned).
      expect(optionById(afterMode, "model")?.currentValue).toBe("cheap-b");

      // config_option_update notifications use the canonical array too.
      const configUpdates = client
        .updates(sessionId)
        .filter((u) => u.sessionUpdate === "config_option_update");
      expect(configUpdates.length).toBeGreaterThan(0);
      for (const update of configUpdates) {
        expectStrictConfigOptions(update.configOptions);
      }

      // set_mode / set_model stay compatible and sync configOptions currentValue.
      const setMode = await client.request("session/set_mode", { sessionId, mode: "auto" });
      expect(setMode.error).toBeUndefined();
      expect(setMode.result).toMatchObject({
        mode: "auto",
        modeOptionValue: "auto",
        applied: true,
      });
      expect(
        optionById(
          expectStrictConfigOptions((setMode.result as { configOptions: unknown }).configOptions),
          "mode",
        )?.currentValue,
      ).toBe("auto");

      const setModel = await client.request("session/set_model", {
        sessionId,
        modelId: "strong-a",
      });
      expect(setModel.error).toBeUndefined();
      const setModelViaMethod = setModel.result as {
        modelId: string;
        applied: boolean;
        availableModels?: string[];
        configOptions: unknown;
      };
      expect(setModelViaMethod).toMatchObject({ modelId: "strong-a", applied: true });
      expect(setModelViaMethod.availableModels).toEqual(
        expect.arrayContaining(["strong-a", "cheap-b"]),
      );
      expect(
        optionById(expectStrictConfigOptions(setModelViaMethod.configOptions), "model")
          ?.currentValue,
      ).toBe("strong-a");

      // Unknown configId yields a clear JSON-RPC error (no crash, connection works).
      const unknownConfig = await client.request("session/set_config_option", {
        sessionId,
        configId: "does_not_exist",
        value: "x",
      });
      expect(unknownConfig.error?.code).toBe(-32602);
      expect(unknownConfig.error?.message).toContain("does_not_exist");
      const badModeValue = await client.request("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: "warp-speed",
      });
      expect(badModeValue.error?.code).toBe(-32602);
      const badModelValue = await client.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "no-such-model",
      });
      expect(badModelValue.error?.code).toBe(-32602);
      const missingConfigId = await client.request("session/set_config_option", {
        sessionId,
        value: "x",
      });
      expect(missingConfigId.error?.code).toBe(-32602);

      const init = await client.request("initialize", { protocolVersion: 1 });
      expect(init.error).toBeUndefined();
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 60000);

  it("maps Orca mode values (default/yolo/auto/plan/ask) to permission behavior", async () => {
    seedSolution(targetDir, { "hello.txt": "mode-map\n" });
    let permissionResponses = 0;
    const client = new OrcaMockClient(fakeEnv(), {
      onServerRequest: (message, self) => {
        if (message.method !== "session/request_permission") return;
        permissionResponses += 1;
        self.respond(message.id, {
          outcome: { outcome: "selected", optionId: "allow_once" },
        });
      },
    });
    const newSession = async (): Promise<string> => {
      const created = await client.request("session/new", { cwd: targetDir });
      expect(created.error).toBeUndefined();
      return (created.result as { sessionId: string }).sessionId;
    };
    try {
      // yolo = auto: irreversible task auto-approved without a permission request.
      const yoloSession = await newSession();
      const yoloSet = await client.request("session/set_config_option", {
        sessionId: yoloSession,
        configId: "mode",
        value: "yolo",
      });
      expect(yoloSet.error).toBeUndefined();
      fs.rmSync(path.join(targetDir, "hello.txt"), { force: true });
      const yoloPrompt = await client.request("session/prompt", {
        sessionId: yoloSession,
        prompt: [{ type: "text", text: "write hello" }],
        _meta: { sideEffect: "irreversible" },
      });
      expect(yoloPrompt.result).toEqual({ stopReason: "end_turn" });
      expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("mode-map\n");
      expect(client.permissionRequests(yoloSession)).toHaveLength(0);

      // auto = full access: same auto-approval, no permission request.
      const autoSession = await newSession();
      const autoSet = await client.request("session/set_config_option", {
        sessionId: autoSession,
        configId: "mode",
        value: "auto",
      });
      expect(autoSet.error).toBeUndefined();
      fs.rmSync(path.join(targetDir, "hello.txt"), { force: true });
      const autoPrompt = await client.request("session/prompt", {
        sessionId: autoSession,
        prompt: [{ type: "text", text: "write hello" }],
        _meta: { sideEffect: "irreversible" },
      });
      expect(autoPrompt.result).toEqual({ stopReason: "end_turn" });
      expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("mode-map\n");
      expect(client.permissionRequests(autoSession)).toHaveLength(0);

      // plan = read-only: mutating task refused, file never written.
      const planSession = await newSession();
      const planSet = await client.request("session/set_config_option", {
        sessionId: planSession,
        configId: "mode",
        value: "plan",
      });
      expect(planSet.error).toBeUndefined();
      fs.rmSync(path.join(targetDir, "hello.txt"), { force: true });
      const planPrompt = await client.request("session/prompt", {
        sessionId: planSession,
        prompt: [{ type: "text", text: "write hello" }],
      });
      expect(planPrompt.result).toEqual({ stopReason: "refusal" });
      expect(fs.existsSync(path.join(targetDir, "hello.txt"))).toBe(false);
      expect(client.permissionRequests(planSession)).toHaveLength(0);

      // default = normal permissions: irreversible task asks first.
      const defaultSession = await newSession();
      const beforeDefault = permissionResponses;
      fs.rmSync(path.join(targetDir, "hello.txt"), { force: true });
      const defaultPrompt = await client.request("session/prompt", {
        sessionId: defaultSession,
        prompt: [{ type: "text", text: "write hello" }],
        _meta: { sideEffect: "irreversible" },
      });
      expect(defaultPrompt.result).toEqual({ stopReason: "end_turn" });
      expect(permissionResponses).toBe(beforeDefault + 1);
      expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("mode-map\n");

      // ask = per-tool permission before mutating tool calls.
      const askSession = await newSession();
      const askSet = await client.request("session/set_config_option", {
        sessionId: askSession,
        configId: "mode",
        value: "ask",
      });
      expect(askSet.error).toBeUndefined();
      fs.rmSync(path.join(targetDir, "hello.txt"), { force: true });
      const beforeAsk = permissionResponses;
      const askPrompt = await client.request("session/prompt", {
        sessionId: askSession,
        prompt: [{ type: "text", text: "write hello" }],
      });
      expect(askPrompt.result).toEqual({ stopReason: "end_turn" });
      expect(permissionResponses).toBeGreaterThan(beforeAsk);
      expect(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8")).toBe("mode-map\n");

      // Legacy explicit key/value phrasing still maps to the same behavior.
      const legacySession = await newSession();
      const legacySet = await client.request("session/set_config_option", {
        sessionId: legacySession,
        key: "mode",
        value: "auto",
      });
      expect(legacySet.error).toBeUndefined();
      expect(
        optionById(
          expectStrictConfigOptions((legacySet.result as { configOptions: unknown }).configOptions),
          "mode",
        )?.currentValue,
      ).toBe("auto");
      expectPureJsonRpc(client);
    } finally {
      await client.close();
    }
  }, 90000);

  it("times out an unanswered permission request as denied (in-process server)", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = new AcpServer({
      env: baseEnv({ LW_FAKE_MODEL: "1" }),
      cwd: targetDir,
      rootDir: root,
      version: "test",
      permissionTimeoutMs: 25,
      send: (m) => sent.push(m),
      log: () => {},
    });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: targetDir },
    });
    const sessionId = (sent.find((m) => m.id === 1) as { result: { sessionId: string } }).result
      .sessionId;
    sent.length = 0;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: {
        sessionId,
        prompt: [{ type: "text", text: "dangerous" }],
        _meta: { sideEffect: "irreversible" },
      },
    });
    const response = sent.find((m) => m.id === 2) as { result: { stopReason: string } };
    expect(response.result.stopReason).toBe("refusal");
    expect(
      sent.some((m) => m.method === "session/update" && JSON.stringify(m).includes("failed")),
    ).toBe(true);
    await server.shutdown();
  });
});
