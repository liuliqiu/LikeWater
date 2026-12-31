/**
 * Unified pure-text redaction for diagnostic surfaces (issue #39).
 *
 * Redaction is intentionally limited to diagnostics, logs, traces, session
 * exports and CLI error/output text. User prompts, task inputs and live model
 * input bodies must be preserved as-is by callers.
 *
 * Known credential values from the current process environment (provider API
 * keys, A2A tokens, cookies, passwords, ...) are replaced exactly, even when
 * their shape is atypical, in addition to the common credential patterns below.
 */

export const REDACTED = "[REDACTED]";

export interface RedactionOptions {
  /** Exact credential values to replace (e.g. A2A token from a descriptor). */
  secrets?: readonly string[];
  /** Environment used to discover known credential values (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Set false to skip environment secret discovery (pattern rules still apply). */
  includeEnvSecrets?: boolean;
}

const SECRET_ENV_NAME_PATTERN =
  /(?:^|_)(?:API_KEY|APIKEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|COOKIE)(?:_|$)/i;

/** True when an environment variable name is conventionally credential-bearing. */
export function isSecretEnvName(name: string): boolean {
  return SECRET_ENV_NAME_PATTERN.test(name);
}

/** Collect credential values from an environment object (longest first). */
export function collectKnownSecrets(
  env: NodeJS.ProcessEnv = process.env,
  extra: readonly string[] = [],
): string[] {
  const values = new Set<string>();
  for (const [name, raw] of Object.entries(env)) {
    if (!isSecretEnvName(name)) continue;
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value.length < 4) continue;
    if (/^(?:true|false|null|undefined|0|1)$/i.test(value)) continue;
    values.add(value);
  }
  for (const raw of extra) {
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (value.length < 4) continue;
    if (value === REDACTED) continue;
    values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** True when the explicit opt-in raw local diagnostics flag is enabled. */
export function isRawDiagnosticsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LW_RAW_DIAGNOSTICS?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

const SECRET_KEY_PATTERN =
  /(?:^|[._-])(?:password|passwd|passphrase|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|session[_-]?token|token|credential|credentials|cookie)(?:$|[._-])/i;

// Whole-value secrets: a header-style key "Authorization: <value>" is always
// a credential regardless of what follows.
const WHOLE_VALUE_SECRET_KEY_PATTERN = /^(?:proxy-)?authorization$/i;

function isSecretAssignmentKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key) || WHOLE_VALUE_SECRET_KEY_PATTERN.test(key);
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function shouldSkipAssignmentValue(value: string): boolean {
  const raw = stripQuotes(value);
  if (raw.length === 0) return true;
  // Already redacted (including a truncated "[REDACTED" match before a closing bracket).
  if (raw.includes("[REDACTED")) return true;
  if (/^(?:null|undefined|true|false|none|\[\]|\{\})$/i.test(raw)) return true;
  if (/^(?:process\.env|Deno\.env|os\.environ|env\.)/i.test(raw)) return true;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(raw)) return true;
  if (/^<[^>]+>$/.test(raw)) return true;
  if (/^(?:replace-with|your-|example|placeholder|changeme|redacted|todo)/i.test(raw)) return true;
  if (/[()]/.test(raw)) return true;
  return false;
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelyHighEntropyToken(candidate: string): boolean {
  if (candidate.length < 32 || candidate.length > 256) return false;
  // Git SHAs, hashes and hex digests are normal diagnostic data.
  if (/^[0-9a-f]+$/i.test(candidate)) return false;
  if (/^[0-9A-F]+$/.test(candidate)) return false;
  // UUIDs and common prefixed IDs are structural identifiers.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate)) {
    return false;
  }
  const upper = (candidate.match(/[A-Z]/g) ?? []).length;
  const lower = (candidate.match(/[a-z]/g) ?? []).length;
  const digits = (candidate.match(/[0-9]/g) ?? []).length;
  if (upper < 2 || lower < 2 || digits < 2) return false;
  return shannonEntropy(candidate) >= 3.5;
}

const HIGH_ENTROPY_TOKEN_PATTERN = /\b[A-Za-z0-9+/=_-]{32,}\b/g;

/**
 * True when a high-entropy token match is actually a normal filesystem path or
 * filename (e.g. `/tmp/lw-staging-95G9Er/runs/run-.../verification.log`).
 * Paths are structural diagnostic data and must not be replaced as secrets.
 */
function isPathLikeTokenCandidate(candidate: string, text: string, offset: number): boolean {
  const before = offset > 0 ? (text[offset - 1] ?? "") : "";
  const afterIndex = offset + candidate.length;
  const after = afterIndex < text.length ? (text[afterIndex] ?? "") : "";
  if (before === "/" || before === "\\" || after === "/" || after === "\\") return true;
  if (candidate.includes("\\")) return true;
  if (candidate.includes("/")) {
    // Base64 tokens may contain '/', but they use the standard base64 alphabet
    // (plus '+', '=' padding) and no path punctuation. Path-like slash
    // candidates almost always carry '-' / '.' or a common root component.
    if (candidate.includes("-") || candidate.includes(".")) return true;
    if (
      /^(?:tmp|home|Users|root|var|etc|usr|opt|mnt|private|data|dev|packages|runs|src|tests?|docs|scripts|node_modules|\.likewater)\//.test(
        candidate,
      )
    ) {
      return true;
    }
    // A slash-separated identifier without base64 '+'/'=' is a path fragment.
    if (!/[+=]/.test(candidate)) return true;
    return false;
  }
  // Filename with a normal extension (e.g. a long mixed-case fixture name).
  if (after === ".") {
    const extension = text.slice(afterIndex + 1);
    if (/^[A-Za-z0-9]{1,12}(?:\b|$)/.test(extension)) return true;
  }
  return false;
}

