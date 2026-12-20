import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPricingOverrideToConfig,
  buildPricingOverride,
  computeCostUsd,
  createModelAdapter,
  FakeAdapter,
  isNightDiscountActive,
  loadModelsConfig,
  loadModelsConfigWithOverrides,
  type ModelConfig,
  ModelsConfigSchema,
  parsePricingOverrideText,
  resolveEffectivePricing,
  serializePricingOverride,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-pricing-"));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, "utf8");
  return file;
}

function baseModel(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: "m",
    provider: "fake",
    model: "m",
    contextWindow: 1000,
    costPerMTok: { in: 2, out: 4 },
    capabilities: { tools: true, structuredOutput: true },
    ...overrides,
  };
}

const NIGHT_YAML = `
models:
  - id: night-model
    provider: fake
    model: fake-night
    costPerMTok: { in: 2, out: 4 }
    pricing:
      version: "2026-12"
      nightDiscount:
        start: "22:00"
        end: "08:00"
        factor: 0.5
        timezone: UTC
  - id: override-model
    provider: fake
    model: fake-override
    costPerMTok: { in: 2, out: 4 }
    costOverride: { in: 1, out: 3 }
    pricingVersion: "manual-override"
`;

describe("model pricing resolution", () => {
  it("keeps legacy costPerMTok behavior when no override or discount is configured", () => {
    const model = baseModel();
    const pricing = resolveEffectivePricing(model, { now: new Date("2026-12-20T23:00:00Z") });
    expect(pricing.costPerMTok).toEqual({ in: 2, out: 4 });
    expect(pricing.source).toBe("models.yaml");
    expect(pricing.version).toBe("models.yaml");
    expect(pricing.overrideApplied).toBe(false);
    expect(pricing.nightDiscountApplied).toBe(false);
    expect(computeCostUsd(pricing, 1000, 500)).toBe((1000 * 2 + 500 * 4) / 1_000_000);
  });

  it("applies models.yaml pricing.override/costOverride over base costPerMTok", () => {
    const config = loadModelsConfig(tempFile("models.yaml", NIGHT_YAML));
    const model = config.models.find((m) => m.id === "override-model")!;
    const pricing = resolveEffectivePricing(model);
    expect(pricing.costPerMTok).toEqual({ in: 1, out: 3 });
    expect(pricing.overrideApplied).toBe(true);
    expect(pricing.source).toBe("models.yaml");
    expect(pricing.version).toBe("manual-override");
  });

  it("applies night discount only inside the configured window (midnight wrap)", () => {
    const config = loadModelsConfig(tempFile("models.yaml", NIGHT_YAML));
    const model = config.models.find((m) => m.id === "night-model")!;
    const day = resolveEffectivePricing(model, { now: new Date("2026-12-20T12:00:00Z") });
    expect(day.nightDiscountApplied).toBe(false);
    expect(day.costPerMTok).toEqual({ in: 2, out: 4 });
    expect(day.version).toBe("2026-12");

    const late = resolveEffectivePricing(model, { now: new Date("2026-12-20T23:30:00Z") });
    expect(late.nightDiscountApplied).toBe(true);
    expect(late.nightDiscountFactor).toBe(0.5);
    expect(late.costPerMTok).toEqual({ in: 1, out: 2 });

    const early = resolveEffectivePricing(model, { now: new Date("2026-12-20T07:59:00Z") });
    expect(early.nightDiscountApplied).toBe(true);
    const boundary = resolveEffectivePricing(model, { now: new Date("2026-12-20T08:00:00Z") });
    expect(boundary.nightDiscountApplied).toBe(false);
  });

  it("evaluates timezone-aware night windows", () => {
    const discount = {
      start: "22:00",
      end: "08:00",
      factor: 0.5,
      timezone: "Asia/Shanghai",
    };
    // 16:00 UTC == 00:00 Asia/Shanghai -> inside window.
    expect(isNightDiscountActive(discount, new Date("2026-12-20T16:00:00Z"))).toBe(true);
    // 04:00 UTC == 12:00 Asia/Shanghai -> outside window.
    expect(isNightDiscountActive(discount, new Date("2026-12-20T04:00:00Z"))).toBe(false);
  });

  it("external override file wins over models.yaml override and records version", () => {
    const modelsFile = tempFile("models.yaml", NIGHT_YAML);
    const dir = path.dirname(modelsFile);
    fs.mkdirSync(path.join(dir, "data"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "data", "pricing-override.yaml"),
      `version: "external-2026-12-20"
models:
  override-model:
    costPerMTok: { in: 0.5, out: 1.5 }
  night-model:
    costPerMTok: { in: 1, out: 2 }
    nightDiscount: { start: "22:00", end: "08:00", factor: 0.25, timezone: UTC }
`,
      "utf8",
    );
    const { config, override } = loadModelsConfigWithOverrides(modelsFile);
    expect(override?.fileHash).toBe("external-2026-12-20");
    const overrideModel = config.models.find((m) => m.id === "override-model")!;
    expect(overrideModel.pricingSource).toBe("override-file");
    expect(overrideModel.pricingVersion).toBe("external-2026-12-20");
    const pricing = resolveEffectivePricing(overrideModel);
    expect(pricing.source).toBe("override-file");
    expect(pricing.version).toBe("external-2026-12-20");
    expect(pricing.costPerMTok).toEqual({ in: 0.5, out: 1.5 });

    const nightModel = config.models.find((m) => m.id === "night-model")!;
    const night = resolveEffectivePricing(nightModel, {
      now: new Date("2026-12-20T23:00:00Z"),
    });
    expect(night.costPerMTok).toEqual({ in: 0.25, out: 0.5 });
    expect(night.nightDiscountApplied).toBe(true);
  });

  it("parses override files in flat {in,out} form and serializes generated snapshots", () => {
    const parsed = parsePricingOverrideText(`models:
  m:
    in: 1
    out: 2
`);
    expect(parsed.models.m?.costPerMTok).toEqual({ in: 1, out: 2 });
    expect(parsed.fileHash).toMatch(/^sha256:/);

    const base = ModelsConfigSchema.parse({
      models: [
        {
          id: "m",
          provider: "fake",
          model: "m",
          costPerMTok: { in: 2, out: 4 },
          nightDiscount: { start: "22:00", end: "08:00", factor: 0.5 },
        },
      ],
    });
    const built = buildPricingOverride({ models: base.models, version: "v1" });
    expect(built.models.m?.nightDiscount?.factor).toBe(0.5);
    const text = serializePricingOverride(built);
    const reparsed = parsePricingOverrideText(text);
    expect(reparsed.version).toBe("v1");
    expect(reparsed.models.m?.costPerMTok).toEqual({ in: 2, out: 4 });

    const applied = applyPricingOverrideToConfig(base, {
      version: "v2",
      models: { m: { costPerMTok: { in: 0.1, out: 0.2 } } },
      fileHash: "v2",
    });
    expect(applied.models[0]?.costPerMTok).toEqual({ in: 0.1, out: 0.2 });
    expect(applied.models[0]?.pricingSource).toBe("override-file");
    expect(resolveEffectivePricing(applied.models[0]!).version).toBe("v2");
  });

  it("adapter cost calculation uses effective override/night pricing and exposes metadata", async () => {
    const model = baseModel({
      costOverride: { in: 1, out: 2 },
      nightDiscount: { start: "22:00", end: "08:00", factor: 0.5, timezone: "UTC" },
      pricingVersion: "night-v1",
    });
    const dayAdapter = createModelAdapter(model, {
      fake: true,
      fakeScript: [{ text: "ok", usage: { inputTokens: 1000, outputTokens: 500 } }],
      now: () => new Date("2026-12-20T12:00:00Z"),
    });
    const day = await dayAdapter.call({ messages: [{ role: "user", content: "hi" }] });
    expect(day.usage.costUsd).toBeCloseTo((1000 * 1 + 500 * 2) / 1_000_000, 10);
    expect(day.usage.pricing).toMatchObject({
      source: "models.yaml",
      version: "night-v1",
      overrideApplied: true,
      nightDiscountApplied: false,
    });

    const nightAdapter = createModelAdapter(model, {
      fake: true,
      fakeScript: [{ text: "ok", usage: { inputTokens: 1000, outputTokens: 500 } }],
      now: () => new Date("2026-12-20T23:00:00Z"),
    });
    const night = await nightAdapter.call({ messages: [{ role: "user", content: "hi" }] });
    expect(night.usage.costUsd).toBeCloseTo((1000 * 0.5 + 500 * 1) / 1_000_000, 10);
    expect(night.usage.pricing?.nightDiscountApplied).toBe(true);
    expect(night.usage.pricing?.nightDiscountFactor).toBe(0.5);

    // Direct FakeAdapter remains backward compatible without pricing metadata.
    const plain = await new FakeAdapter({
      script: [{ text: "ok", usage: { inputTokens: 1000, outputTokens: 500 } }],
      costPerMTok: { in: 2, out: 4 },
    }).call({ messages: [{ role: "user", content: "hi" }] });
    expect(plain.usage.costUsd).toBeCloseTo((1000 * 2 + 500 * 4) / 1_000_000, 10);
    expect(plain.usage.pricing).toBeUndefined();
  });
});
