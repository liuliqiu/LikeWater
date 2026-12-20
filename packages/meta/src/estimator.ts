import fs from "node:fs";
import {
  type EstimateContext,
  fallbackEstimate,
  type ModelAdapter,
  type TaskEstimate,
  TaskEstimateSchema,
  type TaskSpec,
} from "@likewater/core";
import type { CompiledHarness } from "@likewater/harness";
import { type ModelConfig, resolveEffectivePricing } from "@likewater/models";
import type { RouterConfig } from "./config.js";
import { type ObservedLatencyFile, resolveModelLatency } from "./latency.js";
import { callJsonWithRetry } from "./llm.js";
import { type CalibrationFile, calibrationNote } from "./scoring.js";

const KIND_BASELINES: Record<
  string,
  { difficulty: 1 | 2 | 3 | 4 | 5; expectedTurns: number; capabilities: string[] }
> = {
  "code-fix": { difficulty: 3, expectedTurns: 6, capabilities: ["code", "tools"] },
  "data-extract": { difficulty: 2, expectedTurns: 4, capabilities: ["tools"] },
  refactor: { difficulty: 3, expectedTurns: 7, capabilities: ["code", "tools", "planning"] },
};

const DEFAULT_ROUTER_CONFIG: RouterConfig = {
  qualityFloor: 0.8,
  qualityTolerance: 0.05,
  timeWeight: 0.01,
  contextTokensPerTurn: 2000,
  outputTokensPerTurn: 500,
  toolLatencyMs: 2000,
  utilityCostWeight: 2,
  utilityLatencyWeight: 0.005,
};

/**
 * Conservative fallback pricing/latency used when ruleEstimate is called
 * without a modelConfig. Mirrors the cheap-b model in models/models.yaml so
 * estimates are never silently $0.
 */
const DEFAULT_MODEL_BASELINE = {
  costPerMTok: { in: 0.14, out: 0.42 },
  latencyP95Ms: 6000,
};

const UNKNOWN_MODEL_REASON =
  "model:unknown (kind baseline using default pricing 0.14/0.42 USD per MTok, latency 6000ms)";

export function ruleEstimate(
  task: TaskSpec,
  options: {
    modelConfig?: ModelConfig;
    routerConfig?: RouterConfig;
    observedLatency?: ObservedLatencyFile;
    now?: Date;
  } = {},
): TaskEstimate {
  const baseline = KIND_BASELINES[task.kind] ?? {
    difficulty: 3 as const,
    expectedTurns: 6,
    capabilities: ["tools"],
  };
  const risk =
    task.risk ??
    (task.sideEffect === "irreversible"
      ? "high"
      : task.sideEffect === "reversible"
        ? "medium"
        : "low");
  const verifiability = task.verifiers.length > 0 ? "objective" : "weak";
  const neededCapabilities = [...baseline.capabilities];
  if (task.verifiers.some((v) => v.type !== "command"))
    neededCapabilities.push("structured-output");
  const router = options.routerConfig ?? DEFAULT_ROUTER_CONFIG;
  const latencyResolution = options.modelConfig
    ? resolveModelLatency(options.modelConfig, options.observedLatency)
    : { latencyP95Ms: DEFAULT_MODEL_BASELINE.latencyP95Ms, source: "default" as const };
  const effectivePricing = options.modelConfig
    ? resolveEffectivePricing(options.modelConfig, options.now ? { now: options.now } : {})
    : undefined;
  const pricing = {
    costPerMTok: effectivePricing?.costPerMTok ?? DEFAULT_MODEL_BASELINE.costPerMTok,
    latencyP95Ms: latencyResolution.latencyP95Ms,
  };
  const perTurn =
    (router.contextTokensPerTurn / 1_000_000) * pricing.costPerMTok.in +
    (router.outputTokensPerTurn / 1_000_000) * pricing.costPerMTok.out;
  const expectedCostUsd = Number((perTurn * baseline.expectedTurns).toFixed(6));
  const expectedLatencyMs = pricing.latencyP95Ms * baseline.expectedTurns;
  const reasons = [`rule-baseline:${task.kind}`, "cold-start kind average"];
  if (!options.modelConfig) {
    reasons.push(UNKNOWN_MODEL_REASON);
  }
  if (latencyResolution.source === "observed") {
    reasons.push(
      `latency-source:observed(p95=${latencyResolution.latencyP95Ms}ms,n=${latencyResolution.samples ?? 0})`,
    );
  }
  return {
    difficulty: baseline.difficulty,
    risk,
    verifiability,
    expectedTurns: baseline.expectedTurns,
    neededCapabilities,
    expectedCostUsd,
    expectedLatencyMs,
    confidence: 0.45,
    reasons,
    source: "rules",
  };
}

interface HistoryRecord {
  kind: string;
  actualDifficulty: number;
  actualTurns: number;
  actualCostUsd: number;
  actualLatencyMs: number;
}

