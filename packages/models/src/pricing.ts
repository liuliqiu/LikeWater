import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import {
  type CostPerMTok,
  CostPerMTokSchema,
  loadModelsConfig,
  type ModelConfig,
  type ModelsConfig,
  type NightDiscount,
  NightDiscountSchema,
} from "./config.js";

/** Normalized per-model pricing override entry. */
export interface PricingOverrideModel {
  costPerMTok?: CostPerMTok;
  nightDiscount?: NightDiscount;
  version?: string;
}

export interface PricingOverrideFile {
  version?: string;
  updatedAt?: string;
  source?: string;
  models: Record<string, PricingOverrideModel>;
  /** Resolved version (explicit `version` or short content hash). */
  fileHash: string;
  filePath?: string;
}

const RawOverrideModelSchema = z
  .object({
    in: z.number().nonnegative().optional(),
    out: z.number().nonnegative().optional(),
    costPerMTok: CostPerMTokSchema.optional(),
    costOverride: CostPerMTokSchema.optional(),
    override: CostPerMTokSchema.optional(),
    nightDiscount: NightDiscountSchema.optional(),
    version: z.string().min(1).optional(),
  })
  .transform((value) => {
    const cost = value.costPerMTok ?? value.costOverride ?? value.override;
    const flatCost =
      value.in !== undefined && value.out !== undefined
        ? { in: value.in, out: value.out }
        : undefined;
    return {
      costPerMTok: cost ?? flatCost,
      ...(value.nightDiscount ? { nightDiscount: value.nightDiscount } : {}),
      ...(value.version ? { version: value.version } : {}),
    } satisfies PricingOverrideModel;
  });

const RawPricingOverrideFileSchema = z.object({
  version: z.string().min(1).optional(),
  updatedAt: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
  models: z.record(z.string(), RawOverrideModelSchema).default({}),
});

/** Default external pricing override location relative to a repo root. */
export const DEFAULT_PRICING_OVERRIDE_FILE = path.join("data", "pricing-override.yaml");

export function defaultPricingOverridePath(rootDir: string): string {
  return path.join(rootDir, DEFAULT_PRICING_OVERRIDE_FILE);
}

export function parsePricingOverrideText(
  text: string,
  options: { filePath?: string } = {},
): PricingOverrideFile {
  const raw = YAML.parse(text) ?? {};
  const parsed = RawPricingOverrideFileSchema.parse(raw);
  const hash = crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
  return {
    ...(parsed.version ? { version: parsed.version } : {}),
    ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
    ...(parsed.source ? { source: parsed.source } : {}),
    models: parsed.models,
    fileHash: parsed.version ?? `sha256:${hash}`,
    ...(options.filePath ? { filePath: options.filePath } : {}),
  };
}

export function loadPricingOverride(filePath: string): PricingOverrideFile | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  return parsePricingOverrideText(fs.readFileSync(filePath, "utf8"), { filePath });
}

export function loadPricingOverrideForRoot(
  rootDir: string,
  explicitPath?: string,
): PricingOverrideFile | undefined {
  const filePath = explicitPath ? path.resolve(explicitPath) : defaultPricingOverridePath(rootDir);
  return loadPricingOverride(filePath);
}

export interface EffectivePricing {
  /** Price actually used for cost calculation (discount applied). */
  costPerMTok: CostPerMTok;
  /** Effective price before any time-based discount. */
  baseCostPerMTok: CostPerMTok;
  /** Where the effective base price came from. */
  source: "override-file" | "models.yaml";
  /** Human-readable pricing version for audit trails. */
  version: string;
  overrideApplied: boolean;
  nightDiscountApplied: boolean;
  nightDiscountFactor: number;
  nightDiscount?: NightDiscount;
}

function zonedTimeMinutes(now: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(now);
    const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
    const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
    // Intl can report hour "24" at midnight in some environments; normalize it.
    return ((hour % 24) * 60 + minute) % (24 * 60);
  } catch {
    const hour = now.getUTCHours();
    return hour * 60 + now.getUTCMinutes();
  }
}

