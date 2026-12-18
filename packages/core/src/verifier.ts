import fs from "node:fs";
import path from "node:path";
import type { VerifierSpec } from "./schema.js";
import { runShellCommand } from "./tools.js";
import { deepEqual, getByPath, truncate } from "./util.js";

export interface VerificationCheck {
  type: string;
  pass: boolean;
  detail?: string;
}

export interface VerificationResult {
  pass: boolean;
  checks: VerificationCheck[];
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

export async function runVerifiers(
  verifiers: VerifierSpec[],
  options: { workspaceDir: string; runDir?: string },
): Promise<VerificationResult> {
  const checks: VerificationCheck[] = [];
  for (const verifier of verifiers) {
    if (verifier.type === "command") {
      const result = await runShellCommand(verifier.cmd, options.workspaceDir, {
        timeoutMs: verifier.timeoutMs ?? 30_000,
        maxOutputBytes: 8192,
      });
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
      const pass = result.ok;
      checks.push({
        type: "command",
        pass,
        detail: pass
          ? "exit 0"
          : `exit=${result.exitCode}${result.timedOut ? " timeout" : ""} ${truncate(output, 600)}`,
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
