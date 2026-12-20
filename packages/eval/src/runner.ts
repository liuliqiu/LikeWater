import path from "node:path";
import {
  mean,
  nowIso,
  p95,
  round,
  safeDivide,
  writeJsonFile,
  writeTextFile,
} from "@likewater/core";
import { type AdapterFactory, Pipeline, recomputeScores, ruleEstimate } from "@likewater/meta";
import { allModelsUnavailableMessage } from "@likewater/models";
import {
  type ContextMode,
  loadMatrix,
  loadTaskset,
  type MatrixConfig,
  matrixContextModes,
} from "./taskset.js";

export interface MatrixRow {
  taskId: string;
  taskKind: string;
  modelId: string;
  harnessId: string;
  contextMode: ContextMode;
  repeat: number;
  traceId: string;
  outcome: string;
  success: boolean;
  firstPass: boolean;
  costUsd: number;
  turns: number;
  latencyMs: number;
  escalations: number;
  toolCalls: number;
  toolFailures: number;
  estimateDifficulty: number;
  observedDifficulty: number;
  difficultyError: number;
  attribution: string[];
}

export interface MatrixSummaryRow {
  modelId: string;
  harnessId: string;
  contextMode: ContextMode;
  runs: number;
  successes: number;
  escalatedSuccesses: number;
  successRate: number;
  firstPassRate: number;
  avgTurns: number;
  avgCostUsd: number;
  costPerSuccessUsd: number;
  p95LatencyMs: number;
  escalations: number;
  meanDifficultyError: number;
}

export interface MatrixCostGuard {
  /** Budget cap in USD; null when no cap was requested. */
  maxUsd: number | null;
  /** Actual cost of executed runs, summed from row.costUsd. */
  spentUsd: number;
  /** True when the guard stopped execution or refused to start. */
  budgetExceeded: boolean;
  /** True when some planned runs were skipped because of the cost guard. */
  truncated: boolean;
  /** Number of planned runs that were not executed. */
  skippedRuns: number;
  /** Deterministic explanation for why execution stopped. */
  reason?: string;
  /** Estimated cost of the run that would have executed next (if known). */
  estimatedNextRunUsd?: number;
}

export interface MatrixReport {
  generatedAt: string;
  mode: "fake" | "live";
  /** Same as mode: whether the report came from FakeModel or live models. */
  source: "fake" | "live";
  matrix: MatrixConfig;
  rows: MatrixRow[];
  summary: MatrixSummaryRow[];
  costGuard: MatrixCostGuard;
}

export interface RunMatrixOptions {
  rootDir: string;
  matrix?: MatrixConfig;
  matrixPath?: string;
  outDir: string;
  env?: NodeJS.ProcessEnv;
  fake?: boolean;
  /** Optional cost cap in USD for the whole matrix run (must be >= 0). */
  maxUsd?: number;
  adapterFactory?: AdapterFactory;
  /** Optional callback for progress display. */
  onRun?: (row: MatrixRow) => void;
}

export function summarizeRows(rows: MatrixRow[], matrix: MatrixConfig): MatrixSummaryRow[] {
  const summaries: MatrixSummaryRow[] = [];
  for (const contextMode of matrixContextModes(matrix)) {
    for (const modelId of matrix.models) {
      for (const harnessId of matrix.harnesses) {
        const group = rows.filter(
          (r) =>
            r.modelId === modelId && r.harnessId === harnessId && r.contextMode === contextMode,
        );
        const successes = group.filter((r) => r.success).length;
        const firstPasses = group.filter((r) => r.firstPass).length;
        const escalated = group.filter((r) => r.outcome === "escalated-success").length;
        const totalCost = group.reduce((acc, r) => acc + r.costUsd, 0);
        summaries.push({
          modelId,
          harnessId,
          contextMode,
          runs: group.length,
          successes,
          escalatedSuccesses: escalated,
          successRate: round(safeDivide(successes, group.length, 0), 4),
          firstPassRate: round(safeDivide(firstPasses, group.length, 0), 4),
          avgTurns: round(mean(group.map((r) => r.turns)), 2),
          avgCostUsd: round(safeDivide(totalCost, group.length, 0), 6),
          costPerSuccessUsd: round(safeDivide(totalCost, successes, 0), 6),
          p95LatencyMs: round(p95(group.map((r) => r.latencyMs)), 2),
          escalations: group.reduce((acc, r) => acc + r.escalations, 0),
          meanDifficultyError: round(mean(group.map((r) => r.difficultyError)), 4),
        });
      }
    }
  }
  return summaries;
}

