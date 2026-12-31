import fs from "node:fs";
import path from "node:path";
import { isRawDiagnosticsEnabled, redactSensitiveText } from "./redaction.js";
import type { VerifierSpec } from "./schema.js";
import { runShellCommand } from "./tools.js";
import { deepEqual, ensureDir, getByPath } from "./util.js";

export interface VerificationCheck {
  type: string;
  pass: boolean;
  detail?: string;
  /** Path to the saved full verifier log (command verifiers). */
  logPath?: string;
}

export interface VerificationResult {
  pass: boolean;
  checks: VerificationCheck[];
}

export interface CommandOutputSummaryOptions {
  /** Leading output characters kept (default 300). */
  headChars?: number;
  /** Trailing output characters kept (default 1000). */
  tailChars?: number;
  /** Maximum characters kept for extracted error/key lines (default 500). */
  keyLinesChars?: number;
  /** Maximum number of extracted key error lines (default 6). */
  maxKeyLines?: number;
  /** Full log file path referenced in the truncation marker. */
  logPath?: string;
}

export const COMMAND_SUMMARY_DEFAULTS = {
  headChars: 300,
  tailChars: 1000,
  keyLinesChars: 500,
  maxKeyLines: 6,
} as const;

/** Lines that look like an actual failure rather than warnings/noise. */
const FAILURE_LINE_PATTERN =
  /\b(?:FAIL|FAILED|ERROR|AssertionError|Exception|Traceback|ERR_[A-Z0-9_]+|error:|failed|failure|not ok)\b|(?:^|\s)(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|panic:)|✖|✗/;

function collectFailureLines(output: string, maxLines: number): string[] {
  const lines = output.split(/\r?\n/);
  const picked: string[] = [];
  for (let i = lines.length - 1; i >= 0 && picked.length < maxLines; i--) {
    const line = lines[i]?.trim();
    if (!line || !FAILURE_LINE_PATTERN.test(line)) continue;
    const clipped = line.length > 240 ? `${line.slice(0, 240)}…` : line;
    if (!picked.includes(clipped)) picked.push(clipped);
  }
  return picked.reverse();
}

/**
 * Summarize command output for a failed verifier detail: keep head + tail,
 * prioritize actual failure/error lines from the omitted middle, and mark
 * clearly how much was omitted. Total size stays bounded by the options.
 */
export function summarizeCommandFailure(
  output: string,
  options: CommandOutputSummaryOptions = {},
): string {
  const headChars = options.headChars ?? COMMAND_SUMMARY_DEFAULTS.headChars;
  const tailChars = options.tailChars ?? COMMAND_SUMMARY_DEFAULTS.tailChars;
  const keyLinesChars = options.keyLinesChars ?? COMMAND_SUMMARY_DEFAULTS.keyLinesChars;
  const maxKeyLines = options.maxKeyLines ?? COMMAND_SUMMARY_DEFAULTS.maxKeyLines;
  const text = output.trimEnd();
  if (text.trim().length === 0) return "(no output)";
  const maxInline = headChars + tailChars;
  if (text.length <= maxInline) return text;

  const head = text.slice(0, headChars);
  const tail = text.slice(text.length - tailChars);
  const omittedChars = text.length - head.length - tail.length;
  const keyLines: string[] = [];
  let keyChars = 0;
  for (const line of collectFailureLines(text, maxKeyLines)) {
    if (head.includes(line) || tail.includes(line)) continue;
    const remaining = keyLinesChars - keyChars;
    if (remaining <= 0) break;
    const clipped =
      line.length > remaining ? `${line.slice(0, Math.max(0, remaining - 1))}…` : line;
    if (!clipped.trim()) break;
    keyLines.push(clipped);
    keyChars += clipped.length + 1;
  }

  const parts = [
    `…[truncated ${omittedChars} chars; kept head ${head.length} + tail ${tail.length}${keyLines.length > 0 ? " + key error lines" : ""}${options.logPath ? `; full log: ${options.logPath}` : ""}]…`,
    head,
  ];
  if (keyLines.length > 0) {
    parts.push("--- key error lines ---", ...keyLines, "--- tail ---");
  } else {
    parts.push("--- tail ---");
  }
  parts.push(tail);
  return parts.join("\n");
}

