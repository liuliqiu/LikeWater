import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRawDiagnosticsEnabled, redactSensitiveText, redactSensitiveValue } from "./redaction.js";
import { type TraceEvent, type TraceEventInput, TraceEventSchema } from "./schema.js";
import { ensureDir, nowIso, sum, truncate } from "./util.js";

export interface TraceWriterOptions {
  traceId: string;
  /** Explicit trace file path. Takes precedence over rootDir. */
  filePath?: string;
  rootDir?: string;
  /** UTC date directory, defaults to today (YYYY-MM-DD). */
  date?: string;
  /** When true, append to an existing trace file and continue its seq. */
  resume?: boolean;
  /** Optional synchronous observer invoked after each event is persisted. */
  onEvent?: (event: TraceEvent) => void;
  /**
   * Keep raw (unredacted) events on disk for local debugging. Off by default;
   * can also be enabled with LW_RAW_DIAGNOSTICS=1 (see docs/security/redaction.md).
   */
  rawDiagnostics?: boolean;
}

export class TraceWriter {
  readonly traceId: string;
  readonly filePath: string;
  readonly events: TraceEvent[] = [];
  private readonly onEvent?: (event: TraceEvent) => void;
  private seq = 0;
  readonly redacted: boolean;
  private readonly rawDiagnostics: boolean;

  constructor(options: TraceWriterOptions) {
    this.traceId = options.traceId;
    this.onEvent = options.onEvent;
    this.rawDiagnostics = options.rawDiagnostics === true || isRawDiagnosticsEnabled();
    if (options.filePath) {
      this.filePath = path.resolve(options.filePath);
    } else {
      const rootDir = path.resolve(options.rootDir ?? process.cwd());
      const date = options.date ?? nowIso().slice(0, 10);
      this.filePath = path.join(rootDir, "traces", date, `${options.traceId}.jsonl`);
    }
    this.redacted = !this.rawDiagnostics;
    ensureDir(path.dirname(this.filePath));
    if (options.resume && fs.existsSync(this.filePath)) {
      const existing = readTrace(this.filePath);
      this.events.push(...existing);
      this.seq = existing.length > 0 ? existing[existing.length - 1]!.seq + 1 : 0;
    } else {
      fs.writeFileSync(this.filePath, "", "utf8");
    }
  }

  emit(input: TraceEventInput): TraceEvent {
    const candidate = {
      ...input,
      traceId: this.traceId,
      seq: this.seq,
      at: nowIso(),
    };
    const validated = TraceEventSchema.parse(candidate) as TraceEvent;
    // Default: redact diagnostic fields before trace hits disk or observers.
    const parsed = this.redacted
      ? redactSensitiveValue(validated, { includeEnvSecrets: true })
      : validated;
    this.seq += 1;
    this.events.push(parsed);
    const line = `${JSON.stringify(parsed)}\n`;
    fs.appendFileSync(this.filePath, line, "utf8");
    try {
      // Raw trace/session files stay private to the current user.
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX permissions.
    }
    this.onEvent?.(parsed);
    return parsed;
  }

  /** Update an already-written event in memory (used to enrich before flush; rare). */
  get lastSeq(): number {
    return this.seq;
  }
}

