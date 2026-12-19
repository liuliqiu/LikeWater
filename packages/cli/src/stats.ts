import fs from "node:fs";
import path from "node:path";
import { p95 } from "@likewater/core";

export type StatsGroupBy = "model" | "kind" | "day";

export interface StatsTotals {
  runs: number;
  success: number;
  failed: number;
  aborted: number;
  successRate: number;
  tokens: { input: number; output: number };
  costUsd: number;
  latencyAvgMs: number;
  latencyP95Ms: number;
}

export interface StatsGroup extends StatsTotals {
  key: string;
}

export interface StatsPayload {
  by: StatsGroupBy;
  since?: string;
  totals: StatsTotals;
  groups: StatsGroup[];
}

export interface RunRecord {
  traceId: string;
  at: string;
  day: string;
  model: string;
  kind: string;
  outcome: string;
  tokensInput: number;
  tokensOutput: number;
  costUsd: number;
  latencyMs: number;
  timestampMs: number;
}

/**
 * Parse `--since` values: relative durations like 7d / 24h / 30m and ISO dates
 * (or any Date.parse-able string). Returns the cutoff timestamp in ms.
 */
export function parseSince(value: string, nowMs = Date.now()): number {
  const trimmed = value.trim();
  const rel = /^(\d+(?:\.\d+)?)([hdwm])$/i.exec(trimmed);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = (rel[2] ?? "").toLowerCase();
    const unitMs: Record<string, number> = {
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
      w: 7 * 24 * 60 * 60 * 1000,
      m: 30 * 24 * 60 * 60 * 1000,
    };
    const mult = unitMs[unit];
    if (!Number.isFinite(amount) || amount < 0 || mult === undefined) {
      throw new Error(`Invalid --since value: ${value}`);
    }
    return nowMs - amount * mult;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(
      `Invalid --since value: ${value} (expected relative duration like 7d/24h or an ISO date)`,
    );
  }
  return parsed;
}

function safeJsonParse(line: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Skip malformed lines.
  }
  return undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function listTraceFiles(rootDir: string): string[] {
  const tracesDir = path.join(rootDir, "traces");
  if (!fs.existsSync(tracesDir)) return [];
  const files: string[] = [];
  const dateDirs = fs
    .readdirSync(tracesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const dateDir of dateDirs) {
    const dir = path.join(tracesDir, dateDir);
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => entry.name)
      .sort();
    for (const name of entries) files.push(path.join(dir, name));
  }
  return files;
}

/** Aggregate one trace jsonl file into a run record. */
export function summarizeTraceFile(filePath: string): RunRecord | undefined {
  const raw = fs.readFileSync(filePath, "utf8");
  const events: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = safeJsonParse(trimmed);
    if (parsed) events.push(parsed);
  }
  if (events.length === 0) return undefined;

  let traceId = path.basename(filePath, ".jsonl");
  let startedAt: string | undefined;
  let model: string | undefined;
  let dispatchModel: string | undefined;
  let kind: string | undefined;
  let outcome: string | undefined;
  let tokensInput = 0;
  let tokensOutput = 0;
  let modelCost = 0;
  let modelCalls = 0;
  let finishedCost: number | undefined;
  let latencyMs: number | undefined;
  let reportLatency: number | undefined;

  for (const event of events) {
    const id = str(event.traceId);
    if (id) traceId = id;
    const type = str(event.type);
    const at = str(event.at);
    switch (type) {
      case "run.started":
        if (!startedAt && at) startedAt = at;
        kind = str(event.taskKind) ?? kind;
        break;
      case "dispatch.decided": {
        const decision = asRecord(event.decision);
        dispatchModel = str(decision?.modelId) ?? dispatchModel;
        break;
      }
      case "model.called": {
        modelCalls += 1;
        const calledModel = str(event.modelId);
        if (!model && calledModel) model = calledModel;
        const tokens = asRecord(event.tokens);
        tokensInput += num(tokens?.input);
        tokensOutput += num(tokens?.output);
        modelCost += num(event.costUsd);
        break;
      }
      case "report.produced": {
        const report = asRecord(event.report);
        if (report) {
          outcome = str(report.outcome) ?? outcome;
          kind = str(report.taskClass) ?? kind;
          const actual = asRecord(report.actual);
          if (actual && typeof actual.latencyMs === "number") {
            reportLatency = actual.latencyMs;
          }
        }
        break;
      }
      case "run.finished":
        outcome = str(event.outcome) ?? outcome;
        if (typeof event.costUsd === "number") finishedCost = event.costUsd;
        if (typeof event.latencyMs === "number") latencyMs = event.latencyMs;
        break;
      default:
        break;
    }
  }

  if (!startedAt) {
    startedAt = str(events[0]?.at);
  }
  const at = startedAt ?? "";
  const timestampMs = at ? Date.parse(at) : Number.NaN;
  return {
    traceId,
    at,
    day: at.slice(0, 10) || "unknown",
    model: model ?? dispatchModel ?? "unknown",
    kind: kind ?? "unknown",
    outcome: outcome ?? "unknown",
    tokensInput,
    tokensOutput,
    costUsd: modelCalls > 0 ? modelCost : (finishedCost ?? 0),
    latencyMs: latencyMs ?? reportLatency ?? 0,
    timestampMs,
  };
}

