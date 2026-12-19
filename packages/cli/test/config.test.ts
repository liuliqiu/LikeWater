import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;
let xdgHome: string;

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
  "APPDATA",
  "XDG_CONFIG_HOME",
];

function ensureBuilt(): void {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEAN_ENV_KEYS) delete cleanEnv[key];
  cleanEnv.XDG_CONFIG_HOME = xdgHome;
  cleanEnv.APPDATA = xdgHome;
  cleanEnv.LW_HOME = path.join(root, "home");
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

const personalDir = () => path.join(xdgHome, "likewater");
const personalCredentials = () => path.join(personalDir(), "credentials.env");

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-config-");
  xdgHome = fs.mkdtempSync(path.join(os.tmpdir(), "lw-cli-xdg-"));
});

afterEach(() => {
  cleanupTempRoot(root);
  fs.rmSync(xdgHome, { recursive: true, force: true });
});

describe("likewater config init", () => {
  it("is listed in --help", () => {
    const res = runCli(["--help"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("config init");
    expect(res.stdout).toContain("--config");
  });

  it("creates personal config directory and files with restrictive permissions", () => {
    const res = runCli(["config", "init"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(personalDir());
    expect(res.stdout).toContain("Next steps");
    expect(fs.existsSync(path.join(personalDir(), "config.yaml"))).toBe(true);
    expect(fs.existsSync(personalCredentials())).toBe(true);
    const dirMode = fs.statSync(personalDir()).mode & 0o777;
    const credMode = fs.statSync(personalCredentials()).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(credMode).toBe(0o600);
    expect(res.stdout).toContain("0600");
  });

  it("is idempotent and preserves existing edits", () => {
    expect(runCli(["config", "init"]).status).toBe(0);
    fs.writeFileSync(personalCredentials(), "ALIYUN_TP_API_KEY=keep-me\n", "utf8");
    fs.writeFileSync(path.join(personalDir(), "config.yaml"), "# custom\n", "utf8");
    const again = runCli(["config", "init"]);
    expect(again.status, again.stderr).toBe(0);
    expect(fs.readFileSync(personalCredentials(), "utf8")).toBe("ALIYUN_TP_API_KEY=keep-me\n");
    expect(fs.readFileSync(path.join(personalDir(), "config.yaml"), "utf8")).toBe("# custom\n");
    expect(fs.statSync(personalCredentials()).mode & 0o777).toBe(0o600);
  });

  it("reports permissions when credentials.env is too permissive and resets to 0600", () => {
    expect(runCli(["config", "init"]).status).toBe(0);
    fs.chmodSync(personalCredentials(), 0o644);
    const res = runCli(["config", "init"]);
    expect(res.status, res.stderr).toBe(0);
    expect(fs.statSync(personalCredentials()).mode & 0o777).toBe(0o600);
    expect(res.stdout).toContain("0600");
  });
});

describe("credential precedence", () => {
  it("personal config wins over process env", () => {
    fs.mkdirSync(personalDir(), { recursive: true });
    fs.writeFileSync(
      personalCredentials(),
      `${[
        "ALIYUN_TP_BASE_URL=http://personal/v1",
        "ALIYUN_TP_API_KEY=personal-key",
        "DEEPSEEK_BASE_URL=http://personal-deepseek/v1",
        "DEEPSEEK_API_KEY=personal-deepseek-key",
      ].join("\n")}\n`,
      "utf8",
    );
    const res = runCli(["models", "list", "--root", root], {
      ALIYUN_TP_BASE_URL: "http://process/v1",
      ALIYUN_TP_API_KEY: "process-key",
    });
    expect(res.status, res.stderr).toBe(0);
    const strongLine = res.stdout.split("\n").find((line) => line.startsWith("strong-a"));
    expect(strongLine).toContain("ready");
    expect(strongLine).toContain("personal config");
    expect(strongLine).not.toContain("process env");
    // Missing deepseek vars would come from process env; none supplied here.
    const deepseekLine = res.stdout
      .split("\n")
      .find((line) => line.startsWith("deepseek-flash-direct"));
    expect(deepseekLine).toContain("personal config");
  });

  it("project .likewater/.env wins over personal config, and root .env fills gaps", () => {
    const lw = path.join(root, ".likewater");
    fs.mkdirSync(lw, { recursive: true });
    fs.writeFileSync(
      path.join(lw, ".env"),
      "ALIYUN_TP_BASE_URL=http://project/v1\nALIYUN_TP_API_KEY=project-key\n",
      "utf8",
    );
    fs.writeFileSync(path.join(root, ".env"), "DEEPSEEK_BASE_URL=http://root/v1\n", "utf8");
    fs.mkdirSync(personalDir(), { recursive: true });
    fs.writeFileSync(
      personalCredentials(),
      `${[
        "ALIYUN_TP_BASE_URL=http://personal/v1",
        "ALIYUN_TP_API_KEY=personal-key",
        "DEEPSEEK_BASE_URL=http://personal-deepseek/v1",
        "DEEPSEEK_API_KEY=personal-deepseek-key",
      ].join("\n")}\n`,
      "utf8",
    );
    const res = runCli(["models", "list", "--root", root]);
    expect(res.status, res.stderr).toBe(0);
    const strongLine = res.stdout.split("\n").find((line) => line.startsWith("strong-a"));
    expect(strongLine).toContain("project .likewater/.env");
    const deepseekLine = res.stdout
      .split("\n")
      .find((line) => line.startsWith("deepseek-flash-direct"));
    // DEEPSEEK_BASE_URL from root .env (higher than personal), API key from personal.
    expect(deepseekLine).toContain("root .env");
    expect(deepseekLine).toContain("personal config");
  });

  it("--config flag wins over project and personal files", () => {
    const lw = path.join(root, ".likewater");
    fs.mkdirSync(lw, { recursive: true });
    fs.writeFileSync(
      path.join(lw, ".env"),
      "ALIYUN_TP_BASE_URL=http://project/v1\nALIYUN_TP_API_KEY=project-key\n",
      "utf8",
    );
    fs.mkdirSync(personalDir(), { recursive: true });
    fs.writeFileSync(
      personalCredentials(),
      "ALIYUN_TP_BASE_URL=http://personal/v1\nALIYUN_TP_API_KEY=personal-key\n",
      "utf8",
    );
    const explicit = path.join(root, "explicit.env");
    fs.writeFileSync(
      explicit,
      "ALIYUN_TP_BASE_URL=http://flag/v1\nALIYUN_TP_API_KEY=flag-key\n",
      "utf8",
    );
    const res = runCli(["models", "list", "--root", root, "--config", explicit]);
    expect(res.status, res.stderr).toBe(0);
    const strongLine = res.stdout.split("\n").find((line) => line.startsWith("strong-a"));
    expect(strongLine).toContain("ready");
    expect(strongLine).toContain("flag/--config");
  });

  it("--config env values are honored by the pipeline (LW_FAKE_MODEL from explicit file)", () => {
    const task = path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");
    // Without credentials or fake mode, estimate fails fast with missing env names.
    const missing = runCli(["estimate", "--root", root, "--task", task]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("No usable models");

    const explicit = path.join(root, "explicit.env");
    fs.writeFileSync(explicit, "LW_FAKE_MODEL=1\n", "utf8");
    const withConfig = runCli([
      "estimate",
      "--root",
      root,
      "--config",
      explicit,
      "--task",
      task,
      "--json",
    ]);
    expect(withConfig.status, withConfig.stderr).toBe(0);
    const estimate = JSON.parse(withConfig.stdout);
    expect(estimate.difficulty).toBeGreaterThanOrEqual(1);
    expect(withConfig.stderr).not.toContain("首次使用提示");
  });

  it("--config pointing at a missing file fails clearly", () => {
    const res = runCli(["models", "list", "--root", root, "--config", path.join(root, "nope.env")]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Config file not found");
  });

  it("models list falls back to process env as the lowest-priority source", () => {
    fs.mkdirSync(personalDir(), { recursive: true });
    fs.writeFileSync(
      personalCredentials(),
      "ALIYUN_TP_BASE_URL=http://personal/v1\nALIYUN_TP_API_KEY=personal-key\n",
      "utf8",
    );
    const res = runCli(["models", "list", "--root", root], {
      DEEPSEEK_BASE_URL: "http://process/v1",
      DEEPSEEK_API_KEY: "process-key",
    });
    expect(res.status, res.stderr).toBe(0);
    const strongLine = res.stdout.split("\n").find((line) => line.startsWith("strong-a"));
    expect(strongLine).toContain("personal config");
    const deepseekLine = res.stdout
      .split("\n")
      .find((line) => line.startsWith("deepseek-flash-direct"));
    expect(deepseekLine).toContain("ready");
    expect(deepseekLine).toContain("process env");
  });
});

describe("first-run hint mentions personal config", () => {
  it("suggests likewater config init when no credentials exist", () => {
    const res = runCli([
      "estimate",
      "--root",
      root,
      "--task",
      path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml"),
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("首次使用提示");
    expect(res.stderr).toContain("likewater config init");
    expect(res.stderr).toContain(personalDir());
  });

  it("is suppressed when personal credentials.env provides credentials", () => {
    fs.mkdirSync(personalDir(), { recursive: true });
    fs.writeFileSync(
      personalCredentials(),
      "ALIYUN_TP_BASE_URL=http://personal/v1\nALIYUN_TP_API_KEY=personal-key\n",
      "utf8",
    );
    // harness tune does not hit the network; it still triggers the first-run check.
    const res = runCli(["harness", "tune", "execute-medium", "--root", root]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain("首次使用提示");
  });
});

describe("resolvePersonalConfigDir platform rules", () => {
  it("uses XDG_CONFIG_HOME on Linux/macOS and APPDATA on Windows", async () => {
    const { resolvePersonalConfigDir } = await import("../src/config.js");
    expect(resolvePersonalConfigDir({ XDG_CONFIG_HOME: "/tmp/xdg-test" }, "linux")).toBe(
      "/tmp/xdg-test/likewater",
    );
    expect(resolvePersonalConfigDir({ APPDATA: "/tmp/appdata-test" }, "win32")).toBe(
      "/tmp/appdata-test/likewater",
    );
  });
});
