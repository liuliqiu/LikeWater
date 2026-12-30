import { type A2AAuthConfig, checkCardSecurityRequirements } from "./auth.js";
import { A2A_JSONRPC_BINDING, A2A_PROTOCOL_VERSION, isRecord } from "./types.js";

const AGENT_CARD_WELL_KNOWN_PATH = "/.well-known/agent-card.json";
const DEFAULT_CARD_TTL_MS = 300_000;

export type A2ACardErrorKind = "config" | "http" | "auth" | "protocol" | "unsupported";

export class A2ACardError extends Error {
  readonly kind: A2ACardErrorKind;
  constructor(kind: A2ACardErrorKind, message: string) {
    super(message);
    this.name = "A2ACardError";
    this.kind = kind;
  }
}

export interface A2ASupportedInterface {
  url: string;
  protocolBinding: string;
  protocolVersion: string;
  tenant?: string;
}

export interface A2AAgentCard {
  name: string;
  description?: string;
  version?: string;
  /** All declared interfaces (recorded for diagnostics/selection). */
  supportedInterfaces: A2ASupportedInterface[];
  capabilities: {
    streaming: boolean;
    pushNotifications?: boolean;
    stateTransitionHistory?: boolean;
    extendedAgentCard?: boolean;
    extensions: Array<{ uri: string; description?: string; required?: boolean }>;
  };
  skills: Array<{ id?: string; name?: string; description?: string; tags?: string[] }>;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  securitySchemes?: Record<string, unknown>;
  security?: unknown[];
  raw: Record<string, unknown>;
}

export interface AgentCardSelection {
  card: A2AAgentCard;
  /** Selected compatible JSON-RPC interface (A2A 1.0). */
  iface: A2ASupportedInterface;
  /** All compatible JSON-RPC 1.x interfaces found. */
  candidates: A2ASupportedInterface[];
}

/**
 * Validate that a configured Agent Card URL is safe to fetch.
 * Only http/https; plain http is allowed only for loopback hosts AND only when
 * the caller explicitly opted in (`allowInsecureLocalhost`). file:// etc. are
 * rejected.
 */
export function validateAgentCardUrl(
  rawUrl: string,
  options: { allowInsecureLocalhost?: boolean } = {},
): { ok: true; url: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `invalid agentCardUrl: ${rawUrl}` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      ok: false,
      reason: `unsupported agentCardUrl scheme "${parsed.protocol}" (only http/https allowed)`,
    };
  }
  if (parsed.protocol === "http:") {
    const loopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]";
    if (!loopback) {
      return {
        ok: false,
        reason: `insecure agentCardUrl scheme "http:" is only allowed for localhost/127.0.0.1 with allowInsecureLocalhost=true (TLS required)`,
      };
    }
    if (!options.allowInsecureLocalhost) {
      return {
        ok: false,
        reason:
          'insecure agentCardUrl scheme "http:" requires allowInsecureLocalhost=true for local testing (TLS required)',
      };
    }
  }
  return { ok: true, url: parsed.toString() };
}

/** Resolve a configured Agent Card URL (base URL -> /.well-known/agent-card.json). */
export function resolveAgentCardUrl(
  rawUrl: string,
  options: { allowInsecureLocalhost?: boolean } = {},
): string {
  const validated = validateAgentCardUrl(rawUrl, options);
  if (!validated.ok) throw new A2ACardError("config", validated.reason);
  const parsed = new URL(validated.url);
  const path = parsed.pathname;
  const looksExplicit =
    path.endsWith(".json") ||
    path.endsWith(AGENT_CARD_WELL_KNOWN_PATH) ||
    path.includes("/.well-known/");
  if (!looksExplicit) {
    parsed.pathname = `${path.replace(/\/+$/, "")}${AGENT_CARD_WELL_KNOWN_PATH}`;
  }
  return parsed.toString();
}

function parseProtocolVersion(value: string): { major: number; minor: number } | undefined {
  const match = /^(\d+)(?:\.(\d+))?(?:\.\d+)?$/.exec(value.trim());
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2] ?? "0") };
}

