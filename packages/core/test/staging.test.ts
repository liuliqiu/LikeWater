import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDeterministicReport,
  type CompiledHarnessView,
  copyDirIfExists,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type RuntimeDeps,
  runTask,
  STAGING_EXCLUDE_DIRS,
  type TaskSpec,
} from "../src/index.js";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-staging-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("copyDirIfExists", () => {
  it("excludes dependency and cache directories at any depth but keeps sources/lockfiles", () => {
    const src = path.join(root, "src");
    const dest = path.join(root, "dest");
    const write = (rel: string) => {
      const full = path.join(src, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, rel, "utf8");
    };
    for (const rel of [
      "package.json",
      "pnpm-lock.yaml",
      "src/app.js",
      "scripts/run.sh",
      "node_modules/.modules.yaml",
      "node_modules/pkg/index.js",
      "packages/a/node_modules/dep/index.js",
      ".venv/bin/python",
      ".pytest_cache/v/cache/nodeids",
      ".mypy_cache/3.11/meta.json",
      ".ruff_cache/0.1/x",
      "sub/__pycache__/mod.cpython-311.pyc",
      ".vitest/results.json",
      "coverage/lcov.info",
      ".pnpm-store/v3/files/x",
      ".cache/tool/data",
    ]) {
      write(rel);
    }
    copyDirIfExists(src, dest);
    expect(fs.existsSync(path.join(dest, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(dest, "pnpm-lock.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(dest, "src/app.js"))).toBe(true);
    expect(fs.existsSync(path.join(dest, "scripts/run.sh"))).toBe(true);
    for (const excluded of [
      "node_modules",
      "packages/a/node_modules",
      ".venv",
      ".pytest_cache",
      ".mypy_cache",
      ".ruff_cache",
      "sub/__pycache__",
      ".vitest",
      "coverage",
      ".pnpm-store",
      ".cache",
    ]) {
      expect(fs.existsSync(path.join(dest, excluded)), excluded).toBe(false);
    }
  });

  it("accepts a custom exclusion list", () => {
    const src = path.join(root, "custom-src");
    const dest = path.join(root, "custom-dest");
    fs.mkdirSync(path.join(src, "dist"), { recursive: true });
    fs.mkdirSync(path.join(src, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(src, "dist/app.js"), "built", "utf8");
    fs.writeFileSync(path.join(src, "node_modules/x.js"), "dep", "utf8");
    fs.writeFileSync(path.join(src, "index.ts"), "src", "utf8");
    copyDirIfExists(src, dest, { exclude: ["dist"] });
    expect(fs.existsSync(path.join(dest, "dist"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "index.ts"))).toBe(true);
    // Default exclusions are overridden when an explicit list is provided.
    expect(fs.existsSync(path.join(dest, "node_modules/x.js"))).toBe(true);
    expect(STAGING_EXCLUDE_DIRS).toContain("node_modules");
  });

  it("removes a stale destination when the source does not exist", () => {
    const missing = path.join(root, "missing");
    const dest = path.join(root, "dest-empty");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "stale.txt"), "old", "utf8");
    copyDirIfExists(missing, dest);
    expect(fs.existsSync(dest)).toBe(false);
  });
});

const harnessSpec = {
  id: "execute-staging",
  version: 1,
  level: "loose" as const,
  systemTemplate: "Goal: {{input}}\nTools:\n{{tools}}\nAcceptance:\n{{acceptance}}",
  tools: { allow: ["read_file", "write_file", "run_command"] },
  maxTurns: 4,
  createdBy: "hand" as const,
};
const harness: CompiledHarnessView = {
  spec: harnessSpec,
  render: (vars) =>
    harnessSpec.systemTemplate.replace(
      /\{\{\s*(\w+)\s*\}\}/g,
      (_m, key: string) => vars[key] ?? "",
    ),
};

function textAdapter(text = "Done."): ModelAdapter {
  return {
    id: "fake-staging",
    capabilities: { tools: true, structuredOutput: true, contextWindow: 128_000 },
    async call(_req: ModelRequest): Promise<ModelResponse> {
      return {
        text,
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0 },
        latencyMs: 1,
        finishReason: "stop",
      };
    },
  };
}

function makeDeps(adapter: ModelAdapter): RuntimeDeps {
  return {
    estimate: () => ({
      difficulty: 1,
      risk: "low",
      verifiability: "objective",
      expectedTurns: 1,
      neededCapabilities: ["tools"],
      expectedCostUsd: 0,
      expectedLatencyMs: 10,
      confidence: 0.5,
      reasons: ["test"],
      source: "fallback",
    }),
    route: () => ({
      modelId: "fake-staging",
      harnessId: "execute-staging@1",
      delegate: false,
      utility: 1,
      reasons: ["test"],
    }),
    loadHarness: () => harness,
    report: (ctx) =>
      buildDeterministicReport({
        traceId: ctx.traceId,
        task: ctx.task,
        modelId: ctx.modelId,
        harnessId: ctx.harnessId,
        outcome: ctx.outcome,
        estimate: ctx.estimate,
        actual: ctx.actual,
        maxTurns: ctx.maxTurns,
        events: ctx.events,
      }),
    getAdapter: () => adapter,
  };
}

describe("runtime verifier staging", () => {
  it("does not copy node_modules/caches into staging and saves full verification log", async () => {
    const taskDir = path.join(root, "task");
    const fixture = path.join(taskDir, "workspace");
    fs.mkdirSync(path.join(fixture, "node_modules", "dep"), { recursive: true });
    fs.mkdirSync(path.join(fixture, ".venv"), { recursive: true });
    fs.mkdirSync(path.join(fixture, ".pytest_cache"), { recursive: true });
    fs.mkdirSync(path.join(fixture, "__pycache__"), { recursive: true });
    fs.mkdirSync(path.join(fixture, "src"), { recursive: true });
    fs.writeFileSync(path.join(fixture, "package-lock.json"), "{}", "utf8");
    fs.writeFileSync(path.join(fixture, "src/a.js"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(fixture, "node_modules/dep/index.js"), "broken", "utf8");
    fs.writeFileSync(path.join(fixture, "node_modules/.modules.yaml"), "storeDir: /tmp/x", "utf8");
    fs.writeFileSync(path.join(fixture, ".venv/pyvenv.cfg"), "home = /usr/bin", "utf8");
    fs.writeFileSync(path.join(fixture, ".pytest_cache/README.md"), "cache", "utf8");
    fs.writeFileSync(path.join(fixture, "__pycache__/a.pyc"), "cache", "utf8");

    // Fails if any excluded dependency/cache dir was staged, and emits long warnings
    // followed by a real failure line so summary/log behavior can be asserted.
    const verifierCmd = [
      "test ! -e node_modules",
      "test ! -e .venv",
      "test ! -e .pytest_cache",
      "test ! -e __pycache__",
      "test -f package-lock.json",
      "test -f src/a.js",
      "node -e \"for (let i = 0; i < 150; i++) console.log('WARN pnpm store location mismatch ' + i); console.log('AssertionError: expected 1 to be 2'); for (let i = 150; i < 320; i++) console.log('WARN pnpm store location mismatch ' + i); process.exit(1)\"",
    ].join(" && ");
    const task: TaskSpec = {
      id: "staging-test",
      kind: "code-fix",
      input: "Do it.",
      sideEffect: "reversible",
      verifiers: [{ type: "command", cmd: verifierCmd }],
    };
    fs.writeFileSync(
      path.join(taskDir, "task.yaml"),
      [
        "id: staging-test",
        "kind: code-fix",
        "input: Do it.",
        "sideEffect: reversible",
        "verifiers:",
        "  - type: command",
        `    cmd: ${JSON.stringify(verifierCmd)}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(textAdapter()),
    );

    expect(result.outcome).toBe("failed");
    const verificationEvents = result.events.filter((e) => e.type === "verification.result");
    expect(verificationEvents.length).toBe(1);
    const event = verificationEvents[0]!;
    if (event.type !== "verification.result") throw new Error("unexpected event");
    const check = event.checks[0]!;
    expect(check.pass).toBe(false);
    // Failure detail must preserve the actual error line, not just pnpm warnings.
    expect(check.detail).toContain("AssertionError: expected 1 to be 2");
    expect(check.detail).toContain("key error lines");
    expect(check.detail).toContain("truncated");
    expect(check.detail).not.toContain("pnpm store location mismatch 150");

    const logPath = check.logPath;
    expect(logPath).toBe(path.join(result.runDir, "verification.log"));
    expect(fs.existsSync(logPath!)).toBe(true);
    const log = fs.readFileSync(logPath!, "utf8");
    expect(log).toContain("WARN pnpm store location mismatch 0");
    expect(log).toContain("WARN pnpm store location mismatch 319");
    expect(log).toContain("AssertionError: expected 1 to be 2");

    expect(result.report?.verificationLogs).toEqual([logPath]);
  });

  it("keeps the original workspace dependency dirs untouched", async () => {
    const taskDir = path.join(root, "task2");
    const fixture = path.join(taskDir, "workspace");
    fs.mkdirSync(fixture, { recursive: true });
    fs.writeFileSync(path.join(fixture, "ok.txt"), "ok", "utf8");
    const task: TaskSpec = {
      id: "staging-test-2",
      kind: "code-fix",
      input: "Do it.",
      sideEffect: "reversible",
      verifiers: [{ type: "command", cmd: "test -f ok.txt" }],
    };
    fs.writeFileSync(
      path.join(taskDir, "task.yaml"),
      [
        "id: staging-test-2",
        "kind: code-fix",
        "input: Do it.",
        "sideEffect: reversible",
        "verifiers:",
        "  - type: command",
        '    cmd: "test -f ok.txt"',
        "",
      ].join("\n"),
      "utf8",
    );
    const result = await runTask(
      { rootDir: root, task, taskDir, reporterMode: "deterministic" },
      makeDeps(textAdapter()),
    );
    expect(result.outcome).toBe("success");
    // Workspace copy fixtures are still copied normally for the model run.
    expect(fs.readFileSync(path.join(result.workspaceDir, "ok.txt"), "utf8")).toBe("ok");
    const event = result.events.find((e) => e.type === "verification.result");
    expect(event && event.type === "verification.result" ? event.checks[0]?.detail : "").toBe(
      "exit 0",
    );
  });
});
