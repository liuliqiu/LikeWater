// Local mock A2A v1.0 server for issue #37 tests. Node http only, 127.0.0.1.
// NOT a production A2A server: implements just enough JSON-RPC binding + Agent
// Card to test the LikeWater A2A client target. No external network calls.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MockA2AArtifactPart {
  text?: string;
  data?: unknown;
  url?: string;
  filename?: string;
  mediaType?: string;
}

export interface MockA2AArtifact {
  artifactId?: string;
  name?: string;
  description?: string;
  parts: MockA2AArtifactPart[];
}

export interface MockA2ACard {
  name: string;
  description?: string;
  version?: string;
  supportedInterfaces: Array<{
    url: string;
    protocolBinding: string;
    protocolVersion: string;
    tenant?: string;
  }>;
  capabilities: {
    streaming: boolean;
    pushNotifications?: boolean;
    extendedAgentCard?: boolean;
    extensions?: Array<{ uri: string; description?: string; required?: boolean }>;
  };
  skills?: Array<{ id?: string; name?: string; description?: string; tags?: string[] }>;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  securitySchemes?: Record<string, unknown>;
  security?: unknown[];
}

export type MockA2ASendMode =
  | "sync-completed"
  | "sync-failed"
  | "sync-rejected"
  | "sync-canceled"
  | "sync-input-required"
  | "sync-auth-required"
  | "sync-message"
  | "sync-working"
  | "stream-completed"
  | "stream-artifacts"
  | "stream-working-only"
  | "stream-never-terminal"
  | "stream-input-required"
  | "stream-auth-required";

export interface MockA2AScenario {
  sendMode: MockA2ASendMode;
  /** States returned by successive GetTask calls before settling on COMPLETED. */
  pollStates?: string[];
  artifacts?: MockA2AArtifact[];
  /** Echo the handoff extension data part back in final status message. */
  echoExtension: boolean;
  /** Optional remote receipt embedded in the echoed extension payload. */
  remoteReceipt?: Record<string, unknown>;
  finalMessageText?: string;
  /** Optional JSON-RPC error returned for matching method(s). */
  rpcErrors?: Record<string, { code: number; message: string; data?: unknown }>;
  /** If set, every RPC fails with this HTTP status. */
  rpcHttpStatus?: number;
  /** Server requires this header/value on RPC calls; mismatch => 401. */
  requireHeader?: { name: string; value: string };
  /** Server requires this header/value on Agent Card requests. */
  cardRequireHeader?: { name: string; value: string };
  /** Status for Agent Card endpoint (e.g. 401). */
  cardStatus?: number;
  /** Agent Card body override (for unsupported interface/extension tests). */
  cardOverride?: (defaults: MockA2ACard, baseUrl: string) => MockA2ACard;
  /** Respond to SubscribeToTask with JSON-RPC UNSUPPORTED_OPERATION. */
  subscribeUnsupported?: boolean;
  /** When true, CancelTask is rejected as TASK_NOT_CANCELABLE. */
  cancelRejected?: boolean;
  /** Delay GetTask response by this many ms (tests timeouts). */
  getTaskDelayMs?: number;
}

export interface MockA2ARequestRecord {
  method: string;
  params: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}

export interface MockA2AServer {
  baseUrl: string;
  cardUrl: string;
  rpcUrl: string;
  scenario: MockA2AScenario;
  requests: MockA2ARequestRecord[];
  cardFetchCount: () => number;
  close: () => Promise<void>;
}

