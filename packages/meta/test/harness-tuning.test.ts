import fs from "node:fs";
import path from "node:path";
import { HarnessLibrary } from "@likewater/harness";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { proposeHarnessTuning } from "../src/index.js";

const ESTIMATE = {
  difficulty: 3 as const,
  risk: "medium" as const,
  verifiability: "objective" as const,
  expectedTurns: 4,
  neededCapabilities: ["tools"],
  expectedCostUsd: 0.01,
  expectedLatencyMs: 1000,
  confidence: 0.5,
  reasons: ["test"],
};

function report(overrides: {
  harnessId?: string;
  outcome?: "success" | "escalated-success" | "failed" | "aborted" | "human";
  attribution?: string[];
  traceId?: string;
}) {
  return {
    traceId: overrides.traceId ?? `tr-${Math.random().toString(16).slice(2)}`,
    taskId: "task-1",
    taskClass: "code-fix",
    modelId: "strong-a",
    harnessId: overrides.harnessId ?? "execute-medium",
    outcome: overrides.outcome ?? "success",
    estimate: ESTIMATE,
    actual: {
      turns: 3,
      toolCalls: 2,
      toolFailures: 0,
      verificationsPassed: 1,
      verificationsFailed: 0,
      escalations: 0,
      costUsd: 0.01,
      latencyMs: 1000,
    },
    observedDifficulty: 3,
    calibration: { difficultyError: 0, costRatio: 1, latencyRatio: 1 },
    attribution: overrides.attribution ?? [],
    recommendations: [],
  };
}

function writeReports(root: string, rows: unknown[]): void {
  fs.writeFileSync(
    path.join(root, "data", "reports.jsonl"),
    `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
  );
}

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-harness-tuning-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("harness tuning", () => {
  it("extends maxTurns after repeated turns-exhausted reports and keeps old version", async () => {
    const library = new HarnessLibrary({ dir: path.join(root, "harnesses") });
    const original = library.save({
      id: "tune-target",
      level: "medium",
      systemTemplate:
        "You are a careful agent.\nGoal: {{input}}\nWorkspace: {{workspace}}\nTools: {{tools}}\nAcceptance: {{acceptance}}",
      tools: { allow: [] },
      maxTurns: 20,
      createdBy: "hand",
    }).spec;
    const oldFile = path.join(root, "harnesses", `tune-target@${original.version}.yaml`);
    const oldContent = fs.readFileSync(oldFile, "utf8");
    const expectedMaxTurns = Math.min(100, original.maxTurns + 10);

    writeReports(root, [
      report({ harnessId: "tune-target", outcome: "failed", attribution: ["turns-exhausted"] }),
      report({ harnessId: "tune-target", outcome: "failed", attribution: ["turns-exhausted"] }),
    ]);

    const proposal = await proposeHarnessTuning({ rootDir: root, harnessId: "tune-target" });
    expect(proposal.changed).toBe(true);
    expect(proposal.reasons).toContain("turns-exhausted:2");
    expect(proposal.savedVersion).toBe(original.version + 1);
    expect(proposal.savedVersion).toBe(2);
    expect(proposal.proposed?.maxTurns).toBe(expectedMaxTurns);
    expect(expectedMaxTurns).toBe(30);

    const saved = library.load(`tune-target@${proposal.savedVersion}`);
    expect(saved.spec.maxTurns).toBe(expectedMaxTurns);
    expect(fs.existsSync(oldFile)).toBe(true);
    expect(fs.readFileSync(oldFile, "utf8")).toBe(oldContent);
  });

  it("can raise maxTurns up to the 100 cap", async () => {
    const library = new HarnessLibrary({ dir: path.join(root, "harnesses") });
    library.save({
      id: "tune-cap",
      level: "medium",
      systemTemplate:
        "You are a careful agent.\nGoal: {{input}}\nWorkspace: {{workspace}}\nTools: {{tools}}\nAcceptance: {{acceptance}}",
      tools: { allow: [] },
      maxTurns: 95,
      createdBy: "hand",
    });

    writeReports(root, [
      report({ harnessId: "tune-cap", outcome: "failed", attribution: ["turns-exhausted"] }),
      report({ harnessId: "tune-cap", outcome: "failed", attribution: ["turns-exhausted"] }),
    ]);

    const proposal = await proposeHarnessTuning({ rootDir: root, harnessId: "tune-cap" });
    expect(proposal.changed).toBe(true);
    expect(proposal.proposed?.maxTurns).toBe(100);
    expect(library.load("tune-cap@2").spec.maxTurns).toBe(100);
  });

  it("appends a tool-failure hint after repeated tool-failure reports", async () => {
    writeReports(root, [
      report({ outcome: "success", attribution: ["tool-failures>0"] }),
      report({ outcome: "success", attribution: ["tool-failures>0"] }),
      report({ outcome: "success", attribution: ["tool-failures>0"] }),
    ]);

    const proposal = await proposeHarnessTuning({ rootDir: root, harnessId: "execute-medium" });
    expect(proposal.changed).toBe(true);
    expect(proposal.reasons).toContain("tool-failures:3");
    expect(proposal.proposed?.systemTemplate.toLowerCase()).toContain("tool failures");
  });

  it("does nothing when there are no reports", async () => {
    const library = new HarnessLibrary({ dir: path.join(root, "harnesses") });
    const before = library.list().filter((e) => e.id === "execute-medium").length;

    const missing = await proposeHarnessTuning({ rootDir: root, harnessId: "execute-medium" });
    expect(missing.changed).toBe(false);
    expect(missing.reasons).toEqual(["no reports"]);

    writeReports(root, []);
    const empty = await proposeHarnessTuning({ rootDir: root, harnessId: "execute-medium" });
    expect(empty.changed).toBe(false);
    expect(empty.reasons).toEqual(["no reports"]);

    const after = library.list().filter((e) => e.id === "execute-medium").length;
    expect(after).toBe(before);
  });

  it("does nothing when reports are clean", async () => {
    writeReports(root, [
      report({ outcome: "success" }),
      report({ outcome: "success" }),
      report({ outcome: "success" }),
    ]);

    const proposal = await proposeHarnessTuning({ rootDir: root, harnessId: "execute-medium" });
    expect(proposal.changed).toBe(false);
    expect(proposal.reasons).toEqual(["no adjustment needed"]);
    expect(proposal.savedVersion).toBeUndefined();

    const versions = fs
      .readdirSync(path.join(root, "harnesses"))
      .filter((file) => file.startsWith("execute-medium@"));
    expect(versions).toEqual(["execute-medium@1.yaml"]);
  });
});
