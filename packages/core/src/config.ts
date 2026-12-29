import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { findRepoRoot } from "./util.js";

export interface RepoPaths {
  rootDir: string;
  dataDir: string;
  scoresDir: string;
  modelsScoresPath: string;
  agentsScoresPath: string;
  handoffConfigPath: string;
  calibrationPath: string;
  reportsJsonl: string;
  estimatesJsonl: string;
  tracesDir: string;
  runsDir: string;
  harnessesDir: string;
  modelsConfigPath: string;
  pricingOverridePath: string;
  observedLatencyPath: string;
  scoringConfigPath: string;
  publicBenchmarksDir: string;
  tasksetsDir: string;
}

export function repoPaths(rootDir?: string): RepoPaths {
  const root = path.resolve(rootDir ?? findRepoRoot());
  const dataDir = path.join(root, "data");
  return {
    rootDir: root,
    dataDir,
    scoresDir: path.join(dataDir, "scores"),
    modelsScoresPath: path.join(dataDir, "scores", "models.json"),
    agentsScoresPath: path.join(dataDir, "scores", "agents.json"),
    handoffConfigPath: path.join(root, "handoff.yaml"),
    calibrationPath: path.join(dataDir, "calibration.json"),
    reportsJsonl: path.join(dataDir, "reports.jsonl"),
    estimatesJsonl: path.join(dataDir, "estimates.jsonl"),
    tracesDir: path.join(root, "traces"),
    runsDir: path.join(root, "runs"),
    harnessesDir: path.join(root, "harnesses"),
    modelsConfigPath: path.join(root, "models", "models.yaml"),
    pricingOverridePath: path.join(dataDir, "pricing-override.yaml"),
    observedLatencyPath: path.join(dataDir, "observed-latency.json"),
    scoringConfigPath: path.join(root, "scoring", "scoring.yaml"),
    publicBenchmarksDir: path.join(dataDir, "public-benchmarks"),
    tasksetsDir: path.join(root, "tasksets"),
  };
}

export function loadYamlFile<T = unknown>(filePath: string): T {
  const text = fs.readFileSync(filePath, "utf8");
  return YAML.parse(text) as T;
}

export function dumpYaml(data: unknown): string {
  return YAML.stringify(data, { lineWidth: 120 });
}
