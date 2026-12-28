import { parseDateBoundary, parseIncludeList, parseSearchFields } from "./text.js";
import {
  SESSION_READ_INCLUDES,
  SESSION_SEARCH_FIELDS,
  type SessionReadInclude,
  SessionSearchError,
  type SessionSearchField,
} from "./types.js";

export interface SessionSearchToolArgs {
  query: string;
  limit?: number;
  fields?: SessionSearchField[];
  since?: string;
  until?: string;
  outcome?: string;
  status?: string;
  model?: string;
  harness?: string;
}

export function parseSessionSearchArgs(args: Record<string, unknown>): SessionSearchToolArgs {
  const queryRaw = args.query;
  if (typeof queryRaw !== "string" || queryRaw.trim().length === 0) {
    throw new SessionSearchError("query is required and must be a non-empty string");
  }
  // Model cannot control scope/workspace paths: silently reject override keys.
  for (const forbidden of ["scope", "workspace", "workspaceDir", "project", "sessionScope"]) {
    if (args[forbidden] !== undefined) {
      throw new SessionSearchError(
        `argument "${forbidden}" is not allowed; scope is determined by the runtime`,
      );
    }
  }
  const out: SessionSearchToolArgs = { query: queryRaw };
  if (args.limit !== undefined) {
    const limit = typeof args.limit === "string" ? Number(args.limit) : args.limit;
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) {
      throw new SessionSearchError("limit must be a positive integer");
    }
    out.limit = Math.floor(limit);
  }
  const fields = parseSearchFields(args.fields ?? args.field);
  if (fields) out.fields = fields;
  const stringArg = (name: string): string | undefined => {
    const value = args[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw new SessionSearchError(`${name} must be a string`);
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const since = stringArg("since");
  if (since) {
    parseDateBoundary(since, "since");
    out.since = since;
  }
  const until = stringArg("until");
  if (until) {
    parseDateBoundary(until, "until");
    out.until = until;
  }
  for (const name of ["outcome", "status", "model", "harness"] as const) {
    const value = stringArg(name);
    if (value) out[name] = value;
  }
  return out;
}

export interface SessionReadToolArgs {
  sessionId: string;
  include?: SessionReadInclude[];
  turnFrom?: number;
  turnTo?: number;
  seqFrom?: number;
  seqTo?: number;
  includeToolOutputs?: boolean;
}

export function parseSessionReadArgs(args: Record<string, unknown>): SessionReadToolArgs {
  const rawId = args.session_id ?? args.sessionId;
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    throw new SessionSearchError("session_id is required");
  }
  const sessionId = rawId.trim();
  if (sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("\0")) {
    throw new SessionSearchError("session_id must be a session id, not a path");
  }
  const out: SessionReadToolArgs = { sessionId };
  for (const forbidden of ["scope", "workspace", "workspaceDir", "project", "path"]) {
    if (args[forbidden] !== undefined) {
      throw new SessionSearchError(
        `argument "${forbidden}" is not allowed; scope is determined by the runtime`,
      );
    }
  }
  const includeRaw = parseIncludeList(args.include);
  if (includeRaw) {
    for (const item of includeRaw) {
      if (!(SESSION_READ_INCLUDES as readonly string[]).includes(item)) {
        throw new SessionSearchError(
          `invalid include "${item}" (expected one of: ${SESSION_READ_INCLUDES.join(", ")})`,
        );
      }
    }
    out.include = includeRaw as SessionReadInclude[];
  }
  const intArg = (name: string, min: number): number | undefined => {
    const value = args[name];
    if (value === undefined || value === null) return undefined;
    const num = typeof value === "string" ? Number(value) : value;
    if (typeof num !== "number" || !Number.isFinite(num) || Math.floor(num) !== num) {
      throw new SessionSearchError(`${name} must be an integer`);
    }
    if (num < min) throw new SessionSearchError(`${name} must be >= ${min}`);
    return num;
  };
  const turnFrom = intArg("turnFrom", 1);
  const turnTo = intArg("turnTo", 1);
  const seqFrom = intArg("seqFrom", 0);
  const seqTo = intArg("seqTo", 0);
  if (turnFrom !== undefined) out.turnFrom = turnFrom;
  if (turnTo !== undefined) out.turnTo = turnTo;
  if (seqFrom !== undefined) out.seqFrom = seqFrom;
  if (seqTo !== undefined) out.seqTo = seqTo;
  if (args.includeToolOutputs !== undefined) {
    if (typeof args.includeToolOutputs !== "boolean") {
      throw new SessionSearchError("includeToolOutputs must be a boolean");
    }
    out.includeToolOutputs = args.includeToolOutputs;
  }
  return out;
}

export { SESSION_READ_INCLUDES, SESSION_SEARCH_FIELDS };
