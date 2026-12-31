import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../tests/helpers/temp-root.js";

const SCRIPT = path.join(REPO_ROOT, "scripts", "secret-scan.mjs");
const HOOK_TIMEOUT_MS = 90000;

function run(command: string, args: string[], cwd = REPO_ROOT, env?: NodeJS.ProcessEnv) {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: env ?? process.env,
    timeout: 60000,
  });
}

function runPathCheck(paths: string[]) {
  return run(process.execPath, [SCRIPT, "check-paths", ...paths]);
}

function findGitleaks(): string | null {
  const bin = process.env.GITLEAKS_BIN?.trim() || "gitleaks";
  const probe = spawnSync(bin, ["version"], { encoding: "utf8" });
  return probe.status === 0 ? bin : null;
}

const fakeKey = ["sk", "live", "aB3dE5fG7hI9jK1lM2nO4pQ6rS8tU0vW"].join("-");
const secretLine = ["OPENAI_API_KEY", fakeKey].join("=");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function hookEnv(gitleaks: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${path.dirname(gitleaks)}${path.delimiter}${process.env.PATH ?? ""}`,
  };
}

function makeRepo(gitleaks: string | null): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-secret-hook-"));
  tempDirs.push(root);
  const git = (args: string[], env = process.env) => {
    const res = run("git", args, root, env);
    if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}\n${res.stdout}`);
    return res;
  };
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "test"]);
  git(["config", "core.hooksPath", ".githooks"]);
  for (const rel of [
    ".githooks/pre-commit",
    "scripts/secret-scan.mjs",
    ".gitleaks.toml",
    ".gitleaksignore",
    ".gitignore",
    "tests/fixtures/cassettes/sample.json",
    "packages/core/test/handoff.test.ts",
  ]) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
  }
  fs.chmodSync(path.join(root, ".githooks/pre-commit"), 0o755);
  fs.chmodSync(path.join(root, "scripts/secret-scan.mjs"), 0o755);
  const env = gitleaks ? hookEnv(gitleaks) : process.env;
  git(["add", "-A"], env);
  const baseline = run("git", ["commit", "-q", "-m", "baseline"], root, env);
  expect(baseline.status, `${baseline.stdout}\n${baseline.stderr}`).toBe(0);
  return root;
}

describe("secret scan config and path policy", () => {
  it("does not allowlist whole test/example directories in .gitleaks.toml", () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, ".gitleaks.toml"), "utf8");
    expect(config).not.toMatch(/^\s*paths\s*=/m);
    for (const broad of ["tests/.*", "packages/.*/test/.*", "examples/.*", "samples/.*"]) {
      expect(config).not.toContain(broad);
    }
    expect(config).not.toMatch(/sk-\(test\|example\|fake/);
  });

  it("allows only daily Markdown summaries and task fixtures under docs/selfdev and tasksets", () => {
    const ok = runPathCheck([
      "docs/selfdev/2026-12-30.md",
      "docs/selfdev/2026-12-30-extra.md",
      "tasksets/core-v0/cf-clamp/task.yaml",
    ]);
    expect(ok.status, ok.stderr).toBe(0);
  });

  it("rejects raw selfdev artifacts and stray trace/task/result files", () => {
    const rejected = runPathCheck([
      "docs/selfdev/2026-12-30/session.json",
      "docs/selfdev/2026-12-30/trace.jsonl",
      "docs/selfdev/2026-12-30/task.yaml",
      "docs/selfdev/2026-12-30/result.json",
      "docs/selfdev/2026-12-30.md/extra.md",
      "runs/run-1/trace.jsonl",
      "notes/task.yaml",
      "result.json",
    ]);
    expect(rejected.status).not.toBe(0);
    for (const bad of [
      "docs/selfdev/2026-12-30/session.json",
      "docs/selfdev/2026-12-30/trace.jsonl",
      "docs/selfdev/2026-12-30/task.yaml",
      "docs/selfdev/2026-12-30/result.json",
      "runs/run-1/trace.jsonl",
      "notes/task.yaml",
      "result.json",
    ]) {
      expect(rejected.stderr).toContain(bad);
    }
  });

  it("lists an installable executable pre-commit hook", () => {
    const hook = path.join(REPO_ROOT, ".githooks", "pre-commit");
    expect(fs.existsSync(hook)).toBe(true);
    const mode = fs.statSync(hook).mode;
    expect(mode & 0o111).not.toBe(0);
    expect(fs.readFileSync(hook, "utf8")).toContain("scripts/secret-scan.mjs");
  });
});

