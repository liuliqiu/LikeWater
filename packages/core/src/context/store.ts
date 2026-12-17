import fs from "node:fs";
import path from "node:path";
import {
  type Blueprint,
  BlueprintSchema,
  type Chunk,
  ChunkSchema,
  type ContextMap,
  ContextMapSchema,
  type TurnGroup,
  TurnGroupSchema,
} from "./types.js";

export interface ContextStoreOptions {
  runDir: string;
}

/**
 * Synchronous on-disk store for context_tool artifacts under `<runDir>/context/`.
 * Missing directories/files are treated as empty collections.
 */
export class ContextStore {
  readonly contextDir: string;
  readonly chunksFile: string;
  readonly blueprintsFile: string;
  readonly turnGroupsFile: string;
  readonly contextMapFile: string;

  constructor(options: ContextStoreOptions) {
    this.contextDir = path.join(options.runDir, "context");
    this.chunksFile = path.join(this.contextDir, "chunks.jsonl");
    this.blueprintsFile = path.join(this.contextDir, "blueprints.jsonl");
    this.turnGroupsFile = path.join(this.contextDir, "turn-groups.json");
    this.contextMapFile = path.join(this.contextDir, "context-map.json");
  }

  private ensureDir(): void {
    fs.mkdirSync(this.contextDir, { recursive: true });
  }

  private readJsonl<T>(file: string, parse: (value: unknown) => T): T[] {
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, "utf8");
    const out: T[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      out.push(parse(JSON.parse(trimmed)));
    }
    return out;
  }

  private appendJsonl(file: string, values: unknown[]): void {
    if (values.length === 0) return;
    this.ensureDir();
    const lines = values.map((value) => JSON.stringify(value)).join("\n");
    fs.appendFileSync(file, `${lines}\n`, "utf8");
  }

  private writeJsonAtomic(file: string, value: unknown): void {
    this.ensureDir();
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  }

  private readJson<T>(file: string, parse: (value: unknown) => T, fallback: () => T): T {
    if (!fs.existsSync(file)) return fallback();
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!raw) return fallback();
    return parse(JSON.parse(raw));
  }

  readTurnGroups(): TurnGroup[] {
    return this.readJson(
      this.turnGroupsFile,
      (value) => TurnGroupSchema.array().parse(value),
      () => [],
    );
  }

  writeTurnGroups(groups: TurnGroup[]): void {
    const validated = TurnGroupSchema.array().parse(groups);
    this.writeJsonAtomic(this.turnGroupsFile, validated);
  }

  appendChunks(chunks: Chunk[]): void {
    this.appendJsonl(this.chunksFile, chunks);
  }

  readChunks(): Chunk[] {
    return this.readJsonl(this.chunksFile, (value) => ChunkSchema.parse(value));
  }

  appendBlueprint(blueprint: Blueprint): void {
    const validated = BlueprintSchema.parse(blueprint);
    this.appendJsonl(this.blueprintsFile, [validated]);
  }

  readBlueprints(): Blueprint[] {
    return this.readJsonl(this.blueprintsFile, (value) => BlueprintSchema.parse(value));
  }

  defaultContextMap(): ContextMap {
    return { clusters: [], neighbors: {}, updatedAt: new Date().toISOString() };
  }

  readContextMap(): ContextMap {
    return this.readJson(
      this.contextMapFile,
      (value) => ContextMapSchema.parse(value),
      () => this.defaultContextMap(),
    );
  }

  writeContextMap(map: ContextMap): void {
    const validated = ContextMapSchema.parse(map);
    this.writeJsonAtomic(this.contextMapFile, validated);
  }
}
