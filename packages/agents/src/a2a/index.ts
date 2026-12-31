import fs from "node:fs";
import path from "node:path";
import {
  type AgentTargetDescriptor,
  createHandoffReceipt,
  type HandoffExecutionRequest,
  type HandoffReceipt,
  handoffDir,
  redactHandoffSecrets,
  redactSensitiveValue,
  round,
  type TaskSpec,
  truncate,
  writeJsonFileAtomic,
} from "@likewater/core";
import {
  type A2AArtifactLandingOptions,
  type LandedA2AArtifact,
  landA2AArtifacts,
  materializeArtifactsIntoWorkspace,
} from "./artifact.js";
import {
  type A2AAuthConfig,
  collectSecretValues,
  redactA2ASecrets,
  resolveA2AAuthHeaders,
} from "./auth.js";
import {
  type A2AAgentCard,
  A2ACardError,
  type A2ASupportedInterface,
  discoverAgentCard,
  validateCardSupport,
} from "./card.js";
import { A2AClient, A2AClientError, type A2AStreamEvent } from "./client.js";
import {
  type A2AMessage,
  type A2ATask,
  buildHandoffMessage,
  handoffMessageId,
  isInterruptedTaskState,
  isTerminalTaskState,
  type MappedA2AResult,
  mapA2AResult,
} from "./mapping.js";
import {
  A2A_METHODS,
  extractHandoffExtensionData,
  HANDOFF_EXTENSION_URI,
  TASK_STATES,
} from "./types.js";

type JsonObject = Record<string, unknown>;

const DEFAULT_A2A_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 10_000;
const MAX_ARTIFACT_BYTES_DEFAULT = 1_048_576;
const MAX_BRIEF_CHARS = 8_000;

export interface A2AAgentTargetOptions {
  descriptor: AgentTargetDescriptor;
  /** Base environment for credential lookup. Never logged/persisted. */
  env?: NodeJS.ProcessEnv;
  /** Optional diagnostics sink (redacted lines only). */
  log?: (line: string) => void;
  /** Optional status sink (task state progress). */
  onStatus?: (line: string) => void;
  /** Fetch override for tests (defaults to global fetch). */
  fetchImpl?: typeof fetch;
}

export interface A2ATargetResult {
  receipt: HandoffReceipt;
  artifactRefs: string[];
  evidenceRefs: string[];
  answer: string;
  stopReason: string;
  taskId?: string;
  contextId?: string;
  remoteAgent: {
    name: string;
    version?: string;
    agentCardUrl: string;
    endpoint?: string;
    protocolBinding?: string;
    protocolVersion?: string;
    interfaceUrl?: string;
    cardCached?: boolean;
    capabilities?: { streaming: boolean; extensions: string[] };
  };
  finalState?: string;
  contractEcho: boolean;
  events: Array<{ kind: string; state?: string; at: string }>;
  artifactsLanded: boolean;
}

export function checkA2ATargetCapabilities(
  capabilities: AgentTargetDescriptor["capabilities"],
  task: TaskSpec,
): string[] {
  const reasons: string[] = [];
  const neededTools = task.tools ?? [];
  if (neededTools.length > 0 && !capabilities.tools) {
    reasons.push("target does not support tools required by task");
  }
  if (task.tools?.includes("write_file") && !capabilities.workspaceWrite) {
    reasons.push("target cannot write to workspace");
  }
  if (
    capabilities.taskKinds &&
    capabilities.taskKinds.length > 0 &&
    !capabilities.taskKinds.includes(task.kind)
  ) {
    reasons.push(
      `target taskKinds [${capabilities.taskKinds.join(", ")}] does not include ${task.kind}`,
    );
  }
  return reasons;
}

