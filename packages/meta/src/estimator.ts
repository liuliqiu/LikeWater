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

export interface EstimatorOptions {
  adapter: ModelAdapter;
  harness: CompiledHarness;
  modelConfig?: ModelConfig;
  routerConfig?: RouterConfig;
  calibration?: CalibrationFile;
  mode?: "fast" | "thorough";
}

export class Estimator {
  private readonly options: EstimatorOptions;

  constructor(options: EstimatorOptions) {
    this.options = options;
  }

  async estimate(ctx: EstimateContext): Promise<TaskEstimate> {
    if (this.options.mode === "fast") {
      return ruleEstimate(ctx.task, {
        modelConfig: this.options.modelConfig,
        routerConfig: this.options.routerConfig,
      });
    }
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
