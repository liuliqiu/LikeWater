import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

let root: string;
let cliPath: string;

function runCli(args: string[]) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete cleanEnv.LW_FAKE_MODEL;
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 60000,
  });
}

beforeEach(() => {
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-tools-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("likewater tools list", () => {
  it("lists custom tools from tools/ and reflects edits without rebuilding", () => {
    const first = runCli(["tools", "list", "--root", root]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("word_count");

    fs.mkdirSync(path.join(root, "tools"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "tools", "fresh.json"),
      JSON.stringify({
        name: "fresh_tool",
        description: "Added after build",
        command: "echo fresh",
      }),
    );
    const second = runCli(["tools", "list", "--root", root]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("fresh_tool");
    expect(second.stdout).toContain("Added after build");
  });
});
