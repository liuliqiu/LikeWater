import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveInsideWorkspace, ToolRegistry, ToolRejectedError } from "../src/index.js";

let workspace: string;
let outside: string;

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "lw-tools-"));
  workspace = path.join(base, "workspace");
  outside = path.join(base, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
});

afterEach(() => {
  fs.rmSync(path.dirname(workspace), { recursive: true, force: true });
});

describe("ToolRegistry", () => {
  it("reads, writes and lists files inside the workspace", async () => {
    const registry = new ToolRegistry();
    const ctx = {
      workspaceDir: workspace,
      allowedTools: [...["read_file", "write_file", "list_dir"]],
    };
    const write = await registry.execute(
      "write_file",
      { path: "sub/a.txt", content: "hello" },
      ctx,
    );
    expect(write.ok).toBe(true);
    const read = await registry.execute("read_file", { path: "sub/a.txt" }, ctx);
    expect(read.output).toBe("hello");
    const list = await registry.execute("list_dir", { path: "." }, ctx);
    expect(list.output).toContain("sub/");
  });

  it("rejects traversal, absolute paths and symlink escapes", async () => {
    const registry = new ToolRegistry();
    const ctx = { workspaceDir: workspace, allowedTools: ["read_file", "write_file", "list_dir"] };
    await expect(
      registry.execute("read_file", { path: "../outside/secret.txt" }, ctx),
    ).rejects.toBeInstanceOf(ToolRejectedError);
    await expect(
      registry.execute("read_file", { path: "/etc/passwd" }, ctx),
    ).rejects.toBeInstanceOf(ToolRejectedError);
    await expect(
      registry.execute("write_file", { path: "../escape.txt", content: "x" }, ctx),
    ).rejects.toBeInstanceOf(ToolRejectedError);
    fs.symlinkSync(outside, path.join(workspace, "link"));
    expect(() => resolveInsideWorkspace(workspace, "link/secret.txt")).toThrow(ToolRejectedError);
    await expect(
      registry.execute("read_file", { path: "link/secret.txt" }, ctx),
    ).rejects.toBeInstanceOf(ToolRejectedError);
  });

  it("rejects tools not allowed by the harness/task", async () => {
    const registry = new ToolRegistry();
    await expect(
      registry.execute(
        "write_file",
        { path: "a.txt", content: "x" },
        { workspaceDir: workspace, allowedTools: ["read_file"] },
      ),
    ).rejects.toBeInstanceOf(ToolRejectedError);
  });

  it("run_command returns ok=false on nonzero exit and truncates output to 8KB", async () => {
    const registry = new ToolRegistry();
    const ctx = { workspaceDir: workspace, allowedTools: ["run_command"] };
    const failed = await registry.execute("run_command", { cmd: "exit 7" }, ctx);
    expect(failed.ok).toBe(false);
    expect(failed.meta?.exitCode).toBe(7);
    const big = await registry.execute(
      "run_command",
      { cmd: `node -e "process.stdout.write('a'.repeat(20000))"` },
      ctx,
    );
    expect(big.ok).toBe(true);
    expect(big.meta?.truncated).toBe(true);
    expect(big.output.length).toBeLessThan(9000);
    expect(big.output).not.toContain("a".repeat(9000));
  });

  it("run_command rejects traversal and absolute paths outside the workspace", async () => {
    const registry = new ToolRegistry();
    const ctx = { workspaceDir: workspace, allowedTools: ["run_command"] };
    const rejected = [
      "cat ../outside/secret.txt",
      "cat ..\\outside\\secret.txt",
      "ls ..",
      "cat /etc/passwd",
      "cat ~/secret.txt",
      "find / -name secret.txt",
    ];
    for (const cmd of rejected) {
      await expect(registry.execute("run_command", { cmd }, ctx)).rejects.toBeInstanceOf(
        ToolRejectedError,
      );
    }
    fs.writeFileSync(path.join(workspace, "ok.txt"), "visible");
    const absoluteInside = await registry.execute(
      "run_command",
      { cmd: `cat ${path.join(workspace, "ok.txt")}` },
      ctx,
    );
    expect(absoluteInside.ok).toBe(true);
    expect(absoluteInside.output).toContain("visible");
    const devNull = await registry.execute(
      "run_command",
      { cmd: "echo ok >/dev/null && echo done" },
      ctx,
    );
    expect(devNull.ok).toBe(true);
  });

  it("run_command enforces timeout", async () => {
    const registry = new ToolRegistry({ commandTimeoutMs: 200 });
    const started = Date.now();
    const result = await registry.execute(
      "run_command",
      { cmd: "sleep 5" },
      { workspaceDir: workspace, allowedTools: ["run_command"] },
    );
    expect(result.ok).toBe(false);
    expect(result.meta?.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
