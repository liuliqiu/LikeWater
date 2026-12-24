import {
  buildDeterministicReport,
  type ExecutionReport,
  ExecutionReportSchema,
  type ModelAdapter,
  type ReportContext,
  summarizeTrace,
  type TraceWriter,
} from "@likewater/core";
import type { CompiledHarness } from "@likewater/harness";
import type { ModelConfig } from "@likewater/models";
import { callJsonWithRetry } from "./llm.js";

export interface ReporterOptions {
  adapter?: ModelAdapter;
  harness?: CompiledHarness;
  modelConfig?: ModelConfig;
  reporterMode: "auto" | "deterministic";
}

export class Reporter {
  private readonly options: ReporterOptions;

  constructor(options: ReporterOptions) {
    this.options = options;
  }

  async report(ctx: ReportContext): Promise<ExecutionReport> {
    const deterministic = buildDeterministicReport({
      traceId: ctx.traceId,
      task: ctx.task,
      modelId: ctx.modelId,
      harnessId: ctx.harnessId,
      outcome: ctx.outcome,
      estimate: ctx.estimate,
      actual: ctx.actual,
      maxTurns: ctx.maxTurns,
      events: ctx.events,
      error: ctx.error,
      ...(ctx.workspaceOrigin ? { workspaceOrigin: ctx.workspaceOrigin } : {}),
    });
    if (ctx.reporterMode === "deterministic" || !this.options.adapter || !this.options.harness) {
      return deterministic;
    }
    try {
      const summary = JSON.stringify(
        {
          traceId: ctx.traceId,
          taskId: ctx.task.id,
          taskClass: ctx.task.kind,
          modelId: ctx.modelId,
          harnessId: ctx.harnessId,
          outcome: ctx.outcome,
          estimate: ctx.estimate,
          actual: ctx.actual,
          maxTurns: ctx.maxTurns,
          error: ctx.error,
          ...(ctx.workspaceOrigin ? { workspaceOrigin: ctx.workspaceOrigin } : {}),
          events: summarizeTrace(ctx.events),
        },
        null,
        2,
      );
      const system = this.options.harness.render({
        input: summary,
        tools: "",
        workspace: ctx.taskDir,
        acceptance:
          "Return only the JSON ExecutionReport object. Keep traceId/taskId/modelId/harnessId/outcome/estimate/actual consistent with the summary.",
      });
      const report = await callJsonWithRetry({
        adapter: this.options.adapter,
        trace: ctx.trace as TraceWriter,
        stage: "report",
        request: {
          system,
          messages: [
            { role: "user", content: "Produce the ExecutionReport JSON for the trace summary." },
          ],
          temperature: 0,
          tools: [],
        },
        schema: ExecutionReportSchema,
        schemaName: "ExecutionReport",
        attempts: 2,
      });
      return { ...report, reporter: "model" };
    } catch {
      return deterministic;
    }
  }
}
