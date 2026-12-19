import fs from "node:fs";
import path from "node:path";
import type { ExecutionReport, HarnessSpec } from "@likewater/core";
import { loadCustomTools } from "@likewater/core";
import { HarnessLibrary } from "@likewater/harness";

export interface HarnessTuningProposal {
  harnessId: string;
  baseVersion: number;
  changed: boolean;
  reasons: string[];
  proposed?: HarnessSpec;
  savedVersion?: number;
}

export interface ProposeHarnessTuningOptions {
  rootDir: string;
  harnessId: string;
  reportsFile?: string;
}

const RECENT_WINDOW = 20;
const MAX_TURNS_CAP = 100;
const TURNS_STEP = 10;

const TOOL_FAILURES_HINT =
  "\n- Note: previous runs had tool failures; read files first and use simple, valid tool arguments.";
const VERIFICATION_HINT =
  "\n- Note: previous runs often failed; re-check acceptance criteria and run verification before finishing.";

function readReports(reportsFile: string): ExecutionReport[] {
  if (!fs.existsSync(reportsFile)) return [];
  const raw = fs.readFileSync(reportsFile, "utf8");
  if (!raw.trim()) return [];
  const reports: ExecutionReport[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as ExecutionReport;
      if (parsed && typeof parsed === "object" && typeof parsed.harnessId === "string") {
        reports.push(parsed);
      }
    } catch {
      // Ignore malformed lines.
    }
  }
  return reports;
}

function appendHint(template: string, hint: string): string {
  const base = template.endsWith("\n") ? template.slice(0, -1) : template;
  return `${base}${hint}`;
}

export async function proposeHarnessTuning(
  options: ProposeHarnessTuningOptions,
): Promise<HarnessTuningProposal> {
  const { rootDir, harnessId } = options;
  const library = new HarnessLibrary({
    dir: path.join(rootDir, "harnesses"),
    extraToolNames: loadCustomTools(rootDir).map((def) => def.name),
  });
  const current = library.loadSpec(harnessId);
  const baseVersion = current.version;
  const reportsFile = options.reportsFile ?? path.join(rootDir, "data", "reports.jsonl");

  const reports = readReports(reportsFile)
    .filter((report) => report.harnessId === harnessId)
    .slice(-RECENT_WINDOW);
  if (reports.length === 0) {
    return { harnessId, baseVersion, changed: false, reasons: ["no reports"] };
  }

  const nonSuccess = reports.filter((report) => report.outcome !== "success").length;
  const failureRatio = nonSuccess / reports.length;
  const turnsExhausted = reports.filter((report) =>
    (report.attribution ?? []).some((item) => item.includes("turns-exhausted")),
  ).length;
  const toolFailures = reports.filter((report) =>
    (report.attribution ?? []).some((item) => item.includes("tool-failures>0")),
  ).length;

  const reasons: string[] = [];
  let nextMaxTurns = current.maxTurns;
  let nextTemplate = current.systemTemplate;

  if (turnsExhausted >= 2 && current.maxTurns < MAX_TURNS_CAP) {
    nextMaxTurns = Math.min(MAX_TURNS_CAP, current.maxTurns + TURNS_STEP);
    reasons.push(`turns-exhausted:${turnsExhausted}`);
  }
  if (toolFailures >= 3 && !current.systemTemplate.includes("tool failures")) {
    nextTemplate = appendHint(nextTemplate, TOOL_FAILURES_HINT);
    reasons.push(`tool-failures:${toolFailures}`);
  }
  if (failureRatio >= 0.5 && !current.systemTemplate.includes("verification")) {
    nextTemplate = appendHint(nextTemplate, VERIFICATION_HINT);
    reasons.push(`high-failure-rate:${failureRatio.toFixed(2)}`);
  }

  if (reasons.length === 0) {
    return { harnessId, baseVersion, changed: false, reasons: ["no adjustment needed"] };
  }

  const original = library.load(`${harnessId}@${baseVersion}`).spec;
  const newSpec: Omit<HarnessSpec, "version"> = {
    ...original,
    maxTurns: nextMaxTurns,
    systemTemplate: nextTemplate,
    createdBy: "generated",
  };
  delete (newSpec as Partial<HarnessSpec>).version;
  const saved = library.save(newSpec);
  return {
    harnessId,
    baseVersion,
    changed: true,
    reasons,
    proposed: saved.spec,
    savedVersion: saved.spec.version,
  };
}