/** Compute cost from the static cost model. Token-based cost is unknown (A2A has no usage report). */
export function computeA2ACost(
  costModel: AgentTargetDescriptor["costModel"],
  latencyMs: number,
): { costUsd?: number; costUnknown?: boolean } {
  switch (costModel.unit) {
    case "none":
      return { costUsd: 0 };
    case "call":
      return { costUsd: round(costModel.fixedUsd ?? 0, 6) };
    case "time":
      return { costUsd: round((costModel.perSecondUsd ?? 0) * (latencyMs / 1000), 6) };
    case "token":
      return { costUnknown: true };
    default:
      return { costUnknown: true };
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function authFromDescriptor(descriptor: AgentTargetDescriptor): A2AAuthConfig | undefined {
  return descriptor.auth as A2AAuthConfig | undefined;
}

export class A2AAgentTarget {
  readonly descriptor: AgentTargetDescriptor;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly log?: (line: string) => void;
  private readonly onStatus?: (line: string) => void;
  private readonly fetchImpl?: typeof fetch;
  private secrets: string[] = [];

  constructor(options: A2AAgentTargetOptions) {
    this.descriptor = options.descriptor;
    this.baseEnv = options.env ?? process.env;
    if (options.log) this.log = options.log;
    if (options.onStatus) this.onStatus = options.onStatus;
    if (options.fetchImpl) this.fetchImpl = options.fetchImpl;
    this.secrets = collectSecretValues(authFromDescriptor(this.descriptor), this.baseEnv);
  }

  private redact(text: string): string {
    return redactA2ASecrets(text, this.secrets);
  }

  private emitLog(line: string): void {
    this.log?.(this.redact(line));
  }

  private emitStatus(line: string): void {
    this.onStatus?.(this.redact(line));
  }

  preflight(task?: TaskSpec): { ok: boolean; reasons: string[] } {
    const reasons: string[] = [];
    const cardUrl = this.descriptor.agentCardUrl?.trim();
    if (!cardUrl) reasons.push("A2A target has no agentCardUrl configured");
    const auth = authFromDescriptor(this.descriptor);
    if (auth && auth.type === "bearer" && !this.baseEnv[auth.tokenEnv]?.trim()) {
      reasons.push(`auth: missing env ${auth.tokenEnv}`);
    }
    if (auth && auth.type === "api-key" && !this.baseEnv[auth.apiKeyEnv]?.trim()) {
      reasons.push(`auth: missing env ${auth.apiKeyEnv}`);
    }
    if (task) reasons.push(...checkA2ATargetCapabilities(this.descriptor.capabilities, task));
    return { ok: reasons.length === 0, reasons };
  }

  async discover(): Promise<{
    card: A2AAgentCard;
    iface: A2ASupportedInterface;
    rejectedInterfaces: Array<{
      url: string;
      protocolBinding: string;
      protocolVersion: string;
      reason?: string;
    }>;
    cached: boolean;
  }> {
    const cardUrl = this.descriptor.agentCardUrl?.trim();
    if (!cardUrl) throw new A2ACardError("config", "A2A target has no agentCardUrl configured");
    const auth = resolveA2AAuthHeaders(authFromDescriptor(this.descriptor), this.baseEnv);
    if (!auth.ok) throw new A2ACardError("config", auth.reason);
    const discovered = await discoverAgentCard({
      agentCardUrl: cardUrl,
      ...(this.descriptor.allowInsecureLocalhost !== undefined
        ? { allowInsecureLocalhost: this.descriptor.allowInsecureLocalhost }
        : {}),
      ...(this.descriptor.cardCacheTtlMs !== undefined
        ? { cacheTtlMs: this.descriptor.cardCacheTtlMs }
        : {}),
      headers: auth.headers,
      timeoutMs: this.descriptor.timeoutMs ?? DEFAULT_A2A_TIMEOUT_MS,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
    const support = validateCardSupport({
      card: discovered.card,
      supportedExtensions: [HANDOFF_EXTENSION_URI],
      ...(authFromDescriptor(this.descriptor)
        ? { configuredAuth: authFromDescriptor(this.descriptor) }
        : {}),
    });
    if (!support.ok) {
      throw new A2ACardError(
        "unsupported",
        `Agent Card not supported: ${support.reasons.join("; ")}`,
      );
    }
    return {
      card: discovered.card,
      iface: discovered.iface,
      rejectedInterfaces: discovered.rejectedInterfaces,
      cached: discovered.cached,
    };
  }

  async execute(request: HandoffExecutionRequest): Promise<A2ATargetResult> {
    const { contract } = request;
    const startedAt = Date.now();
    const handoffId = contract.handoffId;
    const workspaceDir = request.workspaceDir ? path.resolve(request.workspaceDir) : process.cwd();
    const runDir = request.runDir;
    const dir = runDir ? handoffDir({ runDir, handoffId }) : undefined;
    const artifactDir = dir ? path.join(dir, "artifacts") : undefined;
    const timeoutMs = request.timeoutMs ?? this.descriptor.timeoutMs ?? DEFAULT_A2A_TIMEOUT_MS;
    const pollIntervalMs = this.descriptor.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxArtifactBytes = this.descriptor.maxArtifactBytes ?? MAX_ARTIFACT_BYTES_DEFAULT;
    const streamEnabled = this.descriptor.stream !== false;
    const events: Array<{ kind: string; state?: string; at: string }> = [];
    const landedArtifacts: LandedA2AArtifact[] = [];
    const agent: A2ATargetResult["remoteAgent"] = {
      name: this.descriptor.label ?? this.descriptor.id,
      agentCardUrl: this.descriptor.agentCardUrl ?? "",
    };

    let taskId: string | undefined;
    let contextId: string | undefined;
    let finalTask: A2ATask | undefined;
    let finalMessage: A2AMessage | undefined;
    let stateOverride: string | undefined;
    let statusMessage: A2AMessage | undefined;
    let contractEcho: { found: boolean; payload?: Record<string, unknown> } | undefined;
    let cancelAttempted = false;
    let cancelResultState: string | undefined;
    let timedOut = false;
    let stopReason = "error";
    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort();
    if (request.signal) {
      if (request.signal.aborted) abortController.abort();
      else request.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const recordEvent = (kind: string, state?: string): void => {
      events.push({ kind, ...(state ? { state } : {}), at: new Date().toISOString() });
    };

    const persistExternalResult = (extra: JsonObject = {}): string | undefined => {
      if (!dir) return undefined;
      try {
        fs.mkdirSync(dir, { recursive: true });
        const resultPath = path.join(dir, "a2a-result.json");
        writeJsonFileAtomic(
          resultPath,
          redactSensitiveValue({
            handoffId,
            taskId,
            contextId,
            stopReason,
            events,
            finalState: stateOverride ?? finalTask?.status.state,
            contractEcho: contractEcho?.found === true,
            ...(contractEcho?.payload ? { extensionPayload: contractEcho.payload } : {}),
            landedArtifacts,
            ...extra,
          }),
        );
        return resultPath;
      } catch {
        return undefined;
      }
    };

    const buildFailureResult = (
      statusOverride: HandoffReceipt["status"],
      message: string,
      options: { nextAction?: HandoffReceipt["nextAction"] } = {},
    ): A2ATargetResult => {
      const latencyMs = Date.now() - startedAt;
      const cost = computeA2ACost(this.descriptor.costModel, latencyMs);
      const safeError = this.redact(message);
      const resultRef = persistExternalResult({ error: safeError });
      const receipt = createHandoffReceipt({
        schemaVersion: 1,
        handoffId,
        receivedAt: new Date().toISOString(),
        status: statusOverride,
        ...(stopReason !== "error" ? { stopReason } : {}),
        artifacts: landedArtifacts.map((a) => ({
          label: a.label,
          ...(a.path ? { ref: a.path } : {}),
        })),
        evidence: [
          { kind: "error", label: "a2a-error", summary: truncate(safeError, 400), pass: false },
          ...(resultRef
            ? [{ kind: "artifact" as const, label: "a2a-result", ref: resultRef, pass: false }]
            : []),
        ],
        ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
        ...(cost.costUnknown ? { costUnknown: true } : {}),
        latencyMs,
        ...(options.nextAction ? { nextAction: options.nextAction } : {}),
        error: safeError,
      });
      return {
        receipt,
        artifactRefs: landedArtifacts.flatMap((a) => (a.path ? [a.path] : [])),
        evidenceRefs: resultRef ? [resultRef] : [],
        answer: "",
        stopReason,
        ...(taskId ? { taskId } : {}),
        ...(contextId ? { contextId } : {}),
        remoteAgent: agent,
        contractEcho: contractEcho?.found === true,
        events,
        artifactsLanded: landedArtifacts.length > 0,
      };
    };

    if (
      contract.permissions.allowIrreversible === false &&
      request.task?.sideEffect === "irreversible"
    ) {
      return buildFailureResult(
        "blocked",
        "permission-denied: irreversible task not allowed by handoff contract permissions",
        { nextAction: "human" },
      );
    }
    const preflight = this.preflight(request.task);
    if (!preflight.ok) {
      const reason = preflight.reasons.join("; ");
      const authMissing = preflight.reasons.some((r) => r.startsWith("auth:"));
      const capability = preflight.reasons.some(
        (r) => r.includes("taskKinds") || r.includes("does not support") || r.includes("workspace"),
      );
      return buildFailureResult(
        authMissing ? "needs-auth" : "failed",
        capability ? `capability-mismatch: ${reason}` : reason,
        { nextAction: authMissing ? "human" : "escalate" },
      );
    }

    try {
      // 1. Agent Card discovery + interface selection.
      const discovered = await this.discover();
      const card = discovered.card;
      agent.name = card.name ?? agent.name;
      if (card.version) agent.version = card.version;
      agent.endpoint = discovered.iface.url;
      agent.protocolBinding = discovered.iface.protocolBinding;
      agent.protocolVersion = discovered.iface.protocolVersion;
      agent.interfaceUrl = discovered.iface.url;
      agent.cardCached = discovered.cached;
      agent.capabilities = {
        streaming: card.capabilities.streaming,
        extensions: card.capabilities.extensions.map((ext) => ext.uri),
      };
      this.emitLog(
        `[a2a] card ${card.name} interfaces=${card.supportedInterfaces.length} selected=${discovered.iface.protocolBinding}@${discovered.iface.protocolVersion} streaming=${card.capabilities.streaming} cached=${discovered.cached}`,
      );

      const auth = resolveA2AAuthHeaders(authFromDescriptor(this.descriptor), this.baseEnv);
      if (!auth.ok) throw new A2AClientError("auth", auth.reason);
      const client = new A2AClient({
        endpoint: discovered.iface.url,
        headers: auth.headers,
        timeoutMs,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        redact: (text) => this.redact(text),
        log: (line) => this.emitLog(line),
      });

      // 2. Build the A2A Message from contract + brief.
      const briefText =
        request.brief ??
        (dir && fs.existsSync(path.join(dir, "brief.md"))
          ? fs.readFileSync(path.join(dir, "brief.md"), "utf8")
          : contract.objective);
      const built = buildHandoffMessage({
        contract,
        brief: briefText,
        ...(request.briefRef ? { briefRef: request.briefRef } : {}),
        workspaceDir,
        maxBriefChars: Math.min(MAX_BRIEF_CHARS, this.descriptor.maxPromptChars ?? MAX_BRIEF_CHARS),
        messageId: handoffMessageId(handoffId),
        contextId: contract.contextId ?? `lw-task-${contract.taskId}`,
      });
      contextId = built.message.contextId;
      const message = built.message;
      const useStreaming = streamEnabled && card.capabilities.streaming;

      // 3. Send: SSE streaming preferred; otherwise SendMessage + GetTask.
      const deadline = startedAt + timeoutMs;
      if (useStreaming) {
        const stream = await client.sendStreamingMessage(
          {
            message,
            configuration: {
              acceptedOutputModes: ["text/plain", "text/markdown", "application/json"],
              historyLength: 0,
            },
          },
          {
            timeoutMs,
            signal: abortController.signal,
            onEvent: (event: A2AStreamEvent) => {
              recordEvent(event.kind, event.status?.state ?? event.task?.status.state);
              if (event.task?.id) taskId = event.task.id;
              if (event.task?.status.state) stateOverride = event.task.status.state;
              if (event.status?.state) {
                stateOverride = event.status.state;
                if (event.status.message) statusMessage = event.status.message;
              }
              this.emitStatus(`[a2a] ${event.kind}${stateOverride ? ` ${stateOverride}` : ""}`);
            },
          },
        );
        if (stream.task) {
          finalTask = stream.task;
          taskId = stream.task.id;
          stateOverride = stream.task.status.state;
          if (stream.task.contextId) contextId = stream.task.contextId;
          if (stream.task.status.message) statusMessage = stream.task.status.message;
        }
        if (stream.message) finalMessage = stream.message;
      } else {
        const response = await client.sendMessage(
          {
            message,
            configuration: {
              acceptedOutputModes: ["text/plain", "text/markdown", "application/json"],
              historyLength: 0,
              ...(!card.capabilities.streaming ? { returnImmediately: true } : {}),
            },
          },
          { timeoutMs, signal: abortController.signal },
        );
        recordEvent(response.task ? "task" : "message", response.task?.status.state);
        if (response.task) {
          finalTask = response.task;
          taskId = response.task.id;
          if (response.task.contextId) contextId = response.task.contextId;
          stateOverride = response.task.status.state;
          if (response.task.status.message) statusMessage = response.task.status.message;
        }
        if (response.message) finalMessage = response.message;
      }

      let currentState = finalTask?.status.state ?? stateOverride;

      // 4. Drive non-terminal tasks to a terminal/interrupted state.
      if (
        taskId &&
        currentState &&
        !isTerminalTaskState(currentState) &&
        !isInterruptedTaskState(currentState)
      ) {
        if (card.capabilities.streaming) {
          try {
            const subscribed = await client.subscribeToTask(
              { id: taskId, historyLength: 0 },
              {
                timeoutMs: Math.max(1000, deadline - Date.now()),
                signal: abortController.signal,
                onEvent: (event: A2AStreamEvent) => {
                  recordEvent(event.kind, event.status?.state ?? event.task?.status.state);
                  if (event.task) {
                    finalTask = {
                      ...(finalTask ?? {
                        id: taskId!,
                        contextId: contextId ?? "",
                        status: { state: currentState! },
                      }),
                      ...event.task,
                      status: event.task.status,
                    };
                    currentState = event.task.status.state;
                    stateOverride = currentState;
                    if (event.task.status.message) statusMessage = event.task.status.message;
                  }
                  if (event.status?.state) {
                    currentState = event.status.state;
                    stateOverride = event.status.state;
                    if (event.status.message) statusMessage = event.status.message;
                  }
                },
              },
            );
            if (subscribed.task) {
              finalTask = subscribed.task;
              currentState = subscribed.task.status.state;
              stateOverride = currentState;
              if (subscribed.task.status.message) statusMessage = subscribed.task.status.message;
            }
          } catch (error) {
            if (
              error instanceof A2AClientError &&
              error.kind === "unsupported" &&
              !abortController.signal.aborted
            ) {
              this.emitLog("[a2a] SubscribeToTask unsupported; falling back to GetTask polling");
            } else if (
              error instanceof A2AClientError &&
              error.kind === "timeout" &&
              !abortController.signal.aborted
            ) {
              // Stream did not reach a terminal state before the deadline; poll below.
            } else {
              throw error;
            }
          }
        }
        let pollInterval = pollIntervalMs;
        while (
          taskId &&
          currentState &&
          !isTerminalTaskState(currentState) &&
          !isInterruptedTaskState(currentState) &&
          !abortController.signal.aborted
        ) {
          if (Date.now() >= deadline) {
            cancelAttempted = true;
            timedOut = true;
            await this.tryCancel(client, taskId, timeoutMs);
            stopReason = "timeout";
            const polled = await this.safeGetTask(client, taskId, 5_000);
            if (polled) {
              finalTask = polled;
              currentState = polled.status.state;
              stateOverride = currentState;
            }
            break;
          }
          const waitMs = Math.min(pollInterval, Math.max(0, deadline - Date.now()));
          if (waitMs > 0) await sleep(waitMs, abortController.signal);
          if (abortController.signal.aborted) break;
          if (Date.now() >= deadline) {
            cancelAttempted = true;
            timedOut = true;
            // Cancel on timeout before asking for one more state (no duplicate task).
            cancelAttempted = true;
            await this.tryCancel(client, taskId, timeoutMs);
            stopReason = "timeout";
            const polled = await this.safeGetTask(client, taskId, 5_000);
            if (polled) {
              finalTask = polled;
              currentState = polled.status.state;
              stateOverride = currentState;
            }
            break;
          }
          pollInterval = Math.min(Math.round(pollInterval * 1.5), MAX_POLL_INTERVAL_MS);
          const polled = await client.getTask(
            { id: taskId, historyLength: 0 },
            { timeoutMs: Math.min(30_000, Math.max(1000, deadline - Date.now())) },
          );
          recordEvent("getTask", polled.status.state);
          finalTask = polled;
          currentState = polled.status.state;
          stateOverride = currentState;
          if (polled.status.message) statusMessage = polled.status.message;
          if (polled.contextId) contextId = polled.contextId;
          this.emitStatus(`[a2a] task ${taskId} -> ${currentState}`);
        }
      }

      // 5. Cancel propagation on caller abort (once, with the existing taskId).
      if (request.signal?.aborted && taskId && !cancelAttempted) {
        cancelAttempted = true;
        await this.tryCancel(client, taskId, timeoutMs);
      }
      if (cancelAttempted && taskId) {
        const afterCancel = await this.safeGetTask(client, taskId, 5_000);
        if (afterCancel) {
          finalTask = afterCancel;
          stateOverride = afterCancel.status.state;
          cancelResultState = afterCancel.status.state;
        }
      }

      const finalState = cancelResultState ?? finalTask?.status.state ?? stateOverride;
      const statusSourceMessage = finalTask?.status.message ?? statusMessage;
      if (statusSourceMessage) {
        const echoed = extractHandoffExtensionData(statusSourceMessage);
        if (echoed.found) {
          contractEcho = {
            found: true,
            ...(echoed.payload ? { payload: echoed.payload } : {}),
          };
        }
      }
      if (!contractEcho && finalMessage) {
        const echoed = extractHandoffExtensionData(finalMessage);
        if (echoed.found) {
          contractEcho = {
            found: true,
            ...(echoed.payload ? { payload: echoed.payload } : {}),
          };
        }
      }

      // 6. Land artifacts safely (never execute untrusted files).
      const artifactInputs = finalTask?.artifacts ?? [];
      if (artifactDir && artifactInputs.length > 0) {
        const landingOptions: A2AArtifactLandingOptions = {
          artifactDir,
          maxArtifactBytes,
          maxTotalArtifactBytes: maxArtifactBytes * 4,
          ...(this.descriptor.allowedArtifactHosts
            ? { allowedArtifactHosts: this.descriptor.allowedArtifactHosts }
            : {}),
          ...(this.descriptor.allowInsecureLocalhost !== undefined
            ? { allowInsecureLocalhost: this.descriptor.allowInsecureLocalhost }
            : {}),
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        };
        const landed = await landA2AArtifacts(artifactInputs, landingOptions);
        landedArtifacts.push(...landed);
        if (
          this.descriptor.materializeArtifacts !== false &&
          this.descriptor.capabilities.workspaceWrite &&
          landed.some((a) => a.path)
        ) {
          const materialized = materializeArtifactsIntoWorkspace({ landed, workspaceDir });
          if (materialized.copied.length > 0) {
            recordEvent("artifacts-materialized", materialized.copied.join(","));
          }
        }
      }

      // 7. Map the remote result to a receipt (completed is still a receiver claim).
      const resultRef = persistExternalResult();
      const mapped = mapA2AResult({
        ...(finalTask ? { task: finalTask } : {}),
        ...(finalMessage ? { message: finalMessage } : {}),
        ...(finalState ? { stateOverride: finalState } : {}),
        ...(statusSourceMessage ? { statusMessage: statusSourceMessage } : {}),
        ...(contractEcho ? { contractEcho } : {}),
        landedArtifacts,
        ...(resultRef ? { resultRef } : {}),
        ...(taskId ? { taskId } : {}),
      });
      stopReason = timedOut ? "timeout" : mapped.stopReason;

      let status = mapped.status;
      let errorMessage = mapped.error;
      if (timedOut) {
        // Task was cancelled after the deadline; never report it as completed.
        status = status === "completed" ? "failed" : status;
        errorMessage = `A2A task timed out after ${timeoutMs}ms${taskId ? ` (taskId=${taskId}; CancelTask attempted)` : ""}${
          cancelResultState ? `; finalState=${cancelResultState}` : ""
        }`;
      }
      if (request.signal?.aborted && status !== "needs-auth" && status !== "needs-input") {
        status = "cancelled";
        stopReason = "cancelled";
        errorMessage = cancelAttempted
          ? "handoff cancelled by caller; CancelTask sent"
          : "handoff cancelled by caller";
      }
      if (stopReason === "timeout" && status === "failed") {
        errorMessage = `A2A task timed out after ${timeoutMs}ms${taskId ? ` (taskId=${taskId}; CancelTask attempted)` : ""}`;
      }

      const latencyMs = Date.now() - startedAt;
      const cost = computeA2ACost(this.descriptor.costModel, latencyMs);
      const answer = mapped.claimedResult ?? "";
      const safeClaimed = answer ? redactHandoffSecrets(this.redact(answer)) : undefined;
      const evidence = mapped.evidence.map((ev) => ({
        ...ev,
        ...(ev.summary ? { summary: this.redact(ev.summary) } : {}),
      }));
      const artifacts = mapped.artifacts.map((a) => ({
        ...a,
        ...(a.summary ? { summary: this.redact(a.summary) } : {}),
      }));
      const degradedNote = contractEcho?.found
        ? undefined
        : "contractEcho=false (remote agent did not echo the handoff extension; mapped from standard Task/Artifact only)";
      const finalEvidence = degradedNote
        ? [...evidence, { kind: "note" as const, label: "degraded-mapping", summary: degradedNote }]
        : evidence;
      const nextAction: HandoffReceipt["nextAction"] | undefined =
        status === "completed"
          ? undefined
          : (mapped.nextAction ??
            (status === "cancelled"
              ? "retry"
              : status === "needs-auth" || status === "needs-input"
                ? "human"
                : "escalate"));
      const receipt = createHandoffReceipt({
        schemaVersion: 1,
        handoffId,
        receivedAt: new Date().toISOString(),
        status,
        ...(stopReason ? { stopReason } : {}),
        artifacts,
        evidence: finalEvidence,
        ...(safeClaimed ? { claimedResult: safeClaimed } : {}),
        ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
        ...(cost.costUnknown ? { costUnknown: true } : {}),
        latencyMs,
        ...(nextAction ? { nextAction } : {}),
        ...(errorMessage && status !== "completed" ? { error: this.redact(errorMessage) } : {}),
        ...(resultRef ? { evidenceRefs: [resultRef] } : {}),
      });

      return {
        receipt,
        artifactRefs: landedArtifacts.flatMap((a) => (a.path ? [a.path] : [])),
        evidenceRefs: resultRef ? [resultRef] : [],
        answer,
        stopReason,
        ...(taskId ? { taskId } : {}),
        ...(contextId ? { contextId } : {}),
        remoteAgent: agent,
        ...(finalState ? { finalState } : {}),
        contractEcho: contractEcho?.found === true,
        events,
        artifactsLanded: landedArtifacts.length > 0,
      };
    } catch (error) {
      const fatal = error instanceof Error ? error : new Error(String(error));
      const isAuth = fatal instanceof A2AClientError && fatal.kind === "auth";
      const isTimeout = fatal instanceof A2AClientError && fatal.kind === "timeout";
      const isCancelled =
        (fatal instanceof A2AClientError && fatal.kind === "cancelled") ||
        request.signal?.aborted === true;
      const isCardUnsupported = fatal instanceof A2ACardError && fatal.kind === "unsupported";
      stopReason = isCancelled
        ? "cancelled"
        : isTimeout
          ? "timeout"
          : isAuth
            ? "auth_error"
            : isCardUnsupported
              ? "capability_mismatch"
              : fatal instanceof A2AClientError
                ? fatal.kind === "protocol"
                  ? "protocol_error"
                  : fatal.kind === "unsupported"
                    ? "unsupported"
                    : fatal.kind
                : "error";
      const status: HandoffReceipt["status"] = isCancelled
        ? "cancelled"
        : isAuth
          ? "needs-auth"
          : "failed";
      return buildFailureResult(status, this.redact(fatal.message), {
        nextAction: isCancelled ? "retry" : isAuth ? "human" : "escalate",
      });
    } finally {
      if (request.signal) request.signal.removeEventListener("abort", onExternalAbort);
    }
  }

  private async tryCancel(client: A2AClient, taskId: string, timeoutMs: number): Promise<void> {
    try {
      const cancelled = await client.cancelTask(
        { id: taskId, metadata: { reason: "likewater-handoff-cancel" } },
        { timeoutMs: Math.min(10_000, timeoutMs) },
      );
      if (cancelled) this.emitStatus(`[a2a] cancel ${taskId} -> ${cancelled.status.state}`);
    } catch (error) {
      this.emitLog(
        `[a2a] CancelTask failed for ${taskId}: ${this.redact(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  private async safeGetTask(
    client: A2AClient,
    taskId: string,
    timeoutMs: number,
  ): Promise<A2ATask | undefined> {
    try {
      return await client.getTask(
        { id: taskId, historyLength: 0 },
        { timeoutMs: Math.max(1000, timeoutMs) },
      );
    } catch {
      return undefined;
    }
  }
}

export function createA2ATargetExecutor(options: A2AAgentTargetOptions): {
  target: A2AAgentTarget;
  executor: (request: HandoffExecutionRequest) => Promise<HandoffReceipt>;
} {
  const target = new A2AAgentTarget(options);
  return {
    target,
    executor: async (request) => (await target.execute(request)).receipt,
  };
}

export const A2A_TARGET_DEFAULT_TIMEOUT_MS = DEFAULT_A2A_TIMEOUT_MS;
export const A2A_TARGET_DEFAULT_POLL_INTERVAL_MS = DEFAULT_POLL_INTERVAL_MS;
export const A2A_TARGET_DEFAULT_MAX_ARTIFACT_BYTES = MAX_ARTIFACT_BYTES_DEFAULT;
export const A2A_TARGET_SUPPORTED_METHODS = A2A_METHODS;
export const A2A_TARGET_HANDOFF_EXTENSION_URI = HANDOFF_EXTENSION_URI;
export const A2A_TARGET_SUPPORTED_AUTH = ["none", "bearer", "api-key"] as const;
export const A2A_TARGET_SUPPORTED_BINDINGS = ["JSONRPC"] as const;
export const A2A_TARGET_PROTOCOL_VERSION = "1.0";
export const A2A_TARGET_TASK_STATES = TASK_STATES;
