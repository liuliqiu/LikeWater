import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runVerifiers } from "@likewater/core";
import { Pipeline } from "@likewater/meta";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { loadTaskset } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-eval-ext-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

/** Stage workspace + verifiers (optionally overlaying solution) and run the real verifiers. */
async function verifyStaged(taskDir: string, withSolution: boolean) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "lw-ext-verify-"));
  try {
    const workspaceDir = path.join(staging, "workspace");
    const verifiersDir = path.join(staging, "verifiers");
    fs.cpSync(path.join(taskDir, "workspace"), workspaceDir, { recursive: true });
    fs.cpSync(path.join(taskDir, "verifiers"), verifiersDir, { recursive: true });
    if (withSolution) {
      fs.cpSync(path.join(taskDir, "solution"), workspaceDir, { recursive: true });
    }
    const { task } = loadTaskset(root, "extended-v1", { tasks: [path.basename(taskDir)] })
      .tasks[0]!;
    return await runVerifiers(task.verifiers, { workspaceDir, runDir: staging });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

describe("taskset extended-v1", () => {
  it("discovers 5 extended tasks with workspaces, solutions and verifiers", () => {
    const taskset = loadTaskset(root, "extended-v1");
    expect(taskset.tasks).toHaveLength(5);
    expect(new Set(taskset.tasks.map((t) => t.task.id)).size).toBe(5);
    const kinds = new Set(taskset.tasks.map((t) => t.task.kind));
    expect(kinds.has("refactor")).toBe(true);
    expect(kinds.has("data-extract")).toBe(true);
    expect(kinds.has("code-fix")).toBe(true);
    for (const entry of taskset.tasks) {
      expect(entry.task.verifiers.length).toBeGreaterThan(0);
      expect(entry.task.difficulty).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(path.join(entry.taskDir, "workspace"))).toBe(true);
      expect(fs.existsSync(path.join(entry.taskDir, "solution"))).toBe(true);
      expect(fs.existsSync(path.join(entry.taskDir, "verifiers"))).toBe(true);
    }
  });

  it("fails on the initial workspace and passes after applying the reference solution", async () => {
    const taskset = loadTaskset(root, "extended-v1");
    for (const entry of taskset.tasks) {
      const initial = await verifyStaged(entry.taskDir, false);
      expect(initial.pass, `${entry.task.id} initial should fail`).toBe(false);
      const solved = await verifyStaged(entry.taskDir, true);
      const failed = solved.checks.filter((check) => !check.pass).map((check) => check.detail);
      expect(solved.pass, `${entry.task.id} solution failures: ${failed.join("; ")}`).toBe(true);
    }
  }, 90000);

  it("all 5 reference solutions pass under FakeModel", async () => {
    const taskset = loadTaskset(root, "extended-v1");
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    for (const entry of taskset.tasks) {
      const result = await pipeline.run({
        task: entry.task,
        taskDir: entry.taskDir,
        reporterMode: "deterministic",
        recompute: false,
      });
      expect(result.outcome, `${entry.task.id} should succeed`).toBe("success");
    }
  }, 120000);
});