function parseTimeMinutes(value: string): number {
  const [hours, minutes] = value.split(":").map((part) => Number(part));
  return ((hours ?? 0) % 24) * 60 + (minutes ?? 0);
}

export function isNightDiscountActive(discount: NightDiscount, now: Date): boolean {
  const start = parseTimeMinutes(discount.start);
  const end = parseTimeMinutes(discount.end);
  const current = zonedTimeMinutes(now, discount.timezone ?? "UTC");
  if (start === end) return true;
  if (start < end) return current >= start && current < end;
  // Window wraps midnight (e.g. 22:00 -> 08:00).
  return current >= start || current < end;
}

export interface ResolvePricingOptions {
  override?: PricingOverrideModel;
  overrideVersion?: string;
  now?: Date;
}

/**
 * Resolve the effective pricing for a model. Precedence:
 *   1. external override file entry (when provided / baked onto the model)
 *   2. models.yaml `pricing.override` / `costOverride`
 *   3. models.yaml `costPerMTok`
 * A configured night discount is then applied based on `now` (default: now).
 */
export function resolveEffectivePricing(
  model: ModelConfig,
  options: ResolvePricingOptions = {},
): EffectivePricing {
  const now = options.now ?? new Date();
  let baseCostPerMTok: CostPerMTok;
  let source: EffectivePricing["source"];
  let version: string;
  let overrideApplied = false;

  const externalOverride = options.override;
  if (externalOverride?.costPerMTok) {
    baseCostPerMTok = externalOverride.costPerMTok;
    source = "override-file";
    version =
      externalOverride.version ??
      options.overrideVersion ??
      model.pricingVersion ??
      "override-file";
    overrideApplied = true;
  } else if (model.pricingSource === "override-file") {
    baseCostPerMTok = model.costPerMTok;
    source = "override-file";
    version = model.pricingVersion ?? "override-file";
    overrideApplied = true;
  } else if (model.pricing?.override) {
    baseCostPerMTok = model.pricing.override;
    source = "models.yaml";
    version = model.pricingVersion ?? model.pricing.version ?? "models.yaml";
    overrideApplied = true;
  } else if (model.costOverride) {
    baseCostPerMTok = model.costOverride;
    source = "models.yaml";
    version = model.pricingVersion ?? model.pricing?.version ?? "models.yaml";
    overrideApplied = true;
  } else {
    baseCostPerMTok = model.costPerMTok;
    source = "models.yaml";
    version = model.pricingVersion ?? model.pricing?.version ?? "models.yaml";
  }

  const nightDiscount =
    externalOverride?.nightDiscount ?? model.nightDiscount ?? model.pricing?.nightDiscount;
  const active = nightDiscount ? isNightDiscountActive(nightDiscount, now) : false;
  const factor = active && nightDiscount ? nightDiscount.factor : 1;
  const costPerMTok: CostPerMTok = {
    in: baseCostPerMTok.in * factor,
    out: baseCostPerMTok.out * factor,
  };

  return {
    costPerMTok,
    baseCostPerMTok,
    source,
    version,
    overrideApplied,
    nightDiscountApplied: active,
    nightDiscountFactor: factor,
    ...(nightDiscount ? { nightDiscount } : {}),
  };
}

export function computeCostUsd(
  pricing: Pick<EffectivePricing, "costPerMTok">,
  inputTokens: number,
  outputTokens: number,
): number {
  return (
    (inputTokens * pricing.costPerMTok.in + outputTokens * pricing.costPerMTok.out) / 1_000_000
  );
}

/** Pricing metadata shape stored on model usage / trace events. */
export interface PricingMetadata {
  source: string;
  version: string;
  costPerMTok: CostPerMTok;
  baseCostPerMTok?: CostPerMTok;
  overrideApplied: boolean;
  nightDiscountApplied: boolean;
  nightDiscountFactor: number;
}

