import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../..");

/** Create an isolated temp repository root with config + tasksets copied in. */
export function createTempRoot(prefix = "lw-test-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const dir of ["tasksets", "harnesses", "models", "scoring", "data/public-benchmarks"]) {
    const src = path.join(REPO_ROOT, dir);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(root, dir), { recursive: true });
    }
  }
  for (const file of ["matrix.yaml", "pnpm-workspace.yaml"]) {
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

export const REPO_TASK = (taskset: string, id: string) =>
  path.join(REPO_ROOT, "tasksets", taskset, id, "task.yaml");
