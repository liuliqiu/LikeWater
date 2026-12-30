import fs from "node:fs";
import {
  type AgentScoreEntry,
  type AgentScoresFile,
  AgentScoresFileSchema,
  type ExecutionReport,
  ExecutionReportSchema,
  type HandoffScoreSample,
  mean,
  nowIso,
  p95,
  readJsonFile,
  readJsonl,
  repoPaths,
  round,
  safeDivide,
  writeJsonFile,
  writeJsonFileAtomic,
} from "@likewater/core";
import { loadPublicBenchmarks, type StaticScore } from "./benchmarks.js";
import { loadScoringConfig } from "./config.js";
import {
  loadObservedLatency,
  type ObservedLatencyFile,
  refreshObservedLatency,
} from "./latency.js";

export interface MeasuredMetrics {
  samples: number;
  successRate: number;
  firstPassRate: number;
  toolFailureRate: number;
  escalationRate: number;
  costPerSuccessUsd: number;
  p95LatencyMs: number;
}

export interface ModelScoreEntry {
  modelId: string;
  taskClass: string;
  static: StaticScore | null;
  measured: MeasuredMetrics | null;
  blended: number;
  source: "static-only" | "blended" | "measured-only";
  weightMeasured: number;
}

export interface ModelScoresFile {
  generatedAt: string;
  entries: ModelScoreEntry[];
}

export interface CalibrationKindStats {
  samples: number;
  meanDifficultyError: number;
  meanCostRatio: number;
  meanLatencyRatio: number;
  updatedAt: string;
}

export interface CalibrationFile {
  generatedAt: string;
  kinds: Record<string, CalibrationKindStats>;
}

function loadReports(reportsPath: string): ExecutionReport[] {
  const rows = readJsonl<unknown>(reportsPath);
  const reports: ExecutionReport[] = [];
  for (const row of rows) {
    const parsed = ExecutionReportSchema.safeParse(row);
    if (parsed.success) reports.push(parsed.data);
  }
  return reports;
}

export function summarizeMeasured(reports: ExecutionReport[]): MeasuredMetrics {
  const samples = reports.length;
  const successCount = reports.filter(
    (r) => r.outcome === "success" || r.outcome === "escalated-success",
  ).length;
  const firstPassCount = reports.filter((r) => r.outcome === "success").length;
  const toolFailureCount = reports.filter((r) => r.actual.toolFailures > 0).length;
  const escalationCount = reports.filter(
    (r) => r.actual.escalations > 0 || r.outcome === "escalated-success",
  ).length;
  const totalCost = reports.reduce((acc, r) => acc + r.actual.costUsd, 0);
  return {
    samples,
    successRate: round(safeDivide(successCount, samples, 0), 4),
    firstPassRate: round(safeDivide(firstPassCount, samples, 0), 4),
    toolFailureRate: round(safeDivide(toolFailureCount, samples, 0), 4),
    escalationRate: round(safeDivide(escalationCount, samples, 0), 4),
    costPerSuccessUsd: round(safeDivide(totalCost, successCount, 0), 6),
    p95LatencyMs: round(p95(reports.map((r) => r.actual.latencyMs)), 2),
  };
}

export interface RecomputeResult {
  scores: ModelScoresFile;
  calibration: CalibrationFile;
  observedLatency: ObservedLatencyFile;
  scoresPath: string;
  calibrationPath: string;
  observedLatencyPath: string;
}

