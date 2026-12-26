import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ModelAdapter, ModelCapabilities, ModelRequest, ModelResponse } from "@likewater/core";
import { ensureDir } from "@likewater/core";
import { z } from "zod";

export const CassetteEntrySchema = z.object({
  key: z.string(),
  request: z.record(z.string(), z.unknown()),
  response: z.object({
    text: z.string(),
    toolCalls: z.array(z.object({ id: z.string(), name: z.string(), arguments: z.unknown() })),
    usage: z.object({
      inputTokens: z.number(),
      outputTokens: z.number(),
      totalTokens: z.number().optional(),
      costUsd: z.number(),
    }),
    latencyMs: z.number(),
    finishReason: z.string(),
  }),
});
export type CassetteEntry = z.infer<typeof CassetteEntrySchema>;

export const CassetteFileSchema = z.object({
  version: z.literal(1),
  adapterId: z.string(),
  createdAt: z.string(),
  entries: z.array(CassetteEntrySchema),
});
export type CassetteFile = z.infer<typeof CassetteFileSchema>;

export type CassetteMode = "record" | "replay" | "passthrough";

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(",")}}`;
}

export function requestKey(req: ModelRequest, _adapterId?: string): string {
  const payload = {
    system: req.system,
    messages: req.messages,
    tools: req.tools ?? [],
    responseFormat: req.responseFormat,
    temperature: req.temperature,
    maxOutputTokens: req.maxOutputTokens,
  };
  return crypto.createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function serializeRequest(req: ModelRequest): Record<string, unknown> {
  return JSON.parse(JSON.stringify(req)) as Record<string, unknown>;
}

/**
 * Record model request/response pairs to a cassette JSON file, or replay them
 * deterministically without touching a real provider.
 */
export class Cassette {
  readonly filePath: string;
  readonly mode: CassetteMode;
  private data: CassetteFile;
  private cursor = 0;
  private readonly consumed = new Set<number>();

  constructor(filePath: string, mode: CassetteMode) {
    this.filePath = path.resolve(filePath);
    this.mode = mode;
    if (mode === "replay") {
      if (!fs.existsSync(this.filePath)) {
        throw new Error(`Cassette file not found for replay: ${this.filePath}`);
      }
      this.data = CassetteFileSchema.parse(JSON.parse(fs.readFileSync(this.filePath, "utf8")));
    } else {
      this.data = {
        version: 1,
        adapterId: "unknown",
        createdAt: new Date().toISOString(),
        entries: [],
      };
    }
  }

  private flush(): void {
    ensureDir(path.dirname(this.filePath));
    fs.writeFileSync(this.filePath, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
  }

  wrap(adapter: ModelAdapter): ModelAdapter {
    if (this.mode === "passthrough") return adapter;
    this.data.adapterId = adapter.id;
    const cassette = this;
    const wrapper: ModelAdapter = {
      id: adapter.id,
      capabilities: adapter.capabilities,
      async call(req, signal, hooks) {
        if (cassette.mode === "replay") {
          const response = cassette.replayCall(adapter.id, req);
          if (hooks?.onTextDelta && response.text) {
            hooks.onTextDelta(response.text);
          }
          return response;
        }
        const response = await adapter.call(req, signal, hooks);
        cassette.recordCall(adapter.id, req, response);
        return response;
      },
    };
    if (adapter.generateObject) {
      wrapper.generateObject = async (req, schema, signal, hooks) => {
        if (cassette.mode === "replay") {
          const response = cassette.replayCall(adapter.id, req);
          const object = schema.parse(JSON.parse(response.text));
          return { object, response };
        }
        const result = await adapter.generateObject!(req, schema, signal, hooks);
        cassette.recordCall(adapter.id, req, {
          ...result.response,
          text: result.response.text || JSON.stringify(result.object),
        });
        return result;
      };
    }
    return wrapper;
  }

  private recordCall(adapterId: string, req: ModelRequest, response: ModelResponse): void {
    const key = requestKey(req, adapterId);
    this.data.entries.push({
      key,
      request: serializeRequest(req),
      response: {
        text: response.text,
        toolCalls: response.toolCalls,
        usage: response.usage,
        latencyMs: response.latencyMs,
        finishReason: response.finishReason,
      },
    });
    this.flush();
  }

  private replayCall(adapterId: string, req: ModelRequest): ModelResponse {
    const key = requestKey(req, adapterId);
    let foundIndex = -1;
    for (let i = 0; i < this.data.entries.length; i++) {
      if (this.consumed.has(i)) continue;
      if (this.data.entries[i]?.key === key) {
        foundIndex = i;
        break;
      }
    }
    if (foundIndex < 0) {
      // Fall back to the next sequential entry when replaying an identical request shape.
      const cursorEntry = this.data.entries[this.cursor];
      if (cursorEntry && !this.consumed.has(this.cursor)) {
        foundIndex = this.cursor;
      }
    }
    if (foundIndex < 0) {
      throw new Error(
        `Cassette replay miss for ${adapterId} (key=${key.slice(0, 12)}…); no matching recorded response in ${this.filePath}`,
      );
    }
    this.consumed.add(foundIndex);
    this.cursor = foundIndex + 1;
    const entry = this.data.entries[foundIndex];
    if (!entry) {
      throw new Error(`Cassette replay miss for ${adapterId} (index=${foundIndex})`);
    }
    return {
      text: entry.response.text,
      toolCalls: entry.response.toolCalls,
      usage: entry.response.usage,
      latencyMs: entry.response.latencyMs,
      finishReason: entry.response.finishReason,
    };
  }
}

export function cassetteModeFromEnv(env: NodeJS.ProcessEnv = process.env): CassetteMode {
  const raw = env.LW_CASSETTE?.trim().toLowerCase();
  if (raw === "record" || raw === "replay") return raw;
  return "passthrough";
}

export function createCassetteAdapter(options: {
  adapter: ModelAdapter;
  filePath: string;
  mode?: CassetteMode;
}): ModelAdapter {
  const mode = options.mode ?? cassetteModeFromEnv();
  if (mode === "passthrough") return options.adapter;
  const cassette = new Cassette(options.filePath, mode);
  return cassette.wrap(options.adapter);
}

/** Build a replay-only adapter (no provider/API key required). */
export function createReplayAdapter(options: {
  filePath: string;
  id: string;
  capabilities: ModelCapabilities;
  mode?: "record" | "replay" | "passthrough";
}): ModelAdapter {
  const mode = options.mode ?? cassetteModeFromEnv();
  if (mode === "passthrough") {
    throw new Error("createReplayAdapter called without replay mode");
  }
  const cassette = new Cassette(options.filePath, mode);
  const shell: ModelAdapter = {
    id: options.id,
    capabilities: options.capabilities,
    async call() {
      throw new Error("replay adapter shell should not call the network");
    },
  };
  return cassette.wrap(shell);
}