/** Maximum number of most-recent same-kind records used for calibration. */
const HISTORY_WINDOW = 20;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstFinite(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = finiteNumber(value);
    if (n !== undefined) return n;
  }
  return undefined;
}

/**
 * Parse one estimates.jsonl line. Supports both the current flat record
 * ({kind, actualDifficulty, actualTurns, ...}) and the legacy nested record
 * ({taskClass, estimate: {...}, actual: {...}, observedDifficulty}). Lines
 * without any actual metrics or with invalid fields return undefined so they
 * are skipped rather than failing the whole file.
 */
function parseHistoryLine(trimmed: string): HistoryRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const rec = parsed;
  const estimate = isPlainObject(rec.estimate) ? rec.estimate : {};
  const actual = isPlainObject(rec.actual) ? rec.actual : {};
  const kindCandidate = rec.kind ?? rec.taskClass ?? estimate.kind;
  if (typeof kindCandidate !== "string" || kindCandidate.length === 0) return undefined;
  const kind = kindCandidate;

  const hasActualFromFlat =
    finiteNumber(rec.actualDifficulty) !== undefined ||
    finiteNumber(rec.actualTurns) !== undefined ||
    finiteNumber(rec.actualCostUsd) !== undefined ||
    finiteNumber(rec.actualLatencyMs) !== undefined;
  const hasActualFromNested =
    finiteNumber(rec.observedDifficulty) !== undefined ||
    finiteNumber(actual.difficulty) !== undefined ||
    finiteNumber(actual.observedDifficulty) !== undefined ||
    finiteNumber(actual.turns) !== undefined ||
    finiteNumber(actual.costUsd) !== undefined ||
    finiteNumber(actual.latencyMs) !== undefined;
  if (!hasActualFromFlat && !hasActualFromNested) return undefined;

  const actualDifficulty = firstFinite(
    rec.actualDifficulty,
    rec.observedDifficulty,
    actual.difficulty,
    actual.observedDifficulty,
  );
  const actualTurns = firstFinite(rec.actualTurns, actual.turns);
  const actualCostUsd = firstFinite(rec.actualCostUsd, actual.costUsd);
  const actualLatencyMs = firstFinite(rec.actualLatencyMs, actual.latencyMs);
  if (
    actualDifficulty === undefined ||
    actualTurns === undefined ||
    actualCostUsd === undefined ||
    actualLatencyMs === undefined
  ) {
    return undefined;
  }
  return {
    kind,
    actualDifficulty,
    actualTurns,
    actualCostUsd,
    actualLatencyMs,
  };
}

function readHistory(estimatesFile: string): HistoryRecord[] {
  const raw = fs.readFileSync(estimatesFile, "utf8");
  const records: HistoryRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const record = parseHistoryLine(trimmed);
    if (record) records.push(record);
  }
  return records;
}

function clampDifficulty(value: number): 1 | 2 | 3 | 4 | 5 {
  const rounded = Math.round(value);
  if (rounded <= 1) return 1;
  if (rounded >= 5) return 5;
  return rounded as 2 | 3 | 4;
}

function meanOf(records: HistoryRecord[], pick: (r: HistoryRecord) => number): number {
  return records.reduce((sum, r) => sum + pick(r), 0) / records.length;
}

