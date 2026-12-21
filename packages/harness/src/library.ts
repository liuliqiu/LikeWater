import fs from "node:fs";
import path from "node:path";
import type { HarnessSpec } from "@likewater/core";
import { dumpYaml, loadYamlFile, nowIso, writeJsonFile } from "@likewater/core";
import { type CompiledHarness, compileHarness } from "./compiler.js";

export interface HarnessIndexEntry {
  id: string;
  version: number;
  level: HarnessSpec["level"];
  target?: HarnessSpec["target"];
  createdBy: HarnessSpec["createdBy"];
  file: string;
  notes?: string;
}

export interface HarnessIndex {
  version: 1;
  updatedAt: string;
  harnesses: HarnessIndexEntry[];
}

export interface HarnessLibraryOptions {
  dir?: string;
  rootDir?: string;
  /** Additional allowed tool names (custom tools) accepted by harness linting. */
  extraToolNames?: string[];
  /** Create the harness directory on construction when missing (default true; false for read-only listing). */
  create?: boolean;
}

const HARNESS_FILE_RE = /^(.+)@(\d+)\.yaml$/;

export class HarnessLibrary {
  readonly dir: string;
  readonly extraToolNames: string[];
  private readonly create: boolean;

  constructor(options: HarnessLibraryOptions | string = {}) {
    this.extraToolNames = typeof options === "string" ? [] : [...(options.extraToolNames ?? [])];
    if (typeof options === "string") {
      this.dir = path.resolve(options);
      this.create = true;
    } else if (options.dir) {
      this.dir = path.resolve(options.dir);
      this.create = options.create !== false;
    } else {
      this.dir = path.join(path.resolve(options.rootDir ?? process.cwd()), "harnesses");
      this.create = options.create !== false;
    }
    if (this.create) fs.mkdirSync(this.dir, { recursive: true });
  }

  private compileOptions(): { extraToolNames: string[] } {
    return { extraToolNames: this.extraToolNames };
  }

  get indexPath(): string {
    return path.join(this.dir, "index.json");
  }

  /** Scan harness YAML files in the directory. */
  listSpecs(): HarnessSpec[] {
    if (!fs.existsSync(this.dir)) return [];
    const files = fs
      .readdirSync(this.dir)
      .filter((file) => HARNESS_FILE_RE.test(file))
      .sort();
    const specs: HarnessSpec[] = [];
    for (const file of files) {
      const spec = loadYamlFile<unknown>(path.join(this.dir, file));
      specs.push(compileHarness(spec, this.compileOptions()).spec);
    }
    return specs.sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version);
  }

  /** Rebuild index.json from YAML files on disk; returns the index. */
  rebuildIndex(): HarnessIndex {
    const specs = this.listSpecs();
    const entries: HarnessIndexEntry[] = specs.map((spec) => ({
      id: spec.id,
      version: spec.version,
      level: spec.level,
      target: spec.target,
      createdBy: spec.createdBy,
      file: `${spec.id}@${spec.version}.yaml`,
      notes: spec.notes,
    }));
    const index: HarnessIndex = {
      version: 1,
      updatedAt: nowIso(),
      harnesses: entries,
    };
    writeJsonFile(this.indexPath, index);
    return index;
  }

  /** Read index.json, rebuilding it if missing or stale. */
  index(): HarnessIndex {
    if (!fs.existsSync(this.dir)) {
      return { version: 1, updatedAt: nowIso(), harnesses: [] };
    }
    const specs = this.listSpecs();
    const expectedFiles = new Set(specs.map((spec) => `${spec.id}@${spec.version}.yaml`));
    let index: HarnessIndex | undefined;
    if (fs.existsSync(this.indexPath)) {
      try {
        index = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as HarnessIndex;
      } catch {
        index = undefined;
      }
    }
    const indexedFiles = new Set((index?.harnesses ?? []).map((entry) => entry.file));
    const stale =
      !index ||
      indexedFiles.size !== expectedFiles.size ||
      [...expectedFiles].some((file) => !indexedFiles.has(file));
    if (stale || !index) return this.rebuildIndex();
    return index;
  }

  list(): HarnessIndexEntry[] {
    return this.index().harnesses;
  }

  load(idRef: string): CompiledHarness {
    const file = this.resolveFile(idRef);
    const raw = loadYamlFile<unknown>(file);
    return compileHarness(raw, this.compileOptions());
  }

  loadSpec(idRef: string): HarnessSpec {
    return this.load(idRef).spec;
  }

  resolveFile(idRef: string): string {
    if (idRef.includes("@")) {
      const [id, versionText] = idRef.split("@");
      const version = Number(versionText);
      if (!id || !Number.isInteger(version) || version <= 0) {
        throw new Error(`Invalid harness reference: ${idRef}`);
      }
      const file = path.join(this.dir, `${id}@${version}.yaml`);
      if (!fs.existsSync(file)) throw new Error(`Harness not found: ${idRef}`);
      return file;
    }
    const files = fs
      .readdirSync(this.dir)
      .map((file) => {
        const match = HARNESS_FILE_RE.exec(file);
        return match && match[1] === idRef ? { file, version: Number(match[2]) } : undefined;
      })
      .filter((x): x is { file: string; version: number } => Boolean(x))
      .sort((a, b) => b.version - a.version);
    const latest = files[0];
    if (!latest) throw new Error(`Harness not found: ${idRef}`);
    return path.join(this.dir, latest.file);
  }

  /** Save a new harness version. Iterating an existing id auto-increments; overwrites are refused. */
  save(input: Omit<HarnessSpec, "version"> & { version?: number }): CompiledHarness {
    fs.mkdirSync(this.dir, { recursive: true });
    const existing = this.listSpecs().filter((spec) => spec.id === input.id);
    const maxVersion = existing.reduce((max, spec) => Math.max(max, spec.version), 0);
    const requestedVersion = input.version;
    let version: number;
    if (requestedVersion === undefined) {
      version = maxVersion + 1;
    } else {
      if (!Number.isInteger(requestedVersion) || requestedVersion <= 0) {
        throw new Error(`Invalid harness version: ${requestedVersion}`);
      }
      if (existing.some((spec) => spec.version === requestedVersion)) {
        throw new Error(`Refusing to overwrite existing harness ${input.id}@${requestedVersion}`);
      }
      version = requestedVersion;
    }
    const compiled = compileHarness({ ...input, version }, this.compileOptions());
    const file = path.join(this.dir, `${compiled.spec.id}@${version}.yaml`);
    if (fs.existsSync(file)) {
      throw new Error(`Refusing to overwrite existing harness file ${path.basename(file)}`);
    }
    fs.writeFileSync(file, dumpYaml(compiled.spec), "utf8");
    this.rebuildIndex();
    return compiled;
  }
}
