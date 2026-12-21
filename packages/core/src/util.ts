import fs from "node:fs";
import path from "node:path";

export function nowIso(): string {
  return new Date().toISOString();
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJsonFile<T = unknown>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

export function writeJsonFile(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

/** Write JSON via a temp file + rename so readers never observe partial content. */
export function writeJsonFileAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function writeTextFile(filePath: string, data: string): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, data, "utf8");
}

export function appendJsonl(filePath: string, row: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, `${JSON.stringify(row)}\n`, "utf8");
}

export function readJsonl<T = unknown>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const out: T[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as T);
  }
  return out;
}

export interface ResolveRootOptions {
  /** Explicit root flag value (highest priority). */
  root?: string;
  /** Starting directory for root discovery (default: process.cwd()). */
  cwd?: string;
  /** Environment used for LW_ROOT lookup (default: process.env). */
  env?: NodeJS.ProcessEnv;
}

const PROJECT_DIR_NAME = ".likewater";

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Normalize a directory into the LikeWater root that holds config/resources.
 * If the directory is an initialized project (contains `.likewater/`) and does
 * not itself hold a LikeWater root (models/models.yaml), the `.likewater`
 * subdirectory is the effective root.
 */
export function normalizeRootDir(dir: string): string {
  const resolved = path.resolve(dir);
  const projectDir = path.join(resolved, PROJECT_DIR_NAME);
  if (isDirectory(projectDir) && !fs.existsSync(path.join(resolved, "models", "models.yaml"))) {
    return projectDir;
  }
  return resolved;
}

/**
 * Resolve the LikeWater root in priority order:
 * explicit --root > LW_ROOT > nearest ancestor with `.likewater/` or
 * `models/models.yaml` (legacy: `pnpm-workspace.yaml`) > cwd.
 */
export function resolveRootDir(options: ResolveRootOptions = {}): string {
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const explicit = options.root?.trim();
  if (explicit) return normalizeRootDir(path.resolve(cwd, explicit));
  const envRoot = env.LW_ROOT?.trim();
  if (envRoot) return normalizeRootDir(path.resolve(cwd, envRoot));
  return discoverRootDirUpwards(cwd) ?? cwd;
}

/**
 * Walk up from `cwd` looking for a LikeWater root (`.likewater/`,
 * `models/models.yaml`, or legacy `pnpm-workspace.yaml`). Returns undefined
 * when no ancestor looks like a LikeWater root.
 */
export function discoverRootDirUpwards(cwd: string): string | undefined {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 40; i++) {
    const projectDir = path.join(dir, PROJECT_DIR_NAME);
    if (isDirectory(projectDir)) return projectDir;
    if (fs.existsSync(path.join(dir, "models", "models.yaml"))) return dir;
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export function findRepoRoot(startDir = process.cwd()): string {
  return resolveRootDir({ cwd: startDir });
}

/** Coerce a possibly missing/null token count into a finite non-negative number. */
export function toTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function round(value: number, digits = 6): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[Math.max(0, index)] ?? 0;
}

export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

export function safeDivide(numerator: number, denominator: number, fallback = 0): number {
  if (denominator === 0) return fallback;
  return numerator / denominator;
}

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`;
}

export function getByPath(value: unknown, dottedPath: string): unknown {
  const parts = dottedPath.split(".").filter((p) => p.length > 0);
  let current: unknown = value;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const idx = Number(part);
      if (!Number.isInteger(idx)) return undefined;
      current = current[idx];
    } else if (typeof current === "object") {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao).sort();
    const bk = Object.keys(bo).sort();
    if (ak.length !== bk.length) return false;
    if (!ak.every((k, i) => k === bk[i])) return false;
    return ak.every((k) => deepEqual(ao[k], bo[k]));
  }
  return false;
}
