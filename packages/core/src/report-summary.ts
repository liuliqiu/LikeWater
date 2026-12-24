import type { ExecutionReport, Outcome } from "./schema.js";

export interface ReportSummaryExtra {
  traceId?: string;
  traceFile?: string;
  taskText?: string;
  tokens?: { input: number; output: number; total?: number };
}

const OUTCOME_LABELS: Record<Outcome, string> = {
  success: "成功",
  failed: "失败",
  "escalated-success": "升级后成功",
  human: "需人工确认",
  aborted: "中止",
};

function outcomeLabel(outcome: Outcome): string {
  return `${outcome}（${OUTCOME_LABELS[outcome] ?? outcome}）`;
}

function fmtNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(4)));
}

function fmtRatio(value: number | undefined): string {
  if (value === undefined) return "n/a";
  return fmtNumber(value);
}

function fmtUsd(value: number): string {
  return `$${Number(value.toFixed(6))}`;
}

function signed(value: number): string {
  const rounded = Number(value.toFixed(4));
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

function percentDelta(actual: number, expected: number): string {
  if (expected <= 0) return actual === 0 ? "0%" : "n/a";
  const pct = ((actual - expected) / expected) * 100;
  const rounded = Number(pct.toFixed(1));
  return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

function truncate(text: string, max = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}...`;
}

/**
 * Render a human-readable Markdown summary for an ExecutionReport.
 * Includes estimate-vs-actual table, attribution, recommendations, trace
 * metadata, and thorough-review flags when present.
 */
export function formatReportSummary(
  report: ExecutionReport,
  extra: ReportSummaryExtra = {},
): string {
  const traceId = extra.traceId ?? report.traceId;
  const lines: string[] = [];
  lines.push(`# 执行总结: ${report.taskId}`);
  lines.push("");
  if (extra.taskText) {
    lines.push(`> 任务: ${truncate(extra.taskText)}`);
    lines.push("");
  }
  lines.push(`- taskId: ${report.taskId}`);
  lines.push(`- outcome: ${outcomeLabel(report.outcome)}`);
  if (report.pauseReason) {
    lines.push(
      `- paused: ${report.pauseReason} (resumable; run \`likewater sessions resume <id>\`)`,
    );
  }
  lines.push(`- model: ${report.modelId}`);
  lines.push(`- harness: ${report.harnessId}`);
  if (report.taskClass) lines.push(`- taskClass: ${report.taskClass}`);
  if (report.reporter) lines.push(`- reporter: ${report.reporter}`);
  lines.push(`- traceId: ${traceId}`);
  if (extra.traceFile) lines.push(`- traceFile: ${extra.traceFile}`);
  lines.push("");

  const est = report.estimate;
  const act = report.actual;
  const difficultyError = report.observedDifficulty - est.difficulty;
  const turnsDelta = act.turns - est.expectedTurns;
  const costDelta = act.costUsd - est.expectedCostUsd;
  const latencyDelta = act.latencyMs - est.expectedLatencyMs;
  lines.push("## 预估 vs 实际 (Estimate vs Actual)");
  lines.push("");
  lines.push("| 指标 | 预估 | 实际 | 偏差/误差 |");
  lines.push("| --- | --- | --- | --- |");
  lines.push(
    `| difficulty | ${est.difficulty} | ${report.observedDifficulty} | ${signed(difficultyError)} |`,
  );
  lines.push(
    `| turns | ${fmtNumber(est.expectedTurns)} | ${fmtNumber(act.turns)} | ${signed(turnsDelta)} (${percentDelta(act.turns, est.expectedTurns)}) |`,
  );
  lines.push(
    `| costUsd | ${fmtUsd(est.expectedCostUsd)} | ${fmtUsd(act.costUsd)} | ${signed(Number(costDelta.toFixed(6)))} (${percentDelta(act.costUsd, est.expectedCostUsd)}) |`,
  );
  lines.push(
    `| latencyMs | ${fmtNumber(est.expectedLatencyMs)} | ${fmtNumber(act.latencyMs)} | ${signed(latencyDelta)} (${percentDelta(act.latencyMs, est.expectedLatencyMs)}) |`,
  );
  lines.push("");
  lines.push(`- confidence: ${fmtNumber(est.confidence)}`);
  lines.push(
    `- calibration: difficultyError=${fmtNumber(report.calibration.difficultyError)}, costRatio=${fmtRatio(report.calibration.costRatio)}, latencyRatio=${fmtRatio(report.calibration.latencyRatio)}`,
  );
  lines.push("");

  lines.push("## Attribution");
  lines.push("");
  if (report.attribution.length > 0) {
    for (const item of report.attribution) lines.push(`- ${item}`);
  } else {
    lines.push("- 无");
  }
  lines.push("");

  lines.push("## Recommendations");
  lines.push("");
  if (report.recommendations.length > 0) {
    for (const item of report.recommendations) lines.push(`- ${item}`);
  } else {
    lines.push("- 无");
  }
  lines.push("");

  lines.push("## 运行与 Tracing");
  lines.push("");
  lines.push(`- traceId: ${traceId}`);
  if (extra.traceFile) lines.push(`- traceFile: ${extra.traceFile}`);
  lines.push(`- turns: ${act.turns}`);
  lines.push(`- costUsd: ${fmtUsd(act.costUsd)}`);
  lines.push(`- latencyMs: ${fmtNumber(act.latencyMs)}`);
  const splitFailures =
    act.toolRejected !== undefined || act.commandFailed !== undefined
      ? ` (rejected: ${act.toolRejected ?? 0}, commandFailed: ${act.commandFailed ?? 0})`
      : "";
  lines.push(`- toolCalls: ${act.toolCalls} (failures: ${act.toolFailures})${splitFailures}`);
  lines.push(
    `- verifications: passed=${act.verificationsPassed} failed=${act.verificationsFailed}`,
  );
  lines.push(`- escalations: ${act.escalations}`);
  const origin = report.workspaceOrigin;
  if (origin) {
    lines.push(`- workspaceMode: ${origin.mode}`);
    lines.push(`- workspaceDir: ${origin.workspaceDir}`);
    if (origin.sourceWorkspaceDir) lines.push(`- sourceWorkspaceDir: ${origin.sourceWorkspaceDir}`);
    if (origin.originWorkspaceDir) lines.push(`- originWorkspaceDir: ${origin.originWorkspaceDir}`);
    if (origin.baseCommit) lines.push(`- baseCommit: ${origin.baseCommit}`);
    if (origin.baseSnapshot) lines.push(`- baseSnapshot: ${origin.baseSnapshot}`);
    if (origin.sourceDirty !== undefined) lines.push(`- sourceDirty: ${origin.sourceDirty}`);
  }
  if (report.verificationLogs && report.verificationLogs.length > 0) {
    for (const logPath of report.verificationLogs) {
      lines.push(`- verificationLog: ${logPath}`);
    }
  }
  if (extra.tokens) {
    const total = extra.tokens.total ?? extra.tokens.input + extra.tokens.output;
    lines.push(
      `- tokens: input=${extra.tokens.input} output=${extra.tokens.output} total=${total}`,
    );
  }
  lines.push("");

  const diff = report.workspaceDiff;
  if (diff) {
    lines.push("## Workspace Diff");
    lines.push("");
    if (!diff.available) {
      lines.push(`- unavailable: ${diff.note ?? "not a git repository"}`);
    } else {
      if (diff.baseCommit && !diff.baseSnapshot) lines.push(`- baseCommit: ${diff.baseCommit}`);
      if (diff.baseSnapshot) lines.push(`- baseSnapshot: ${diff.baseSnapshot}`);
      lines.push(`- changedFiles: ${(diff.changedFiles ?? []).length}`);
      for (const file of diff.changedFiles ?? []) lines.push(`  - ${file}`);
      if (diff.diffStat) {
        lines.push("- diffStat:");
        for (const line of diff.diffStat.split("\n")) lines.push(`  ${line}`);
      }
      if (diff.truncated) lines.push("- diff: (truncated)");
    }
    lines.push("");
  }

  const thoroughReasons = report.thoroughReasons ?? [];
  if (report.needsThoroughReview !== undefined || thoroughReasons.length > 0) {
    lines.push("## 需要深度复盘 (Thorough Review)");
    lines.push("");
    lines.push(`- needsThoroughReview: ${report.needsThoroughReview === true ? "true" : "false"}`);
    if (thoroughReasons.length > 0) {
      for (const reason of thoroughReasons) lines.push(`- reason: ${reason}`);
    } else {
      lines.push("- reason: 无");
    }
    lines.push("");
  }

  return lines.join("\n");
}