export function writeVerificationLog(
  logDir: string,
  fileName: string,
  verifier: { cmd: string },
  result: {
    exitCode: number | null;
    timedOut: boolean;
    truncated: boolean;
    latencyMs: number;
    stdout: string;
    stderr: string;
  },
): string {
  const logPath = path.resolve(logDir, fileName);
  ensureDir(path.dirname(logPath));
  const content = [
    `=== verification at ${new Date().toISOString()} ===`,
    `command: ${verifier.cmd}`,
    `exitCode: ${result.exitCode}`,
    `timedOut: ${result.timedOut}`,
    `truncated: ${result.truncated}`,
    `latencyMs: ${result.latencyMs}`,
    "--- stdout ---",
    result.stdout,
    "--- stderr ---",
    result.stderr,
    "",
  ].join("\n");
  // Verification logs are diagnostics: redact by default before writing.
  const persisted = isRawDiagnosticsEnabled() ? content : redactSensitiveText(content);
  fs.appendFileSync(logPath, persisted, "utf8");
  try {
    fs.chmodSync(logPath, 0o600);
  } catch {
    // Best-effort on filesystems without POSIX permissions.
  }
  return logPath;
}

type JsonSchema = Record<string, unknown>;

export function validateJsonSchema(schema: unknown, data: unknown, pathLabel = "$"): string[] {
  const errors: string[] = [];
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return [`${pathLabel}: invalid JSON Schema object`];
  }
  const s = schema as JsonSchema;
  if ("const" in s && !deepEqual(data, s.const)) {
    errors.push(`${pathLabel}: expected const ${JSON.stringify(s.const)}`);
  }
  if (Array.isArray(s.enum) && !s.enum.some((candidate) => deepEqual(data, candidate))) {
    errors.push(`${pathLabel}: value ${JSON.stringify(data)} not in enum`);
  }
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    const matches = types.some((type) => {
      switch (type) {
        case "object":
          return data !== null && typeof data === "object" && !Array.isArray(data);
        case "array":
          return Array.isArray(data);
        case "string":
          return typeof data === "string";
        case "number":
          return typeof data === "number" && Number.isFinite(data);
        case "integer":
          return typeof data === "number" && Number.isInteger(data);
        case "boolean":
          return typeof data === "boolean";
        case "null":
          return data === null;
        default:
          return false;
      }
    });
    if (!matches) {
      errors.push(`${pathLabel}: expected type ${types.join("|")}, got ${describeType(data)}`);
      return errors;
    }
  }
  if (typeof data === "string") {
    if (typeof s.minLength === "number" && data.length < s.minLength) {
      errors.push(`${pathLabel}: shorter than minLength ${s.minLength}`);
    }
    if (typeof s.maxLength === "number" && data.length > s.maxLength) {
      errors.push(`${pathLabel}: longer than maxLength ${s.maxLength}`);
    }
    if (typeof s.pattern === "string") {
      try {
        if (!new RegExp(s.pattern).test(data)) {
          errors.push(`${pathLabel}: does not match pattern ${s.pattern}`);
        }
      } catch {
        errors.push(`${pathLabel}: invalid pattern in schema`);
      }
    }
  }
  if (typeof data === "number") {
    if (typeof s.minimum === "number" && data < s.minimum) {
      errors.push(`${pathLabel}: below minimum ${s.minimum}`);
    }
    if (typeof s.maximum === "number" && data > s.maximum) {
      errors.push(`${pathLabel}: above maximum ${s.maximum}`);
    }
  }
  if (Array.isArray(data)) {
    if (typeof s.minItems === "number" && data.length < s.minItems) {
      errors.push(`${pathLabel}: fewer than minItems ${s.minItems}`);
    }
    if (typeof s.maxItems === "number" && data.length > s.maxItems) {
      errors.push(`${pathLabel}: more than maxItems ${s.maxItems}`);
    }
    if (s.items && typeof s.items === "object" && !Array.isArray(s.items)) {
      data.forEach((item, idx) => {
        errors.push(...validateJsonSchema(s.items, item, `${pathLabel}[${idx}]`));
      });
    }
  }
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    const required = Array.isArray(s.required) ? (s.required as string[]) : [];
    for (const key of required) {
      if (!(key in obj)) errors.push(`${pathLabel}: missing required property "${key}"`);
    }
    const properties =
      s.properties && typeof s.properties === "object"
        ? (s.properties as Record<string, unknown>)
        : {};
    for (const [key, value] of Object.entries(obj)) {
      if (key in properties) {
        errors.push(...validateJsonSchema(properties[key], value, `${pathLabel}.${key}`));
      } else if (s.additionalProperties === false) {
        errors.push(`${pathLabel}: unexpected property "${key}"`);
      } else if (s.additionalProperties && typeof s.additionalProperties === "object") {
        errors.push(...validateJsonSchema(s.additionalProperties, value, `${pathLabel}.${key}`));
      }
    }
  }
  return errors;
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function readFinalJson(
  workspaceDir: string,
): { ok: true; data: unknown } | { ok: false; detail: string } {
  const finalPath = path.join(workspaceDir, "final.json");
  if (!fs.existsSync(finalPath)) {
    return { ok: false, detail: "final.json not found in workspace" };
  }
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(finalPath, "utf8")) };
  } catch (error) {
    return { ok: false, detail: `final.json is not valid JSON: ${(error as Error).message}` };
  }
}

