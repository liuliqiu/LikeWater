import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let emptyDir: string;
let cliPath: string;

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
  delete cleanEnv.LW_FAKE_MODEL;
  delete cleanEnv.LW_CASSETTE;
  delete cleanEnv.LW_CASSETTE_FILE;
  delete cleanEnv.LW_BASE_URL;
  delete cleanEnv.LW_API_KEY;
  delete cleanEnv.LW_ROOT;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete cleanEnv[key];
    else cleanEnv[key] = value;
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? root,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 60000,
  });
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-harness-list-");
  emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-cli-empty-"));
});

afterEach(() => {
  cleanupTempRoot(root);
  cleanupTempRoot(emptyDir);
});

function harnessEntryLines(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter(
      (line) =>
        line.trim().length > 0 &&
        !line.startsWith("root:") &&
        !line.startsWith("harnesses:") &&
        !line.startsWith("id "),
    );
}

describe("likewater harness list root handling", () => {
  it("prints a clear hint in an empty non-root cwd and does not create harnesses/", () => {
    const res = runCli(["harness", "list"], { cwd: emptyDir });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`root: ${emptyDir}`);
    expect(res.stdout).toContain(`harnesses: ${path.join(emptyDir, "harnesses")}`);
    expect(res.stdout).toContain(`No harnesses found in ${path.join(emptyDir, "harnesses")}`);
    expect(res.stdout).toContain(`(root=${emptyDir})`);
    expect(res.stdout).toContain("--root");
    expect(res.stdout).toContain("LW_ROOT");
    expect(fs.existsSync(path.join(emptyDir, "harnesses"))).toBe(false);
  });

  it("lists the 8 repo harnesses with --root", () => {
    const res = runCli(["harness", "list", "--root", root]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`root: ${root}`);
    expect(harnessEntryLines(res.stdout)).toHaveLength(8);
    expect(res.stdout).toContain("execute-opencode");
    expect(res.stdout).toContain("execute-medium");
  });

  it("lists the 8 repo harnesses from the repo root via LW_ROOT and auto-discovery", () => {
    const viaEnv = runCli(["harness", "list"], {
      cwd: emptyDir,
      env: { LW_ROOT: REPO_ROOT },
    });
    expect(viaEnv.status, viaEnv.stderr).toBe(0);
    expect(viaEnv.stdout).toContain(`root: ${path.resolve(REPO_ROOT)}`);
    expect(harnessEntryLines(viaEnv.stdout)).toHaveLength(8);
    expect(viaEnv.stdout).not.toContain("No harnesses found");

    const viaDiscovery = runCli(["harness", "list"], { cwd: REPO_ROOT });
    expect(viaDiscovery.status, viaDiscovery.stderr).toBe(0);
    expect(viaDiscovery.stdout).toContain(`root: ${path.resolve(REPO_ROOT)}`);
    expect(harnessEntryLines(viaDiscovery.stdout)).toHaveLength(8);
  });
});