function emptyTotals(): StatsTotals {
  return {
    runs: 0,
    success: 0,
    failed: 0,
    aborted: 0,
    successRate: 0,
    tokens: { input: 0, output: 0 },
    costUsd: 0,
    latencyAvgMs: 0,
    latencyP95Ms: 0,
  };
}

function aggregate(records: RunRecord[]): StatsTotals {
  const totals = emptyTotals();
  totals.runs = records.length;
  if (records.length === 0) return totals;
  const latencies: number[] = [];
  for (const record of records) {
    if (record.outcome === "success" || record.outcome === "escalated-success") {
      totals.success += 1;
    } else if (record.outcome === "failed") {
      totals.failed += 1;
    } else if (record.outcome === "aborted" || record.outcome === "human") {
      totals.aborted += 1;
    }
    totals.tokens.input += record.tokensInput;
    totals.tokens.output += record.tokensOutput;
    totals.costUsd += record.costUsd;
    latencies.push(record.latencyMs);
  }
  totals.successRate = totals.runs > 0 ? totals.success / totals.runs : 0;
  totals.costUsd = Number(totals.costUsd.toFixed(6));
  totals.latencyAvgMs = Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length);
  totals.latencyP95Ms = p95(latencies);
  return totals;
}

function groupKey(record: RunRecord, by: StatsGroupBy): string {
  switch (by) {
    case "model":
      return record.model;
    case "kind":
      return record.kind;
    case "day":
      return record.day;
  }
}

export function buildStats(options: {
  rootDir: string;
  by?: StatsGroupBy;
  since?: string;
  nowMs?: number;
}): StatsPayload {
  const by = options.by ?? "model";
  const cutoff = options.since ? parseSince(options.since, options.nowMs) : undefined;
  const records: RunRecord[] = [];
  for (const file of listTraceFiles(options.rootDir)) {
    const record = summarizeTraceFile(file);
    if (!record) continue;
    if (cutoff !== undefined) {
      if (!Number.isFinite(record.timestampMs) || record.timestampMs < cutoff) continue;
    }
    records.push(record);
  }
  const grouped = new Map<string, RunRecord[]>();
  for (const record of records) {
    const key = groupKey(record, by);
    const list = grouped.get(key) ?? [];
    list.push(record);
    grouped.set(key, list);
  }
  const groups: StatsGroup[] = [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, list]) => ({ key, ...aggregate(list) }));
  return {
    by,
    ...(options.since ? { since: options.since } : {}),
    totals: aggregate(records),
    groups,
  };
}

function pad(value: string, width: number, align: "left" | "right"): string {
  return align === "left" ? value.padEnd(width) : value.padStart(width);
}

function formatUsd(value: number): string {
  return `$${value.toFixed(6)}`;
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatStatsTable(payload: StatsPayload): string {
  const t = payload.totals;
  const lines: string[] = [];
  lines.push(
    `Runs: ${t.runs}  success: ${t.success}  failed: ${t.failed}  aborted: ${t.aborted}  successRate: ${formatPercent(t.successRate)}`,
  );
  lines.push(
    `Tokens: input=${t.tokens.input} output=${t.tokens.output}  costUsd: ${formatUsd(t.costUsd)}  latency: avg=${t.latencyAvgMs}ms p95=${t.latencyP95Ms}ms`,
  );
  lines.push("");

  const headers = [
    payload.by,
    "runs",
    "success",
    "failed",
    "aborted",
    "successRate",
    "tokensIn",
    "tokensOut",
    "costUsd",
    "latencyAvgMs",
    "latencyP95Ms",
  ];
  const aligns: Array<"left" | "right"> = [
    "left",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
  ];
  const rows: string[][] = [headers];
  for (const g of payload.groups) {
    rows.push([
      g.key,
      String(g.runs),
      String(g.success),
      String(g.failed),
      String(g.aborted),
      formatPercent(g.successRate),
      String(g.tokens.input),
      String(g.tokens.output),
      formatUsd(g.costUsd),
      String(g.latencyAvgMs),
      String(g.latencyP95Ms),
    ]);
  }
  const widths = headers.map((_, i) => Math.max(...rows.map((row) => (row[i] ?? "").length)));
  for (const row of rows) {
    lines.push(
      row
        .map((cell, i) => pad(cell ?? "", widths[i] ?? 0, aligns[i] ?? "right"))
        .join("  ")
        .trimEnd(),
    );
  }
  return lines.join("\n");
}
