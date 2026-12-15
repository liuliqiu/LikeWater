import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

export const CostPerMTokSchema = z.object({
  in: z.number().nonnegative(),
  out: z.number().nonnegative(),
});

export const ModelCapabilitiesConfigSchema = z.object({
  tools: z.boolean().default(true),
  structuredOutput: z.boolean().default(true),
  streaming: z.boolean().optional(),
  modalities: z.array(z.string()).optional(),
});

export const ModelConfigSchema = z.object({
  id: z.string().min(1),
  provider: z.enum(["openai-compatible", "anthropic", "fake"]).default("openai-compatible"),
  baseUrlEnv: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  model: z.string().min(1),
  contextWindow: z.number().int().positive().default(128_000),
  maxOutputTokens: z.number().int().positive().optional(),
  costPerMTok: CostPerMTokSchema,
  capabilities: ModelCapabilitiesConfigSchema.default({ tools: true, structuredOutput: true }),
  latencyP95Ms: z.number().positive().optional(),
  tier: z.enum(["strong", "medium", "cheap"]).optional(),
  notes: z.string().optional(),
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const ModelsConfigSchema = z.object({
  models: z.array(ModelConfigSchema).min(1),
});
export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

export function loadModelsConfig(filePath: string): ModelsConfig {
  const raw = YAML.parse(fs.readFileSync(filePath, "utf8"));
  return ModelsConfigSchema.parse(raw);
}

export function findModelConfig(config: ModelsConfig, modelId: string): ModelConfig {
  const found = config.models.find((m) => m.id === modelId);
  if (!found) {
    throw new Error(
      `Unknown model id "${modelId}". Configured: ${config.models.map((m) => m.id).join(", ")}`,
    );
  }
  return found;
}

export function resolveModelsConfigPath(rootDir: string): string {
  return path.join(rootDir, "models", "models.yaml");
}
