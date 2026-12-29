import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ISOLATION_CONFIG, type ToolContext, ToolRegistry } from "../src/index.js";

/**
 * Real Docker integration tests for run_command container isolation.
 *
 * Requires Docker (daemon reachable) and a local `node:22` image (the repo
 * never pulls from docker.io in tests). Set LW_ISOLATION_TEST_IMAGE to use a
 * different pre-pulled image, or LW_SKIP_DOCKER_TESTS=1 to skip explicitly.
 * When Docker/image is unavailable the suite is skipped rather than failing.
 */
function hasLocalImage(image: string): boolean {
  if (process.env.LW_SKIP_DOCKER_TESTS === "1") return false;
  const version = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (version.status !== 0) return false;
  const inspect = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
    encoding: "utf8",
    timeout: 5000,
  });
  return inspect.status === 0;
}

const IMAGE = process.env.LW_ISOLATION_TEST_IMAGE ?? "node:22";
const hasDocker = hasLocalImage(IMAGE);

let workspace: string;
let outsideDir: string;
let outsideSecret: string;

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "lw-docker-iso-"));
  workspace = path.join(base, "workspace");
  outsideDir = path.join(base, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  outsideSecret = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideSecret, "host-secret-value", "utf8");
});

afterEach(() => {
  fs.rmSync(path.dirname(workspace), { recursive: true, force: true });
});

describe.skipIf(!hasDocker)(`run_command container isolation (Docker, image ${IMAGE})`, () => {
  const registry = () =>
    new ToolRegistry({
      isolation: { ...DEFAULT_ISOLATION_CONFIG, mode: "container", image: IMAGE },
    });
  const ctx = (): ToolContext => ({
    workspaceDir: workspace,
    allowedTools: ["run_command"],
    isolation: { ...DEFAULT_ISOLATION_CONFIG, mode: "container", image: IMAGE },
  });

  it("runs in a container, sees workspace files and writes artifacts back to the host", async () => {
    fs.writeFileSync(path.join(workspace, "input.txt"), "from-host\n", "utf8");
    const result = await registry().execute(
      "run_command",
      { cmd: "cat input.txt && echo from-container > output.txt && pwd" },
      ctx(),
    );
    expect(result.ok).toBe(true);
    expect(result.meta?.isolation).toBe("container");
    expect(result.meta?.exitCode).toBe(0);
    expect(result.output).toContain("from-host");
    expect(result.output).toContain("/workspace");
    // Artifact written inside the container is visible on the host workspace.
    expect(fs.readFileSync(path.join(workspace, "output.txt"), "utf8").trim()).toBe(
      "from-container",
    );
  }, 60_000);

  it("reports non-zero exit codes and preserves stdout/stderr semantics", async () => {
    const result = await registry().execute(
      "run_command",
      { cmd: "echo out-line; echo err-line >&2; exit 3" },
      ctx(),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe("exit 3");
    expect(result.meta?.exitCode).toBe(3);
    expect(result.meta?.isolation).toBe("container");
    expect(result.output).toContain("out-line");
    expect(result.output).toContain("[stderr]\nerr-line");
  }, 60_000);

  it("cannot reach the network by default (--network none)", async () => {
    // Put the probe in a script file so the shell guard doesn't reject the URL literal.
    fs.writeFileSync(
      path.join(workspace, "net-probe.mjs"),
      [
        "const url = ['http:', '', 'example.com'].join('/');",
        "try {",
        "  await fetch(url, { signal: AbortSignal.timeout(2000) });",
        "  console.log('net-ok');",
        "} catch {",
        "  console.log('net-fail');",
        "  process.exit(42);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const result = await registry().execute("run_command", { cmd: "node net-probe.mjs" }, ctx());
    expect(result.meta?.isolation).toBe("container");
    expect(result.ok).toBe(false);
    expect(result.meta?.exitCode).toBe(42);
    expect(result.output).toContain("net-fail");
    expect(result.output).not.toContain("net-ok");
  }, 60_000);

  it("does not expose host paths outside the workspace", async () => {
    // The host paths are embedded in a script file: the shell guard applies to
    // the command string, so this checks the container mount boundary itself.
    fs.writeFileSync(
      path.join(workspace, "escape-probe.sh"),
      [
        `cat ${outsideSecret} 2>&1 || echo "outside-visible=no"`,
        `cat ${outsideDir} 2>&1 || echo "outside-dir-visible=no"`,
        "cat /etc/passwd >/dev/null && echo container-etc-passwd=yes",
        "id -u",
        "",
      ].join("\n"),
      "utf8",
    );
    const result = await registry().execute("run_command", { cmd: "sh escape-probe.sh" }, ctx());
    expect(result.meta?.isolation).toBe("container");
    expect(result.output).not.toContain("host-secret-value");
    expect(result.output).toContain("outside-visible=no");
    expect(result.output).toContain("outside-dir-visible=no");
    expect(result.output).toContain("container-etc-passwd=yes");
    // Container runs as the non-root `node` user, not root.
    expect(result.output).toMatch(/(^|\n)1000(\n|$)/);
  }, 60_000);

  it("does not inherit host secret environment variables", async () => {
    process.env.LW_TEST_HOST_SECRET = "super-secret-host-value";
    try {
      const result = await registry().execute("run_command", { cmd: "env" }, ctx());
      expect(result.meta?.isolation).toBe("container");
      expect(result.ok).toBe(true);
      expect(result.output).not.toContain("super-secret-host-value");
      expect(result.output).not.toContain("LW_TEST_HOST_SECRET");
    } finally {
      delete process.env.LW_TEST_HOST_SECRET;
    }
  }, 60_000);
});
