import path from "node:path";
import type { HarnessSpec } from "@likewater/core";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  ALLOWED_SLOTS,
  compileHarness,
  extractSlots,
  HarnessCompileError,
  HarnessLibrary,
  lintHarness,
} from "../src/index.js";

function baseSpec(overrides: Partial<HarnessSpec> = {}): HarnessSpec {
  return {
    id: "test-harness",
    version: 1,
    level: "medium",
    systemTemplate: "Do {{input}} in {{workspace}} with {{tools}}; acceptance: {{acceptance}}",
    tools: { allow: ["read_file", "write_file"] },
    maxTurns: 5,
    createdBy: "hand",
    ...overrides,
  };
}

describe("HarnessCompiler", () => {
  it("extracts slots and renders them", () => {
    expect(extractSlots("a {{input}} b {{ tools }} c {{input}}")).toEqual(["input", "tools"]);
    expect(ALLOWED_SLOTS).toEqual(["input", "tools", "workspace", "acceptance"]);
    const compiled = compileHarness(baseSpec());
    expect(
      compiled.render({ input: "TASK", workspace: "/w", tools: "read_file", acceptance: "tests" }),
    ).toBe("Do TASK in /w with read_file; acceptance: tests");
    expect(compiled.slots).toContain("acceptance");
    expect(compiled.allowedTools).toEqual(["read_file", "write_file"]);
  });

  it("rejects invalid slots", () => {
    expect(() =>
      compileHarness(baseSpec({ systemTemplate: "{{input}} {{secret_slot}} {{acceptance}}" })),
    ).toThrowError(HarnessCompileError);
    try {
      compileHarness(baseSpec({ systemTemplate: "{{input}} {{bad}}" }));
    } catch (error) {
      expect((error as HarnessCompileError).issues.join(" ")).toContain("invalid slot {{bad}}");
    }
  });

  it("rejects tools outside the registry whitelist", () => {
    const issues = lintHarness(baseSpec({ tools: { allow: ["read_file", "shell_exec"] } }));
    expect(issues.join(" ")).toContain("shell_exec");
    expect(() => compileHarness(baseSpec({ tools: { allow: ["shell_exec"] } }))).toThrow(
      HarnessCompileError,
    );
  });

  it("accepts extra custom tool names when provided", () => {
    const spec = baseSpec({ tools: { allow: ["read_file", "word_count"] } });
    expect(() => compileHarness(spec)).toThrow(HarnessCompileError);
    expect(lintHarness(spec, { extraToolNames: ["word_count"] })).toEqual([]);
    const compiled = compileHarness(spec, { extraToolNames: ["word_count"] });
    expect(compiled.allowedTools).toEqual(["read_file", "word_count"]);
    // Built-in whitelist is unaffected by extraToolNames.
    expect(
      lintHarness(baseSpec({ tools: { allow: ["evil_tool"] } }), {
        extraToolNames: ["word_count"],
      }).join(" "),
    ).toContain("evil_tool");
  });

  it("rejects maxTurns > 100", () => {
    expect(() => compileHarness(baseSpec({ maxTurns: 101 }))).toThrow(HarnessCompileError);
    expect(() => compileHarness(baseSpec({ maxTurns: 100 }))).not.toThrow();
  });

  it("requires steps for tight harness", () => {
    expect(() => compileHarness(baseSpec({ level: "tight", steps: [] }))).toThrow(
      HarnessCompileError,
    );
    expect(() =>
      compileHarness(
        baseSpec({
          level: "tight",
          steps: [{ id: "only", instruction: "Do the thing" }],
        }),
      ),
    ).not.toThrow();
  });

  it("requires acceptance slot or outputSchema", () => {
    expect(() =>
      compileHarness(baseSpec({ systemTemplate: "Do {{input}}", outputSchema: undefined })),
    ).toThrow(HarnessCompileError);
    expect(() =>
      compileHarness(baseSpec({ systemTemplate: "Do {{input}}", outputSchema: "TaskEstimate" })),
    ).not.toThrow();
  });

  it("rejects checkpoints referencing unknown steps and duplicate step ids", () => {
    const issues = lintHarness(
      baseSpec({
        steps: [
          { id: "a", instruction: "one" },
          { id: "a", instruction: "two" },
        ],
        checkpoints: [{ afterStep: "missing", kind: "self-check" }],
      }),
    );
    expect(issues.join(" ")).toContain("duplicate step");
    expect(issues.join(" ")).toContain("unknown step");
  });

  it("validates schema shape (invalid level/createdBy etc.)", () => {
    expect(() =>
      compileHarness({ ...baseSpec(), level: "ultra" } as unknown as HarnessSpec),
    ).toThrow(HarnessCompileError);
  });
});