export function recomputeScores(
  rootDir: string,
  options: { reportsPath?: string; generatedAt?: string; fromTraces?: boolean } = {},
): RecomputeResult {
  const paths = repoPaths(rootDir);
  const config = loadScoringConfig(rootDir);
  const benchmarks = loadPublicBenchmarks(rootDir);
  const reportsPath = options.reportsPath ?? paths.reportsJsonl;
  const reports = loadReports(reportsPath).filter(
    (r) => r.modelId !== "unassigned" && r.outcome !== "human",
  );
  const generatedAt = options.generatedAt ?? nowIso();
  const observedLatency =
    options.fromTraces === false
      ? loadObservedLatency(rootDir)
      : refreshObservedLatency(rootDir, { generatedAt }).file;

  // Group reports by modelId × taskClass
  const byModelClass = new Map<string, Map<string, ExecutionReport[]>>();
  for (const report of reports) {
    const taskClass = report.taskClass ?? "unknown";
    let classes = byModelClass.get(report.modelId);
    if (!classes) {
      classes = new Map();
      byModelClass.set(report.modelId, classes);
    }
    const list = classes.get(taskClass) ?? [];
    list.push(report);
    classes.set(taskClass, list);
  }

  // Include all static benchmark models/task classes, plus measured-only combos.
  const entries: ModelScoreEntry[] = [];
  const comboKeys = new Set<string>();
  const modelIds = new Set<string>([...Object.keys(benchmarks.models), ...byModelClass.keys()]);
  const taskClasses = new Set<string>();
  for (const classes of Object.values(benchmarks.models)) {
    for (const taskClass of Object.keys(classes)) taskClasses.add(taskClass);
  }
  for (const classes of byModelClass.values()) {
    for (const taskClass of classes.keys()) taskClasses.add(taskClass);
  }
  for (const modelId of [...modelIds].sort()) {
    for (const taskClass of [...taskClasses].sort()) {
      const key = `${modelId}::${taskClass}`;
      if (comboKeys.has(key)) continue;
      comboKeys.add(key);
      const staticScore = benchmarks.models[modelId]?.[taskClass] ?? null;
      const list = byModelClass.get(modelId)?.get(taskClass) ?? [];
      const measured = list.length > 0 ? summarizeMeasured(list) : null;
      const n = measured?.samples ?? 0;
      const weightMeasured = n > 0 ? n / (n + config.scoring.samplePrior) : 0;
      let blended: number;
      let source: ModelScoreEntry["source"];
      if (n === 0) {
        blended = staticScore?.value ?? 0;
        source = "static-only";
      } else if (!staticScore) {
        blended = measured?.successRate ?? 0;
        source = "measured-only";
      } else {
        blended = round(
          weightMeasured * (measured?.successRate ?? 0) + (1 - weightMeasured) * staticScore.value,
          4,
        );
        source = "blended";
      }
      if (!staticScore && n === 0) continue;
      entries.push({
        modelId,
        taskClass,
        static: staticScore,
        measured,
        blended: round(blended, 4),
        source,
        weightMeasured: round(weightMeasured, 4),
      });
    }
  }

  const scores: ModelScoresFile = { generatedAt, entries };
  writeJsonFile(paths.modelsScoresPath, scores);

  // Calibration by task kind
  const byKind = new Map<string, ExecutionReport[]>();
  for (const report of reports) {
    const kind = report.taskClass ?? "unknown";
    const list = byKind.get(kind) ?? [];
    list.push(report);
    byKind.set(kind, list);
  }
  const kinds: Record<string, CalibrationKindStats> = {};
  for (const [kind, list] of [...byKind.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const costRatios = list
      .map((r) => r.calibration.costRatio)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const latencyRatios = list
      .map((r) => r.calibration.latencyRatio)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    kinds[kind] = {
      samples: list.length,
      meanDifficultyError: round(mean(list.map((r) => r.calibration.difficultyError)), 4),
      meanCostRatio: round(mean(costRatios), 4),
      meanLatencyRatio: round(mean(latencyRatios), 4),
      updatedAt: generatedAt,
    };
  }
  const calibration: CalibrationFile = { generatedAt, kinds };
  writeJsonFile(paths.calibrationPath, calibration);

  return {
    scores,
    calibration,
    observedLatency: observedLatency ?? refreshObservedLatency(rootDir, { generatedAt }).file,
    scoresPath: paths.modelsScoresPath,
    calibrationPath: paths.calibrationPath,
    observedLatencyPath: paths.observedLatencyPath,
  };
}

export function loadModelScores(rootDir: string): ModelScoresFile | undefined {
  const filePath = repoPaths(rootDir).modelsScoresPath;
  if (!fs.existsSync(filePath)) return undefined;
  return readJsonFile<ModelScoresFile>(filePath);
}

export function loadCalibration(rootDir: string): CalibrationFile | undefined {
  const filePath = repoPaths(rootDir).calibrationPath;
  if (!fs.existsSync(filePath)) return undefined;
  return readJsonFile<CalibrationFile>(filePath);
}

export function getScore(
  scores: ModelScoresFile | undefined,
  modelId: string,
  taskClass: string,
): ModelScoreEntry | undefined {
  return scores?.entries.find((e) => e.modelId === modelId && e.taskClass === taskClass);
}

export function calibrationNote(calibration: CalibrationFile | undefined, kind: string): string {
  if (!calibration) return "";
  const stats = calibration.kinds[kind];
  if (!stats || stats.samples === 0) return "";
  const direction =
    stats.meanDifficultyError > 0
      ? "higher than you estimated"
      : stats.meanDifficultyError < 0
        ? "lower than you estimated"
        : "equal to your estimate";
  const parts = [
    `Historical calibration for ${kind} (n=${stats.samples}): actual difficulty is on average ${direction} by ${Math.abs(stats.meanDifficultyError).toFixed(2)}.`,
    `Mean cost ratio ${stats.meanCostRatio.toFixed(2)}, mean latency ratio ${stats.meanLatencyRatio.toFixed(2)}.`,
  ];
  return parts.join(" ");
}

export { loadReports };

// ---------------------------------------------------------------------------
// AgentScore write-back (issue #36)
// ---------------------------------------------------------------------------

const MAX_LATENCY_SAMPLES = 50;

function clampRate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, round(value, 4)));
}