export function renderMatrixMarkdown(report: MatrixReport): string {
  const lines: string[] = [];
  lines.push("# LikeWater eval matrix report");
  lines.push("");
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Taskset: \`${report.matrix.taskset}\``);
  lines.push(`- Models: ${report.matrix.models.map((m) => `\`${m}\``).join(", ")}`);
  lines.push(`- Harnesses: ${report.matrix.harnesses.map((h) => `\`${h}\``).join(", ")}`);
  lines.push(`- Repeats: ${report.matrix.repeats}`);
  lines.push(`- Reporter: ${report.matrix.reporter}`);
  lines.push(`- Context Modes: ${matrixContextModes(report.matrix).join(", ")}`);
  lines.push(`- Source: ${report.source}`);
  lines.push(
    `- Cost guard: maxUsd=${report.costGuard.maxUsd === null ? "none" : `$${report.costGuard.maxUsd}`}, spent=$${report.costGuard.spentUsd.toFixed(6)}, budgetExceeded=${report.costGuard.budgetExceeded}, truncated=${report.costGuard.truncated}, skippedRuns=${report.costGuard.skippedRuns}`,
  );
  if (report.costGuard.reason) {
    lines.push(`- Cost guard reason: ${report.costGuard.reason}`);
  }
  if (report.mode === "fake") {
    lines.push("");
    lines.push(
      "> **NOTE: FakeModel offline data.** These numbers come from scripted FakeModel runs, not a real LLM. Use them to verify the pipeline, not to judge models.",
    );
  }
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(
    "| Model | Harness | Context Mode | Runs | Success Rate | First-Pass Rate | Avg Turns | Avg Cost (USD) | Cost/Success (USD) | P95 Latency (ms) | Escalations | Mean Difficulty Error |",
  );
  lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const s of report.summary) {
    lines.push(
      `| ${s.modelId} | ${s.harnessId} | ${s.contextMode} | ${s.runs} | ${(s.successRate * 100).toFixed(1)}% | ${(s.firstPassRate * 100).toFixed(1)}% | ${s.avgTurns} | $${s.avgCostUsd.toFixed(6)} | $${s.costPerSuccessUsd.toFixed(6)} | ${s.p95LatencyMs} | ${s.escalations} | ${s.meanDifficultyError} |`,
    );
  }
  lines.push("");
  lines.push("## Runs");
  lines.push("");
  lines.push(
    "| Task | Kind | Model | Harness | Context Mode | Outcome | Turns | Cost (USD) | Latency (ms) | Estimate/Actual Difficulty | Trace |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | --- | --- |");
  for (const row of report.rows) {
    lines.push(
      `| ${row.taskId} | ${row.taskKind} | ${row.modelId} | ${row.harnessId} | ${row.contextMode} | ${row.outcome} | ${row.turns} | $${row.costUsd.toFixed(6)} | ${row.latencyMs} | ${row.estimateDifficulty}/${row.observedDifficulty} | ${row.traceId} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function formatMatrixConsole(report: MatrixReport): string {
  const lines: string[] = [];
  lines.push(
    "model          harness           ctx  runs  success  first-pass  avg-turns  avg-cost     p95-ms  escal  diff-err",
  );
  for (const s of report.summary) {
    lines.push(
      [
        s.modelId.padEnd(14),
        s.harnessId.padEnd(17),
        s.contextMode.padEnd(3),
        String(s.runs).padStart(4),
        `${(s.successRate * 100).toFixed(1)}%`.padStart(8),
        `${(s.firstPassRate * 100).toFixed(1)}%`.padStart(10),
        s.avgTurns.toFixed(2).padStart(9),
        `$${s.avgCostUsd.toFixed(4)}`.padStart(10),
        String(s.p95LatencyMs).padStart(7),
        String(s.escalations).padStart(6),
        String(s.meanDifficultyError).padStart(9),
      ].join("  "),
    );
  }
  if (report.costGuard.maxUsd !== null) {
    lines.push("");
    if (report.costGuard.budgetExceeded) {
      lines.push(
        `Cost guard: stopped at maxUsd=$${report.costGuard.maxUsd} (spent=$${report.costGuard.spentUsd.toFixed(6)}, skippedRuns=${report.costGuard.skippedRuns})${report.costGuard.reason ? ` — ${report.costGuard.reason}` : ""}`,
      );
    } else {
      lines.push(
        `Cost guard: maxUsd=$${report.costGuard.maxUsd}, spent=$${report.costGuard.spentUsd.toFixed(6)} (within budget)`,
      );
    }
  }
  return lines.join("\n");
}

