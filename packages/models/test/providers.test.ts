import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  allModelsUnavailableMessage,
  DEFAULT_CACHE_HIT_RATIO,
  DEFAULT_CACHE_WRITE_PREMIUM,
  getModelAvailability,
  loadModelsConfig,
  ModelsConfigSchema,
  partitionAvailableModels,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeYaml(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-providers-"));
  tempDirs.push(dir);
  const file = path.join(dir, "models.yaml");
  fs.writeFileSync(file, text, "utf8");
  return file;
}

const MULTI_PROVIDER_YAML = `
providers:
  aliyun-token-plan:
    baseUrlEnv: ALIYUN_TP_BASE_URL
    apiKeyEnv: ALIYUN_TP_API_KEY
  deepseek-direct:
    baseUrlEnv: DEEPSEEK_BASE_URL
    apiKeyEnv: DEEPSEEK_API_KEY
models:
  - id: strong-a
    provider: aliyun-token-plan
    model: deepseek-v4.1-flash-1214
    costPerMTok: { in: 0.283, out: 1.131 }
    tier: strong
  - id: cheap-b
    provider: aliyun-token-plan
    model: qwen3.8-flash
    costPerMTok: { in: 0.14, out: 0.42 }
    tier: cheap
  - id: deepseek-flash-direct
    provider: deepseek-direct
    model: deepseek-flash
    costPerMTok: { in: 1.25, out: 10.0 }
    tier: strong
`;

const LEGACY_YAML = `
models:
  - id: legacy-model
    provider: openai-compatible
    baseUrlEnv: CUSTOM_BASE_URL
    apiKeyEnv: CUSTOM_API_KEY
    model: legacy-chat
    costPerMTok: { in: 1, out: 2 }
`;

describe("model cache pricing config", () => {
  it("defaults cacheHitRatio to 1/50 and cacheWritePremium to 0 when omitted", () => {
    expect(DEFAULT_CACHE_HIT_RATIO).toBe(1 / 50);
    expect(DEFAULT_CACHE_WRITE_PREMIUM).toBe(0);
    const config = loadModelsConfig(writeYaml(LEGACY_YAML));
    expect(config.models[0]?.cacheHitRatio).toBeUndefined();
    expect(config.models[0]?.cacheWritePremium).toBeUndefined();
    const picked = ModelsConfigSchema.parse({
      models: [
        {
          id: "m",
          model: "m",
          costPerMTok: { in: 1, out: 2 },
          cacheHitRatio: 0.1,
          cacheWritePremium: 0.25,
        },
      ],
    });
    expect(picked.models[0]?.cacheHitRatio).toBe(0.1);
    expect(picked.models[0]?.cacheWritePremium).toBe(0.25);
  });

  it("loads cacheHitRatio/cacheWritePremium from models/models.yaml", () => {
    const config = loadModelsConfig(path.join(REPO_ROOT, "models", "models.yaml"));
    const strong = config.models.find((model) => model.id === "strong-a")!;
    expect(strong.cacheHitRatio).toBe(0.02);
    expect(strong.cacheWritePremium).toBe(0);
    const cheap = config.models.find((model) => model.id === "cheap-b")!;
    expect(cheap.cacheHitRatio).toBe(0.2);
  });
});

