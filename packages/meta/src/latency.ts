import fs from "node:fs";
import path from "node:path";
import { nowIso, p95, readJsonFile, repoPaths, round, writeJsonFile } from "@likewater/core";
import type { ModelConfig } from "@likewater/models";

/** Minimum trace samples before observed p95 overrides static latencyP95Ms. */
export const MIN_OBSERVED_LATENCY_SAMPLES = 3;

export interface ObservedLatencyEntry {
  modelId: string;
  samples: number;
  p95LatencyMs: number;
  meanLatencyMs: number;
  updatedAt: string;
  source: "traces";
}

export interface ObservedLatencyFile {
  generatedAt: string;
  minSamples: number;
  models: Record<string, ObservedLatencyEntry>;
}

export interface LatencyResolution {
  latencyP95Ms: number;
  source: "observed" | "static" | "default";
  samples?: number;
}

export function listTraceFiles(tracesDir: string): string[] {
  if (!fs.existsSync(tracesDir)) return [];
  const files: string[] = [];
  const dayDirs = fs
    .readdirSync(tracesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const day of dayDirs) {
    const dir = path.join(tracesDir, day);
    const names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => entry.name)
      .sort();
    for (const name of names) files.push(path.join(dir, name));
  }
  return files;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

interface TraceLatencySample {
  modelId: string;
  latencyMs: number;
}

function samplesFromTraceFile(filePath: string): TraceLatencySample[] {
  const raw = fs.readFileSync(filePath, "utf8");
  const samples: TraceLatencySample[] = [];
  let traceModel: string | undefined;
  let finishedLatency: number | undefined;
  let hasModelCall = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const event = asRecord(parsed);
    if (!event) continue;
    const type = typeof event.type === "string" ? event.type : undefined;
    if (type === "dispatch.decided") {
      const decision = asRecord(event.decision);
      if (typeof decision?.modelId === "string") traceModel = decision.modelId;
    } else if (type === "model.called") {
      const modelId = typeof event.modelId === "string" ? event.modelId : traceModel;
      const latencyMs = finiteNonNegative(event.latencyMs);
      if (modelId && latencyMs !== undefined) {
        hasModelCall = true;
        samples.push({ modelId, latencyMs });
        traceModel = modelId;
      }
    } else if (type === "run.finished") {
      const latencyMs = finiteNonNegative(event.latencyMs);
      if (latencyMs !== undefined) finishedLatency = latencyMs;
    }
  }
  if (!hasModelCall && finishedLatency !== undefined && traceModel) {
    samples.push({ modelId: traceModel, latencyMs: finishedLatency });
  }
  return samples;
}

/** Collect observed latency samples per model from traces/<date>/*.jsonl. */
export function collectObservedLatency(
  rootDir: string,
  generatedAt = nowIso(),
): ObservedLatencyFile {
  const tracesDir = path.join(rootDir, "traces");
  const samplesByModel = new Map<string, number[]>();
  for (const file of listTraceFiles(tracesDir)) {
    let samples: TraceLatencySample[];
    try {
      samples = samplesFromTraceFile(file);
    } catch {
      continue;
    }
    for (const sample of samples) {
      const list = samplesByModel.get(sample.modelId) ?? [];
      list.push(sample.latencyMs);
      samplesByModel.set(sample.modelId, list);
    }
  }
  const models: Record<string, ObservedLatencyEntry> = {};
  for (const [modelId, values] of [...samplesByModel.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (values.length === 0) continue;
    models[modelId] = {
      modelId,
      samples: values.length,
      p95LatencyMs: round(p95(values), 2),
      meanLatencyMs: round(values.reduce((acc, value) => acc + value, 0) / values.length, 2),
      updatedAt: generatedAt,
      source: "traces",
    };
  }
  return {
    generatedAt,
    minSamples: MIN_OBSERVED_LATENCY_SAMPLES,
    models,
  };
}

/** Recompute observed latency from traces and persist data/observed-latency.json. */
export function refreshObservedLatency(
  rootDir: string,
  options: { generatedAt?: string } = {},
): { file: ObservedLatencyFile; path: string } {
  const file = collectObservedLatency(rootDir, options.generatedAt ?? nowIso());
  const filePath = repoPaths(rootDir).observedLatencyPath;
  writeJsonFile(filePath, file);
  return { file, path: filePath };
}

export function loadObservedLatency(rootDir: string): ObservedLatencyFile | undefined {
  const filePath = repoPaths(rootDir).observedLatencyPath;
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return readJsonFile<ObservedLatencyFile>(filePath);
  } catch {
    return undefined;
  }
}

export function hasEnoughObservedSamples(
  entry: ObservedLatencyEntry | undefined,
  minSamples = MIN_OBSERVED_LATENCY_SAMPLES,
): entry is ObservedLatencyEntry {
  return entry !== undefined && entry.samples >= minSamples && entry.p95LatencyMs >= 0;
}

/**
 * Resolve latency p95 for a model, preferring observed trace p95 when enough
 * samples exist, otherwise falling back to the static latencyP95Ms.
 */
export function resolveModelLatency(
  model: Pick<ModelConfig, "id" | "latencyP95Ms">,
  observed?: ObservedLatencyFile,
  options: { minSamples?: number } = {},
): LatencyResolution {
  const minSamples = options.minSamples ?? observed?.minSamples ?? MIN_OBSERVED_LATENCY_SAMPLES;
  const entry = observed?.models[model.id];
  if (hasEnoughObservedSamples(entry, minSamples)) {
    return {
      latencyP95Ms: entry.p95LatencyMs,
      source: "observed",
      samples: entry.samples,
    };
  }
  if (model.latencyP95Ms !== undefined) {
    return { latencyP95Ms: model.latencyP95Ms, source: "static" };
  }
  return { latencyP95Ms: 5000, source: "default" };
}
