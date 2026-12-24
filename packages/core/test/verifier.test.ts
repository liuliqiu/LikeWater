import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runVerifiers,
  summarizeCommandFailure,
  validateJsonSchema,
  writeVerificationLog,
} from "../src/index.js";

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

  it("summarizeCommandFailure keeps head+tail, prioritizes error lines and marks omission", async () => {
    const scriptPath = path.join(dir, "noisy-fail.js");
    fs.writeFileSync(
      scriptPath,
      [
        "for (let i = 0; i < 150; i++) console.log('WARN pnpm store location mismatch at line ' + i + ' ' + 'x'.repeat(30));",
        "console.log('AssertionError: expected 2 to be 3');",
        "for (let i = 150; i < 300; i++) console.log('WARN pnpm store location mismatch at line ' + i + ' ' + 'x'.repeat(30));",
        "console.error('ERR_ASSERTION: failing test at foo.test.js:12');",
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    const result = await runVerifiers([{ type: "command", cmd: "node noisy-fail.js" }], {
      workspaceDir: dir,
      logDir: dir,
    });
    expect(result.pass).toBe(false);
    const detail = result.checks[0]?.detail ?? "";
    expect(detail).toContain("exit=1");
    expect(detail).toContain("truncated");
    expect(detail).toContain("key error lines");
    expect(detail).toContain("AssertionError: expected 2 to be 3");
    expect(detail).toContain("ERR_ASSERTION: failing test at foo.test.js:12");
    expect(detail.length).toBeLessThan(3000);
    const logPath = result.checks[0]?.logPath;
    expect(logPath).toBeTruthy();
    const log = fs.readFileSync(logPath!, "utf8");
    expect(log).toContain("WARN pnpm store location mismatch at line 0");
    expect(log).toContain("WARN pnpm store location mismatch at line 299");
    expect(log).toContain("ERR_ASSERTION: failing test at foo.test.js:12");
  });

  it("summarizeCommandFailure handles empty output clearly", () => {
    expect(summarizeCommandFailure("")).toBe("(no output)");
    expect(summarizeCommandFailure("   \n\n")).toBe("(no output)");
    const short = summarizeCommandFailure("boom\n");
    expect(short).toBe("boom");
  });

  it("writes full verifier output to a log file under logDir", async () => {
    const long = "WARN ".repeat(2000);
    const cmd = `node -e "console.log('${long}'); console.error('FAIL final line'); process.exit(2)"`;
    const result = await runVerifiers([{ type: "command", cmd }], {
      workspaceDir: dir,
      logDir: dir,
      logFileName: "verification.log",
    });
    const check = result.checks[0];
    expect(check?.pass).toBe(false);
    expect(check?.logPath).toBe(path.join(dir, "verification.log"));
    const log = fs.readFileSync(check!.logPath!, "utf8");
    expect(log).toContain(long);
    expect(log).toContain("FAIL final line");
    expect(check?.detail).toContain("full log:");
  });

  it("appendVerificationLog appends multiple command log entries", () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-vlog-"));
    try {
      const first = writeVerificationLog(
        logDir,
        "verification.log",
        { cmd: "one" },
        {
          exitCode: 0,
          timedOut: false,
          truncated: false,
          latencyMs: 1,
          stdout: "out-one",
          stderr: "",
        },
      );
      writeVerificationLog(
        logDir,
        "verification.log",
        { cmd: "two" },
        {
          exitCode: 1,
          timedOut: false,
          truncated: false,
          latencyMs: 2,
          stdout: "out-two",
          stderr: "err-two",
        },
      );
      expect(first).toBe(path.join(logDir, "verification.log"));
      const log = fs.readFileSync(first, "utf8");
      expect(log).toContain("command: one");
      expect(log).toContain("command: two");
      expect(log).toContain("err-two");
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });
});
