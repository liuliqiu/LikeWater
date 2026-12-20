import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadYamlFile } from "./config.js";
import type { ShellResult } from "./exec.js";

/** Requested run_command isolation backend. */
export const IsolationModeSchema = z.enum(["none", "container"]);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

/** Actual isolation used for a single tool call (recorded in results and traces). */
export const EffectiveIsolationSchema = z.enum(["none", "container", "fallback"]);
export type EffectiveIsolation = z.infer<typeof EffectiveIsolationSchema>;

/** What to do when container isolation is requested but Docker is unavailable. */
export const IsolationFallbackSchema = z.enum(["error", "local"]);
export type IsolationFallback = z.infer<typeof IsolationFallbackSchema>;

export const IsolationNetworkSchema = z.enum(["none", "bridge", "host"]);
export type IsolationNetwork = z.infer<typeof IsolationNetworkSchema>;

const IsolationConfigShape = {
  mode: IsolationModeSchema,
  /** Docker image used for container runs (must exist locally or be pullable). */
  image: z.string().min(1),
  /** Container network; "none" (default) disables all networking. */
  network: IsolationNetworkSchema,
  /** Memory limit passed to `docker run --memory`. */
  memory: z.string().min(1),
  /** CPU limit passed to `docker run --cpus`. */
  cpus: z.number().positive(),
  /** Process limit passed to `docker run --pids-limit`. */
  pidsLimit: z.number().int().positive(),
  /** Container user (`--user`); set to "" to use the image default. */
  user: z.string(),
  /** Docker availability probe timeout (ms). */
  probeTimeoutMs: z.number().int().positive(),
  /** Behavior when mode=container but Docker/image is unavailable. */
  fallback: IsolationFallbackSchema,
};

/** Root isolation config (strict: unknown fields rejected). */
export const IsolationConfigSchema = z.object(IsolationConfigShape).strict();
export type IsolationConfig = z.infer<typeof IsolationConfigSchema>;

/** Partial override accepted in `isolation.yaml`, `task.yaml` and resolution helpers. */
export const PartialIsolationConfigSchema = z.object(IsolationConfigShape).partial().strict();
export type PartialIsolationConfig = z.infer<typeof PartialIsolationConfigSchema>;

/** task.yaml `isolation` field: either a bare mode string or a partial config object. */
export const TaskIsolationSchema = z.union([IsolationModeSchema, PartialIsolationConfigSchema]);
export type TaskIsolation = z.infer<typeof TaskIsolationSchema>;

export const DEFAULT_ISOLATION_CONFIG: IsolationConfig = {
  mode: "none",
  image: "node:22",
  network: "none",
  memory: "1g",
  cpus: 1,
  pidsLimit: 256,
  user: "node",
  probeTimeoutMs: 5000,
  fallback: "error",
};

/** Validate a CLI/env isolation mode string. */
export function parseIsolationMode(value: string): IsolationMode {
  const parsed = IsolationModeSchema.safeParse(value.trim());
  if (!parsed.success) {
    throw new Error(`Invalid isolation mode: ${value} (expected none|container)`);
  }
  return parsed.data;
}

/** Read `LW_ISOLATION` from an environment map; undefined when unset/empty. */
export function isolationModeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): IsolationMode | undefined {
  const raw = env.LW_ISOLATION?.trim();
  if (!raw) return undefined;
  return parseIsolationMode(raw);
}

/**
 * Merge config layers and apply defaults. Later layers win per field:
 * built-in defaults → root isolation.yaml → task.yaml isolation → explicit mode override.
 */
export function mergeIsolationConfig(
  base: PartialIsolationConfig = {},
  override: PartialIsolationConfig = {},
): IsolationConfig {
  const baseValidated = PartialIsolationConfigSchema.parse(base ?? {});
  const overrideValidated = PartialIsolationConfigSchema.parse(override ?? {});
  return IsolationConfigSchema.parse({
    ...DEFAULT_ISOLATION_CONFIG,
    ...baseValidated,
    ...overrideValidated,
  });
}

/** Normalize the task.yaml `isolation` field into a partial config override. */
export function taskIsolationOverride(
  taskIsolation: TaskIsolation | undefined,
): PartialIsolationConfig {
  if (taskIsolation === undefined) return {};
  if (typeof taskIsolation === "string") return { mode: taskIsolation };
  return taskIsolation;
}

