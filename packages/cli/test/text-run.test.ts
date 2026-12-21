import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;

function ensureBuilt(): void {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete cleanEnv.LW_CASSETTE;
  delete cleanEnv.LW_CASSETTE_FILE;
  delete cleanEnv.LW_FAKE_MODEL;
  delete cleanEnv.LW_BASE_URL;
  delete cleanEnv.LW_API_KEY;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete cleanEnv[key];
    else cleanEnv[key] = value;
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 60000,
  });
}

function readTraceEvents(tracePath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(tracePath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-text-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = (id: string) => path.join(root, "tasksets", "core-v0", id, "task.yaml");

describe("likewater run --text", () => {
  it('runs --text "say hi" end-to-end with the fake model', () => {
    const res = runCli(["run", "--root", root, "--text", "say hi"], { LW_FAKE_MODEL: "1" });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("outcome: success");
    expect(res.stdout).toContain("traceId: run-");
    const traceMatch = /^trace:\s+(.+)$/m.exec(res.stdout);
    expect(traceMatch?.[1]).toBeTruthy();
    const traceFile = traceMatch![1]!.trim();
    expect(fs.existsSync(traceFile)).toBe(true);

    const events = readTraceEvents(traceFile);
    const started = events.find((e) => e.type === "run.started");
    expect(started?.taskId).toMatch(/^text-/);
    expect(started?.taskKind).toBe("task");
    expect(started?.sideEffect).toBe("reversible");

    const traceIdMatch = /^traceId:\s+(.+)$/m.exec(res.stdout);
    expect(traceIdMatch?.[1]).toBeTruthy();
    const runDir = path.join(root, "runs", traceIdMatch![1]!.trim());
    expect(fs.existsSync(path.join(runDir, "session.json"))).toBe(true);
    expect(fs.existsSync(path.join(runDir, "task.yaml"))).toBe(true);
    const session = JSON.parse(fs.readFileSync(path.join(runDir, "session.json"), "utf8"));
    expect(session.taskId).toMatch(/^text-/);
    expect(session.status).toBe("finished");
    expect(session.outcome).toBe("success");
    expect(session.taskDir).toBe(path.resolve(runDir));
    expect(fs.existsSync(path.join(root, "data", "reports.jsonl"))).toBe(true);
  }, 60000);

  it("runs --text with --workspace-mode in-place directly against the target workspace", () => {
    const targetSubdir = path.join(root, "target-workspace");
    fs.mkdirSync(targetSubdir, { recursive: true });
    fs.writeFileSync(path.join(targetSubdir, "existing.txt"), "keep\n", "utf8");
    const res = runCli(
      [
        "run",
        "--root",
        root,
        "--text",
        "say hi",
        "--workspace-mode",
        "in-place",
        "--workspace",
        targetSubdir,
        "--json",
      ],
      { LW_FAKE_MODEL: "1" },
    );
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    expect(payload.outcome).toBe("success");
    expect(fs.existsSync(payload.traceFile)).toBe(true);
    expect(fs.readFileSync(path.join(targetSubdir, "existing.txt"), "utf8")).toBe("keep\n");
    expect(fs.existsSync(path.join(targetSubdir, "runs"))).toBe(false);
    const runDir = path.join(root, "runs", payload.traceId);
    const runSession = JSON.parse(fs.readFileSync(path.join(runDir, "session.json"), "utf8"));
    expect(runSession.workspaceDir).toBe(path.resolve(targetSubdir));
    expect(fs.existsSync(path.join(runDir, "workspace"))).toBe(false);
    const session = JSON.parse(fs.readFileSync(payload.sessionFile, "utf8"));
    expect(session.workspaceDir).toBe(path.resolve(targetSubdir));
  }, 60000);

  it("rejects invalid --workspace-mode values", () => {
    const res = runCli(["run", "--root", root, "--text", "say hi", "--workspace-mode", "bogus"], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Invalid --workspace-mode: bogus");
  });

  it("rejects --text together with --task and exits non-zero", () => {
    const res = runCli(
      ["run", "--root", root, "--task", taskPath("cf-sum-range"), "--text", "say hi"],
      { LW_FAKE_MODEL: "1" },
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("--task");
    expect(res.stderr).toContain("--text");
    expect(res.stderr.toLowerCase()).toContain("not both");
    expect(fs.existsSync(path.join(root, "data", "reports.jsonl"))).toBe(false);
  });

  it("rejects a run with neither --task nor --text nor --resume", () => {
    const res = runCli(["run", "--root", root], { LW_FAKE_MODEL: "1" });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("--task");
    expect(res.stderr).toContain("--text");
    expect(res.stderr).toContain("--resume");
  });

  it("applies --kind to the generated task, trace and report", () => {
    const res = runCli(["run", "--root", root, "--text", "fix the bug", "--kind", "code-fix"], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("outcome: success");
    const traceMatch = /^trace:\s+(.+)$/m.exec(res.stdout);
    const traceFile = traceMatch![1]!.trim();
    const events = readTraceEvents(traceFile);
    const started = events.find((e) => e.type === "run.started");
    expect(started?.taskKind).toBe("code-fix");
    const produced = events.find((e) => e.type === "report.produced") as
      | { report?: { taskClass?: string } }
      | undefined;
    expect(produced?.report?.taskClass).toBe("code-fix");
    const traceIdMatch = /^traceId:\s+(.+)$/m.exec(res.stdout);
    expect(traceIdMatch?.[1]).toBeTruthy();
    const runDir = path.join(root, "runs", traceIdMatch![1]!.trim());
    const taskYaml = fs.readFileSync(path.join(runDir, "task.yaml"), "utf8");
    expect(taskYaml).toContain("kind: code-fix");
  }, 60000);

  it("rejects empty --text", () => {
    const res = runCli(["run", "--root", root, "--text", "  "], { LW_FAKE_MODEL: "1" });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("--text");
  });
});