export async function runMatrix(options: RunMatrixOptions): Promise<{
  report: MatrixReport;
  reportJsonPath: string;
  reportMdPath: string;
  markdown: string;
}> {
  const maxUsd = options.maxUsd;
  if (
    maxUsd !== undefined &&
    (typeof maxUsd !== "number" || !Number.isFinite(maxUsd) || maxUsd < 0)
  ) {
    throw new Error(`Invalid maxUsd: ${String(maxUsd)} (expected a non-negative finite number)`);
  }
  let matrix =
    options.matrix ?? loadMatrix(options.matrixPath ?? path.join(options.rootDir, "matrix.yaml"));
  const taskset = loadTaskset(options.rootDir, matrix.taskset, {
    tasks: matrix.tasks,
    taskKinds: matrix.taskKinds,
  });
  if (taskset.tasks.length === 0) {
    throw new Error(`No tasks selected from taskset ${matrix.taskset}`);
  }
  const pipeline = new Pipeline({
    rootDir: options.rootDir,
    env: options.env,
    fake: options.fake,
    adapterFactory: options.adapterFactory,
  });
  const selection = pipeline.modelAvailability();
  pipeline.warnUnavailableModels(selection);
  const configuredIds = new Set(pipeline.models.models.map((model) => model.id));
  const unknown = matrix.models.find((modelId) => !configuredIds.has(modelId));
  if (unknown) {
    throw new Error(
      `Unknown model id "${unknown}". Configured: ${pipeline.models.models.map((m) => m.id).join(", ")}`,
    );
  }
  const availableIds = new Set(selection.available.map((model) => model.id));
  const requestedModels = [...matrix.models];
  const usableModels = requestedModels.filter((modelId) => availableIds.has(modelId));
  if (usableModels.length !== requestedModels.length) {
    matrix = { ...matrix, models: usableModels };
  }
  if (usableModels.length === 0) {
    const unavailable = selection.unavailable.filter((info) =>
      requestedModels.includes(info.model.id),
    );
    throw new Error(allModelsUnavailableMessage(unavailable));
  }
  const rows: MatrixRow[] = [];
  const contextModes = matrixContextModes(matrix);
  const totalPlanned =
    taskset.tasks.length *
    matrix.models.length *
    matrix.harnesses.length *
    contextModes.length *
    matrix.repeats;
  let spentUsd = 0;
  let budgetExceeded = false;
  let reason: string | undefined;
  let estimatedNextRunUsd: number | undefined;
  const estimateRunCost = (entry: (typeof taskset.tasks)[number], modelId: string): number => {
    const modelConfig = pipeline.models.models.find((model) => model.id === modelId);
    return ruleEstimate(entry.task, {
      ...(modelConfig ? { modelConfig } : {}),
      routerConfig: pipeline.scoring.router,
    }).expectedCostUsd;
  };
  const shouldStopBeforeRun = (entry: (typeof taskset.tasks)[number], modelId: string): boolean => {
    if (maxUsd === undefined) return false;
    if (spentUsd >= maxUsd) {
      budgetExceeded = true;
      reason = `budget exhausted: spent $${spentUsd.toFixed(6)} >= maxUsd $${maxUsd}`;
      return true;
    }
    const estimate = estimateRunCost(entry, modelId);
    estimatedNextRunUsd = estimate;
    if (spentUsd + estimate > maxUsd) {
      budgetExceeded = true;
      reason = `next run estimated $${estimate.toFixed(6)} would exceed remaining budget $${(maxUsd - spentUsd).toFixed(6)} (spent $${spentUsd.toFixed(6)}, maxUsd $${maxUsd})`;
      return true;
    }
    return false;
  };
  outer: for (let repeat = 1; repeat <= matrix.repeats; repeat += 1) {
    for (const entry of taskset.tasks) {
      for (const modelId of matrix.models) {
        for (const harnessId of matrix.harnesses) {
          for (const contextMode of contextModes) {
            if (shouldStopBeforeRun(entry, modelId)) break outer;
            const result = await pipeline.run({
              task: entry.task,
              taskDir: entry.taskDir,
              modelId,
              harnessId,
              reporterMode: matrix.reporter,
              contextMode,
              recompute: false,
            });
            const report = result.report;
            const actual = report?.actual;
            const row: MatrixRow = {
              taskId: entry.task.id,
              taskKind: entry.task.kind,
              modelId,
              harnessId,
              contextMode,
              repeat,
              traceId: result.traceId,
              outcome: result.outcome,
              success: result.outcome === "success" || result.outcome === "escalated-success",
              firstPass: result.outcome === "success",
              costUsd: result.costUsd,
              turns: result.turns,
              latencyMs: result.latencyMs,
              escalations: actual?.escalations ?? 0,
              toolCalls: actual?.toolCalls ?? 0,
              toolFailures: actual?.toolFailures ?? 0,
              estimateDifficulty: result.estimate.difficulty,
              observedDifficulty: report?.observedDifficulty ?? result.estimate.difficulty,
              difficultyError:
                report?.calibration.difficultyError ??
                (report?.observedDifficulty ?? result.estimate.difficulty) -
                  result.estimate.difficulty,
              attribution: report?.attribution ?? [],
            };
            rows.push(row);
            spentUsd += row.costUsd;
            if (maxUsd !== undefined && spentUsd >= maxUsd) {
              budgetExceeded = true;
              reason = `budget reached: spent $${spentUsd.toFixed(6)} >= maxUsd $${maxUsd}`;
            }
            options.onRun?.(row);
            if (budgetExceeded) break outer;
          }
        }
      }
    }
  }
  const skippedRuns = Math.max(0, totalPlanned - rows.length);
  const costGuard: MatrixCostGuard = {
    maxUsd: maxUsd ?? null,
    spentUsd: round(spentUsd, 6),
    budgetExceeded,
    truncated: skippedRuns > 0,
    skippedRuns,
    ...(reason ? { reason } : {}),
    ...(estimatedNextRunUsd !== undefined ? { estimatedNextRunUsd } : {}),
  };
  recomputeScores(options.rootDir);
  const source = pipeline.fake ? "fake" : "live";
  const report: MatrixReport = {
    generatedAt: nowIso(),
    mode: source,
    source,
    matrix,
    rows,
    summary: summarizeRows(rows, matrix),
    costGuard,
  };
  const markdown = renderMatrixMarkdown(report);
  const outDir = path.resolve(options.outDir);
  const reportJsonPath = path.join(outDir, "report.json");
  const reportMdPath = path.join(outDir, "report.md");
  writeJsonFile(reportJsonPath, report);
  writeTextFile(reportMdPath, markdown);
  return { report, reportJsonPath, reportMdPath, markdown };
}