/**
 * Resolve the effective isolation config.
 * Priority (highest wins): modeOverride (CLI `--isolation` / env `LW_ISOLATION`)
 * > task.yaml `isolation` > root `isolation.yaml` > built-in defaults.
 */
export function resolveIsolationConfig(input: {
  root?: PartialIsolationConfig;
  task?: TaskIsolation;
  modeOverride?: IsolationMode | string;
}): IsolationConfig {
  const root = input.root ?? {};
  const taskOverride = taskIsolationOverride(input.task);
  const modeOverride =
    input.modeOverride !== undefined
      ? { mode: parseIsolationMode(String(input.modeOverride)) }
      : {};
  return mergeIsolationConfig(mergeIsolationConfig({}, root), { ...taskOverride, ...modeOverride });
}

/** Read `<rootDir>/isolation.yaml` (missing file means built-in defaults). */
export function loadIsolationConfig(rootDir: string): IsolationConfig {
  const filePath = path.join(rootDir, "isolation.yaml");
  if (!fs.existsSync(filePath)) return mergeIsolationConfig({}, {});
  const raw = loadYamlFile<unknown>(filePath);
  const parsed = PartialIsolationConfigSchema.parse(raw ?? {});
  return mergeIsolationConfig(parsed, {});
}

/** Build a unique-ish container name so timeouts can `docker rm -f` the container. */
export function makeContainerName(): string {
  const rand = crypto.randomBytes(4).toString("hex");
  return `likewater-${process.pid}-${rand}`;
}

/**
 * Build the `docker run` argv for a container-isolated command. Host secrets are
 * not forwarded; only HOME/LANG are set inside the container. The workspace is
 * bind-mounted at /workspace (same absolute path as cwd `/workspace`).
 */
export function buildDockerArgs(
  config: IsolationConfig,
  workspaceDir: string,
  cmd: string,
  containerName: string,
): string[] {
  const workspaceAbs = path.resolve(workspaceDir);
  const args = [
    "run",
    "--rm",
    "--name",
    containerName,
    "--network",
    config.network,
    "-v",
    `${workspaceAbs}:/workspace`,
    "-w",
    "/workspace",
    "--memory",
    config.memory,
    "--cpus",
    String(config.cpus),
    "--pids-limit",
    String(config.pidsLimit),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
  ];
  if (config.user.trim().length > 0) args.push("--user", config.user.trim());
  args.push("-e", "HOME=/tmp", "-e", "LANG=C.UTF-8", config.image, "sh", "-c", cmd);
  return args;
}

export type ProcessRunner = (
  file: string,
  args: string[],
  options: {
    cwd: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    maxOutputBytes?: number;
  },
) => Promise<ShellResult>;

export interface DockerProbeResult {
  ok: boolean;
  reason?: string;
}

function summarizeProbeFailure(result: ShellResult, fallback: string): string {
  if (result.timedOut) return `${fallback} (probe timed out)`;
  const detail = (result.stderr || result.stdout).trim().split("\n")[0];
  return detail ? `${fallback}: ${detail}` : fallback;
}

/**
 * Probe Docker availability (`docker version`) and local image presence
 * (`docker image inspect`). Never throws; returns a clear reason on failure.
 */
export async function probeDocker(
  config: IsolationConfig,
  runner: ProcessRunner,
  cwd: string,
): Promise<DockerProbeResult> {
  let version: ShellResult;
  try {
    version = await runner("docker", ["version", "--format", "{{.Server.Version}}"], {
      cwd,
      timeoutMs: config.probeTimeoutMs,
      maxOutputBytes: 4096,
    });
  } catch (error) {
    return { ok: false, reason: `docker unavailable: ${(error as Error).message}` };
  }
  if (!version.ok) {
    return { ok: false, reason: summarizeProbeFailure(version, "docker unavailable") };
  }
  let image: ShellResult;
  try {
    image = await runner("docker", ["image", "inspect", "--format", "{{.Id}}", config.image], {
      cwd,
      timeoutMs: config.probeTimeoutMs,
      maxOutputBytes: 4096,
    });
  } catch (error) {
    return {
      ok: false,
      reason: `docker image probe failed for ${config.image}: ${(error as Error).message}`,
    };
  }
  if (!image.ok) {
    return {
      ok: false,
      reason: summarizeProbeFailure(image, `docker image not found: ${config.image}`),
    };
  }
  return { ok: true };
}
