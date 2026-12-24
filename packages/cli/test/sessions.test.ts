import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;
let lwHome: string;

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
  cleanEnv.LW_HOME = lwHome;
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

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-sessions-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = (id: string) => path.join(root, "tasksets", "core-v0", id, "task.yaml");

function sessionsRoot(): string {
  return path.join(lwHome, "sessions");
}

describe("likewater sessions persistence and CLI", () => {
  it("persists a completed run and supports list/show/resume of a successful session", () => {
    const res = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range"), "--json"], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    const sessionId: string = payload.sessionId ?? payload.traceId;
    expect(sessionId).toBeTruthy();

    const dir = path.join(sessionsRoot(), sessionId);
    expect(fs.existsSync(path.join(dir, "metadata.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "session.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "trace.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "messages.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "summary.md"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "report.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "workspace", "sum.js"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "workspace", "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "workspace", "dist"))).toBe(false);

    const metadata = JSON.parse(fs.readFileSync(path.join(dir, "metadata.json"), "utf8"));
    expect(metadata.id).toBe(sessionId);
    expect(metadata.taskId).toBe("cf-sum-range");
    expect(metadata.outcome).toBe("success");
    expect(metadata.status).toBe("finished");
    expect(metadata.traceId).toBe(payload.traceId);
    expect(metadata.sessionFile).toBe(path.join(dir, "session.json"));
    expect(typeof metadata.turns).toBe("number");
    expect(typeof metadata.costUsd).toBe("number");

    const session = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8"));
    expect(session.workspaceDir).toBe(path.join(dir, "workspace"));
    expect(session.outcome).toBe("success");

    const list = runCli(["sessions", "list"]);
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout).toContain(sessionId);
    expect(list.stdout).toContain("cf-sum-range");
    expect(list.stdout).toContain("success");

    const summary = fs.readFileSync(path.join(dir, "summary.md"), "utf8");
    expect(summary).toContain("预估 vs 实际");
    expect(summary).toContain("outcome: success");
    expect(summary).toContain("## Attribution");
    expect(summary).toContain("## Recommendations");
    expect(summary).toContain(`traceId: ${payload.traceId}`);
    expect(summary).toContain("| turns |");

    const show = runCli(["sessions", "show", sessionId]);
    expect(show.status, show.stderr).toBe(0);
    expect(show.stdout).toContain(`id: ${sessionId}`);
    expect(show.stdout).toContain("outcome: success");
    expect(show.stdout).toContain("预估 vs 实际");
    expect(show.stdout).toContain("Attribution");
    expect(show.stdout).toContain("Recommendations");
    expect(show.stdout).toContain(`traceId: ${payload.traceId}`);
    expect(show.stdout).toContain("workspace:");
    expect(show.stdout).toContain("trace:");

    const showAlias = runCli(["show", sessionId]);
    expect(showAlias.status, showAlias.stderr).toBe(0);
    expect(showAlias.stdout).toContain(`id: ${sessionId}`);
    expect(showAlias.stdout).toContain("预估 vs 实际");
    expect(showAlias.stdout).toContain("Attribution");

    const originalTurns: number = session.turns;
    const originalMessageCount: number = Array.isArray(session.messages)
      ? session.messages.length
      : 0;
    const resume = runCli(["sessions", "resume", sessionId, "--max-turns", "20", "--no-score"], {
      LW_FAKE_MODEL: "1",
    });
    expect(resume.status, resume.stderr).toBe(0);
    expect(resume.stdout).toContain("outcome: success");
    const updatedSession = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8"));
    expect(updatedSession.turns).toBeGreaterThan(originalTurns);
    expect(updatedSession.messages.length).toBeGreaterThan(originalMessageCount);
    // Workspace context is preserved across resume.
    expect(fs.existsSync(path.join(dir, "workspace", "sum.js"))).toBe(true);
  }, 60000);

  it("sessions list prints a hint when no sessions exist", () => {
    const res = runCli(["sessions", "list"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("No sessions stored yet");
  });

  it("records maxTurns exhaustion as paused(max-turns) consistently and can resume", () => {
    // Lower execute-medium's maxTurns so the 3-step FakeModel script exhausts it.
    const harnessFile = path.join(root, "harnesses", "execute-medium@1.yaml");
    const harnessYaml = fs.readFileSync(harnessFile, "utf8");
    fs.writeFileSync(harnessFile, harnessYaml.replace(/^maxTurns: .*$/m, "maxTurns: 2"), "utf8");
    const res = runCli(
      [
        "run",
        "--root",
        root,
        "--task",
        taskPath("cf-sum-range"),
        "--harness",
        "execute-medium@1",
        "--json",
      ],
      { LW_FAKE_MODEL: "1" },
    );
    expect(res.stderr).toBe("");
    const payload = JSON.parse(res.stdout);
    expect(payload.outcome).toBe("failed");
    expect(payload.turns).toBe(2);
    const sessionId: string = payload.sessionId;
    const dir = path.join(sessionsRoot(), sessionId);

    // session.json persisted paused + pauseReason + outcome (not running).
    const session = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8"));
    expect(session.status).toBe("paused");
    expect(session.pauseReason).toBe("max-turns");
    expect(session.outcome).toBe("failed");
    expect(session.turns).toBe(2);

    // trace run.finished carries the same outcome and pauseReason.
    const traceFinished = fs
      .readFileSync(path.join(dir, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "run.finished");
    expect(traceFinished.outcome).toBe("failed");
    expect(traceFinished.pauseReason).toBe("max-turns");

    // metadata and report agree with session/trace.
    const metadata = JSON.parse(fs.readFileSync(path.join(dir, "metadata.json"), "utf8"));
    expect(metadata.status).toBe("paused");
    expect(metadata.pauseReason).toBe("max-turns");
    expect(metadata.outcome).toBe("failed");
    const report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
    expect(report.outcome).toBe("failed");
    expect(report.pauseReason).toBe("max-turns");

    // summary.md and sessions list clearly mark paused(max-turns) and resumability.
    const summary = fs.readFileSync(path.join(dir, "summary.md"), "utf8");
    expect(summary).toContain("status: paused(max-turns)");
    expect(summary).toContain("outcome: failed");
    expect(summary).toContain(`likewater sessions resume ${sessionId}`);
    const list = runCli(["sessions", "list"]);
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout).toContain(sessionId);
    expect(list.stdout).toContain("paused(max-turns)");

    const show = runCli(["sessions", "show", sessionId]);
    expect(show.status, show.stderr).toBe(0);
    expect(show.stdout).toContain("status: paused(max-turns)");
    expect(show.stdout).toContain("outcome: failed");

    // Paused session is resumable and returns to finished after success.
    const resume = runCli(["sessions", "resume", sessionId, "--max-turns", "20", "--no-score"], {
      LW_FAKE_MODEL: "1",
    });
    expect(resume.status, resume.stderr).toBe(0);
    expect(resume.stdout).toContain("outcome: success");
    const updatedSession = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8"));
    expect(updatedSession.status).toBe("finished");
    expect(updatedSession.outcome).toBe("success");
    expect(updatedSession.pauseReason).toBeUndefined();
    const updatedMetadata = JSON.parse(fs.readFileSync(path.join(dir, "metadata.json"), "utf8"));
    expect(updatedMetadata.status).toBe("finished");
    expect(updatedMetadata.outcome).toBe("success");
    expect(updatedMetadata.pauseReason).toBeUndefined();
  }, 60000);

  it("resumes a failed session via sessions resume", () => {
    const res = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range")], {
      LW_FAKE_MODEL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    const idMatch = /^sessionId:\s+(.+)$/m.exec(res.stdout);
    expect(idMatch?.[1]).toBeTruthy();
    const sessionId = idMatch![1]!.trim();
    const dir = path.join(sessionsRoot(), sessionId);

    // Rewrite session/metadata to simulate a failed, resumable session.
    const sessionFile = path.join(dir, "session.json");
    const session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    session.status = "finished";
    session.outcome = "failed";
    session.turns = 1;
    fs.writeFileSync(sessionFile, `${JSON.stringify(session, null, 2)}\n`, "utf8");
    const metadataFile = path.join(dir, "metadata.json");
    const metadata = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
    metadata.status = "finished";
    metadata.outcome = "failed";
    metadata.turns = 1;
    fs.writeFileSync(metadataFile, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

    const resumed = runCli(["sessions", "resume", sessionId, "--max-turns", "20", "--no-score"], {
      LW_FAKE_MODEL: "1",
    });
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain("outcome: success");

    const updated = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
    expect(updated.outcome).toBe("success");
    expect(updated.turns).toBeGreaterThan(1);
  }, 60000);
});
