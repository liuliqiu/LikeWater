import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cleanEnv,
  collectKnownSecrets,
  isRawDiagnosticsEnabled,
  isSecretEnvName,
  readTrace,
  redactSensitiveText,
  redactSensitiveValue,
  summarizeTrace,
  TraceWriter,
} from "../src/index.js";

// All credential-shaped strings below are synthetic fixtures (not real keys).
describe("redactSensitiveText", () => {
  it("redacts provider API keys (sk- / sk-ant- / github pat / bearer)", () => {
    const samples = [
      "sk-syntheticA1b2C3d4E5f6G7h8I9j0", // gitleaks:allow - synthetic fixture
      "sk-ant-api03-syntheticA1b2C3d4E5f6G7h8I9j0", // gitleaks:allow - synthetic fixture
      "ghp_syntheticA1b2C3d4E5f6G7h8I9j0K1l", // gitleaks:allow - synthetic fixture
      "github_pat_syntheticA1b2C3d4E5f6G7h8I9j0K1l", // gitleaks:allow - synthetic fixture
      "xoxb-syntheticA1b2C3d4E5f6G7h8",
    ];
    for (const secret of samples) {
      const out = redactSensitiveText(`value=${secret}`, { includeEnvSecrets: false });
      expect(out).not.toContain(secret);
      expect(out).toContain("[REDACTED]");
    }
    const bearer = redactSensitiveText("Authorization: Bearer synthetic-token-value", {
      includeEnvSecrets: false,
    });
    expect(bearer).not.toContain("synthetic-token-value");
    expect(bearer).toBe("Authorization: [REDACTED]");
    expect(bearer).not.toContain("]]");
  });

  it("redacts cookies, URL userinfo, assignments, JWTs and high-entropy tokens", () => {
    const cookie = redactSensitiveText("Cookie: session=synthetic-cookie-value", {
      includeEnvSecrets: false,
    });
    expect(cookie).not.toContain("synthetic-cookie-value");
    expect(cookie).toContain("Cookie: [REDACTED]");

    const url = redactSensitiveText("postgres://user:syntheticPass@db.example:5432/app", {
      includeEnvSecrets: false,
    });
    expect(url).not.toContain("syntheticPass");
    expect(url).toContain("://[REDACTED]@db.example:5432/app");

    const assign = redactSensitiveText('{"password":"synthetic-pass-value","api_key":"k-123"}', {
      includeEnvSecrets: false,
    });
    expect(assign).not.toContain("synthetic-pass-value");
    expect(assign).not.toContain("k-123");
    expect(() => JSON.parse(assign)).not.toThrow();

    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZ25hdHVyZQ"; // gitleaks:allow - synthetic fixture
    expect(redactSensitiveText(`token ${jwt}`, { includeEnvSecrets: false })).not.toContain(jwt);

    const highEntropy = "Qm9vdHN0cmFwU3ludGhldGljVG9rZW5YZW5jcnlwdEEx"; // gitleaks:allow - synthetic fixture
    expect(
      redactSensitiveText(`opaque ${highEntropy}`, { includeEnvSecrets: false }),
    ).not.toContain(highEntropy);
  });

  it("replaces known atypical secrets from env and explicit list exactly", () => {
    const env = { LW_SYNTHETIC_TOKEN: "weird-atypical-value" };
    expect(redactSensitiveText("echo weird-atypical-value", { env })).not.toContain(
      "weird-atypical-value",
    );
    expect(collectKnownSecrets(env)).toContain("weird-atypical-value");
    expect(isSecretEnvName("MY_API_KEY")).toBe(true);
    expect(isSecretEnvName("PATH")).toBe(false);
    expect(
      redactSensitiveText("echo plain-shape", {
        includeEnvSecrets: false,
        secrets: ["plain-shape"],
      }),
    ).toBe("echo [REDACTED]");
  });

  it("does not harm normal code, numbers, paths, hashes or UUIDs", () => {
    const normal = [
      "const sum = (a, b) => a + b;",
      "line 42: expected 3.14, got 2.71",
      "/usr/local/bin/node /home/user/project/src/index.ts",
      "sha256: deceeb54aff709ff3932c04b3131b2b03707ba6300a0525642691860b5549d3a",
      "id=550e8400-e29b-41d4-a716-446655440000",
      "https://example.com/api/v1/items?limit=10",
    ];
    for (const text of normal) {
      expect(redactSensitiveText(text, { includeEnvSecrets: false })).toBe(text);
    }
  });

  it("preserves long mixed-case paths and verification.log paths", () => {
    const paths = [
      "/tmp/lw-staging-95G9Er/runs/run-20261231193353-044f49/verification.log",
      "/home/user/ProjectX-2026/Runs/run-20261231193353-044f49/Output.log",
      "packages/core/src/redaction.ts",
      "runs/run-20261231193353-044f49/verification.log",
      "/var/tmp/lw-Staging-AbC123/Runs/Verify-20261231/verification.log",
    ];
    for (const pathText of paths) {
      expect(redactSensitiveText(pathText, { includeEnvSecrets: false })).toBe(pathText);
    }
    // High-entropy opaque tokens still get redacted.
    const token = "Qm9vdHN0cmFwU3ludGhldGljVG9rZW5YZW5jcnlwdEEx"; // gitleaks:allow - synthetic fixture
    expect(redactSensitiveText(`log ${token}`, { includeEnvSecrets: false })).toContain(
      "[REDACTED]",
    );
  });

  it("keeps paths and verification.log untouched in trace, session and report diagnostics", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-redact-paths-"));
    try {
      const logPath = path.join(root, "runs", "run-20261231193353-044f49", "verification.log");
      const secret = "sk-syntheticA1b2C3d4E5f6G7h8I9j0"; // gitleaks:allow - synthetic fixture
      const writer = new TraceWriter({ traceId: "path-trace", rootDir: root });
      writer.emit({
        type: "tool.called",
        name: "run_command",
        args: JSON.stringify({ cmd: `node --test ${logPath}` }),
        ok: false,
        latencyMs: 1,
        error: `${logPath}: ${secret}`,
        output: `full log: ${logPath}`,
      });
      writer.emit({
        type: "verification.result",
        pass: false,
        checks: [{ type: "command", pass: false, logPath, detail: `exit=1 full log: ${logPath}` }],
      });
      const rawFile = fs.readFileSync(writer.filePath, "utf8");
      expect(rawFile).not.toContain(secret);
      expect(rawFile).toContain(logPath);
      const events = readTrace(writer.filePath);
      const verification = events.find((event) => event.type === "verification.result");
      if (!verification || verification.type !== "verification.result") throw new Error("missing");
      expect(verification.checks[0]?.logPath).toBe(logPath);
      expect(verification.checks[0]?.detail).toContain(logPath);

      const session = redactSensitiveValue(
        {
          messages: [
            { role: "user", content: `Fix the log at ${logPath}` },
            { role: "tool", content: `full log: ${logPath} token=${secret}` },
          ],
          traceFile: writer.filePath,
        },
        { includeEnvSecrets: false },
      );
      expect(session.messages[0]?.content).toBe(`Fix the log at ${logPath}`);
      expect(session.messages[1]?.content).toContain(logPath);
      expect(session.messages[1]?.content).not.toContain(secret);

      const report = redactSensitiveValue(
        { verificationLogs: [logPath], recommendations: [`Inspect ${logPath}`] },
        { includeEnvSecrets: false },
      );
      expect(report.verificationLogs).toEqual([logPath]);
      expect(report.recommendations[0]).toContain(logPath);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("redacts deeply nested values and respects raw diagnostics opt-in flag", () => {
    const redacted = redactSensitiveValue(
      { a: ["Authorization: Bearer synthetic-nested-token"], n: 42 },
      { includeEnvSecrets: false },
    );
    expect(JSON.stringify(redacted)).not.toContain("synthetic-nested-token");
    expect(redacted.n).toBe(42);
    expect(isRawDiagnosticsEnabled({ LW_RAW_DIAGNOSTICS: "1" })).toBe(true);
    expect(isRawDiagnosticsEnabled({})).toBe(false);
  });

  it("redacts synthetic tool output when it reaches trace files, readTrace and summarizeTrace", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-redact-trace-"));
    try {
      const synthetic = [
        "sk-syntheticA1b2C3d4E5f6G7h8I9j0", // gitleaks:allow - synthetic fixture
        "ghp_syntheticA1b2C3d4E5f6G7h8I9j0K1l", // gitleaks:allow - synthetic fixture
        "Authorization: Bearer synthetic-token-value",
        "Cookie: session=synthetic-cookie-value",
        "postgres://user:syntheticPass@db.example:5432/app",
      ];
      const writer = new TraceWriter({ traceId: "redact-trace", rootDir: root });
      writer.emit({
        type: "tool.called",
        name: "run_command",
        args: JSON.stringify({ cmd: `echo ${synthetic[0]}`, note: synthetic[2] }),
        ok: false,
        latencyMs: 1,
        error: synthetic[1],
        output: synthetic.join("\n"),
      });
      const rawFile = fs.readFileSync(writer.filePath, "utf8");
      for (const secret of [
        synthetic[0],
        synthetic[1],
        "synthetic-token-value",
        "synthetic-cookie-value",
        "syntheticPass",
      ]) {
        expect(rawFile).not.toContain(secret);
      }
      // Trace file remains valid JSONL.
      for (const line of rawFile.trim().split("\n")) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
      const summary = summarizeTrace(readTrace(writer.filePath));
      expect(summary).not.toContain("synthetic-token-value");
      expect(summary).not.toContain("synthetic-cookie-value");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("replaces known atypical env secrets in nested diagnostics without breaking JSON", () => {
    const env = {
      ALIYUN_TP_API_KEY: "atypical-secret-shape", // gitleaks:allow - synthetic fixture
      A2A_TOKEN: "a2a-weird-token-value", // gitleaks:allow - synthetic fixture
    };
    const payload = {
      cmd: "echo atypical-secret-shape",
      headers: { authorization: "Bearer a2a-weird-token-value" },
      count: 3,
    };
    const redacted = redactSensitiveValue(payload, { env });
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("atypical-secret-shape");
    expect(serialized).not.toContain("a2a-weird-token-value");
    expect(() => JSON.parse(serialized)).not.toThrow();
    expect(redacted.count).toBe(3);
    // cleanEnv stays minimal and never inherits provider secrets.
    process.env.LW_TEST_REDACTION_API_KEY = "should-not-leak";
    try {
      expect(cleanEnv().LW_TEST_REDACTION_API_KEY).toBeUndefined();
    } finally {
      delete process.env.LW_TEST_REDACTION_API_KEY;
    }
  });
});
