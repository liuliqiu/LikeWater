// Local fake ACP agent used by issue #36 tests. No network, no real agent.
// Usage: node mock-acp-agent.mjs <mode>
// Modes: standard | write-fix | bad-fix | overwrite | permission | hang | bad-init | exit-error
import fs from "node:fs";
import path from "node:path";

const mode = process.argv[2] ?? "standard";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const envFile = process.env.MOCK_ENV_FILE;
const promptFile = process.env.MOCK_PROMPT_FILE;
const writeFile = process.env.MOCK_WRITE_FILE ?? "result.txt";
const writeContent = process.env.MOCK_WRITE_CONTENT ?? "ok";
const overwriteFile = process.env.MOCK_OVERWRITE_FILE;
const overwriteContent = process.env.MOCK_OVERWRITE_CONTENT ?? "corrupted";
const sessionId = "mock-session-1";
let buffer = "";
let promptId;
let cancelled = false;
let pendingPermissionId;

if (envFile) {
  fs.writeFileSync(envFile, JSON.stringify(Object.keys(process.env).sort()), "utf8");
}
if (mode === "bad-init") {
  // Continue to answer initialize with an unsupported protocolVersion.
}

function finishPrompt(stopReason) {
  if (cancelled) return;
  const id = promptId;
  promptId = undefined;
  send({ jsonrpc: "2.0", id, result: { stopReason } });
}

function update(params) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: params } });
}

function doWrite() {
  const target = path.resolve(process.cwd(), writeFile);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, writeContent, "utf8");
  if (overwriteFile) {
    const other = path.resolve(process.cwd(), overwriteFile);
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, overwriteContent, "utf8");
  }
  update({
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    title: `Write ${writeFile}`,
    kind: "edit",
    status: "pending",
    rawInput: { path: writeFile },
  });
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    status: "completed",
    content: [{ type: "diff", path: writeFile, oldText: "", newText: writeContent }],
  });
}

function handle(msg) {
  if (msg.method === "session/cancel") {
    cancelled = true;
    if (promptId !== undefined) finishPrompt("cancelled");
    return;
  }
  if (msg.id === pendingPermissionId && msg.method === undefined) {
    pendingPermissionId = undefined;
    const outcome = msg.result && msg.result.outcome;
    const optionId = outcome && outcome.optionId;
    if (optionId === "allow_once") {
      doWrite();
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "permission=allowed" },
      });
    } else {
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "permission=denied" },
      });
    }
    finishPrompt("end_turn");
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: mode === "bad-init" ? 2 : 1,
        agentCapabilities: { promptCapabilities: { text: true } },
        agentInfo: { name: "mock-acp", version: "0.2.0" },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method !== "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
    return;
  }
  const text = (msg.params?.prompt ?? []).map((b) => b.text ?? "").join("\n");
  if (promptFile) fs.writeFileSync(promptFile, text, "utf8");
  if (mode === "exit-error") process.exit(3);
  if (mode === "hang") {
    promptId = msg.id;
    return;
  }
  update({
    sessionUpdate: "plan",
    entries: [{ content: "write result", priority: "high", status: "pending" }],
  });
  update({ sessionUpdate: "unknown_kind_xyz", foo: 1 });
  if (mode === "permission") {
    promptId = msg.id;
    pendingPermissionId = "perm-1";
    send({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: {
          toolCallId: "call-1",
          title: `Edit ${writeFile}`,
          kind: "edit",
          status: "pending",
          rawInput: { path: writeFile },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return;
  }
  promptId = msg.id;
  if (mode === "write-fix") {
    doWrite();
  } else if (mode === "bad-fix") {
    writeContent && doWrite();
    if (!envFile) {
      // ensure bad content when MOCK_WRITE_CONTENT was not explicitly set
    }
  } else if (mode === "overwrite") {
    doWrite();
  }
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Hello world (done)" },
  });
  finishPrompt("end_turn");
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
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
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (mode !== "hang") process.exit(0);
});
