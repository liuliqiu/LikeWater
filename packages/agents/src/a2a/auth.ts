/**
 * A2A v1.0 static authentication helpers (issue #37).
 *
 * Only `none`, `bearer` and `api-key` are supported. Credentials are read from
 * environment variables at request time and never logged, traced, persisted or
 * echoed into error messages. Unsupported schemes (OAuth2/PKCE, mTLS, signed
 * Agent Cards, ...) are rejected explicitly — never silently downgraded.
 */

export type A2AAuthConfig =
  | { type: "none" }
  | { type: "bearer"; tokenEnv: string }
  | { type: "api-key"; apiKeyEnv: string; headerName?: string };

export type A2ASupportedSecurityScheme = "none" | "bearer" | "api-key";

/** Security scheme names/values LikeWater can satisfy right now. */
const SUPPORTED_SCHEME_TYPES = new Set(["none", "bearer", "apikey", "api-key", "httpbearer"]);

export function normalizeSecuritySchemeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_.-]+/g, "");
}

/**
 * Validate that a configured auth block is actually satisfiable from `env`.
 * Returns a human-readable reason when unavailable (never includes secret values).
 */
export function resolveA2AAuthHeaders(
  config: A2AAuthConfig | undefined,
  env: NodeJS.ProcessEnv,
): { ok: true; headers: Record<string, string> } | { ok: false; reason: string } {
  const auth = config ?? { type: "none" as const };
  if (auth.type === "none") return { ok: true, headers: {} };
  if (auth.type === "bearer") {
    const token = env[auth.tokenEnv]?.trim();
    if (!token) {
      return { ok: false, reason: `auth: missing env ${auth.tokenEnv} for bearer token` };
    }
    return { ok: true, headers: { Authorization: `Bearer ${token}` } };
  }
  if (auth.type === "api-key") {
    const key = env[auth.apiKeyEnv]?.trim();
    if (!key) {
      return { ok: false, reason: `auth: missing env ${auth.apiKeyEnv} for api key` };
    }
    const headerName = auth.headerName?.trim() || "X-API-Key";
    return { ok: true, headers: { [headerName]: key } };
  }
  return { ok: false, reason: "auth: unsupported auth type" };
}

/** Secret values that must be scrubbed from any log/error/trace text. */
export function collectSecretValues(
  config: A2AAuthConfig | undefined,
  env: NodeJS.ProcessEnv,
): string[] {
  if (!config || config.type === "none") return [];
  const key = config.type === "bearer" ? config.tokenEnv : config.apiKeyEnv;
  const value = env[key]?.trim();
  return value && value.length >= 4 ? [value] : [];
}

/** Redact credential values and Authorization headers from arbitrary text. */
export function redactA2ASecrets(text: string, secrets: readonly string[]): string {
  let out = text.replace(/\bAuthorization\s*:\s*[^\r\n]+/gi, "Authorization: [REDACTED]");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/g, "Bearer [REDACTED]");
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

/**
 * Check the Agent Card `securitySchemes`/`security` requirements against what
 * LikeWater can satisfy. A required scheme outside none/bearer/api-key makes
 * the target unavailable with an explicit reason (no silent downgrade).
 */
export function checkCardSecurityRequirements(input: {
  securitySchemes?: Record<string, unknown>;
  securityRequirements?: unknown[];
  configuredAuth?: A2AAuthConfig;
}): { ok: boolean; reasons: string[]; requiredSchemes: string[] } {
  const reasons: string[] = [];
  const schemes = input.securitySchemes ?? {};
  const requiredSchemes = new Set<string>();
  const requirements = Array.isArray(input.securityRequirements) ? input.securityRequirements : [];
  const unsupported: string[] = [];

  for (const requirement of requirements) {
    if (!requirement || typeof requirement !== "object" || Array.isArray(requirement)) continue;
    for (const name of Object.keys(requirement as Record<string, unknown>)) {
      requiredSchemes.add(name);
      const schemeType = schemeTypeOf(schemes[name]);
      if (!schemeType) {
        unsupported.push(`${name} (undeclared)`);
      } else if (!isSupportedSchemeType(schemeType)) {
        unsupported.push(`${name} (${schemeType})`);
      }
    }
  }

  if (requirements.length > 0) {
    // Card-level `security` is a list of alternative requirement objects (OR).
    // An empty object means anonymous access is allowed.
    const anySatisfiable = requirements.some((requirement) => {
      if (!requirement || typeof requirement !== "object" || Array.isArray(requirement)) {
        return false;
      }
      const names = Object.keys(requirement as Record<string, unknown>);
      if (names.length === 0) return true;
      return names.some((name) => {
        const schemeType = schemeTypeOf(schemes[name]);
        return schemeType !== undefined && isSupportedSchemeType(schemeType);
      });
    });
    if (!anySatisfiable) {
      reasons.push(
        `security: required security scheme(s) not supported by LikeWater (supported: none, bearer, api-key): ${[...new Set(unsupported)].join(", ") || "unknown"}`,
      );
    }
  }

  return { ok: reasons.length === 0, reasons, requiredSchemes: [...requiredSchemes] };
}

function schemeTypeOf(scheme: unknown): string | undefined {
  if (!scheme || typeof scheme !== "object") return undefined;
  const value = (scheme as Record<string, unknown>).type;
  return typeof value === "string" ? value : undefined;
}

function isSupportedSchemeType(type: string): boolean {
  return SUPPORTED_SCHEME_TYPES.has(normalizeSecuritySchemeName(type));
}

/** Normalize the configured static auth type into the support matrix name. */
export function configuredAuthScheme(
  config: A2AAuthConfig | undefined,
): A2ASupportedSecurityScheme {
  return config?.type ?? "none";
}
