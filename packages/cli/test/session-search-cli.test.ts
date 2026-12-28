import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

// These tests spawn the built CLI multiple times; under full parallel test load
// eight spawns can exceed vitest's default 30s test timeout.
const CLI_TEST_TIMEOUT_MS = 120000;

let root: string;
let cliPath: string;
let lwHome: string;
let workDir: string;

function ensureBuilt(): void {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete cleanEnv.LW_CASSETTE;
  delete cleanEnv.LW_CASSETTE_FILE;
  delete cleanEnv.LW_FAKE_MODEL;
  delete cleanEnv.LW_BASE_URL;
  delete cleanEnv.LW_API_KEY;
  cleanEnv.LW_HOME = lwHome;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete cleanEnv[key];
    else cleanEnv[key] = value;
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? workDir,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 60000,
  });
}

function writeSession(input: {
  id: string;
  workspaceDir: string;
  messages: Array<{ role: string; content: string }>;
  outcome?: string;
  updatedAt?: string;
  project?: string;
  taskId?: string;
  title?: string;
}): void {
  const dir = path.join(lwHome, "sessions", input.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(input.workspaceDir, { recursive: true });
  const metadata = {
    id: input.id,
    traceId: input.id,
    taskId: input.taskId ?? "cli-task",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: input.updatedAt ?? "2026-01-02T00:00:00.000Z",
    status: "finished",
    outcome: input.outcome ?? "success",
    modelId: "strong-a",
    harnessId: "execute-opencode@3",
    turns: 1,
    costUsd: 0.01,
    traceFile: path.join(dir, "trace.jsonl"),
    sessionFile: path.join(dir, "session.json"),
    workspaceDir: input.workspaceDir,
    summaryFile: path.join(dir, "summary.md"),
    ...(input.project ? { project: input.project } : {}),
    ...(input.title ? { title: input.title } : {}),
  };
  fs.writeFileSync(path.join(dir, "metadata.json"), JSON.stringify(metadata));
  fs.writeFileSync(
    path.join(dir, "session.json"),
    JSON.stringify({
      traceId: input.id,
      workspaceDir: input.workspaceDir,
      messages: input.messages,
    }),
  );
  fs.writeFileSync(path.join(dir, "messages.json"), JSON.stringify({ messages: input.messages }));
  fs.writeFileSync(
    path.join(dir, "trace.jsonl"),
    `${JSON.stringify({ seq: 1, type: "run.started", traceId: input.id })}\n`,
  );
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-session-search-");
  lwHome = path.join(root, "home");
  workDir = path.join(root, "workspace-a");
  fs.mkdirSync(workDir, { recursive: true });
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("likewater sessions index", () => {
  it("supports --json, --stats and --rebuild with temp LW_HOME", {
    timeout: CLI_TEST_TIMEOUT_MS,
  }, () => {
    writeSession({
      id: "s-index-one",
      workspaceDir: workDir,
      title: "Index session one",
      messages: [{ role: "user", content: "INDEXTOKEN first session" }],
    });
    const homeDir = lwHome;

    const json = runCli(["sessions", "index", "--json"], {
      env: { LW_HOME: homeDir },
    });
    expect(json.status, json.stderr).toBe(0);
    const stats = JSON.parse(json.stdout) as {
      enabled: boolean;
      totalSessions: number;
      indexed: number;
      skipped: number;
      rebuilt: boolean;
      complete: boolean;
      docs: number;
      dbBytes: number;
    };
    expect(stats.enabled).toBe(true);
    expect(stats.totalSessions).toBe(1);
    expect(stats.indexed).toBe(1);
    expect(stats.rebuilt).toBe(true);
    expect(stats.complete).toBe(true);
    expect(stats.docs).toBeGreaterThan(0);
    expect(stats.dbBytes).toBeGreaterThan(0);

    const statsRun = runCli(["sessions", "index", "--stats"]);
    expect(statsRun.status, statsRun.stderr).toBe(0);
    expect(statsRun.stdout).toContain("sessions: 1");
    expect(statsRun.stdout).toContain("indexed: 0");
    expect(statsRun.stdout).toContain("skipped: 1");
    expect(statsRun.stdout).toContain("rebuilt: false");
    expect(statsRun.stdout).toContain("docs:");

    const rebuild = runCli(["sessions", "index", "--rebuild", "--json"]);
    expect(rebuild.status, rebuild.stderr).toBe(0);
    const rebuilt = JSON.parse(rebuild.stdout) as { rebuilt: boolean; indexed: number };
    expect(rebuilt.rebuilt).toBe(true);
    expect(rebuilt.indexed).toBe(1);

    // The CLI must only touch the temp LW_HOME, never the real ~/.likewater.
    const indexDir = path.join(homeDir, "cache", "session-search");
    expect(fs.existsSync(path.join(indexDir, "index.sqlite"))).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(indexDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(indexDir, "index.sqlite")).mode & 0o777).toBe(0o600);
    }
  });
});

