import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dumpYaml, generateTraceId, type TaskSpec, TaskSpecSchema } from "@likewater/core";

export interface AcpTextTaskOptions {
  /** Free-form task description. */
  text: string;
  /** Optional kind override (defaults to "acp" for manual delegation). */
  kind?: string;
  /** Optional workspace fixture directory. */
  workspaceDir?: string;
  /** Optional side-effect override (default "reversible"). */
  sideEffect?: TaskSpec["sideEffect"];
}

/**
 * Build a minimal TaskSpec for a manual ACP delegation run. Kept inside
 * @likewater/agents so the CLI compatibility layer does not create a
 * root -> cli dependency.
 */
export function buildAcpTextTask(options: AcpTextTaskOptions): TaskSpec {
  if (options.text.trim().length === 0) {
    throw new Error("--text requires a non-empty task description");
  }
  const kind = options.kind === undefined ? "acp" : options.kind.trim();
  if (kind.length === 0) throw new Error("Invalid --kind: expected non-empty value");
  const task: TaskSpec = {
    id: generateTraceId("text"),
    kind,
    input: options.text,
    sideEffect: options.sideEffect ?? "reversible",
    verifiers: [],
  };
  if (options.workspaceDir !== undefined) {
    if (options.workspaceDir.trim().length === 0) {
      throw new Error("Invalid --workspace: expected directory path");
    }
    task.workspace = path.resolve(options.workspaceDir);
  }
  return TaskSpecSchema.parse(task);
}

/** Materialize a text task into a temp dir (used by handoff/ACP target tests). */
export function createAcpTextTaskDir(options: AcpTextTaskOptions): {
  task: TaskSpec;
  taskDir: string;
} {
  const task = buildAcpTextTask(options);
  const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-acp-task-"));
  fs.mkdirSync(path.join(taskDir, "workspace"), { recursive: true });
  fs.writeFileSync(path.join(taskDir, "task.yaml"), dumpYaml(task), "utf8");
  return { task, taskDir };
}
