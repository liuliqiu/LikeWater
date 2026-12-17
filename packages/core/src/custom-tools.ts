import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadYamlFile } from "./config.js";

export const CUSTOM_TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,31}$/;

export const DEFAULT_CUSTOM_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_CUSTOM_TOOL_MAX_OUTPUT_BYTES = 4000;

export const CustomToolDefSchema = z.object({
  name: z.string().regex(CUSTOM_TOOL_NAME_RE, "name must match /^[a-z][a-z0-9_]{2,31}$/"),
  description: z.string().trim().min(1),
  parameters: z.record(z.string(), z.unknown()).default({ type: "object", properties: {} }),
  command: z.string().trim().min(1),
  timeoutMs: z.number().int().positive().default(DEFAULT_CUSTOM_TOOL_TIMEOUT_MS),
  maxOutputBytes: z.number().int().positive().default(DEFAULT_CUSTOM_TOOL_MAX_OUTPUT_BYTES),
});
export type CustomToolDefinition = z.infer<typeof CustomToolDefSchema>;

const TOOLS_DIR_NAME = "tools";
const TOOL_FILE_RE = /\.(?:ya?ml|json)$/i;

/**
 * Load custom tool definitions from `<rootDir>/tools/*.yaml|*.yml|*.json`.
 * Re-reads from disk on every call so editing a file takes effect on the next
 * run without rebuilding. Duplicate names or invalid definitions throw an error
 * that includes the offending file name.
 */
export function loadCustomTools(rootDir: string): CustomToolDefinition[] {
  const toolsDir = path.join(rootDir, TOOLS_DIR_NAME);
  if (!fs.existsSync(toolsDir) || !fs.statSync(toolsDir).isDirectory()) return [];
  const files = fs
    .readdirSync(toolsDir)
    .filter((file) => TOOL_FILE_RE.test(file))
    .sort((a, b) => a.localeCompare(b));
  const definitions: CustomToolDefinition[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const filePath = path.join(toolsDir, file);
    let parsed: CustomToolDefinition;
    try {
      const raw: unknown = loadYamlFile<unknown>(filePath);
      const result = CustomToolDefSchema.safeParse(raw);
      if (!result.success) {
        const issues = result.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("; ");
        throw new Error(`invalid custom tool definition: ${issues}`);
      }
      parsed = result.data;
    } catch (error) {
      throw new Error(`Failed to load custom tool ${file}: ${(error as Error).message}`);
    }
    const existing = seen.get(parsed.name);
    if (existing) {
      throw new Error(
        `Duplicate custom tool name "${parsed.name}" in ${file} (already defined in ${existing})`,
      );
    }
    seen.set(parsed.name, file);
    definitions.push(parsed);
  }
  return definitions;
}

/** Convert a custom tool definition into a model-facing ToolDefinition. */
export function customToolToDefinition(def: CustomToolDefinition): {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
} {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters,
  };
}
