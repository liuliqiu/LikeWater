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

function runRepl(args: string[], input: string) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete cleanEnv.LW_CASSETTE;
  delete cleanEnv.LW_CASSETTE_FILE;
  delete cleanEnv.LW_BASE_URL;
  delete cleanEnv.LW_API_KEY;
  cleanEnv.LW_HOME = lwHome;
  cleanEnv.LW_FAKE_MODEL = "1";
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv,
    input,
    encoding: "utf8",
    timeout: 60000,
  });
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-repl-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("likewater REPL", () => {
  it("/help lists commands and /quit exits 0", () => {
    const res = runRepl(["repl"], "/help\n/quit\n");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("likewater> ");
    expect(res.stdout).toContain("/btw");
    expect(res.stdout).toContain("/status");
    expect(res.stdout).toContain("/bg");
    expect(res.stdout).toContain("no active session");
  });

  it("runs a text task, /status, and /btw with the fake model", () => {
    const res = runRepl([], "把 hello 写进 hello.txt\n/status\n/btw 这个任务要干什么\n/quit\n");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("outcome: success");
    expect(res.stdout).toMatch(/\[status \| session \S+ \| outcome success/);
    expect(res.stdout).toContain("旁路回答");
    const sessionsRoot = path.join(lwHome, "sessions");
    expect(fs.existsSync(sessionsRoot)).toBe(true);
    const entries = fs.readdirSync(sessionsRoot);
    expect(entries.length).toBeGreaterThan(0);
  }, 60000);

  it("/bg starts a background run and prints the session id", () => {
    const res = runRepl(["repl"], "/bg hi\n/quit\n");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("background session");
    expect(res.stdout).toMatch(/bg-\d{14}-[0-9a-f]{6}/);
  });

  it("exits 0 on empty stdin / EOF", () => {
    const res = runRepl([], "");
    expect(res.status, res.stderr).toBe(0);
  });

  it("--help still prints usage and mentions the REPL", () => {
    const res = spawnSync(process.execPath, [cliPath, "--help"], {
      cwd: root,
      env: { ...process.env, LW_HOME: lwHome },
      encoding: "utf8",
      timeout: 60000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Usage:");
    expect(res.stdout.toLowerCase()).toContain("repl");
  });
});
