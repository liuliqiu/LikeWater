import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HarnessSpec } from "@likewater/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HarnessLibrary } from "../src/index.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-harness-lib-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function spec(overrides: Partial<HarnessSpec> = {}): Omit<HarnessSpec, "version"> {
  return {
    id: "my-harness",
    level: "medium",
    systemTemplate: "Do {{input}}. Acceptance: {{acceptance}}",
    tools: { allow: ["read_file"] },
    maxTurns: 4,
    createdBy: "generated",
    ...overrides,
  };
}

describe("HarnessLibrary", () => {
  it("auto-increments versions, writes index and refuses overwrite", () => {
    const library = new HarnessLibrary({ dir });
    const v1 = library.save(spec());
    expect(v1.spec.version).toBe(1);
    expect(fs.existsSync(path.join(dir, "my-harness@1.yaml"))).toBe(true);
    const v2 = library.save(spec({ maxTurns: 6 }));
    expect(v2.spec.version).toBe(2);
    expect(fs.existsSync(path.join(dir, "my-harness@2.yaml"))).toBe(true);

    const index = library.index();
    expect(index.harnesses.map((h) => `${h.id}@${h.version}`)).toEqual([
      "my-harness@1",
      "my-harness@2",
    ]);
    expect(index.harnesses[0]?.level).toBe("medium");
    expect(index.harnesses[0]?.createdBy).toBe("generated");

    expect(library.load("my-harness").spec.version).toBe(2);
    expect(library.load("my-harness@1").spec.maxTurns).toBe(4);
    expect(library.load("my-harness@2").spec.maxTurns).toBe(6);

    const before = fs.readFileSync(path.join(dir, "my-harness@1.yaml"), "utf8");
    expect(() => library.save(spec({ version: 1 }))).toThrow(/overwrite/i);
    expect(fs.readFileSync(path.join(dir, "my-harness@1.yaml"), "utf8")).toBe(before);
    expect(fs.existsSync(path.join(dir, "my-harness@3.yaml"))).toBe(false);
  });

  it("rejects invalid harnesses on save without writing files", () => {
    const library = new HarnessLibrary({ dir });
    expect(() => library.save(spec({ tools: { allow: ["evil_tool"] } }))).toThrow();
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".yaml"))).toEqual([]);
  });

  it("passes extraToolNames through to harness compilation", () => {
    const strict = new HarnessLibrary({ dir });
    expect(() =>
      strict.save(spec({ id: "custom-harness", tools: { allow: ["word_count"] } })),
    ).toThrow(/word_count/);
    const permissive = new HarnessLibrary({ dir, extraToolNames: ["word_count"] });
    const saved = permissive.save(
      spec({ id: "custom-harness", tools: { allow: ["read_file", "word_count"] } }),
    );
    expect(saved.spec.tools.allow).toEqual(["read_file", "word_count"]);
    expect(permissive.load("custom-harness").spec.tools.allow).toContain("word_count");
    expect(permissive.listSpecs().map((s) => s.id)).toContain("custom-harness");
  });

  it("rebuilds a missing/stale index from files on disk", () => {
    const library = new HarnessLibrary({ dir });
    library.save(spec());
    fs.rmSync(path.join(dir, "index.json"));
    const index = library.index();
    expect(index.harnesses).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, "index.json"))).toBe(true);
  });

  it("create:false does not create a missing directory and lists nothing until save", () => {
    const missingDir = path.join(dir, "nested", "harnesses");
    const library = new HarnessLibrary({ dir: missingDir, create: false });
    expect(fs.existsSync(missingDir)).toBe(false);
    expect(library.list()).toEqual([]);
    expect(library.index().harnesses).toEqual([]);
    expect(fs.existsSync(missingDir)).toBe(false);

    library.save(spec());
    expect(fs.existsSync(missingDir)).toBe(true);
    expect(library.list().map((entry) => entry.id)).toEqual(["my-harness"]);
  });
});
