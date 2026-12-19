import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRootDir } from "@likewater/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let baseDir: string;
let cliPath: string;

const CLEAN_ENV_KEYS = [
  "LW_CASSETTE",
  "LW_CASSETTE_FILE",
  "LW_FAKE_MODEL",
  "LW_NO_FIRST_RUN_CHECK",
  "LW_ROOT",
  "LW_BASE_URL",
  "LW_API_KEY",
  "ALIYUN_TP_BASE_URL",
  "ALIYUN_TP_API_KEY",
  "DEEPSEEK_BASE_URL",
  "DEEPSEEK_API_KEY",
];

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
  for (const key of CLEAN_ENV_KEYS) delete cleanEnv[key];
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete cleanEnv[key];
    else cleanEnv[key] = value;
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? baseDir,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 60000,
  });
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-cli-init-"));
});

afterEach(() => {
  cleanupTempRoot(baseDir);
});

describe("likewater init", () => {
  it("creates a .likewater project skeleton without any credentials", () => {
    const projectDir = path.join(baseDir, "proj");
    fs.mkdirSync(projectDir);
    const res = runCli(["init"], { cwd: projectDir });
    expect(res.status, res.stderr).toBe(0);
    const lw = path.join(projectDir, ".likewater");
    for (const rel of [
      "context.yaml",
      "config.yaml",
      "scoring/scoring.yaml",
      "models/models.yaml",
      "harnesses/estimate-tight@1.yaml",
      "harnesses/report-medium@1.yaml",
      "harnesses/execute-loose@1.yaml",
      "tasks/hello/task.yaml",
      "tasks/hello/workspace",
      "tasks/hello/solution/final.txt",
    ]) {
      expect(fs.existsSync(path.join(lw, rel)), rel).toBe(true);
    }
    expect(fs.existsSync(path.join(lw, ".env"))).toBe(false);
    expect(res.stdout).toContain("Next steps");
    expect(res.stdout).toContain("LW_FAKE_MODEL=1 likewater run --task");
    // config.yaml carries the project name; context.yaml parses as the default shape.
    expect(fs.readFileSync(path.join(lw, "config.yaml"), "utf8")).toContain("proj");
    const modelsYaml = fs.readFileSync(path.join(lw, "models/models.yaml"), "utf8");
    expect(modelsYaml).toContain("apiKeyEnv: ALIYUN_TP_API_KEY");
    expect(modelsYaml).not.toContain("sk-sp-");
  });

  it("accepts an explicit target directory", () => {
    const projectDir = path.join(baseDir, "explicit");
    const res = runCli(["init", projectDir]);
    expect(res.status, res.stderr).toBe(0);
    expect(fs.existsSync(path.join(projectDir, ".likewater", "tasks/hello/task.yaml"))).toBe(true);
  });

  it("refuses to overwrite an existing .likewater without --force", () => {
    const projectDir = path.join(baseDir, "proj");
    fs.mkdirSync(projectDir);
    expect(runCli(["init"], { cwd: projectDir }).status).toBe(0);
    const marker = path.join(projectDir, ".likewater", "context.yaml");
    fs.writeFileSync(marker, "# user edited\n", "utf8");
    const again = runCli(["init"], { cwd: projectDir });
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain("--force");
    expect(fs.readFileSync(marker, "utf8")).toBe("# user edited\n");
  });

  it("overwrites with --force", () => {
    const projectDir = path.join(baseDir, "proj");
    fs.mkdirSync(projectDir);
    expect(runCli(["init"], { cwd: projectDir }).status).toBe(0);
    const marker = path.join(projectDir, ".likewater", "context.yaml");
    fs.writeFileSync(marker, "# stale\n", "utf8");
    const forced = runCli(["init", "--force"], { cwd: projectDir });
    expect(forced.status, forced.stderr).toBe(0);
    expect(fs.readFileSync(marker, "utf8")).toContain("compressionRatio");
  });

  it("runs the hello task from a nested subdirectory without --root", () => {
    const projectDir = path.join(baseDir, "proj");
    fs.mkdirSync(projectDir);
    expect(runCli(["init"], { cwd: projectDir }).status).toBe(0);
    const subDir = path.join(projectDir, "src", "deep");
    fs.mkdirSync(subDir, { recursive: true });
    const taskPath = path.join(projectDir, ".likewater", "tasks", "hello", "task.yaml");
    const res = runCli(["run", "--task", taskPath], {
      cwd: subDir,
      env: { LW_FAKE_MODEL: "1" },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("outcome: success");
    expect(fs.existsSync(path.join(projectDir, ".likewater", "runs"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, ".likewater", "data", "reports.jsonl"))).toBe(true);
  });

  it("resolves --root pointing at the project directory to .likewater", () => {
    const projectDir = path.join(baseDir, "proj");
    fs.mkdirSync(projectDir);
    expect(runCli(["init"], { cwd: projectDir }).status).toBe(0);
    const subDir = path.join(projectDir, "src");
    fs.mkdirSync(subDir);
    const res = runCli(["models", "list", "--root", projectDir], { cwd: subDir });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("strong-a");
  });
});

describe("resolveRootDir", () => {
  function makeProject(): string {
    const projectDir = path.join(baseDir, "resolve-proj");
    fs.mkdirSync(projectDir, { recursive: true });
    const res = runCli(["init"], { cwd: projectDir });
    expect(res.status, res.stderr).toBe(0);
    return projectDir;
  }

  it("finds the nearest ancestor containing .likewater/ from a nested cwd", () => {
    const projectDir = makeProject();
    const nested = path.join(projectDir, "a", "b", "c");
    fs.mkdirSync(nested, { recursive: true });
    expect(resolveRootDir({ cwd: nested, env: {} })).toBe(path.join(projectDir, ".likewater"));
  });

  it("respects LW_ROOT and explicit root priority", () => {
    const projectDir = makeProject();
    const lw = path.join(projectDir, ".likewater");
    const otherDir = path.join(baseDir, "other");
    fs.mkdirSync(otherDir, { recursive: true });
    expect(resolveRootDir({ cwd: baseDir, env: { LW_ROOT: projectDir } })).toBe(lw);
    expect(resolveRootDir({ cwd: baseDir, root: otherDir, env: { LW_ROOT: projectDir } })).toBe(
      path.resolve(otherDir),
    );
  });

  it("discovers a repo-style root via models/models.yaml and falls back to cwd", () => {
    const repoRoot = path.join(baseDir, "repo");
    fs.mkdirSync(path.join(repoRoot, "models"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "models", "models.yaml"), "models: []\n");
    const nested = path.join(repoRoot, "packages", "x", "src");
    fs.mkdirSync(nested, { recursive: true });
    expect(resolveRootDir({ cwd: nested, env: {} })).toBe(repoRoot);

    const bare = path.join(baseDir, "bare");
    fs.mkdirSync(bare, { recursive: true });
    // baseDir itself has no marker; discovery walks up but never finds one here.
    expect(resolveRootDir({ cwd: bare, env: {} })).toBe(bare);
  });
});