/** A2A 1.0 compatibility: same major (1), minor 0 (accept 1 / 1.0 / 1.0.x). */
export function isA2A10CompatibleVersion(version: string): boolean {
  const parsed = parseProtocolVersion(version);
  return parsed !== undefined && parsed.major === 1 && parsed.minor === 0;
}

export function parseAgentCard(raw: unknown): A2AAgentCard {
  if (!isRecord(raw)) {
    throw new A2ACardError("protocol", "Agent Card must be a JSON object");
  }
  const name = typeof raw.name === "string" && raw.name.length > 0 ? raw.name : undefined;
  if (!name) throw new A2ACardError("protocol", "Agent Card is missing required field: name");

  const rawInterfaces = raw.supportedInterfaces;
  if (!Array.isArray(rawInterfaces)) {
    throw new A2ACardError(
      "protocol",
      "Agent Card is missing supportedInterfaces (A2A v1.0 required; v0.3 top-level url/protocolVersion is not supported)",
    );
  }
  const supportedInterfaces: A2ASupportedInterface[] = [];
  for (const entry of rawInterfaces) {
    if (!isRecord(entry)) continue;
    const url = typeof entry.url === "string" ? entry.url : undefined;
    const protocolBinding =
      typeof entry.protocolBinding === "string" ? entry.protocolBinding : undefined;
    const protocolVersion =
      typeof entry.protocolVersion === "string" ? entry.protocolVersion : undefined;
    if (!url || !protocolBinding || !protocolVersion) continue;
    supportedInterfaces.push({
      url,
      protocolBinding,
      protocolVersion,
      ...(typeof entry.tenant === "string" ? { tenant: entry.tenant } : {}),
    });
  }
  if (supportedInterfaces.length === 0) {
    throw new A2ACardError(
      "protocol",
      "Agent Card supportedInterfaces contains no usable interface declarations",
    );
  }

  const caps = isRecord(raw.capabilities) ? raw.capabilities : {};
  const rawExtensions = Array.isArray(caps.extensions)
    ? caps.extensions
    : Array.isArray(raw.extensions)
      ? raw.extensions
      : [];
  const extensions = rawExtensions
    .filter(isRecord)
    .map((ext) => ({
      uri: typeof ext.uri === "string" ? ext.uri : "",
      ...(typeof ext.description === "string" ? { description: ext.description } : {}),
      ...(typeof ext.required === "boolean" ? { required: ext.required } : {}),
    }))
    .filter((ext) => ext.uri.length > 0);

  const skills = Array.isArray(raw.skills)
    ? raw.skills.filter(isRecord).map((skill) => ({
        ...(typeof skill.id === "string" ? { id: skill.id } : {}),
        ...(typeof skill.name === "string" ? { name: skill.name } : {}),
        ...(typeof skill.description === "string" ? { description: skill.description } : {}),
        ...(Array.isArray(skill.tags)
          ? { tags: skill.tags.filter((t): t is string => typeof t === "string") }
          : {}),
      }))
    : [];

  return {
    name,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(typeof raw.version === "string" ? { version: raw.version } : {}),
    supportedInterfaces,
    capabilities: {
      streaming: caps.streaming === true,
      ...(typeof caps.pushNotifications === "boolean"
        ? { pushNotifications: caps.pushNotifications }
        : {}),
      ...(typeof caps.stateTransitionHistory === "boolean"
        ? { stateTransitionHistory: caps.stateTransitionHistory }
        : {}),
      ...(typeof caps.extendedAgentCard === "boolean"
        ? { extendedAgentCard: caps.extendedAgentCard }
        : {}),
      extensions,
    },
    skills,
    ...(Array.isArray(raw.defaultInputModes)
      ? {
          defaultInputModes: raw.defaultInputModes.filter(
            (m): m is string => typeof m === "string",
          ),
        }
      : {}),
    ...(Array.isArray(raw.defaultOutputModes)
      ? {
          defaultOutputModes: raw.defaultOutputModes.filter(
            (m): m is string => typeof m === "string",
          ),
        }
      : {}),
    ...(isRecord(raw.securitySchemes) ? { securitySchemes: raw.securitySchemes } : {}),
    ...(Array.isArray(raw.security) ? { security: raw.security } : {}),
    raw,
  };
}

