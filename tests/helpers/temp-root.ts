import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../..");

/** Create an isolated temp repository root with config + tasksets copied in. */
export function createTempRoot(prefix = "lw-test-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const dir of [
    "tasksets",
    "harnesses",
    "models",
    "scoring",
    "tools",
    "data/public-benchmarks",
  ]) {
    const src = path.join(REPO_ROOT, dir);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(root, dir), { recursive: true });
    }
  }
  for (const file of ["context.yaml", "matrix.yaml", "pnpm-workspace.yaml"]) {
    const src = path.join(REPO_ROOT, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(root, file));
  }
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(path.join(root, "traces"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs"), { recursive: true });
  return root;
}

export function cleanupTempRoot(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
}

/** Override meta.mode in a temp root's scoring/scoring.yaml. */
export function setMetaMode(root: string, mode: "fast" | "thorough"): void {
  const file = path.join(root, "scoring", "scoring.yaml");
  const yaml = fs.readFileSync(file, "utf8");
  const updated = yaml.replace(/^(\s*mode:\s*)(fast|thorough)\s*$/m, `$1${mode}`);
  fs.writeFileSync(file, updated, "utf8");
}

/** Override meta.explorationRate in a temp root's scoring/scoring.yaml. */
export function setMetaExplorationRate(root: string, rate: number): void {
  const file = path.join(root, "scoring", "scoring.yaml");
  const yaml = fs.readFileSync(file, "utf8");
  const updated = yaml.replace(/^(\s*explorationRate:\s*)[0-9.]+\s*$/m, `$1${rate}`);
  fs.writeFileSync(file, updated, "utf8");
}

export const REPO_TASK = (taskset: string, id: string) =>
  path.join(REPO_ROOT, "tasksets", taskset, id, "task.yaml");
