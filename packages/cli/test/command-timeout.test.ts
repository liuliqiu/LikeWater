import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete cleanEnv.LW_FAKE_MODEL;
  delete cleanEnv.LW_BASE_URL;
  delete cleanEnv.LW_API_KEY;
  delete cleanEnv.LW_COMMAND_TIMEOUT_MS;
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
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(cliPath)) {
    throw new Error(`CLI dist not found at ${cliPath}; run pnpm build before tests`);
  }
  root = createTempRoot("lw-cli-command-timeout-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

describe("likewater run --command-timeout-ms", () => {
  it("accepts a positive integer timeout and completes a run", () => {
    const res = runCli(
      ["run", "--root", root, "--task", taskPath(), "--command-timeout-ms", "120000", "--json"],
      { LW_FAKE_MODEL: "1" },
    );
    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    expect(payload.outcome).toBe("success");
  }, 60000);

  it("rejects invalid values and documents the flag in help", () => {
    for (const bad of ["0", "-5", "1.5", "abc"]) {
      const invalid = runCli(
        ["run", "--root", root, "--task", taskPath(), "--command-timeout-ms", bad],
        { LW_FAKE_MODEL: "1" },
      );
      expect(invalid.status).not.toBe(0);
      expect(invalid.stderr).toMatch(/Invalid --command-timeout-ms/);
    }
    const help = runCli(["--help"], {});
    expect(help.stdout).toContain("--command-timeout-ms n");
  }, 60000);
});
