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
  for (const key of [
    "LW_CASSETTE",
    "LW_CASSETTE_FILE",
    "LW_FAKE_MODEL",
    "LW_BASE_URL",
    "LW_API_KEY",
    "ALIYUN_TP_BASE_URL",
    "ALIYUN_TP_API_KEY",
    "DEEPSEEK_BASE_URL",
    "DEEPSEEK_API_KEY",
  ]) {
    delete cleanEnv[key];
  }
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
  root = createTempRoot("lw-cli-models-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = (id: string) => path.join(root, "tasksets", "core-v0", id, "task.yaml");

describe("likewater models list", () => {
  it("lists models, providers, and credential readiness with missing env names", () => {
    const res = runCli(["models", "list", "--root", root], {
      ALIYUN_TP_BASE_URL: "http://localhost:9999/v1",
      ALIYUN_TP_API_KEY: "dummy-aliyun",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("strong-a");
    expect(res.stdout).toContain("cheap-b");
    expect(res.stdout).toContain("deepseek-flash-direct");
    expect(res.stdout).toContain("aliyun-token-plan");
    expect(res.stdout).toContain("deepseek-direct");
    expect(res.stdout).toContain("ready");
    expect(res.stdout).toContain("missing");
    expect(res.stdout).toContain("DEEPSEEK_BASE_URL");
    expect(res.stdout).toContain("DEEPSEEK_API_KEY");
    expect(res.stdout).not.toContain("dummy-aliyun");
    expect(res.stdout).not.toContain("ALIYUN_TP_API_KEY");
  });

  it("reports all credentials missing when env is empty", () => {
    const res = runCli(["models", "list", "--root", root]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("ALIYUN_TP_BASE_URL");
    expect(res.stdout).toContain("ALIYUN_TP_API_KEY");
    expect(res.stdout).toContain("DEEPSEEK_BASE_URL");
    expect(res.stdout).toContain("DEEPSEEK_API_KEY");
  });
});

describe("CLI credential degradation", () => {
  it("fails fast with missing env names when no live model is available", () => {
    const res = runCli(["run", "--root", root, "--task", taskPath("cf-sum-range")]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("No usable models");
    expect(res.stderr).toContain("ALIYUN_TP_BASE_URL");
    expect(res.stderr).toContain("ALIYUN_TP_API_KEY");
    expect(res.stderr).toContain("DEEPSEEK_BASE_URL");
    expect(res.stderr).toContain("DEEPSEEK_API_KEY");
  });
});