describe("harness templates in repo", () => {
  const library = new HarnessLibrary({ dir: path.join(REPO_ROOT, "harnesses") });

  it("loads the 9 hand-written templates", () => {
    const specs = library.listSpecs();
    const refs = specs.map((s) => `${s.id}@${s.version}`);
    expect(refs).toEqual([
      "estimate-tight@1",
      "execute-freehand@1",
      "execute-loose@1",
      "execute-medium@1",
      "execute-opencode@1",
      "execute-opencode@2",
      "execute-opencode@3",
      "execute-pi@1",
      "report-medium@1",
    ]);
    for (const spec of specs) {
      expect(spec.createdBy).toBe("hand");
    }
    expect(library.load("estimate-tight").spec.level).toBe("tight");
    expect(library.load("execute-loose@1").spec.maxTurns).toBe(50);
    expect(library.load("execute-medium@1").spec.maxTurns).toBe(50);
    expect(library.load("execute-medium@1").spec.escalationPolicy?.onVerificationFail).toBe(
      "stronger-model",
    );
    expect(library.load("report-medium@1").spec.level).toBe("medium");
  });

  it("compiles execute-opencode with full tool set and environment guidance", () => {
    const compiled = library.load("execute-opencode@1");
    const spec = compiled.spec;
    expect(spec.level).toBe("medium");
    expect(spec.maxTurns).toBe(50);
    expect(spec.tools.allow).toEqual([
      "read_file",
      "write_file",
      "edit_file",
      "list_dir",
      "glob",
      "grep",
      "run_command",
    ]);
    expect(spec.escalationPolicy?.onVerificationFail).toBe("stronger-model");
    expect(spec.steps).toBeUndefined();
    expect(compiled.slots).toEqual(
      expect.arrayContaining(["input", "workspace", "tools", "acceptance"]),
    );
    expect(spec.systemTemplate).toContain("OpenCode");
    expect(spec.systemTemplate).toMatch(/read before you edit/i);
    expect(spec.systemTemplate).toMatch(/date/i);
    expect(spec.systemTemplate).toMatch(/commit/i);
    expect(spec.systemTemplate).toMatch(/concise/i);
  });

  it("compiles execute-opencode@2 as the 100-turn long-task harness", () => {
    const compiled = library.load("execute-opencode@2");
    const v1 = library.load("execute-opencode@1").spec;
    const spec = compiled.spec;
    expect(spec.id).toBe("execute-opencode");
    expect(spec.version).toBe(2);
    expect(spec.level).toBe("medium");
    expect(spec.maxTurns).toBe(100);
    expect(spec.tools).toEqual(v1.tools);
    expect(spec.systemTemplate).toBe(v1.systemTemplate);
    expect(spec.escalationPolicy).toEqual(v1.escalationPolicy);
    expect(spec.createdBy).toBe("hand");
    expect(spec.notes).toMatch(/100/);
  });

  it("compiles execute-pi as a minimal three-sentence prompt", () => {
    const compiled = library.load("execute-pi@1");
    const spec = compiled.spec;
    expect(spec.level).toBe("loose");
    expect(spec.maxTurns).toBe(50);
    expect(spec.tools.allow).toEqual(["read_file", "write_file", "edit_file", "run_command"]);
    expect(spec.escalationPolicy?.onVerificationFail).toBe("stronger-model");
    expect(spec.steps).toBeUndefined();
    expect(spec.checkpoints).toBeUndefined();
    const rendered = compiled.render({
      input: "TASK",
      workspace: "/w",
      tools: "read_file",
      acceptance: "tests pass",
    });
    const withoutSlotContent = rendered
      .replace("TASK", "")
      .replace("/w", "")
      .replace("read_file", "")
      .replace("tests pass", "");
    const sentences = withoutSlotContent
      .split(/[.!?]+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    expect(sentences.length).toBeLessThanOrEqual(3);
    expect(spec.systemTemplate).not.toMatch(/1\.|plan:/i);
  });

  it("compiles execute-freehand with all tools, no steps and autonomy wording", () => {
    const compiled = library.load("execute-freehand@1");
    const spec = compiled.spec;
    expect(spec.level).toBe("loose");
    expect(spec.maxTurns).toBe(50);
    expect(spec.tools.allow).toEqual([
      "read_file",
      "write_file",
      "edit_file",
      "list_dir",
      "glob",
      "grep",
      "run_command",
    ]);
    expect(spec.escalationPolicy?.onVerificationFail).toBe("stronger-model");
    expect(spec.steps).toBeUndefined();
    expect(spec.checkpoints).toBeUndefined();
    expect(spec.systemTemplate).toMatch(/no prescribed steps/i);
    expect(spec.systemTemplate).toMatch(/acceptance criteria pass/i);
  });

  it("lists the new harnesses through the library index", () => {
    const entries = library.list();
    expect(entries).toHaveLength(9);
    expect(entries.map((e) => e.id)).toEqual([
      "estimate-tight",
      "execute-freehand",
      "execute-loose",
      "execute-medium",
      "execute-opencode",
      "execute-opencode",
      "execute-opencode",
      "execute-pi",
      "report-medium",
    ]);
    const loaded = library.load("execute-freehand");
    expect(loaded.allowedTools).toContain("grep");
  });
});
