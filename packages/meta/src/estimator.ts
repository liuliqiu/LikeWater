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
import type { ModelConfig } from "@likewater/models";
import type { RouterConfig } from "./config.js";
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

export function ruleEstimate(
  task: TaskSpec,
  options: { modelConfig?: ModelConfig; routerConfig?: RouterConfig } = {},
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
  let expectedCostUsd = 0;
  let expectedLatencyMs = 0;
  if (options.modelConfig) {
    const router = options.routerConfig ?? {
      qualityFloor: 0.8,
      qualityTolerance: 0.05,
      timeWeight: 0.01,
      contextTokensPerTurn: 2000,
      outputTokensPerTurn: 500,
      toolLatencyMs: 2000,
    };
    const perTurn =
      (router.contextTokensPerTurn / 1_000_000) * options.modelConfig.costPerMTok.in +
      (router.outputTokensPerTurn / 1_000_000) * options.modelConfig.costPerMTok.out;
    expectedCostUsd = Number((perTurn * baseline.expectedTurns).toFixed(6));
    expectedLatencyMs = (options.modelConfig.latencyP95Ms ?? 5000) * baseline.expectedTurns;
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
    reasons: [`rule-baseline:${task.kind}`, "cold-start kind average"],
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

function readHistory(estimatesFile: string): HistoryRecord[] {
  const raw = fs.readFileSync(estimatesFile, "utf8");
  const records: HistoryRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("invalid history record");
    }
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.kind !== "string") throw new Error("invalid history kind");
    for (const field of [
      "actualDifficulty",
      "actualTurns",
      "actualCostUsd",
      "actualLatencyMs",
    ] as const) {
      if (typeof rec[field] !== "number" || !Number.isFinite(rec[field] as number)) {
        throw new Error(`invalid history field: ${field}`);
      }
    }
    records.push({
      kind: rec.kind,
      actualDifficulty: rec.actualDifficulty as number,
      actualTurns: rec.actualTurns as number,
      actualCostUsd: rec.actualCostUsd as number,
      actualLatencyMs: rec.actualLatencyMs as number,
    });
  }
  return records;
}

export interface EstimatorOptions {
  adapter: ModelAdapter;
  harness: CompiledHarness;
  modelConfig?: ModelConfig;
  routerConfig?: RouterConfig;
  calibration?: CalibrationFile;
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
    });
    if (!this.options.estimatesFile) return base;
    try {
      const records = readHistory(this.options.estimatesFile).filter(
        (r) => r.kind === ctx.task.kind,
      );
      if (records.length === 0) return base;
      const n = records.length;
      const mean = (pick: (r: HistoryRecord) => number) =>
        records.reduce((sum, r) => sum + pick(r), 0) / n;
      const difficulty = Math.min(5, Math.max(1, Math.round(mean((r) => r.actualDifficulty)))) as
        | 1
        | 2
        | 3
        | 4
        | 5;
      const kind = ctx.task.kind;
      return {
        ...base,
        difficulty,
        expectedTurns: Math.max(1, Math.round(mean((r) => r.actualTurns))),
        expectedCostUsd: mean((r) => r.actualCostUsd),
        expectedLatencyMs: Math.round(mean((r) => r.actualLatencyMs)),
        confidence: 0.6,
        source: "rules",
        reasons: [...base.reasons, `history:${kind}:n=${n}`],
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