/**
 * Update one (targetId, taskClass) AgentScore entry with a handoff outcome.
 * Unknown external cost is never written as a definite 0: only known-cost
 * samples contribute to `costPerSuccessUsd` / `totalCostUsd`, and the sample
 * count remains separate from `knownCostSamples`. Pure function (returns a new
 * entries array) so callers can persist atomically.
 */
export function updateAgentScoreEntries(
  entries: AgentScoreEntry[],
  sample: HandoffScoreSample,
  updatedAt = nowIso(),
): AgentScoreEntry[] {
  const index = entries.findIndex(
    (entry) => entry.targetId === sample.targetId && entry.taskClass === sample.taskClass,
  );
  const existing = index >= 0 ? entries[index]! : undefined;
  const priorSamples = existing?.samples ?? 0;
  const samples = priorSamples + 1;
  const priorSuccess =
    existing?.successCount ?? Math.round((existing?.successRate ?? 0) * priorSamples);
  const successCount = priorSuccess + (sample.success ? 1 : 0);
  const priorRework =
    existing?.reworkCount ?? Math.round((existing?.reworkRate ?? 0) * priorSamples);
  const reworkCount = priorRework + (sample.rework ? 1 : 0);
  const priorEscalation =
    existing?.escalationCount ?? Math.round((existing?.escalationRate ?? 0) * priorSamples);
  const escalationCount = priorEscalation + (sample.escalation ? 1 : 0);
  const priorFirstPass =
    existing?.firstPassCount ?? Math.round((existing?.firstPassRate ?? 0) * priorSamples);
  const firstPassCount = priorFirstPass + (sample.firstPass ? 1 : 0);
  const priorLatencyTotal =
    existing?.totalLatencyMs ?? (existing?.p95LatencyMs ?? 0) * priorSamples;
  const totalLatencyMs = round(priorLatencyTotal + sample.latencyMs, 2);
  const latencySamples = [...(existing?.latencySamples ?? []), sample.latencyMs].slice(
    -MAX_LATENCY_SAMPLES,
  );
  const priorKnownCostSamples =
    existing?.knownCostSamples ?? (existing?.totalCostUsd !== undefined ? priorSamples : 0);
  const priorTotalCost = existing?.totalCostUsd ?? 0;
  const costKnown = !sample.costUnknown && typeof sample.costUsd === "number";
  const knownCostSamples = priorKnownCostSamples + (costKnown ? 1 : 0);
  const totalCostUsd = round(priorTotalCost + (costKnown ? sample.costUsd! : 0), 6);
  const costPerSuccessKnown =
    knownCostSamples > 0 && successCount > 0 ? round(totalCostUsd / successCount, 6) : undefined;

  const updated: AgentScoreEntry = {
    targetId: sample.targetId,
    taskClass: sample.taskClass,
    samples,
    successRate: clampRate(successCount / samples),
    firstPassRate: clampRate(firstPassCount / samples),
    reworkRate: clampRate(reworkCount / samples),
    escalationRate: clampRate(escalationCount / samples),
    ...(costPerSuccessKnown !== undefined ? { costPerSuccessUsd: costPerSuccessKnown } : {}),
    ...(latencySamples.length > 0 ? { p95LatencyMs: round(p95(latencySamples), 2) } : {}),
    ...(existing?.trust !== undefined ? { trust: existing.trust } : {}),
    source: "measured",
    updatedAt,
    successCount,
    reworkCount,
    escalationCount,
    firstPassCount,
    totalLatencyMs,
    ...(knownCostSamples > 0 ? { totalCostUsd } : {}),
    knownCostSamples,
    latencySamples,
  };
  if (index >= 0) {
    const next = [...entries];
    next[index] = updated;
    return next;
  }
  return [...entries, updated];
}

/**
 * Persist an AgentScore sample to data/scores/agents.json. Merges with the
 * existing file (read-modify-write) so concurrent task classes are preserved
 * and model scores (data/scores/models.json) are never touched.
 */
export function recordAgentScore(
  rootDir: string,
  sample: HandoffScoreSample,
  options: { generatedAt?: string } = {},
): AgentScoresFile {
  const filePath = repoPaths(rootDir).agentsScoresPath;
  let existing: AgentScoresFile = { entries: [] };
  if (fs.existsSync(filePath)) {
    try {
      const parsed = AgentScoresFileSchema.safeParse(JSON.parse(fs.readFileSync(filePath, "utf8")));
      if (parsed.success) existing = parsed.data;
    } catch {
      // Corrupt file: start fresh rather than crash the run.
    }
  }
  const updatedAt = options.generatedAt ?? nowIso();
  const file: AgentScoresFile = {
    generatedAt: updatedAt,
    entries: updateAgentScoreEntries(existing.entries, sample, updatedAt),
  };
  writeJsonFileAtomic(filePath, file);
  return file;
}