export interface SelectInterfaceResult {
  ok: boolean;
  selection?: AgentCardSelection;
  /** Human-readable reasons why the card/interface is unusable. */
  reasons: string[];
  /** Diagnostics for every declared interface. */
  evaluated: Array<{
    url: string;
    protocolBinding: string;
    protocolVersion: string;
    compatible: boolean;
    reason?: string;
  }>;
}

/**
 * Choose a compatible JSON-RPC + A2A 1.0 interface. gRPC / HTTP+JSON bindings
 * are NOT implemented; when only those exist the target is unavailable.
 */
export function selectJsonRpcInterface(card: A2AAgentCard): SelectInterfaceResult {
  const evaluated: SelectInterfaceResult["evaluated"] = [];
  const candidates: A2ASupportedInterface[] = [];
  for (const iface of card.supportedInterfaces) {
    const bindingOk =
      iface.protocolBinding.trim().toUpperCase() === A2A_JSONRPC_BINDING.toUpperCase();
    const versionOk = isA2A10CompatibleVersion(iface.protocolVersion);
    if (!bindingOk) {
      evaluated.push({
        url: iface.url,
        protocolBinding: iface.protocolBinding,
        protocolVersion: iface.protocolVersion,
        compatible: false,
        reason: `binding ${iface.protocolBinding} not implemented (only JSONRPC selected; gRPC/HTTP+JSON unsupported)`,
      });
      continue;
    }
    if (!versionOk) {
      evaluated.push({
        url: iface.url,
        protocolBinding: iface.protocolBinding,
        protocolVersion: iface.protocolVersion,
        compatible: false,
        reason: `protocolVersion ${iface.protocolVersion} not compatible with A2A ${A2A_PROTOCOL_VERSION}`,
      });
      continue;
    }
    evaluated.push({
      url: iface.url,
      protocolBinding: iface.protocolBinding,
      protocolVersion: iface.protocolVersion,
      compatible: true,
    });
    candidates.push(iface);
  }
  if (candidates.length === 0) {
    const detail = evaluated
      .map((ev) => `${ev.protocolBinding}@${ev.protocolVersion} (${ev.reason})`)
      .join("; ");
    return {
      ok: false,
      reasons: [
        `no compatible A2A ${A2A_PROTOCOL_VERSION} JSONRPC interface declared in Agent Card${detail ? `: ${detail}` : ""}`,
      ],
      evaluated,
    };
  }
  return {
    ok: true,
    selection: { card, iface: candidates[0]!, candidates },
    reasons: [],
    evaluated,
  };
}