function resolveSchemaText(schema: string, workspaceDir: string, runDir?: string): string {
  if (schema.trim().startsWith("{")) return schema;
  const candidates = [
    runDir ? path.resolve(runDir, schema) : undefined,
    path.resolve(workspaceDir, schema),
    path.resolve(path.dirname(path.resolve(workspaceDir)), schema),
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return fs.readFileSync(candidate, "utf8");
  }
  throw new Error(`schema file not found: ${schema}`);
}

export interface RunVerifiersOptions {
  workspaceDir: string;
  /** Directory used to resolve schema file paths (staging root by default). */
  runDir?: string;
  /**
   * Directory where full command verifier logs are persisted (defaults to runDir).
   * In runtime this is the real runs/<traceId>/ directory, not the ephemeral staging root.
   */
  logDir?: string;
  /** Log file name inside logDir (default "verification.log"). */
  logFileName?: string;
  /** Bounds for the summarized failure detail. */
  summaryOptions?: CommandOutputSummaryOptions;
}

/** High cap for capturing verifier output in logs without unbounded memory use (16MB). */
export const VERIFIER_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export async function runVerifiers(
  verifiers: VerifierSpec[],
  options: RunVerifiersOptions,
): Promise<VerificationResult> {
  const checks: VerificationCheck[] = [];
  const logDir = options.logDir ?? options.runDir;
  for (const verifier of verifiers) {
    if (verifier.type === "command") {
      const result = await runShellCommand(verifier.cmd, options.workspaceDir, {
        timeoutMs: verifier.timeoutMs ?? 30_000,
        maxOutputBytes: VERIFIER_MAX_OUTPUT_BYTES,
      });
      let logPath: string | undefined;
      if (logDir) {
        logPath = writeVerificationLog(
          logDir,
          options.logFileName ?? "verification.log",
          { cmd: verifier.cmd },
          result,
        );
      }
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
      const pass = result.ok;
      const detail = pass
        ? "exit 0"
        : `exit=${result.exitCode}${result.timedOut ? " timeout" : ""} ${summarizeCommandFailure(
            output,
            {
              ...options.summaryOptions,
              ...(logPath ? { logPath } : {}),
            },
          )}`;
      checks.push({
        type: "command",
        pass,
        ...(logPath ? { logPath } : {}),
        detail: isRawDiagnosticsEnabled() ? detail : redactSensitiveText(detail),
      });
    } else if (verifier.type === "json_schema") {
      const final = readFinalJson(options.workspaceDir);
      if (!final.ok) {
        checks.push({ type: "json_schema", pass: false, detail: final.detail });
        continue;
      }
      try {
        const schemaText = resolveSchemaText(verifier.schema, options.workspaceDir, options.runDir);
        const schema = JSON.parse(schemaText);
        const errors = validateJsonSchema(schema, final.data);
        checks.push({
          type: "json_schema",
          pass: errors.length === 0,
          detail: errors.length === 0 ? "valid" : errors.join("; "),
        });
      } catch (error) {
        checks.push({
          type: "json_schema",
          pass: false,
          detail: `schema error: ${(error as Error).message}`,
        });
      }
    } else {
      const final = readFinalJson(options.workspaceDir);
      if (!final.ok) {
        checks.push({ type: "equals", pass: false, detail: final.detail });
        continue;
      }
      const actual = getByPath(final.data, verifier.field);
      const pass = deepEqual(actual, verifier.value);
      checks.push({
        type: "equals",
        pass,
        detail: pass
          ? `${verifier.field} matches`
          : `${verifier.field}: expected ${JSON.stringify(verifier.value)}, got ${JSON.stringify(actual)}`,
      });
    }
  }
  // No verifiers means nothing failed: tasks without objective checks (e.g. --text runs)
  // succeed when the model finishes. Verifiers that exist must all pass.
  return { pass: checks.every((check) => check.pass), checks };
}