function medianOf(records: HistoryRecord[], pick: (r: HistoryRecord) => number): number {
  const sorted = records.map(pick).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Linear-interpolated quantile (0..1) over a non-empty numeric sample. */
function quantile(sorted: number[], q: number): number {
  if (sorted.length === 1) return sorted[0] as number;
  const pos = q * (sorted.length - 1);
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  const frac = pos - lower;
  return (sorted[lower] as number) * (1 - frac) + (sorted[upper] as number) * frac;
}

function percentileRange(values: number[]): [number, number] {
  const sorted = [...values].sort((a, b) => a - b);
  return [quantile(sorted, 0.25), quantile(sorted, 0.75)];
}

export interface EstimatorOptions {
  adapter: ModelAdapter;
  harness: CompiledHarness;
  modelConfig?: ModelConfig;
  routerConfig?: RouterConfig;
  calibration?: CalibrationFile;
  /** Observed per-model latency p95 from traces (preferred when enough samples). */
  observedLatency?: ObservedLatencyFile;
  /** Injectable clock for pricing/night-discount evaluation (tests). */
  now?: () => Date;
  mode?: "fast" | "thorough";
  estimatesFile?: string;
  /** Probability (0..1) of forcing a thorough LLM estimate while in fast mode. */
  explorationRate?: number;
  /** Random source used for exploration rolls; defaults to Math.random. */
  rng?: () => number;
}

export interface EstimatorMeta {
  mode: "fast" | "thorough";
  exploration: boolean;
}

export class Estimator {
  private readonly options: EstimatorOptions;
  /** Metadata describing how the most recent estimate was produced. */
  lastMeta: EstimatorMeta;

  constructor(options: EstimatorOptions) {
    this.options = options;
    this.lastMeta = { mode: options.mode ?? "thorough", exploration: false };
  }

  async estimate(ctx: EstimateContext): Promise<TaskEstimate> {
    if (this.options.mode === "fast") {
      const explorationRate = this.options.explorationRate ?? 0;
      const r = (this.options.rng ?? Math.random)();
      if (r < explorationRate) {
        this.lastMeta = { mode: "thorough", exploration: true };
        return this.estimateWithModel(ctx);
      }
      this.lastMeta = { mode: "fast", exploration: false };
      return this.estimateFast(ctx);
    }
    this.lastMeta = { mode: "thorough", exploration: false };
    return this.estimateWithModel(ctx);
  }

  private estimateFast(ctx: EstimateContext): TaskEstimate {
    const base = ruleEstimate(ctx.task, {
      modelConfig: this.options.modelConfig,
      routerConfig: this.options.routerConfig,
      observedLatency: this.options.observedLatency,
      ...(this.options.now ? { now: this.options.now() } : {}),
    });
    if (!this.options.estimatesFile) return base;
    try {
      const all = readHistory(this.options.estimatesFile).filter((r) => r.kind === ctx.task.kind);
      if (all.length === 0) return base;
      const records = all.slice(-HISTORY_WINDOW);
      const n = records.length;
      const kind = ctx.task.kind;
      const difficulty = clampDifficulty(meanOf(records, (r) => r.actualDifficulty));
      const medianTurns = medianOf(records, (r) => r.actualTurns);
      const medianCost = medianOf(records, (r) => r.actualCostUsd);
      const medianLatency = medianOf(records, (r) => r.actualLatencyMs);
      const expectedTurns = Math.max(1, Math.round(medianTurns));
      const expectedCostUsd = medianCost;
      const expectedLatencyMs = Math.max(0, Math.round(medianLatency));
      const confidence = Math.min(0.8, 0.5 + 0.05 * n);
      const reasons = [
        ...base.reasons,
        `history:${kind}:n=${n}`,
        `median(turns=${expectedTurns},costUsd=${expectedCostUsd},latencyMs=${expectedLatencyMs})`,
        `difficulty=clamp(round(mean=${meanOf(records, (r) => r.actualDifficulty).toFixed(2)}))`,
      ];
      let ranges: TaskEstimate["ranges"];
      if (n >= 3) {
        const turnsRange = percentileRange(records.map((r) => r.actualTurns));
        const costRange = percentileRange(records.map((r) => r.actualCostUsd));
        const latencyRange = percentileRange(records.map((r) => r.actualLatencyMs));
        const turnsPair: [number, number] = [
          Math.max(1, Math.round(turnsRange[0])),
          Math.max(1, Math.round(turnsRange[1])),
        ];
        const costPair: [number, number] = [costRange[0], costRange[1]];
        const latencyPair: [number, number] = [
          Math.max(0, Math.round(latencyRange[0])),
          Math.max(0, Math.round(latencyRange[1])),
        ];
        ranges = { turns: turnsPair, costUsd: costPair, latencyMs: latencyPair };
        reasons.push(
          `range-p25-p75(turns=${turnsPair.join("..")},costUsd=${costPair.join("..")},latencyMs=${latencyPair.join("..")})`,
        );
      }
      return {
        ...base,
        difficulty,
        expectedTurns,
        expectedCostUsd,
        expectedLatencyMs,
        confidence,
        source: "rules",
        reasons,
        ...(ranges ? { ranges } : {}),
      };
    } catch {
      return base;
    }
  }

  private async estimateWithModel(ctx: EstimateContext): Promise<TaskEstimate> {
    try {
      const note = calibrationNote(this.options.calibration, ctx.task.kind);
      const input = note ? `${ctx.task.input}\n\nCalibration notes:\n${note}` : ctx.task.input;
      const system = this.options.harness.render({
        input,
        tools: "",
        workspace: ctx.taskDir,
        acceptance: `Task kind: ${ctx.task.kind}. Return only the JSON TaskEstimate object.`,
      });
      const estimate = await callJsonWithRetry({
        adapter: this.options.adapter,
        trace: ctx.trace,
        stage: "estimate",
        request: {
          system,
          messages: [{ role: "user", content: `Estimate the ${ctx.task.kind} task above.` }],
          temperature: 0,
          tools: [],
        },
        schema: TaskEstimateSchema,
        schemaName: "TaskEstimate",
        attempts: 2,
      });
      return { ...estimate, source: "model" };
    } catch (error) {
      const fallback = fallbackEstimate(ctx.task, [
        "fallback",
        `estimator-error: ${(error as Error).message}`,
      ]);
      return fallback;
    }
  }
}
