import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runVerifiers, validateJsonSchema } from "../src/index.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-verifier-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("verifiers", () => {
  it("command verifier passes on exit 0 and fails on nonzero", async () => {
    const pass = await runVerifiers([{ type: "command", cmd: "test -f ok.txt || touch ok.txt" }], {
      workspaceDir: dir,
    });
    expect(pass.pass).toBe(true);
    expect(pass.checks[0]?.type).toBe("command");
    const fail = await runVerifiers([{ type: "command", cmd: "exit 3" }], { workspaceDir: dir });
    expect(fail.pass).toBe(false);
    expect(fail.checks[0]?.detail).toContain("exit=3");
  });

  it("json_schema verifier validates final.json inline schema", async () => {
    fs.writeFileSync(path.join(dir, "final.json"), JSON.stringify({ a: 1, b: "x" }));
    const schema = JSON.stringify({
      type: "object",
      properties: { a: { type: "integer" }, b: { type: "string" } },
      required: ["a", "b"],
      additionalProperties: false,
    });
    const ok = await runVerifiers([{ type: "json_schema", schema }], { workspaceDir: dir });
    expect(ok.pass).toBe(true);
    fs.writeFileSync(path.join(dir, "final.json"), JSON.stringify({ a: "nope" }));
    const bad = await runVerifiers([{ type: "json_schema", schema }], { workspaceDir: dir });
    expect(bad.pass).toBe(false);
    expect(bad.checks[0]?.detail).toContain("expected type integer");
    expect(bad.checks[0]?.detail).toContain("missing required property");
  });

  it("equals verifier checks nested dot paths and arrays", async () => {
    fs.writeFileSync(
      path.join(dir, "final.json"),
      JSON.stringify({ user: { name: "Ada" }, ids: [2, 3, 4] }),
    );
    const pass = await runVerifiers(
      [
        { type: "equals", field: "user.name", value: "Ada" },
        { type: "equals", field: "ids", value: [2, 3, 4] },
        { type: "equals", field: "ids.1", value: 3 },
      ],
      { workspaceDir: dir },
    );
    expect(pass.pass).toBe(true);
    const fail = await runVerifiers([{ type: "equals", field: "user.name", value: "Grace" }], {
      workspaceDir: dir,
    });
    expect(fail.pass).toBe(false);
  });

  it("fails cleanly when final.json is missing or invalid", async () => {
    const missing = await runVerifiers([{ type: "equals", field: "a", value: 1 }], {
      workspaceDir: dir,
    });
    expect(missing.pass).toBe(false);
    expect(missing.checks[0]?.detail).toContain("final.json not found");
    fs.writeFileSync(path.join(dir, "final.json"), "{not json");
    const invalid = await runVerifiers(
      [{ type: "json_schema", schema: JSON.stringify({ type: "object" }) }],
      { workspaceDir: dir },
    );
    expect(invalid.pass).toBe(false);
    expect(invalid.checks[0]?.detail).toContain("not valid JSON");
  });

  it("validateJsonSchema handles enums, ranges and items", () => {
    const schema = {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: { n: { type: "number", minimum: 1, maximum: 5 } },
        required: ["n"],
      },
    };
    expect(validateJsonSchema(schema, [{ n: 2 }])).toEqual([]);
    expect(validateJsonSchema(schema, [{ n: 9 }]).length).toBeGreaterThan(0);
    expect(validateJsonSchema(schema, []).length).toBeGreaterThan(0);
  });
});