export function pricingMetadata(pricing: EffectivePricing): PricingMetadata {
  return {
    source: pricing.source,
    version: pricing.version,
    costPerMTok: pricing.costPerMTok,
    baseCostPerMTok: pricing.baseCostPerMTok,
    overrideApplied: pricing.overrideApplied,
    nightDiscountApplied: pricing.nightDiscountApplied,
    nightDiscountFactor: pricing.nightDiscountFactor,
  };
}

/**
 * Apply an external pricing override file to a models config. The model's
 * `costPerMTok` becomes the override price while `pricingSource` /
 * `pricingVersion` record provenance for router/estimator/adapters.
 */
export function applyPricingOverrideToConfig(
  config: ModelsConfig,
  override: PricingOverrideFile | undefined,
): ModelsConfig {
  if (!override) return config;
  return {
    ...config,
    models: config.models.map((model) => {
      const entry = override.models[model.id];
      if (!entry || (!entry.costPerMTok && !entry.nightDiscount)) return model;
      const version = entry.version ?? override.version ?? override.fileHash;
      return {
        ...model,
        ...(entry.costPerMTok
          ? {
              costPerMTok: entry.costPerMTok,
              pricingSource: "override-file" as const,
            }
          : {}),
        pricingVersion: version,
        // Explicit override wins over models.yaml night discount unless set.
        nightDiscount: entry.nightDiscount ?? model.nightDiscount,
      };
    }),
  };
}

/**
 * Load models.yaml and apply an optional external pricing override file.
 * Defaults to `<rootDir>/data/pricing-override.yaml` when present.
 */
export function loadModelsConfigWithOverrides(
  modelsPath: string,
  options: { rootDir?: string; overridePath?: string } = {},
): { config: ModelsConfig; override?: PricingOverrideFile } {
  const base = loadModelsConfig(modelsPath);
  const modelsDir = path.dirname(path.resolve(modelsPath));
  // Conventional layout is <root>/models/models.yaml; also support a models.yaml
  // passed directly from the repo root directory.
  const defaultRootDir =
    path.basename(modelsDir) === "models" ? path.dirname(modelsDir) : modelsDir;
  const rootDir = options.rootDir ?? defaultRootDir;
  const override = loadPricingOverrideForRoot(rootDir, options.overridePath);
  return {
    config: applyPricingOverrideToConfig(base, override),
    ...(override ? { override } : {}),
  };
}

export interface PricingOverrideModelInput {
  costPerMTok: CostPerMTok;
  nightDiscount?: NightDiscount;
  version?: string;
}

/** Build an override file object from model configs (used by `models refresh`). */
export function buildPricingOverride(options: {
  models: Array<Pick<ModelConfig, "id" | "costPerMTok" | "pricingVersion" | "nightDiscount">>;
  version?: string;
  updatedAt?: string;
  source?: string;
}): PricingOverrideFile {
  const models: Record<string, PricingOverrideModel> = {};
  for (const model of options.models) {
    models[model.id] = {
      costPerMTok: model.costPerMTok,
      ...(model.nightDiscount ? { nightDiscount: model.nightDiscount } : {}),
      ...(model.pricingVersion ? { version: model.pricingVersion } : {}),
    };
  }
  const version = options.version ?? "manual";
  return {
    ...(options.version ? { version: options.version } : {}),
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
    ...(options.source ? { source: options.source } : {}),
    models,
    fileHash: version,
  };
}

/** Serialize a pricing override file to YAML for writing to disk. */
export function serializePricingOverride(override: PricingOverrideFile): string {
  const payload: Record<string, unknown> = {};
  if (override.version) payload.version = override.version;
  if (override.updatedAt) payload.updatedAt = override.updatedAt;
  if (override.source) payload.source = override.source;
  payload.models = override.models;
  return YAML.stringify(payload, { lineWidth: 120 });
}
