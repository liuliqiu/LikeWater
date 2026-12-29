import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AgentScoreEntry, repoPaths } from "@likewater/core";
import { describe, expect, it } from "vitest";
import { loadAgentScores, resolveAgentScore } from "../src/index.js";

function makeRoot(entries?: unknown): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-agent-score-"));
  if (entries !== undefined) {
    const filePath = repoPaths(root).agentsScoresPath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({ generatedAt: "2026-12-29T00:00:00.000Z", entries }),
    );
  }
  return root;
}

const descriptor = {
  id: "acp-agent",
  kind: "acp" as const,
  capabilities: { tools: true, workspaceWrite: true },
  costModel: { unit: "time" as const, perSecondUsd: 0.001 },
  trust: 0.72,
};

describe("AgentScore loading and cold-start", () => {
  it("repoPaths exposes agentsScoresPath and handoffConfigPath", () => {
    const paths = repoPaths("/tmp/example-root");
    expect(paths.agentsScoresPath).toBe(
      path.join("/tmp/example-root", "data", "scores", "agents.json"),
    );
    expect(paths.handoffConfigPath).toBe(path.join("/tmp/example-root", "handoff.yaml"));
  });

  it("missing agents.json is not an error and resolves to cold-start trust prior (never 0)", () => {
    const root = makeRoot();
    try {
      const loaded = loadAgentScores(root);
      expect(loaded.file).toBeUndefined();
      expect(loaded.entries.size).toBe(0);
      const resolved = resolveAgentScore(descriptor, "code-fix", loaded);
      expect(resolved.source).toBe("cold-start");
      expect(resolved.pSuccess).toBe(0.72);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cold-start without trust uses a conservative 0.5 prior, not 0", () => {
    const resolved = resolveAgentScore({ ...descriptor, trust: undefined }, "code-fix", undefined);
    expect(resolved.source).toBe("cold-start");
    expect(resolved.pSuccess).toBe(0.5);
  });

  it("measured entry overrides trust and is looked up by (targetId, taskClass)", () => {
    const entry: AgentScoreEntry = {
      targetId: "acp-agent",
      taskClass: "code-fix",
      samples: 12,
      successRate: 0.91,
      firstPassRate: 0.8,
      reworkRate: 0.1,
      escalationRate: 0.05,
      costPerSuccessUsd: 0.12,
      p95LatencyMs: 4200,
      source: "measured",
      updatedAt: "2026-12-29T00:00:00.000Z",
    };
    const root = makeRoot([entry]);
    try {
      const loaded = loadAgentScores(root);
      expect(loaded.entries.size).toBe(1);
      const resolved = resolveAgentScore(descriptor, "code-fix", loaded);
      expect(resolved.source).toBe("measured");
      expect(resolved.pSuccess).toBe(0.91);
      expect(resolved.entry?.samples).toBe(12);
      // Different taskClass falls back to cold-start.
      const other = resolveAgentScore(descriptor, "refactor", loaded);
      expect(other.source).toBe("cold-start");
      expect(other.pSuccess).toBe(0.72);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("zero-sample measured entries are ignored (cold-start, not certain failure)", () => {
    const root = makeRoot([
      {
        targetId: "acp-agent",
        taskClass: "code-fix",
        samples: 0,
        successRate: 0,
        source: "measured",
        updatedAt: "2026-12-29T00:00:00.000Z",
      },
    ]);
    try {
      const resolved = resolveAgentScore(descriptor, "code-fix", loadAgentScores(root));
      expect(resolved.source).toBe("cold-start");
      expect(resolved.pSuccess).toBe(0.72);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("static entries are used with source=static; corrupt files are ignored safely", () => {
    const root = makeRoot([
      {
        targetId: "acp-agent",
        taskClass: "code-fix",
        samples: 0,
        successRate: 0.8,
        source: "static",
        updatedAt: "2026-12-29T00:00:00.000Z",
      },
    ]);
    try {
      const resolved = resolveAgentScore(descriptor, "code-fix", loadAgentScores(root));
      expect(resolved.source).toBe("static");
      expect(resolved.pSuccess).toBe(0.8);
      const filePath = repoPaths(root).agentsScoresPath;
      fs.writeFileSync(filePath, "{not json");
      const loaded = loadAgentScores(root);
      expect(loaded.entries.size).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