function redactAssignments(text: string): string {
  let out = text.replace(
    /(["'])([A-Za-z0-9_.-]+)\1(\s*:\s*)("(?:[^"\\]|\\.)*"|'[^'\r\n]*'|[^\s,}\]]+)/g,
    (match, quote: string, key: string, sep: string, value: string) => {
      if (!isSecretAssignmentKey(key)) return match;
      if (shouldSkipAssignmentValue(value)) return match;
      return `${quote}${key}${quote}${sep}${quote}${REDACTED}${quote}`;
    },
  );
  out = out.replace(
    /(^|[^A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^'\r\n]*'|[^\s,;&}\]]+)/g,
    (match, lead: string, key: string, sep: string, value: string) => {
      if (!isSecretAssignmentKey(key)) return match;
      if (shouldSkipAssignmentValue(value)) return match;
      const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
      return `${lead}${key}${sep}${quote}${REDACTED}${quote}`;
    },
  );
  return out;
}

const CREDENTIAL_PATH_PATTERN =
  /(?:~|\/(?:home|Users|root|etc|var))\/[^\s"'`]*?(?:\.env(?:\.[A-Za-z0-9_.-]+)?|id_rsa|id_ed25519|\.aws\/credentials|\.ssh\/[A-Za-z0-9_.-]+|\.netrc|credentials\.json|service[-_]?account[^\s"'`]*\.json)/gi;

/**
 * Redact credential-like values from arbitrary diagnostic text.
 * Conservative: normal code, numbers, paths and identifiers are left intact.
 */
export function redactSensitiveText(text: string, options: RedactionOptions = {}): string {
  if (typeof text !== "string" || text.length === 0) return text;
  let out = text;

  // Header-style credentials. Stop before quotes/newlines so redacting
  // already-serialized JSON keeps the surrounding syntax valid.
  out = out.replace(
    /\b((?:Proxy-)?Authorization\s*:\s*["']?)([^\r\n"']+)/gi,
    (_match, prefix: string) => `${prefix}${REDACTED}`,
  );
  out = out.replace(
    /\b((?:Cookie|Set-Cookie)\s*:\s*["']?)([^\r\n"']+)/gi,
    (_match, prefix: string) => `${prefix}${REDACTED}`,
  );

  // URLs with embedded userinfo (username/password/token).
  out = out.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+)(?::([^/\s@]*))?@/gi,
    (_match, scheme: string) => `${scheme}${REDACTED}@`,
  );

  // JWTs.
  out = out.replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, REDACTED);

  // GitHub PATs (classic and fine-grained).
  out = out.replace(/\b(?:github_pat_[A-Za-z0-9_]{10,}|gh[pousr]_[A-Za-z0-9]{10,})\b/g, REDACTED);

  // Provider API keys and well-known token prefixes.
  out = out.replace(
    /\b(?:sk|pk|rk|ak)-(?:(?:ant|proj|live|test|svcacct)-)?[A-Za-z0-9_-]{8,}\b/g,
    REDACTED,
  );
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED);
  out = out.replace(/\bxox[baprs]-?[A-Za-z0-9-]{10,}\b/g, REDACTED);

  // Bearer tokens.
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/g, `Bearer ${REDACTED}`);

  // Password/secret/token assignments in shell, YAML, JSON and query strings.
  out = redactAssignments(out);

  // High-entropy opaque tokens (not paths, hex hashes/UUIDs/identifiers).
  out = out.replace(HIGH_ENTROPY_TOKEN_PATTERN, (match, offset: number, whole: string) => {
    if (isPathLikeTokenCandidate(match, whole, offset)) return match;
    return isLikelyHighEntropyToken(match) ? REDACTED : match;
  });

  // Local credential file paths.
  out = out.replace(CREDENTIAL_PATH_PATTERN, "[REDACTED_CREDENTIAL_PATH]");

  // Exact known credential values (covers atypical shapes).
  const includeEnv = options.includeEnvSecrets !== false;
  const known = collectKnownSecrets(
    includeEnv ? (options.env ?? process.env) : {},
    options.secrets ?? [],
  );
  for (const secret of known) {
    if (!secret || secret === REDACTED) continue;
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  return out;
}

/** Recursively redact string values inside JSON-like data (object keys preserved). */
export function redactSensitiveValue<T>(value: T, options: RedactionOptions = {}): T {
  if (typeof value === "string") {
    return redactSensitiveText(value, options) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, options)) as unknown as T;
  }
  if (value && typeof value === "object") {
    if (value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactSensitiveValue(child, options);
    }
    return out as T;
  }
  return value;
}
