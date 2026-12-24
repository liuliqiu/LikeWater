import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dumpYaml, generateTraceId, type TaskSpec, TaskSpecSchema } from "@likewater/core";

export interface TextTaskOptions {
  /** Free-form task description from --text. */
  text: string;
  /** Optional --kind override (defaults to "task"). */
  kind?: string;
  /** Optional --workspace directory used as the workspace fixture. */
  workspaceDir?: string;
  /** Optional side-effect override (default "reversible"). */
  sideEffect?: TaskSpec["sideEffect"];
  /**
   * Optional workspace mode: "copy" (default) copies into runs/<traceId>/workspace;
   * "inPlace" runs directly against `workspaceDir`.
   */
  workspaceMode?: "copy" | "worktree" | "inPlace";
}

/**
 * Build a TaskSpec from a free-form --text description.
 * Defaults: id "text-<stamp>-<rand>", kind "task", sideEffect "reversible"
 * (the run mutates only the isolated run workspace copy, never the caller's files),
 * all tools allowed, no verifiers, empty workspace fixture unless --workspace is given.
 */
export function buildTextTask(options: TextTaskOptions): TaskSpec {
  if (options.text.trim().length === 0) {
    throw new Error("--text requires a non-empty task description");
  }
  const kindRaw = options.kind;
  const kind = kindRaw === undefined ? "task" : kindRaw.trim();
  if (kind.length === 0) {
    throw new Error("Invalid --kind: expected non-empty value");
  }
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

export interface TextTaskContext {
  task: TaskSpec;
  taskDir: string;
}

/**
 * Materialize a --text TaskSpec in a temp directory (task.yaml + empty workspace/).
 * Writing task.yaml keeps session resume working, exactly like a --task run.
 */
export function createTextTaskDir(options: TextTaskOptions): TextTaskContext {
  const task = buildTextTask(options);
  const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-text-task-"));
  fs.mkdirSync(path.join(taskDir, "workspace"), { recursive: true });
  fs.writeFileSync(path.join(taskDir, "task.yaml"), dumpYaml(task), "utf8");
  return { task, taskDir };
}

/**
 * Copy the generated task.yaml next to the run (runs/<traceId>/task.yaml) and point
 * session.json at it, so `likewater run --resume` keeps working after the temp
 * task directory is removed.
 */
export function persistTextTaskDir(taskDir: string, runDir: string): void {
  const source = path.join(taskDir, "task.yaml");
  const target = path.join(runDir, "task.yaml");
  if (!fs.existsSync(source)) return;
  fs.mkdirSync(runDir, { recursive: true });
  fs.copyFileSync(source, target);
  const sessionFile = path.join(runDir, "session.json");
  if (!fs.existsSync(sessionFile)) return;
  const session = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as {
    taskDir?: string;
    [key: string]: unknown;
  };
  session.taskDir = path.resolve(runDir);
  fs.writeFileSync(sessionFile, `${JSON.stringify(session, null, 2)}\n`, "utf8");
}