describe("models.yaml providers", () => {
  it("parses named providers, resolves model env vars, and rejects unknown provider refs", () => {
    const config = loadModelsConfig(writeYaml(MULTI_PROVIDER_YAML));
    expect(config.providers["aliyun-token-plan"]).toEqual({
      baseUrlEnv: "ALIYUN_TP_BASE_URL",
      apiKeyEnv: "ALIYUN_TP_API_KEY",
    });
    expect(config.providers["deepseek-direct"]).toEqual({
      baseUrlEnv: "DEEPSEEK_BASE_URL",
      apiKeyEnv: "DEEPSEEK_API_KEY",
    });
    expect(config.models).toHaveLength(3);
    const strong = config.models.find((model) => model.id === "strong-a")!;
    expect(strong.provider).toBe("aliyun-token-plan");
    expect(strong.baseUrlEnv).toBe("ALIYUN_TP_BASE_URL");
    expect(strong.apiKeyEnv).toBe("ALIYUN_TP_API_KEY");
    const direct = config.models.find((model) => model.id === "deepseek-flash-direct")!;
    expect(direct.provider).toBe("deepseek-direct");
    expect(direct.baseUrlEnv).toBe("DEEPSEEK_BASE_URL");
    expect(direct.apiKeyEnv).toBe("DEEPSEEK_API_KEY");

    expect(() =>
      ModelsConfigSchema.parse({
        providers: {},
        models: [
          {
            id: "bad-ref",
            provider: "missing-provider",
            model: "x",
            costPerMTok: { in: 1, out: 2 },
          },
        ],
      }),
    ).toThrow(/unknown provider.*missing-provider/i);
  });

  it("loads multiple providers at once and checks credentials per provider/model", () => {
    const config = loadModelsConfig(writeYaml(MULTI_PROVIDER_YAML));
    const env = {
      ALIYUN_TP_BASE_URL: "http://localhost:1/v1",
      ALIYUN_TP_API_KEY: "dummy-aliyun",
    };
    const partition = partitionAvailableModels(config.models, env);
    expect(partition.available.map((model) => model.id)).toEqual(["strong-a", "cheap-b"]);
    expect(partition.unavailable.map((info) => info.model.id)).toEqual(["deepseek-flash-direct"]);
    expect(partition.unavailable[0]?.availability.missingEnv).toEqual([
      "DEEPSEEK_BASE_URL",
      "DEEPSEEK_API_KEY",
    ]);
    expect(partition.unavailable[0]?.availability.provider).toBe("deepseek-direct");

    const bothEnv = {
      ...env,
      DEEPSEEK_BASE_URL: "http://localhost:2/v1",
      DEEPSEEK_API_KEY: "dummy-deepseek",
    };
    const allReady = partitionAvailableModels(config.models, bothEnv);
    expect(allReady.available).toHaveLength(3);
    expect(allReady.unavailable).toEqual([]);
    expect(getModelAvailability(config.models[0]!, env).available).toBe(true);
  });

  it("keeps legacy provider: openai-compatible + per-model env names working", () => {
    const config = loadModelsConfig(writeYaml(LEGACY_YAML));
    expect(config.providers).toEqual({});
    const model = config.models[0]!;
    expect(model.provider).toBe("openai-compatible");
    expect(model.baseUrlEnv).toBe("CUSTOM_BASE_URL");
    expect(model.apiKeyEnv).toBe("CUSTOM_API_KEY");
    expect(partitionAvailableModels(config.models, {}).available).toEqual([]);
    expect(
      partitionAvailableModels(config.models, {
        CUSTOM_BASE_URL: "http://localhost:3/v1",
        CUSTOM_API_KEY: "dummy",
      }).available,
    ).toHaveLength(1);
  });

  it("marks missing env vars, reports all-unavailable errors, and leaves fake mode unaffected", () => {
    const config = loadModelsConfig(writeYaml(MULTI_PROVIDER_YAML));
    const partition = partitionAvailableModels(config.models, {});
    expect(partition.available).toEqual([]);
    expect(partition.unavailable).toHaveLength(3);
    const missing = new Set(partition.unavailable.flatMap((info) => info.availability.missingEnv));
    expect(missing.has("ALIYUN_TP_BASE_URL")).toBe(true);
    expect(missing.has("ALIYUN_TP_API_KEY")).toBe(true);
    expect(missing.has("DEEPSEEK_BASE_URL")).toBe(true);
    expect(missing.has("DEEPSEEK_API_KEY")).toBe(true);
    const errorMessage = allModelsUnavailableMessage(partition.unavailable);
    expect(errorMessage).toContain("ALIYUN_TP_BASE_URL");
    expect(errorMessage).toContain("DEEPSEEK_API_KEY");

    const fakePartition = partitionAvailableModels(config.models, {}, { fake: true });
    expect(fakePartition.available).toHaveLength(3);
    expect(fakePartition.unavailable).toEqual([]);
  });

  it("configures Alibaba Token Plan primary models and DeepSeek direct comparison model", () => {
    const config = loadModelsConfig(path.join(REPO_ROOT, "models", "models.yaml"));
    const ids = config.models.map((model) => model.id);
    expect(ids).toEqual(["strong-a", "cheap-b", "deepseek-flash-direct"]);
    expect(ids).not.toContain("mid-c");

    const strong = config.models.find((model) => model.id === "strong-a")!;
    expect(strong.provider).toBe("aliyun-token-plan");
    expect(strong.model).toBe("deepseek-v4.1-flash-1214");
    expect(strong.tier).toBe("strong");
    expect(strong.contextWindow).toBe(1_000_000);
    expect(strong.maxOutputTokens).toBe(32768);
    expect(strong.costPerMTok).toEqual({ in: 0.283, out: 1.131 });
    expect(strong.latencyP95Ms).toBe(12000);

    const cheap = config.models.find((model) => model.id === "cheap-b")!;
    expect(cheap.provider).toBe("aliyun-token-plan");
    expect(cheap.model).toBe("qwen3.8-flash");
    expect(cheap.tier).toBe("cheap");
    expect(cheap.contextWindow).toBe(1_000_000);
    expect(cheap.maxOutputTokens).toBe(32768);
    expect(cheap.costPerMTok).toEqual({ in: 0.14, out: 0.42 });
    expect(cheap.latencyP95Ms).toBe(6000);

    const direct = config.models.find((model) => model.id === "deepseek-flash-direct")!;
    expect(direct.provider).toBe("deepseek-direct");
    expect(direct.model).toBe("deepseek-flash");
    expect(direct.tier).toBe("strong");
    expect(direct.costPerMTok).toEqual({ in: 1.25, out: 10.0 });
  });
});
