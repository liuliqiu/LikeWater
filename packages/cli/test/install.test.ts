import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;

const CLI_PKG = path.join(REPO_ROOT, "packages", "cli");
const CREDENTIAL_ENV_KEYS = [
  "LW_CASSETTE",
  "LW_CASSETTE_FILE",
  "LW_FAKE_MODEL",
  "LW_NO_FIRST_RUN_CHECK",
  "LW_BASE_URL",
  "LW_API_KEY",
  "ALIYUN_TP_BASE_URL",
  "ALIYUN_TP_API_KEY",
  "DEEPSEEK_BASE_URL",
  "DEEPSEEK_API_KEY",
];

function ensureBuilt(): void {
  const dist = path.join(CLI_PKG, "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  for (const key of CREDENTIAL_ENV_KEYS) delete cleanEnv[key];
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
  cliPath = path.join(CLI_PKG, "dist", "index.js");
  root = createTempRoot("lw-cli-install-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const taskPath = (id: string) => path.join(root, "tasksets", "core-v0", id, "task.yaml");

describe("package installability", () => {
  it("declares publishable package metadata and bin entry", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(CLI_PKG, "package.json"), "utf8"));
    expect(pkg.name).toBe("@likewater/cli");
    expect(pkg.private).not.toBe(true);
    expect(pkg.files).toContain("dist");
    expect(pkg.bin?.likewater).toBe("./dist/index.js");
    expect(pkg.engines?.node).toBeTruthy();
    expect(pkg.description).toBeTruthy();
    expect(pkg.license).toBe("MIT");
  });

  it("keeps the shebang in source and built output", () => {
    for (const file of [
      path.join(CLI_PKG, "src", "index.ts"),
      path.join(CLI_PKG, "dist", "index.js"),
    ]) {
      const text = fs.readFileSync(file, "utf8");
      expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
    }
  });
});

describe("CLI first-run self check", () => {
  it("prints help without first-run hint", () => {
    const res = runCli(["--help"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Usage:");
    expect(res.stderr).not.toContain("首次使用提示");
  });

  it("prints version with --version and -v", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(CLI_PKG, "package.json"), "utf8"));
    const long = runCli(["--version"]);
    expect(long.status, long.stderr).toBe(0);
    expect(long.stdout.trim()).toBe(pkg.version);
    const short = runCli(["-v"]);
    expect(short.status, short.stderr).toBe(0);
    expect(short.stdout.trim()).toBe(pkg.version);
  });

  it("does not print the hint for commands that do not need credentials", () => {
    const res = runCli(["models", "list", "--root", root]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain("首次使用提示");
  });

  it("prints a first-run hint to stderr when credentials are missing", () => {
    const res = runCli(["estimate", "--root", root, "--task", taskPath("cf-sum-range")]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("首次使用提示");
    expect(res.stderr).toContain(".env");
    expect(res.stderr).toContain("likewater models list");
    // The hint must not pollute stdout (machine-readable output stays clean).
    expect(res.stdout).not.toContain("首次使用提示");
  });

  it("suppresses the hint with LW_FAKE_MODEL=1 or LW_NO_FIRST_RUN_CHECK=1", () => {
    const fake = runCli(["estimate", "--root", root, "--task", taskPath("cf-sum-range")], {
      LW_FAKE_MODEL: "1",
    });
    expect(fake.status, fake.stderr).toBe(0);
    expect(fake.stderr).not.toContain("首次使用提示");

    const disabled = runCli(["estimate", "--root", root, "--task", taskPath("cf-sum-range")], {
      LW_NO_FIRST_RUN_CHECK: "1",
    });
    expect(disabled.stderr).not.toContain("首次使用提示");
  });

  it("suppresses the hint when a .env exists in cwd or root", () => {
    fs.writeFileSync(path.join(root, ".env"), "LW_BASE_URL=http://localhost:1/v1\n");
    const res = runCli(["estimate", "--root", root, "--task", taskPath("cf-sum-range")]);
    expect(res.stderr).not.toContain("首次使用提示");
  });

  it("suppresses the hint when credential env vars are set", () => {
    const res = runCli(["estimate", "--root", root, "--task", taskPath("cf-sum-range")], {
      ALIYUN_TP_BASE_URL: "http://localhost:9999/v1",
      ALIYUN_TP_API_KEY: "dummy",
    });
    expect(res.stderr).not.toContain("首次使用提示");
  });

  it("keeps stdout machine-readable when the hint is printed", () => {
    const res = runCli(["estimate", "--root", root, "--task", taskPath("cf-sum-range"), "--json"]);
    expect(res.stderr).toContain("首次使用提示");
    // Fails with missing credentials, but stdout never contains the hint.
    expect(res.stdout).not.toContain("首次使用提示");
  });
});