describe("likewater sessions search", () => {
  it("prints results to stdout with exit code 0 and supports --json/--limit/--field", {
    timeout: CLI_TEST_TIMEOUT_MS,
  }, () => {
    writeSession({
      id: "s-search-one",
      workspaceDir: workDir,
      title: "Fix QUICSEARCH reconnect",
      messages: [
        { role: "user", content: "Investigate QUICSEARCH reconnect in gateway" },
        { role: "assistant", content: "Patched reconnect path" },
      ],
    });
    writeSession({
      id: "s-search-two",
      workspaceDir: workDir,
      taskId: "cli-task-two",
      messages: [
        { role: "user", content: "Unrelated task" },
        { role: "assistant", content: "Response mentions QUICSEARCH once" },
      ],
    });

    const plain = runCli(["sessions", "search", "QUICSEARCH"]);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain('Found 2 matching session(s) for "QUICSEARCH"');
    expect(plain.stdout).toContain("s-search-one");
    expect(plain.stdout).toContain("s-search-two");
    expect(plain.stdout).toContain("[[QUICSEARCH]]");

    const json = runCli(["sessions", "search", "QUICSEARCH", "--json"]);
    expect(json.status, json.stderr).toBe(0);
    const payload = JSON.parse(json.stdout) as {
      query: string;
      scope: string;
      complete: boolean;
      totalMatches: number;
      hasMore: boolean;
      results: Array<{ sessionId: string; fields: string[]; marked: string }>;
    };
    expect(payload.query).toBe("QUICSEARCH");
    expect(payload.scope).toBe("workspace");
    expect(payload.complete).toBe(true);
    expect(payload.totalMatches).toBe(2);
    expect(payload.hasMore).toBe(false);
    expect(payload.results.map((r) => r.sessionId)).toEqual(["s-search-one", "s-search-two"]);

    const limited = runCli(["sessions", "search", "QUICSEARCH", "--limit", "1", "--json"]);
    expect(limited.status, limited.stderr).toBe(0);
    const limitedPayload = JSON.parse(limited.stdout) as {
      results: Array<{ sessionId: string }>;
      hasMore: boolean;
      totalMatches: number;
    };
    expect(limitedPayload.results).toHaveLength(1);
    expect(limitedPayload.hasMore).toBe(true);
    expect(limitedPayload.totalMatches).toBe(2);

    const byField = runCli(["sessions", "search", "QUICSEARCH", "--field", "response", "--json"]);
    expect(byField.status, byField.stderr).toBe(0);
    const fieldPayload = JSON.parse(byField.stdout) as {
      results: Array<{ sessionId: string; fields: string[] }>;
    };
    expect(fieldPayload.results.map((r) => r.sessionId)).toEqual(["s-search-two"]);

    const invalidField = runCli(["sessions", "search", "QUICSEARCH", "--field", "nope"]);
    expect(invalidField.status).not.toBe(0);
    expect(invalidField.stderr).toContain("Invalid --field");

    const empty = runCli(["sessions", "search", "NO_SUCH_TOKEN_XYZ"]);
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toContain('No sessions matched "NO_SUCH_TOKEN_XYZ" in scope workspace');
  });

  it("supports --since/--outcome filters and respects scope workspace|all and --project", {
    timeout: CLI_TEST_TIMEOUT_MS,
  }, () => {
    const otherWorkspace = path.join(root, "workspace-b");
    writeSession({
      id: "s-scope-a",
      workspaceDir: workDir,
      outcome: "success",
      updatedAt: "2026-01-05T00:00:00.000Z",
      messages: [{ role: "user", content: "SCOPECLI in workspace a" }],
    });
    writeSession({
      id: "s-scope-b",
      workspaceDir: otherWorkspace,
      outcome: "failed",
      updatedAt: "2026-02-05T00:00:00.000Z",
      messages: [{ role: "user", content: "SCOPECLI in workspace b" }],
    });
    writeSession({
      id: "s-scope-project",
      workspaceDir: path.join(root, "copy-workspace"),
      project: "CliProject",
      outcome: "success",
      updatedAt: "2026-01-06T00:00:00.000Z",
      messages: [{ role: "user", content: "SCOPECLI shared project" }],
    });

    const workspaceScope = runCli(["sessions", "search", "SCOPECLI", "--json"]);
    expect(workspaceScope.status, workspaceScope.stderr).toBe(0);
    const wsPayload = JSON.parse(workspaceScope.stdout) as {
      scope: string;
      results: Array<{ sessionId: string }>;
    };
    expect(wsPayload.scope).toBe("workspace");
    expect(wsPayload.results.map((r) => r.sessionId)).toEqual(["s-scope-a"]);

    const allScope = runCli(["sessions", "search", "SCOPECLI", "--scope", "all", "--json"]);
    expect(allScope.status, allScope.stderr).toBe(0);
    const allPayload = JSON.parse(allScope.stdout) as {
      scope: string;
      results: Array<{ sessionId: string }>;
    };
    expect(allPayload.scope).toBe("all");
    expect(allPayload.results.map((r) => r.sessionId).sort()).toEqual([
      "s-scope-a",
      "s-scope-b",
      "s-scope-project",
    ]);

    const byProject = runCli([
      "sessions",
      "search",
      "SCOPECLI",
      "--project",
      "CliProject",
      "--json",
    ]);
    expect(byProject.status, byProject.stderr).toBe(0);
    const projectPayload = JSON.parse(byProject.stdout) as {
      results: Array<{ sessionId: string }>;
    };
    expect(projectPayload.results.map((r) => r.sessionId).sort()).toEqual([
      "s-scope-a",
      "s-scope-project",
    ]);

    const since = runCli([
      "sessions",
      "search",
      "SCOPECLI",
      "--scope",
      "all",
      "--since",
      "2026-02-01",
      "--json",
    ]);
    expect(since.status, since.stderr).toBe(0);
    const sincePayload = JSON.parse(since.stdout) as { results: Array<{ sessionId: string }> };
    expect(sincePayload.results.map((r) => r.sessionId)).toEqual(["s-scope-b"]);

    const outcome = runCli([
      "sessions",
      "search",
      "SCOPECLI",
      "--scope",
      "all",
      "--outcome",
      "failed",
      "--json",
    ]);
    expect(outcome.status, outcome.stderr).toBe(0);
    const outcomePayload = JSON.parse(outcome.stdout) as { results: Array<{ sessionId: string }> };
    expect(outcomePayload.results.map((r) => r.sessionId)).toEqual(["s-scope-b"]);

    // Invalid --scope fails clearly and default config scope stays workspace.
    const badScope = runCli(["sessions", "search", "SCOPECLI", "--scope", "everything"]);
    expect(badScope.status).not.toBe(0);
    expect(badScope.stderr).toContain("Invalid --scope");

    // Explicit LW_SESSION_SEARCH_SCOPE=all opts into all-sessions scope.
    const envAll = runCli(["sessions", "search", "SCOPECLI", "--json"], {
      env: { LW_SESSION_SEARCH_SCOPE: "all" },
    });
    expect(envAll.status, envAll.stderr).toBe(0);
    const envAllPayload = JSON.parse(envAll.stdout) as { scope: string };
    expect(envAllPayload.scope).toBe("all");
  });
});