/** Validate card-level capabilities/extensions/security for LikeWater support. */
export function validateCardSupport(input: {
  card: A2AAgentCard;
  supportedExtensions?: readonly string[];
  configuredAuth?: A2AAuthConfig;
}): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const supportedExtensions = new Set(input.supportedExtensions ?? []);
  for (const ext of input.card.capabilities.extensions) {
    if (ext.required === true && !supportedExtensions.has(ext.uri)) {
      reasons.push(
        `required extension not supported by LikeWater: ${ext.uri} (supported: ${
          [...supportedExtensions].join(", ") || "(none)"
        })`,
      );
    }
  }
  const security = checkCardSecurityRequirements({
    ...(input.card.securitySchemes ? { securitySchemes: input.card.securitySchemes } : {}),
    ...(input.card.security ? { securityRequirements: input.card.security } : {}),
    ...(input.configuredAuth ? { configuredAuth: input.configuredAuth } : {}),
  });
  reasons.push(...security.reasons);
  return { ok: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Card cache + fetch
// ---------------------------------------------------------------------------

interface CardCacheEntry {
  fetchedAt: number;
  selection: AgentCardSelection;
}

const cardCache = new Map<string, CardCacheEntry>();

export function clearAgentCardCache(): void {
  cardCache.clear();
}

export interface FetchAgentCardOptions {
  /** Full or base Agent Card URL. */
  agentCardUrl: string;
  allowInsecureLocalhost?: boolean;
  cacheTtlMs?: number;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Override for tests (defaults to global fetch). */
  fetchImpl?: typeof fetch;
  /** Skip cache (force refresh). */
  forceRefresh?: boolean;
}

export interface FetchAgentCardResult extends AgentCardSelection {
  /** Interfaces that were declared but not compatible (diagnostics). */
  rejectedInterfaces: SelectInterfaceResult["evaluated"];
  /** Cache status for the caller's logs/diagnostics. */
  cached: boolean;
}

async function fetchCardRaw(
  url: string,
  options: {
    headers: Record<string, string>;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<Record<string, unknown>> {
  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = options.timeoutMs
    ? setTimeout(() => controller.abort(), options.timeoutMs)
    : undefined;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "A2A-Version": A2A_PROTOCOL_VERSION,
        ...options.headers,
      },
      signal: controller.signal,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (controller.signal.aborted) {
      throw new A2ACardError("http", `Agent Card request timed out: ${url}`);
    }
    throw new A2ACardError("http", `Agent Card request failed: ${message}`);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  if (response.status === 401 || response.status === 403) {
    throw new A2ACardError("auth", `Agent Card authentication failed (HTTP ${response.status})`);
  }
  if (!response.ok) {
    throw new A2ACardError("http", `Agent Card fetch failed (HTTP ${response.status})`);
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new A2ACardError("protocol", "Agent Card response is not valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new A2ACardError("protocol", "Agent Card must be a JSON object");
  }
  return parsed;
}

/** Discover + validate + cache an Agent Card and select its JSON-RPC interface. */
export async function discoverAgentCard(
  options: FetchAgentCardOptions,
): Promise<FetchAgentCardResult> {
  const url = resolveAgentCardUrl(options.agentCardUrl, {
    ...(options.allowInsecureLocalhost !== undefined
      ? { allowInsecureLocalhost: options.allowInsecureLocalhost }
      : {}),
  });
  const ttl = options.cacheTtlMs ?? DEFAULT_CARD_TTL_MS;
  const now = Date.now();
  const cached = cardCache.get(url);
  if (!options.forceRefresh && cached && now - cached.fetchedAt < ttl) {
    return {
      ...cached.selection,
      rejectedInterfaces: [],
      cached: true,
    };
  }
  let raw: Record<string, unknown>;
  try {
    raw = await fetchCardRaw(url, {
      headers: options.headers ?? {},
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  } catch (error) {
    // 401 -> refresh once (no cache to invalidate, but retry once with headers).
    if (error instanceof A2ACardError && error.kind === "auth" && !options.forceRefresh) {
      raw = await fetchCardRaw(url, {
        headers: options.headers ?? {},
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    } else {
      throw error;
    }
  }
  const card = parseAgentCard(raw);
  const selected = selectJsonRpcInterface(card);
  if (!selected.ok || !selected.selection) {
    throw new A2ACardError("unsupported", selected.reasons.join("; "));
  }
  // Validate the selected interface URL scheme too (same rules as the card URL).
  const ifaceUrlCheck = validateAgentCardUrl(selected.selection.iface.url, {
    ...(options.allowInsecureLocalhost !== undefined
      ? { allowInsecureLocalhost: options.allowInsecureLocalhost }
      : {}),
  });
  if (!ifaceUrlCheck.ok) {
    throw new A2ACardError("config", `Agent Card interface url rejected: ${ifaceUrlCheck.reason}`);
  }
  cardCache.set(url, { fetchedAt: now, selection: selected.selection });
  return {
    ...selected.selection,
    rejectedInterfaces: selected.evaluated.filter((ev) => !ev.compatible),
    cached: false,
  };
}
