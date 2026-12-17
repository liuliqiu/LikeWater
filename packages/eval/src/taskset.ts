import fs from "node:fs";
import path from "node:path";
import { loadYamlFile, type TaskSpec, TaskSpecSchema } from "@likewater/core";
import { z } from "zod";

export const ContextModeSchema = z.enum(["off", "on"]);
export type ContextMode = z.infer<typeof ContextModeSchema>;

export const MatrixSchema = z.object({
  taskset: z.string().min(1),
  models: z.array(z.string().min(1)).min(1),
  harnesses: z.array(z.string().min(1)).min(1),
  repeats: z.number().int().positive().default(1),
  reporter: z.enum(["auto", "deterministic"]).default("deterministic"),
  /** Optional subset of task ids, useful for smoke/e2e runs. */
  tasks: z.array(z.string()).optional(),
  /** Optional subset of task kinds. */
  taskKinds: z.array(z.string()).optional(),
  /** context_tool modes to evaluate; defaults to ["off"]. */
  contextModes: z.array(ContextModeSchema).min(1).optional(),
});
export type MatrixConfig = z.infer<typeof MatrixSchema>;

export function matrixContextModes(matrix: MatrixConfig): ContextMode[] {
  return matrix.contextModes && matrix.contextModes.length > 0 ? matrix.contextModes : ["off"];
}

export interface TasksetTask {
  task: TaskSpec;
  taskDir: string;
  taskPath: string;
}

export interface TasksetInfo {
  name: string;
  dir: string;
  tasks: TasksetTask[];
}

export function loadMatrix(filePath: string): MatrixConfig {
  const raw = loadYamlFile<unknown>(path.resolve(filePath));
  const parsed = MatrixSchema.parse(raw);
  return { ...parsed, contextModes: matrixContextModes(parsed) };
}

export function loadTaskset(
  rootDir: string,
  name: string,
  options: { tasks?: string[]; taskKinds?: string[] } = {},
): TasksetInfo {
  const dir = path.join(rootDir, "tasksets", name);
  if (!fs.existsSync(dir)) throw new Error(`Taskset not found: ${dir}`);
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const tasks: TasksetTask[] = [];
  for (const entry of entries) {
    const taskPath = path.join(dir, entry, "task.yaml");
    if (!fs.existsSync(taskPath)) continue;
    const task = TaskSpecSchema.parse(loadYamlFile<unknown>(taskPath));
    if (options.tasks && !options.tasks.includes(task.id)) continue;
    if (options.taskKinds && !options.taskKinds.includes(task.kind)) continue;
    tasks.push({ task, taskDir: path.dirname(taskPath), taskPath });
  }
  if (options.tasks) {
    const found = new Set(tasks.map((t) => t.task.id));
    const missing = options.tasks.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new Error(`Tasks not found in taskset ${name}: ${missing.join(", ")}`);
    }
  }
  return { name, dir, tasks };
}