export function generateTraceId(prefix = "run"): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${prefix}-${stamp}-${rand}`;
}

export function readTrace(filePath: string): TraceEvent[] {
  const text = fs.readFileSync(filePath, "utf8");
  const events: TraceEvent[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      events.push(TraceEventSchema.parse(JSON.parse(line)));
    } catch (error) {
      throw new Error(`Invalid trace event at ${filePath}:${i + 1}: ${(error as Error).message}`);
    }
  }
  return events;
}

export function traceCost(events: TraceEvent[]): number {
  const modelCost = sum(
    events
      .filter((e): e is Extract<TraceEvent, { type: "model.called" }> => e.type === "model.called")
      .map((e) => e.costUsd),
  );
  // External handoff cost (when known) counts toward the parent task budget.
  const handoffCost = sum(
    events
      .filter(
        (e): e is Extract<TraceEvent, { type: "handoff.received" }> =>
          e.type === "handoff.received",
      )
      .map((e) => (typeof e.costUsd === "number" ? e.costUsd : 0)),
  );
  return modelCost + handoffCost;
}

export function summarizeTrace(events: TraceEvent[]): string {
  return events
    .map((event) => {
      const base = `#${event.seq} ${event.type}`;
      switch (event.type) {
        case "run.started":
          return `${base} task=${event.taskId} sideEffect=${event.sideEffect ?? ""}${event.resumed ? ` resumed previousTurns=${event.previousTurns ?? 0}` : ""}`;
        case "estimate.produced":
          return `${base} difficulty=${event.estimate.difficulty} risk=${event.estimate.risk} source=${event.estimate.source ?? ""}`;
        case "dispatch.decided":
          return `${base} ${event.decision.modelId}×${event.decision.harnessId} utility=${event.decision.utility}`;
        case "harness.loaded":
          return `${base} ${event.harnessId}@${event.version} (${event.level})`;
        case "turn.started":
          return `${base} turn=${event.turn} model=${event.modelId ?? ""}`;
        case "model.retry":
          return `${base} model=${event.modelId} attempt=${event.attempt} delay=${event.delayMs}ms reason=${event.reason}${event.statusCode ? ` status=${event.statusCode}` : ""}${event.code ? ` code=${event.code}` : ""}${event.timeoutMs ? ` timeout=${event.timeoutMs}ms` : ""}${event.nextTimeoutMs ? ` nextTimeout=${event.nextTimeoutMs}ms` : ""}${event.elapsedMs !== undefined ? ` elapsed=${event.elapsedMs}ms` : ""}${event.contextTokens !== undefined ? ` ctx=${event.contextTokens}` : ""}`;
        case "model.attempt":
          return `${base} model=${event.modelId} attempt=${event.attempt} outcome=${event.outcome} ${event.elapsedMs}ms timeout=${event.timeoutMs}ms${event.timeoutAdaptive ? " adaptive" : ""} ctx=${event.contextTokens}${event.code ? ` code=${event.code}` : ""}${event.statusCode ? ` status=${event.statusCode}` : ""}${event.timeoutStage ? ` timeoutStage=${event.timeoutStage}` : ""}${event.retryPlanned ? ` retryPlanned=true${event.nextTimeoutMs ? ` nextTimeout=${event.nextTimeoutMs}ms` : ""}` : ""}${event.stopReason ? ` stop=${event.stopReason}` : ""}`;
        case "model.called":
          return `${base} model=${event.modelId} in=${event.tokens.input} out=${event.tokens.output} cost=${event.costUsd} latency=${event.latencyMs}ms finish=${event.finishReason}${event.attempts ? ` attempts=${event.attempts}` : ""}`;
        case "tool.called":
          return `${base} ${event.name}(${truncate(event.args, 120)}) ok=${event.ok} ${event.latencyMs}ms${event.error ? ` err=${event.error}` : ""}${event.truncation?.truncated ? ` truncated=${event.truncation.shownSize ?? "?"}/${event.truncation.originalSize ?? "?"}` : ""}`;
        case "tool.rejected":
          return `${base} ${event.name} rejected: ${event.reason}`;
        case "verification.result":
          return `${base} pass=${event.pass} checks=${event.checks.map((c) => `${c.type}:${c.pass ? "ok" : "fail"}`).join(",")}${
            event.checks.some((c) => c.logPath)
              ? ` logs=${event.checks
                  .filter((c) => c.logPath)
                  .map((c) => c.logPath)
                  .join(",")}`
              : ""
          }`;
        case "escalated":
          return `${base} ${event.fromModelId}→${event.toModelId}: ${event.reason}`;
        case "handoff.decided":
          return `${base} ${event.handoffId} ${event.direction} ${event.fromTargetId}→${event.toTargetId}: ${event.reason}${event.policyVersion ? ` policy=${event.policyVersion}` : ""}`;
        case "handoff.sent":
          return `${base} ${event.handoffId} → ${event.toTargetId} brief=${event.briefRef}${event.briefBytes !== undefined ? ` (${event.briefBytes}B)` : ""}`;
        case "handoff.received":
          return `${base} ${event.handoffId} status=${event.status}${event.stopReason ? ` stop=${event.stopReason}` : ""}${event.receiptRef ? ` receipt=${event.receiptRef}` : ""}`;
        case "handoff.verified":
          return `${base} ${event.handoffId} pass=${event.pass} checks=${event.checks.map((c) => `${c.type}:${c.pass ? "ok" : "fail"}`).join(",")}`;
        case "handoff.failed":
          return `${base} ${event.handoffId} failed: ${event.reason}${event.recoverable !== undefined ? ` recoverable=${event.recoverable}` : ""}`;
        case "budget.exceeded":
          return `${base} ${event.kind} actual=${event.actual} limit=${event.limit}${event.stage ? ` stage=${event.stage}` : ""}${event.singleCallOvershoot ? " singleCallOvershoot=true" : ""}${event.estimatedCallCostUsd !== undefined ? ` estimated=${event.estimatedCallCostUsd}` : ""}`;
        case "budget.estimated":
          return `${base} model=${event.modelId} spent=${event.spentUsd} limit=${event.limitUsd} ratio=${event.ratio} est=${event.estimatedCostUsd ?? "n/a"} action=${event.action}${event.warningThreshold !== undefined ? ` warning=${event.warningThreshold}` : ""}${event.wrapUp ? " wrapUp=true" : ""}`;
        case "budget.warning":
          return `${base} model=${event.modelId} threshold=${event.threshold} spent=${event.spentUsd} limit=${event.limitUsd} remaining=${event.remainingUsd}`;
        case "budget.wrapup":
          return `${base} model=${event.modelId} spent=${event.spentUsd} limit=${event.limitUsd} remaining=${event.remainingUsd} toolsDisabled=${event.toolsDisabled}`;
        case "budget.report":
          return `${base} reason=${event.reason} partial=${event.partial}${event.singleCallOvershoot ? " singleCallOvershoot=true" : ""}`;
        case "context.checked":
          return `${base} ratio=${event.ratio} threshold=${event.threshold} probability=${event.probability} rolled=${event.rolled} paybackOk=${event.paybackOk}${event.cacheHitRatio !== undefined ? ` d=${event.cacheHitRatio}` : ""}${event.cacheWritePremium !== undefined ? ` w=${event.cacheWritePremium}` : ""}${event.reason ? ` reason=${event.reason}` : ""}`;
        case "context.compacted":
          return `${base} groups=${event.groups.join(",")} chunks=${event.chunks} ratio=${event.ratio} reason=${event.reason}`;
        case "context.queried":
          return `${base} q="${truncate(event.question, 60)}" budget=${event.budget} hits=${event.hits} latency=${event.latencyMs}ms`;
        case "context.injected":
          return `${base} ${event.kind} ${event.anchor} tokens=${event.tokens}`;
        case "context.evicted":
          return `${base} ${event.anchor} reason=${event.reason}`;
        case "report.produced":
          return `${base} outcome=${event.report.outcome} observedDifficulty=${event.report.observedDifficulty}`;
        case "run.finished":
          return `${base} outcome=${event.outcome} cost=${event.costUsd} latency=${event.latencyMs}ms`;
        default:
          return base;
      }
    })
    .join("\n");
}
