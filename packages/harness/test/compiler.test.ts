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

  it("rejects maxTurns > 30", () => {
    expect(() => compileHarness(baseSpec({ maxTurns: 31 }))).toThrow(HarnessCompileError);
    expect(() => compileHarness(baseSpec({ maxTurns: 30 }))).not.toThrow();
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
  it("loads the 4 hand-written templates", () => {
    const library = new HarnessLibrary({ dir: path.join(REPO_ROOT, "harnesses") });
    const specs = library.listSpecs();
    const refs = specs.map((s) => `${s.id}@${s.version}`);
    expect(refs).toEqual([
      "estimate-tight@1",
      "execute-loose@1",
      "execute-medium@1",
      "report-medium@1",
    ]);
    for (const spec of specs) {
      expect(spec.createdBy).toBe("hand");
    }
    expect(library.load("estimate-tight").spec.level).toBe("tight");
    expect(library.load("execute-loose@1").spec.maxTurns).toBe(12);
    expect(library.load("execute-medium@1").spec.maxTurns).toBe(8);
    expect(library.load("execute-medium@1").spec.escalationPolicy?.onVerificationFail).toBe(
      "stronger-model",
    );
    expect(library.load("report-medium@1").spec.level).toBe("medium");
  });
});