function defaultCard(baseUrl: string): MockA2ACard {
  return {
    name: "mock-remote-agent",
    description: "Mock A2A v1.0 remote agent (tests only)",
    version: "1.0.0",
    supportedInterfaces: [
      { url: `${baseUrl}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
    ],
    capabilities: { streaming: true, pushNotifications: false },
    skills: [{ id: "fix", name: "Fix code", tags: ["code-fix"] }],
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lastUserMessage(params: Record<string, unknown>): Record<string, unknown> | undefined {
  const message = params.message;
  if (message && typeof message === "object" && !Array.isArray(message)) {
    return message as Record<string, unknown>;
  }
  return undefined;
}

function extractHandoffData(message: Record<string, unknown> | undefined): unknown {
  if (!message) return undefined;
  const parts = Array.isArray(message.parts) ? message.parts : [];
  for (const part of parts) {
    if (part && typeof part === "object" && "data" in (part as Record<string, unknown>)) {
      return (part as Record<string, unknown>).data;
    }
  }
  return undefined;
}

function makeTask(input: {
  id: string;
  contextId: string;
  state: string;
  messageText?: string;
  extensionEcho?: unknown;
  artifacts?: MockA2AArtifact[];
}): Record<string, unknown> {
  const parts: unknown[] = [];
  if (input.messageText) parts.push({ text: input.messageText, mediaType: "text/plain" });
  if (input.extensionEcho !== undefined) parts.push({ data: input.extensionEcho });
  const status: Record<string, unknown> = {
    state: input.state,
    timestamp: new Date().toISOString(),
  };
  if (parts.length > 0) {
    status.message = { messageId: `${input.id}-status-msg`, role: "ROLE_AGENT", parts };
  }
  return {
    id: input.id,
    contextId: input.contextId,
    status,
    ...(input.artifacts && input.artifacts.length > 0 ? { artifacts: input.artifacts } : {}),
  };
}

export async function startMockA2AServer(
  overrides: Partial<MockA2AScenario> = {},
): Promise<MockA2AServer> {
  const scenario: MockA2AScenario = {
    sendMode: "sync-completed",
    echoExtension: true,
    ...overrides,
  };
  const requests: MockA2ARequestRecord[] = [];
  let cardFetchCount = 0;
  let taskSeq = 0;
  let activeTaskId = "";
  let activeContextId = "";
  let activeState = "TASK_STATE_SUBMITTED";
  let pollIndex = 0;
  let lastMessage: Record<string, unknown> | undefined;
  let lastHandoffData: unknown;

  let baseUrl = "";
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
    const headers = req.headers as Record<string, string | string[] | undefined>;

    if (
      req.method === "GET" &&
      (url.pathname === "/.well-known/agent-card.json" || url.pathname === "/card.json")
    ) {
      cardFetchCount += 1;
      if (scenario.cardStatus && scenario.cardStatus !== 200) {
        res.writeHead(scenario.cardStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "card unavailable" }));
        return;
      }
      if (scenario.cardRequireHeader) {
        if (
          headers[scenario.cardRequireHeader.name.toLowerCase()] !==
          scenario.cardRequireHeader.value
        ) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
      }
      const base = defaultCard(baseUrl);
      const card = scenario.cardOverride ? scenario.cardOverride(base, baseUrl) : base;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(card));
      return;
    }

    if (req.method === "POST" && url.pathname === "/rpc") {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        void handleRpc(body, headers, res);
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  async function handleRpc(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
    res: http.ServerResponse,
  ): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "parse error" },
        }),
      );
      return;
    }
    const id = parsed.id ?? null;
    const method = String(parsed.method ?? "");
    const params = (parsed.params ?? {}) as Record<string, unknown>;
    requests.push({ method, params, headers });

    if (scenario.rpcHttpStatus && scenario.rpcHttpStatus !== 200) {
      res.writeHead(scenario.rpcHttpStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "rpc http failure" }));
      return;
    }
    if (scenario.requireHeader) {
      if (headers[scenario.requireHeader.name.toLowerCase()] !== scenario.requireHeader.value) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }
    const injectedError = scenario.rpcErrors?.[method];
    if (injectedError) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: injectedError }));
      return;
    }

    if (method === "SendMessage") {
      lastMessage = lastUserMessage(params);
      lastHandoffData = extractHandoffData(lastMessage);
      taskSeq += 1;
      activeTaskId = `task-${taskSeq}`;
      activeContextId =
        (typeof lastMessage?.contextId === "string" && lastMessage.contextId) || `ctx-${taskSeq}`;
      pollIndex = 0;
      switch (scenario.sendMode) {
        case "sync-message": {
          const parts: unknown[] = [{ text: scenario.finalMessageText ?? "done" }];
          if (scenario.echoExtension && lastHandoffData !== undefined) {
            parts.push({ data: echoPayload(lastHandoffData) });
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                message: {
                  messageId: `${activeTaskId}-msg`,
                  role: "ROLE_AGENT",
                  contextId: activeContextId,
                  parts,
                },
              },
            }),
          );
          return;
        }
        case "sync-failed":
        case "sync-rejected":
        case "sync-canceled":
        case "sync-input-required":
        case "sync-auth-required":
        case "sync-working":
        case "sync-completed": {
          const stateMap: Record<string, string> = {
            "sync-completed": "TASK_STATE_COMPLETED",
            "sync-failed": "TASK_STATE_FAILED",
            "sync-rejected": "TASK_STATE_REJECTED",
            "sync-canceled": "TASK_STATE_CANCELED",
            "sync-input-required": "TASK_STATE_INPUT_REQUIRED",
            "sync-auth-required": "TASK_STATE_AUTH_REQUIRED",
            "sync-working": "TASK_STATE_WORKING",
          };
          const state = stateMap[scenario.sendMode] ?? "TASK_STATE_COMPLETED";
          activeState = state;
          const completed = state === "TASK_STATE_COMPLETED";
          const task = makeTask({
            id: activeTaskId,
            contextId: activeContextId,
            state,
            messageText: scenario.finalMessageText ?? defaultMessage(state),
            extensionEcho:
              scenario.echoExtension && lastHandoffData !== undefined
                ? echoPayload(lastHandoffData)
                : undefined,
            artifacts: completed ? scenario.artifacts : undefined,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { task } }));
          return;
        }
        case "stream-completed":
        case "stream-artifacts":
        case "stream-working-only":
        case "stream-never-terminal":
        case "stream-input-required":
        case "stream-auth-required":
          // Streaming modes are handled in SendStreamingMessage; sync SendMessage
          // falls back to returning WORKING so the client polls/subscribes.
          activeState = "TASK_STATE_WORKING";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                task: makeTask({
                  id: activeTaskId,
                  contextId: activeContextId,
                  state: "TASK_STATE_WORKING",
                }),
              },
            }),
          );
          return;
        default:
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown" } }),
          );
          return;
      }
    }

    if (method === "SendStreamingMessage") {
      lastMessage = lastUserMessage(params);
      lastHandoffData = extractHandoffData(lastMessage);
      taskSeq += 1;
      activeTaskId = `task-${taskSeq}`;
      activeContextId =
        (typeof lastMessage?.contextId === "string" && lastMessage.contextId) || `ctx-${taskSeq}`;
      pollIndex = 0;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const writeEvent = (payload: unknown) => {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      const finishWith = (state: string, messageText: string, withArtifacts: boolean) => {
        activeState = state;
        writeEvent({
          statusUpdate: {
            taskId: activeTaskId,
            contextId: activeContextId,
            status: { state: "TASK_STATE_WORKING", timestamp: new Date().toISOString() },
          },
        });
        writeEvent({
          statusUpdate: {
            taskId: activeTaskId,
            contextId: activeContextId,
            status: { state, timestamp: new Date().toISOString() },
          },
        });
        if (withArtifacts && scenario.artifacts && scenario.artifacts.length > 0) {
          for (const artifact of scenario.artifacts) {
            writeEvent({
              artifactUpdate: {
                taskId: activeTaskId,
                contextId: activeContextId,
                artifact,
              },
            });
          }
        }
        const task = makeTask({
          id: activeTaskId,
          contextId: activeContextId,
          state,
          messageText,
          extensionEcho:
            scenario.echoExtension && lastHandoffData !== undefined
              ? echoPayload(lastHandoffData)
              : undefined,
          artifacts: state === "TASK_STATE_COMPLETED" ? scenario.artifacts : undefined,
        });
        writeEvent({ jsonrpc: "2.0", id, result: { task } });
        res.end();
      };
      switch (scenario.sendMode) {
        case "stream-artifacts":
          finishWith("TASK_STATE_COMPLETED", scenario.finalMessageText ?? "artifacts ready", true);
          return;
        case "stream-input-required":
          finishWith(
            "TASK_STATE_INPUT_REQUIRED",
            scenario.finalMessageText ?? "Need more info",
            false,
          );
          return;
        case "stream-auth-required":
          finishWith(
            "TASK_STATE_AUTH_REQUIRED",
            scenario.finalMessageText ?? "Auth required",
            false,
          );
          return;
        case "stream-working-only":
          activeState = "TASK_STATE_WORKING";
          writeEvent({
            statusUpdate: {
              taskId: activeTaskId,
              contextId: activeContextId,
              status: { state: "TASK_STATE_WORKING", timestamp: new Date().toISOString() },
            },
          });
          res.end();
          return;
        case "stream-never-terminal":
          activeState = "TASK_STATE_WORKING";
          writeEvent({
            statusUpdate: {
              taskId: activeTaskId,
              contextId: activeContextId,
              status: { state: "TASK_STATE_WORKING", timestamp: new Date().toISOString() },
            },
          });
          // Keep the stream open; tests will abort/timeout.
          return;
        default:
          finishWith("TASK_STATE_COMPLETED", scenario.finalMessageText ?? "done", true);
          return;
      }
    }

    if (method === "GetTask") {
      if (scenario.getTaskDelayMs) await sleep(scenario.getTaskDelayMs);
      const taskId = String(params.id ?? params.taskId ?? activeTaskId);
      if (!taskId || (activeTaskId && taskId !== activeTaskId)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: 404,
              message: "task not found",
              data: { reason: "TASK_NOT_FOUND" },
            },
          }),
        );
        return;
      }
      const pollStates = scenario.pollStates ?? [];
      let state = activeState;
      if (pollIndex < pollStates.length) {
        state = pollStates[pollIndex]!;
        pollIndex += 1;
        activeState = state;
      } else if (pollStates.length > 0) {
        // Sticky last poll state: never auto-complete once the scripted states are exhausted.
        state = pollStates[pollStates.length - 1]!;
      } else if (activeState === "TASK_STATE_WORKING" || activeState === "TASK_STATE_SUBMITTED") {
        state = "TASK_STATE_COMPLETED";
        activeState = state;
      }
      const task = makeTask({
        id: activeTaskId,
        contextId: activeContextId,
        state,
        messageText:
          state === "TASK_STATE_COMPLETED" ? (scenario.finalMessageText ?? "done") : undefined,
        extensionEcho:
          state === "TASK_STATE_COMPLETED" &&
          scenario.echoExtension &&
          lastHandoffData !== undefined
            ? echoPayload(lastHandoffData)
            : undefined,
        artifacts: state === "TASK_STATE_COMPLETED" ? scenario.artifacts : undefined,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { task } }));
      return;
    }

    if (method === "CancelTask") {
      if (scenario.cancelRejected) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: 409,
              message: "task cannot be cancelled",
              data: { reason: "TASK_NOT_CANCELABLE" },
            },
          }),
        );
        return;
      }
      activeState = "TASK_STATE_CANCELED";
      const task = makeTask({
        id: activeTaskId,
        contextId: activeContextId,
        state: "TASK_STATE_CANCELED",
        messageText: "cancelled by request",
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { task } }));
      return;
    }

    if (method === "SubscribeToTask") {
      if (scenario.subscribeUnsupported) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: "method not found",
              data: { reason: "UNSUPPORTED_OPERATION" },
            },
          }),
        );
        return;
      }
      activeState = "TASK_STATE_COMPLETED";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const task = makeTask({
        id: activeTaskId,
        contextId: activeContextId,
        state: "TASK_STATE_COMPLETED",
        messageText: scenario.finalMessageText ?? "done",
        extensionEcho:
          scenario.echoExtension && lastHandoffData !== undefined
            ? echoPayload(lastHandoffData)
            : undefined,
        artifacts: scenario.artifacts,
      });
      res.write(
        `data: ${JSON.stringify({
          statusUpdate: {
            taskId: activeTaskId,
            contextId: activeContextId,
            status: { state: "TASK_STATE_COMPLETED", timestamp: new Date().toISOString() },
          },
        })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { task } })}\n\n`);
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "method not found" },
      }),
    );
  }

  function echoPayload(handoffData: unknown): unknown {
    const base: Record<string, unknown> = {
      uri: "urn:likewater:handoff:v1",
      echoed: true,
      ...(typeof handoffData === "object" && handoffData
        ? { handoffId: (handoffData as Record<string, unknown>).handoffId }
        : {}),
    };
    if (scenario.remoteReceipt) base.receipt = scenario.remoteReceipt;
    return base;
  }

  function defaultMessage(state: string): string {
    switch (state) {
      case "TASK_STATE_COMPLETED":
        return "completed";
      case "TASK_STATE_INPUT_REQUIRED":
        return "Please clarify the target format";
      case "TASK_STATE_AUTH_REQUIRED":
        return "Authentication required";
      case "TASK_STATE_FAILED":
        return "remote task failed";
      case "TASK_STATE_REJECTED":
        return "task rejected";
      case "TASK_STATE_CANCELED":
        return "cancelled";
      default:
        return state;
    }
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    cardUrl: `${baseUrl}/.well-known/agent-card.json`,
    rpcUrl: `${baseUrl}/rpc`,
    scenario,
    requests,
    cardFetchCount: () => cardFetchCount,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
