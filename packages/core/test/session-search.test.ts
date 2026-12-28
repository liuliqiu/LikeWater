import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_SESSION_FILE_BYTES,
  parseSessionReadArgs,
  parseSessionSearchArgs,
  resolveSessionSearchConfig,
  SESSION_SEARCH_EXTRACT_VERSION,
  SESSION_SEARCH_SCHEMA_VERSION,
  SessionIndexDatabase,
  type SessionMetadata,
  SessionSearchService,
  sessionSearchIndexPaths,
  syncSessionIndex,
} from "../src/index.js";

let base: string;
let home: string;
let sessionsRoot: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "lw-session-search-"));
  home = path.join(base, "home");
  sessionsRoot = path.join(home, "sessions");
  fs.mkdirSync(sessionsRoot, { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

interface SessionFixture {
  id: string;
  workspaceDir: string;
  title?: string;
  taskId?: string;
  project?: string;
  outcome?: string;
  status?: string;
  updatedAt?: string;
  createdAt?: string;
  messages?: Array<Record<string, unknown>>;
  summaryMd?: string;
  report?: Record<string, unknown>;
  extraMetadata?: Record<string, unknown>;
  files?: Record<string, string>;
}

function writeSession(fixture: SessionFixture): string {
  const dir = path.join(sessionsRoot, fixture.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(fixture.workspaceDir, { recursive: true });
  const createdAt = fixture.createdAt ?? "2026-01-01T00:00:00.000Z";
  const updatedAt = fixture.updatedAt ?? "2026-01-02T00:00:00.000Z";
  const metadata: SessionMetadata & Record<string, unknown> = {
    id: fixture.id,
    traceId: fixture.id,
    taskId: fixture.taskId ?? "task-1",
    createdAt,
    updatedAt,
    status: fixture.status ?? "finished",
    outcome: fixture.outcome ?? "success",
    modelId: "strong-a",
    harnessId: "execute-opencode@3",
    turns: 1,
    costUsd: 0.01,
    traceFile: path.join(dir, "trace.jsonl"),
    sessionFile: path.join(dir, "session.json"),
    workspaceDir: fixture.workspaceDir,
    summaryFile: path.join(dir, "summary.md"),
    ...(fixture.title ? { title: fixture.title } : {}),
    ...(fixture.project ? { project: fixture.project } : {}),
    ...fixture.extraMetadata,
  };
  fs.writeFileSync(path.join(dir, "metadata.json"), JSON.stringify(metadata, null, 2));
  const messages = fixture.messages ?? [
    { role: "user", content: "Fix the QUIC reconnect bug" },
    { role: "assistant", content: "Updated QUIC reconnect handling" },
  ];
  fs.writeFileSync(
    path.join(dir, "session.json"),
    JSON.stringify(
      {
        version: 1,
        traceId: fixture.id,
        taskId: metadata.taskId,
        workspaceDir: fixture.workspaceDir,
        modelId: "strong-a",
        harnessId: "execute-opencode@3",
        turns: 1,
        messages,
        counters: {
          toolCalls: 0,
          toolFailures: 0,
          verificationsPassed: 1,
          verificationsFailed: 0,
          escalations: 0,
        },
        status: metadata.status,
        outcome: metadata.outcome,
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(dir, "messages.json"), JSON.stringify({ messages }, null, 2));
  if (fixture.report) {
    fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(fixture.report, null, 2));
  }
  if (fixture.summaryMd !== undefined) {
    fs.writeFileSync(path.join(dir, "summary.md"), fixture.summaryMd);
  }
  fs.writeFileSync(
    path.join(dir, "trace.jsonl"),
    `${JSON.stringify({ seq: 1, type: "run.started", traceId: fixture.id })}\n${JSON.stringify({
      seq: 2,
      type: "run.finished",
      traceId: fixture.id,
      outcome: metadata.outcome,
    })}\n`,
  );
  for (const [name, content] of Object.entries(fixture.files ?? {})) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

function newService(config: Record<string, unknown> = {}): SessionSearchService {
  return new SessionSearchService({
    homeDir: home,
    config: { queryWaitMs: 0, ...config },
  });
}

const scopeFor = (workspace: string, extra: Record<string, unknown> = {}) => ({
  mode: "workspace" as const,
  workspacePaths: [path.resolve(workspace)],
  ...extra,
});

describe("session search extraction", () => {
  it("extracts title, prompt, response, tool-call and summary fields", () => {
    const ws = path.join(base, "project-a");
    const dir = writeSession({
      id: "s-extract",
      workspaceDir: ws,
      title: "Investigate quorum timeout",
      messages: [
        { role: "user", content: "Please inspect the quorum timeout path" },
        {
          role: "assistant",
          content: "I inspected the quorum timeout path",
          toolCalls: [{ id: "c1", name: "grep", arguments: { pattern: "quorum" } }],
        },
        { role: "tool", name: "grep", toolCallId: "c1", content: "SECRET TOOL OUTPUT" },
        { role: "assistant", content: "Quorum timeout fixed" },
      ],
      report: {
        outcome: "success",
        attribution: ["root cause: quorum lease expired"],
        recommendations: ["add regression test for quorum"],
      },
      summaryMd: "# Summary\nQuorum incident notes",
    });
    const service = newService({ maxMessageBytes: 512 });
    const extracted = service.extractSession("s-extract");
    expect(extracted.docs.title).toContain("Investigate quorum timeout");
    expect(extracted.docs.prompt).toContain("quorum timeout path");
    expect(extracted.docs.response).toContain("Quorum timeout fixed");
    expect(extracted.docs["tool-call"]).toContain("grep");
    expect(extracted.docs.summary).toContain("quorum lease expired");
    expect(extracted.docs.summary).toContain("Quorum incident notes");
    expect(extracted.meta.sessionId).toBe("s-extract");
    expect(extracted.meta.title).toContain("Investigate quorum timeout");
    // Tool results are not indexed by default.
    expect(extracted.docs["tool-result"]).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "workspace"))).toBe(false);
    service.close();
  });

  it("indexes tool-result only when indexToolResults is explicitly enabled", async () => {
    const ws = path.join(base, "project-tool-results");
    writeSession({
      id: "s-tool-result",
      workspaceDir: ws,
      messages: [
        { role: "user", content: "Run the diagnostics" },
        { role: "tool", name: "run_command", content: "TOOLRESULT_MAGIC diagnostic output" },
      ],
    });
    const off = newService();
    off.runSync();
    expect(off.extractSession("s-tool-result").docs["tool-result"]).toBeUndefined();
    const offSearch = await off.search({ query: "TOOLRESULT_MAGIC", scope: scopeFor(ws) });
    expect(offSearch.results).toHaveLength(0);
    off.close();

    const on = new SessionSearchService({
      homeDir: home,
      config: { queryWaitMs: 0, indexToolResults: true },
    });
    on.runSync();
    const docs = on.extractSession("s-tool-result").docs;
    expect(docs["tool-result"]).toContain("TOOLRESULT_MAGIC");
    const response = await on.search({ query: "TOOLRESULT_MAGIC", scope: scopeFor(ws) });
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.fields).toContain("tool-result");
    on.close();
  });

  it("skips workspace/ and symlinked session entries/files", async () => {
    const ws = path.join(base, "project-symlink");
    const dir = writeSession({
      id: "s-real",
      workspaceDir: ws,
      messages: [{ role: "user", content: "REAL_SESSION mint" }],
      files: {
        "workspace/leak.txt": "WORKSPACE_SECRET_CONTENT",
      },
    });
    // Symlinked session directory pointing at a real session.
    fs.symlinkSync(dir, path.join(sessionsRoot, "s-linked-dir"));
    // Symlinked session.json inside a real session dir.
    writeSession({
      id: "s-linked-file",
      workspaceDir: ws,
      messages: [{ role: "user", content: "LINKED_FILE_SENTENCE" }],
    });
    const linkedFileDir = path.join(sessionsRoot, "s-linked-file");
    fs.rmSync(path.join(linkedFileDir, "session.json"));
    fs.symlinkSync(path.join(dir, "session.json"), path.join(linkedFileDir, "session.json"));
    fs.rmSync(path.join(linkedFileDir, "messages.json"));
    fs.writeFileSync(
      path.join(linkedFileDir, "metadata.json"),
      JSON.stringify({
        id: "s-linked-file",
        traceId: "s-linked-file",
        taskId: "t",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
        status: "finished",
        outcome: "success",
        modelId: "m",
        harnessId: "h",
        turns: 1,
        costUsd: 0,
        traceFile: "t",
        sessionFile: "s",
        workspaceDir: ws,
        summaryFile: "sum",
      }),
    );

    const service = newService();
    const stats = service.runSync();
    // Symlinked session directories are never candidates (readdir filter);
    // symlinked files inside a real session dir are ignored (not indexed).
    expect(stats.errors).toBe(0);
    expect(stats.errorDetails?.some((e) => e.sessionId === "s-linked-dir")).toBeFalsy();

    const found = await service.search({
      query: "WORKSPACE_SECRET_CONTENT",
      scope: scopeFor(ws, { mode: "all" }),
    });
    const leaked = await service.search({
      query: "LINKED_FILE_SENTENCE",
      scope: scopeFor(ws, { mode: "all" }),
    });
    const linked = await service.search({ query: "mint", scope: scopeFor(ws) });
    expect(found.results).toHaveLength(0);
    expect(leaked.results).toHaveLength(0);
    expect(linked.results.map((r) => r.sessionId)).toEqual(["s-real"]);
    service.close();
  });

  it("reads session files above maxMessageBytes while capping field text", () => {
    const ws = path.join(base, "project-large");
    const longTail = "LARGEFILE_TAIL_MARKER";
    const longMessage = `${"a".repeat(1500)} ${longTail}`;
    writeSession({
      id: "s-large",
      workspaceDir: ws,
      title: "Large session title",
      messages: [
        { role: "user", content: longMessage },
        { role: "assistant", content: `answer ${longTail}` },
      ],
    });
    const sessionFile = path.join(sessionsRoot, "s-large", "session.json");
    expect(fs.statSync(sessionFile).size).toBeGreaterThan(1024);
    expect(MAX_SESSION_FILE_BYTES).toBeGreaterThan(fs.statSync(sessionFile).size);

    // maxMessageBytes=512 is far smaller than session.json (~2KB).
    const service = newService({ maxMessageBytes: 512 });
    const stats = service.runSync();
    expect(stats.indexed).toBe(1);
    expect(stats.errors).toBe(0);
    const extracted = service.extractSession("s-large");
    expect(extracted.docs.title).toContain("Large session title");
    expect(extracted.docs.prompt).toBeDefined();
    expect(extracted.docs.prompt).toContain("aaaa");
    expect(Buffer.byteLength(extracted.docs.prompt ?? "", "utf8")).toBeLessThanOrEqual(512);
    const read = service.readSession({
      sessionId: "s-large",
      scope: scopeFor(ws),
      include: ["metadata", "messages"],
    });
    expect(read.text).toContain("title: Large session title");
    expect(read.text).toContain("[1] user");
    expect(read.text).toContain("aaaa");
    service.close();
  });

  it("handles missing and corrupted files without crashing", async () => {
    const ws = path.join(base, "project-corrupt");
    const dir = writeSession({ id: "s-corrupt", workspaceDir: ws });
    fs.writeFileSync(path.join(dir, "session.json"), "{not valid json");
    fs.writeFileSync(path.join(dir, "report.json"), "not json either");
    fs.writeFileSync(path.join(dir, "summary.md"), "\u0000\u0001");
    writeSession({ id: "s-metadata-only", workspaceDir: ws });
    fs.rmSync(path.join(sessionsRoot, "s-metadata-only", "session.json"));
    fs.rmSync(path.join(sessionsRoot, "s-metadata-only", "messages.json"));
    fs.writeFileSync(
      path.join(sessionsRoot, "s-metadata-only", "metadata.json"),
      JSON.stringify({
        id: "s-metadata-only",
        traceId: "s-metadata-only",
        taskId: "metadata-task",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
        status: "finished",
        outcome: "success",
        modelId: "m",
        harnessId: "h",
        turns: 1,
        costUsd: 0,
        traceFile: "t",
        sessionFile: "s",
        workspaceDir: ws,
        summaryFile: "sum",
      }),
    );
    fs.mkdirSync(path.join(sessionsRoot, "s-empty-dir"));
    fs.writeFileSync(path.join(sessionsRoot, "stray-file"), "not a dir");

    const service = newService();
    const stats = service.runSync();
    expect(stats.errors).toBe(0);
    expect(stats.errorDetails?.some((e) => e.sessionId === "s-corrupt")).toBe(true);
    expect(stats.errorDetails?.some((e) => e.sessionId === "s-empty-dir")).toBe(true);
    const search = await service.search({ query: "metadata-task", scope: scopeFor(ws) });
    // metadata-task ends up in title so the metadata-only session is searchable.
    expect(search.results.map((r) => r.sessionId)).toContain("s-metadata-only");
    service.close();
  });
});

describe("session search query behaviour", () => {
  it("supports substring, case folding, NFKC, CJK, versions, paths and quoted phrases", async () => {
    const ws = path.join(base, "project-query");
    writeSession({
      id: "s-query",
      workspaceDir: ws,
      title: "Release v1.2.3 path /srv/checkout/service",
      messages: [
        {
          role: "user",
          content:
            'Fix reconnect in /srv/checkout/service for v1.2.3 with matching "retry budget" and 你好世界',
        },
        {
          role: "assistant",
          content:
            "Adjusted retry budget for v1.2.3 and 你好世界 handling in /srv/checkout/service",
        },
      ],
    });
    const service = newService();
    service.runSync();
    const scope = scopeFor(ws);
    const cases: Array<[string, boolean]> = [
      ["connect", true],
      ["RECONNECT", true],
      ["v1.2.3", true],
      ["/srv/checkout/service", true],
      ['"retry budget"', true],
      ['"budget retry"', false],
      ["你好世界", true],
      ["你好", true],
    ];
    for (const [query, shouldMatch] of cases) {
      const response = await service.search({ query, scope });
      expect(response.results.length > 0, query).toBe(shouldMatch);
    }
    // Full-width characters normalize to ASCII via NFKC.
    const fullWidth = await service.search({ query: "ｖ１．２．３", scope });
    expect(fullWidth.results).toHaveLength(1);
    expect(fullWidth.results[0]?.marked).toContain("[[");

    // Multi-word queries are AND across the session.
    const andMatch = await service.search({ query: "reconnect 你好世界", scope });
    expect(andMatch.results).toHaveLength(1);
    const andMiss = await service.search({ query: "reconnect missingterm", scope });
    expect(andMiss.results).toHaveLength(0);
    service.close();
  });

  it("applies field weights, field filters, highlights, limit and hasMore", async () => {
    const ws = path.join(base, "project-weights");
    writeSession({
      id: "s-title-hit",
      workspaceDir: ws,
      title: "quorumweight title match",
      taskId: "task-title",
      messages: [
        { role: "user", content: "unrelated request" },
        { role: "assistant", content: "unrelated answer" },
      ],
    });
    writeSession({
      id: "s-response-hit",
      workspaceDir: ws,
      taskId: "task-response",
      messages: [
        { role: "user", content: "unrelated request" },
        { role: "assistant", content: "response has quorumweight only here" },
      ],
    });
    writeSession({
      id: "s-prompt-hit",
      workspaceDir: ws,
      taskId: "task-prompt",
      messages: [
        { role: "user", content: "prompt contains quorumweight twice quorumweight" },
        { role: "assistant", content: "done" },
      ],
    });
    const service = newService();
    service.runSync();
    const scope = scopeFor(ws);

    const response = await service.search({ query: "quorumweight", scope });
    expect(response.results.map((r) => r.sessionId)).toEqual([
      "s-prompt-hit",
      "s-title-hit",
      "s-response-hit",
    ]);
    const titleHit = response.results.find((r) => r.sessionId === "s-title-hit");
    const responseHit = response.results.find((r) => r.sessionId === "s-response-hit");
    expect(titleHit?.score).toBeGreaterThan(responseHit?.score ?? 0);
    expect(titleHit?.fields[0]).toBe("title");
    expect(titleHit?.marked).toContain("[[quorumweight]]");
    expect(titleHit?.highlights.length).toBeGreaterThan(0);
    expect(titleHit?.highlights[0]?.start).toBeGreaterThanOrEqual(0);

    const promptOnly = await service.search({ query: "quorumweight", scope, fields: ["prompt"] });
    expect(promptOnly.results.map((r) => r.sessionId)).toEqual(["s-prompt-hit"]);

    const limited = await service.search({ query: "quorumweight", scope, limit: 1 });
    expect(limited.results).toHaveLength(1);
    expect(limited.hasMore).toBe(true);
    expect(limited.totalMatches).toBe(3);
    expect(limited.results[0]?.sessionId).toBe("s-prompt-hit");
    service.close();
  });

  it("enforces workspace/project authorization and excludes the current session", async () => {
    const wsA = path.join(base, "project-a-scope");
    const wsB = path.join(base, "project-b-scope");
    writeSession({
      id: "s-ws-a",
      workspaceDir: wsA,
      messages: [{ role: "user", content: "SCOPETOKEN in workspace a" }],
    });
    writeSession({
      id: "s-ws-b",
      workspaceDir: wsB,
      messages: [{ role: "user", content: "SCOPETOKEN in workspace b" }],
    });
    writeSession({
      id: "s-project",
      workspaceDir: path.join(base, "some-copy"),
      project: "SharedProject",
      messages: [{ role: "user", content: "SCOPETOKEN project member" }],
    });
    const service = newService();
    service.runSync();

    const inA = await service.search({ query: "SCOPETOKEN", scope: scopeFor(wsA) });
    expect(inA.results.map((r) => r.sessionId)).toEqual(["s-ws-a"]);

    const inB = await service.search({ query: "SCOPETOKEN", scope: scopeFor(wsB) });
    expect(inB.results.map((r) => r.sessionId)).toEqual(["s-ws-b"]);

    const projectScope = {
      mode: "workspace" as const,
      workspacePaths: [path.resolve(wsA)],
      projectKey: "project:SharedProject",
      project: "SharedProject",
    };
    const byProject = await service.search({ query: "SCOPETOKEN", scope: projectScope });
    expect(byProject.results.map((r) => r.sessionId).sort()).toEqual(["s-project", "s-ws-a"]);

    const allScope = await service.search({
      query: "SCOPETOKEN",
      scope: { mode: "all", workspacePaths: [] },
    });
    expect(allScope.results).toHaveLength(3);

    const excluded = await service.search({
      query: "SCOPETOKEN",
      scope: scopeFor(wsA),
      excludeSessionId: "s-ws-a",
    });
    expect(excluded.results).toHaveLength(0);

    // Cross-workspace / cross-project session_read is rejected.
    expect(() => service.readSession({ sessionId: "s-ws-b", scope: scopeFor(wsA) })).toThrow(
      /session not found/,
    );
    expect(() => service.readSession({ sessionId: "s-project", scope: scopeFor(wsB) })).toThrow(
      /session not found/,
    );
    const projectRead = service.readSession({ sessionId: "s-project", scope: projectScope });
    expect(projectRead.text).toContain("s-project");
    service.close();
  });

  it("scopes default to workspace and all requires explicit opt-in", () => {
    const defaults = resolveSessionSearchConfig(base, {});
    expect(defaults.scope).toBe("workspace");
    expect(defaults.enabled).toBe(true);

    const rootSessionSearch = path.join(base, "cfg-root");
    fs.mkdirSync(rootSessionSearch, { recursive: true });
    fs.writeFileSync(
      path.join(rootSessionSearch, "session-search.yaml"),
      "sessionSearch:\n  scope: all\n  maxResults: 3\n",
    );
    const fromFile = resolveSessionSearchConfig(rootSessionSearch, {});
    expect(fromFile.scope).toBe("all");
    expect(fromFile.maxResults).toBe(3);

    const fromEnv = resolveSessionSearchConfig(base, {
      LW_SESSION_SEARCH_SCOPE: "all",
      LW_SESSION_SEARCH_MAX_RESULTS: "4",
      LW_SESSION_SEARCH_INDEX_TOOL_RESULTS: "true",
      LW_SESSION_SEARCH: "false",
    });
    expect(fromEnv.scope).toBe("all");
    expect(fromEnv.maxResults).toBe(4);
    expect(fromEnv.indexToolResults).toBe(true);
    expect(fromEnv.enabled).toBe(false);

    // Env overrides file; invalid values are ignored.
    const ignored = resolveSessionSearchConfig(base, {
      LW_SESSION_SEARCH_SCOPE: "everything",
      LW_SESSION_SEARCH_MAX_RESULTS: "-1",
    });
    expect(ignored.scope).toBe("workspace");
    expect(ignored.maxResults).toBe(10);
  });

  it("rejects model-supplied scope/workspace/project overrides", () => {
    expect(() => parseSessionSearchArgs({ query: "x", scope: "all" })).toThrow(/not allowed/);
    expect(() => parseSessionSearchArgs({ query: "x", workspace: "/tmp" })).toThrow(/not allowed/);
    expect(() => parseSessionSearchArgs({ query: "x", project: "p" })).toThrow(/not allowed/);
    expect(() => parseSessionReadArgs({ session_id: "s1", scope: "all" })).toThrow(/not allowed/);
    expect(() => parseSessionReadArgs({ session_id: "s1", path: "/etc/passwd" })).toThrow(
      /not allowed/,
    );
    const ok = parseSessionSearchArgs({ query: "hello world", limit: 2, fields: ["prompt"] });
    expect(ok.query).toBe("hello world");
    expect(ok.limit).toBe(2);
    expect(ok.fields).toEqual(["prompt"]);
  });
});

describe("session index lifecycle and permissions", () => {
  it("creates the index dir 0700 and file 0600", () => {
    const service = newService();
    service.runSync();
    const { dir, dbPath } = sessionSearchIndexPaths(home);
    expect(fs.existsSync(dbPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    }
    service.close();
  });

  it("incrementally updates, removes, rebuilds and reindexes on extract-version change", async () => {
    const ws = path.join(base, "project-lifecycle");
    const dir = writeSession({
      id: "s-life",
      workspaceDir: ws,
      messages: [{ role: "user", content: "alpha original content" }],
    });
    const service = newService();
    const first = service.runSync();
    expect(first.indexed).toBe(1);
    // Fresh index has no stored extractVersion, so the first sync is a full build.
    expect(first.rebuilt).toBe(true);

    const second = service.runSync();
    expect(second.indexed).toBe(0);
    expect(second.skipped).toBe(1);
    expect(second.rebuilt).toBe(false);

    // Update the session file: fingerprint changes, doc content is refreshed.
    fs.writeFileSync(
      path.join(dir, "metadata.json"),
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(path.join(dir, "metadata.json"), "utf8")),
        updatedAt: "2026-01-03T00:00:00.000Z",
      }),
    );
    fs.writeFileSync(
      path.join(dir, "session.json"),
      JSON.stringify({
        messages: [{ role: "user", content: "beta updated content" }],
        workspaceDir: ws,
      }),
    );
    const third = service.runSync();
    expect(third.indexed).toBe(1);
    const beta = await service.search({ query: "beta", scope: scopeFor(ws) });
    expect(beta.results.map((r) => r.sessionId)).toEqual(["s-life"]);
    const alpha = await service.search({ query: "alpha", scope: scopeFor(ws) });
    expect(alpha.results).toHaveLength(0);

    // Force rebuild clears and reindexes everything.
    const rebuilt = service.runSync({ rebuild: true });
    expect(rebuilt.rebuilt).toBe(true);
    expect(rebuilt.indexed).toBe(1);

    // Delete session directory: next sync removes it from the index.
    fs.rmSync(dir, { recursive: true, force: true });
    const afterDelete = service.runSync();
    expect(afterDelete.removed).toBe(1);
    expect(afterDelete.indexed).toBe(0);
    const afterDeleteSearch = await service.search({
      query: "beta",
      scope: scopeFor(ws, { mode: "all" }),
    });
    expect(afterDeleteSearch.results).toHaveLength(0);

    // Extract version change forces a rebuild of stored sessions.
    writeSession({
      id: "s-life-2",
      workspaceDir: ws,
      messages: [{ role: "user", content: "gamma content" }],
    });
    service.runSync();
    service.close();

    const db = new SessionIndexDatabase(home);
    db.writeIndexMeta({
      schemaVersion: SESSION_SEARCH_SCHEMA_VERSION,
      extractVersion: SESSION_SEARCH_EXTRACT_VERSION,
    });
    db.setMetaValue("extractVersion", String(SESSION_SEARCH_EXTRACT_VERSION + 1));
    db.close();

    const reopened = newService();
    const reindexed = reopened.runSync();
    expect(reindexed.rebuilt).toBe(true);
    expect(reindexed.indexed).toBe(1);
    const gamma = await reopened.search({ query: "gamma", scope: scopeFor(ws) });
    expect(gamma.results.map((r) => r.sessionId)).toEqual(["s-life-2"]);
    reopened.close();
  });

  it("resets the database when schemaVersion changes", () => {
    const ws = path.join(base, "project-schema");
    writeSession({
      id: "s-schema",
      workspaceDir: ws,
      messages: [{ role: "user", content: "schema marker" }],
    });
    const db = new SessionIndexDatabase(home);
    db.setMetaValue("schemaVersion", String(SESSION_SEARCH_SCHEMA_VERSION - 1));
    db.close();
    const reopened = new SessionIndexDatabase(home);
    expect(reopened.readIndexMeta().schemaVersion).toBe(SESSION_SEARCH_SCHEMA_VERSION);
    expect(reopened.countSessions()).toBe(0);
    reopened.close();

    const config = resolveSessionSearchConfig(undefined, {}, { queryWaitMs: 0 });
    const db2 = new SessionIndexDatabase(home);
    const result = syncSessionIndex(db2, { sessionsRoot, config });
    expect(result.indexed).toBe(1);
    db2.close();
  });
});
