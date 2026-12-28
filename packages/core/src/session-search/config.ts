import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadYamlFile } from "../config.js";
import {
  DEFAULT_SESSION_SEARCH_CONFIG,
  type SessionSearchConfig,
  SessionSearchError,
} from "./types.js";

const SessionSearchConfigSchema = z.object({
  enabled: z.boolean(),
  scope: z.enum(["workspace", "all"]),
  indexToolResults: z.boolean(),
  maxResults: z.number().int().positive(),
  maxLimit: z.number().int().positive(),
  snippetChars: z.number().int().positive(),
  queryWaitMs: z.number().int().nonnegative(),
  maxMessageBytes: z.number().int().positive(),
  maxToolResultBytes: z.number().int().positive(),
});

export const PartialSessionSearchConfigSchema = z.object({
  sessionSearch: SessionSearchConfigSchema.partial().optional(),
});

function envBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function envInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.floor(parsed);
}

/** Load `<rootDir>/session-search.yaml` (optional) merged over defaults. */
export function loadSessionSearchConfigFile(rootDir?: string): Partial<SessionSearchConfig> {
  if (!rootDir) return {};
  const file = path.join(path.resolve(rootDir), "session-search.yaml");
  if (!fs.existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = loadYamlFile<unknown>(file);
  } catch (error) {
    throw new SessionSearchError(`Failed to parse ${file}: ${(error as Error).message}`);
  }
  if (raw === null || raw === undefined) return {};
  const parsed = PartialSessionSearchConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SessionSearchError(
      `Invalid ${file}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
    );
  }
  const section = parsed.data.sessionSearch;
  if (!section) return {};
  const out: Partial<SessionSearchConfig> = {};
  for (const [key, value] of Object.entries(section)) {
    if (value !== undefined) {
      (out as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}

/** Environment variable overrides applied on top of file/default config. */
export function sessionSearchConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Partial<SessionSearchConfig> {
  const out: Partial<SessionSearchConfig> = {};
  const enabled = envBool(env.LW_SESSION_SEARCH);
  if (enabled !== undefined) out.enabled = enabled;
  const scopeRaw = env.LW_SESSION_SEARCH_SCOPE?.trim().toLowerCase();
  if (scopeRaw === "workspace" || scopeRaw === "all") out.scope = scopeRaw;
  const indexToolResults = envBool(env.LW_SESSION_SEARCH_INDEX_TOOL_RESULTS);
  if (indexToolResults !== undefined) out.indexToolResults = indexToolResults;
  const maxResults = envInt(env.LW_SESSION_SEARCH_MAX_RESULTS);
  if (maxResults !== undefined && maxResults > 0) out.maxResults = maxResults;
  const maxLimit = envInt(env.LW_SESSION_SEARCH_MAX_LIMIT);
  if (maxLimit !== undefined && maxLimit > 0) out.maxLimit = maxLimit;
  const snippetChars = envInt(env.LW_SESSION_SEARCH_SNIPPET_CHARS);
  if (snippetChars !== undefined && snippetChars > 0) out.snippetChars = snippetChars;
  const queryWaitMs = envInt(env.LW_SESSION_SEARCH_QUERY_WAIT_MS);
  if (queryWaitMs !== undefined && queryWaitMs >= 0) out.queryWaitMs = queryWaitMs;
  const maxMessageBytes = envInt(env.LW_SESSION_SEARCH_MAX_MESSAGE_BYTES);
  if (maxMessageBytes !== undefined && maxMessageBytes > 0) {
    out.maxMessageBytes = maxMessageBytes;
  }
  const maxToolResultBytes = envInt(env.LW_SESSION_SEARCH_MAX_TOOL_RESULT_BYTES);
  if (maxToolResultBytes !== undefined && maxToolResultBytes > 0) {
    out.maxToolResultBytes = maxToolResultBytes;
  }
  return out;
}

/** Resolve final session search config: defaults < session-search.yaml < env < explicit override. */
export function resolveSessionSearchConfig(
  rootDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  override?: Partial<SessionSearchConfig>,
): SessionSearchConfig {
  const merged: SessionSearchConfig = {
    ...DEFAULT_SESSION_SEARCH_CONFIG,
    ...loadSessionSearchConfigFile(rootDir),
    ...sessionSearchConfigFromEnv(env),
    ...(override ?? {}),
  };
  const parsed = SessionSearchConfigSchema.safeParse(merged);
  if (!parsed.success) {
    throw new SessionSearchError(
      `Invalid session search config: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
    );
  }
  if (parsed.data.maxLimit < 1) throw new SessionSearchError("maxLimit must be >= 1");
  return parsed.data;
}