const gitleaks = findGitleaks();

describe.skipIf(!gitleaks)("pre-commit secret scan hook (requires gitleaks)", () => {
  it(
    "blocks a staged synthetic key with redacted output naming file and rule",
    () => {
      const bin = gitleaks as string;
      const root = makeRepo(bin);
      fs.writeFileSync(path.join(root, "leak.txt"), `${secretLine}\n`, "utf8");
      expect(run("git", ["add", "leak.txt"], root).status).toBe(0);

      const commit = run("git", ["commit", "-m", "leaked key"], root, hookEnv(bin));
      expect(commit.status).not.toBe(0);
      const output = `${commit.stdout}\n${commit.stderr}`;
      expect(output).toContain("leak.txt");
      expect(output).toContain("generic-api-key");
      expect(output).not.toContain(fakeKey);
      expect(run("git", ["diff", "--cached", "--name-only"], root).stdout).toContain("leak.txt");
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "still detects new unregistered sk- values in tests/ and packages/*/test/",
    () => {
      const bin = gitleaks as string;
      const root = makeRepo(bin);
      const rels = ["tests/new.test.ts", "packages/core/test/new.test.ts"];
      for (const rel of rels) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), `const k = "${secretLine}";\n`, "utf8");
      }
      expect(run("git", ["add", ...rels], root).status).toBe(0);
      const commit = run("git", ["commit", "-m", "secret in test"], root, hookEnv(bin));
      expect(commit.status, `${commit.stdout}\n${commit.stderr}`).not.toBe(0);
      const output = `${commit.stdout}\n${commit.stderr}`;
      for (const rel of rels) expect(output).toContain(rel);
      expect(output).toContain("generic-api-key");
      expect(output).not.toContain(fakeKey);
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "does not false-positive on existing synthetic fixtures or the audited cassette",
    () => {
      const bin = gitleaks as string;
      const root = makeRepo(bin);
      const res = run(
        "gitleaks",
        ["git", "--config", ".gitleaks.toml", "--redact", "--no-banner", "--no-color", "."],
        root,
        hookEnv(bin),
      );
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
      expect(res.stderr).toContain("no leaks found");

      fs.appendFileSync(
        path.join(root, "packages/core/test/handoff.test.ts"),
        "\n// harmless synthetic fixture edit\n",
        "utf8",
      );
      expect(run("git", ["add", "packages/core/test/handoff.test.ts"], root).status).toBe(0);
      const commit = run("git", ["commit", "-m", "fixture edit"], root, hookEnv(bin));
      expect(commit.status, `${commit.stdout}\n${commit.stderr}`).toBe(0);
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "rejects staged docs/selfdev raw artifacts even after git add -f",
    () => {
      const bin = gitleaks as string;
      const root = makeRepo(bin);
      const dayDir = path.join(root, "docs/selfdev/2026-12-30");
      fs.mkdirSync(dayDir, { recursive: true });
      const artifacts = ["session.json", "trace.jsonl", "task.yaml", "result.json"];
      for (const name of artifacts) {
        fs.writeFileSync(path.join(dayDir, name), "{}\n", "utf8");
      }
      const add = run(
        "git",
        ["add", "-f", ...artifacts.map((name) => `docs/selfdev/2026-12-30/${name}`)],
        root,
      );
      expect(add.status, add.stderr).toBe(0);

      const commit = run("git", ["commit", "-m", "raw artifacts"], root, hookEnv(bin));
      expect(commit.status).not.toBe(0);
      const output = `${commit.stdout}\n${commit.stderr}`;
      for (const name of artifacts) expect(output).toContain(`docs/selfdev/2026-12-30/${name}`);
      expect(run("git", ["diff", "--cached", "--name-only"], root).stdout).toContain(
        "session.json",
      );
    },
    HOOK_TIMEOUT_MS,
  );
});
