const HOME = "$" + "{HOME}";
const TMPDIR = "$" + "{TMPDIR}";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertShellCommandAllowed, ToolRegistry, ToolRejectedError } from "../src/index.js";

let workspace: string;

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "lw-shell-guard-"));
  workspace = path.join(base, "workspace");
  fs.mkdirSync(path.join(workspace, "packages", "core"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "ok.txt"), "visible");
  fs.writeFileSync(path.join(workspace, "packages", "core", "a.txt"), "core");
});

afterEach(() => {
  fs.rmSync(path.dirname(workspace), { recursive: true, force: true });
});

function allowed(cmd: string): void {
  expect(() => assertShellCommandAllowed(cmd, workspace)).not.toThrow();
}

function rejected(cmd: string, pattern?: RegExp): void {
  let error: unknown;
  try {
    assertShellCommandAllowed(cmd, workspace);
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(ToolRejectedError);
  if (pattern) expect((error as Error).message).toMatch(pattern);
}

describe("assertShellCommandAllowed (quote-aware)", () => {
  it("allows grep/awk regex arguments that look like absolute paths", () => {
    allowed("grep -rn '/Users\\|/home' .");
    allowed('grep -rn "/Users\\|/home" .');
    allowed("grep -rn '/[^' src");
    allowed("grep -E '/api/v1|/settings/plugins/automation/enable' src");
    allowed("rg '/Users|/home' src packages");
    allowed("grep -rn -e '/etc/passwd' src");
    allowed("awk '/\\/Users\\|\\/home/ {print}' src/a.ts");
    allowed("awk -F/ '{print $1}' src/a.ts");
    allowed("awk '{ if ($0 ~ /\\/tmp\\//) print }' src/a.ts");
    allowed("sed -n '/\\/etc/passwd/p' src/a.ts");
    allowed("sed 's|/Users|/home|g' src/a.ts");
  });

  it("allows URLs and API paths in string arguments", () => {
    allowed("curl -s https://example.com/api/v1");
    allowed('curl -s "https://example.com/api/v1" -o /tmp/out.json');
    allowed("curl -X POST http://localhost:8080/settings/plugins/automation/enable");
    allowed('echo "GET /api/v1"');
    allowed("grep -rn '/settings/plugins/automation/enable' src");
    allowed("node -e \"console.log('https://example.com/api/v1')\"");
    allowed("node -e \"const p='/etc/passwd'; console.log(p)\"");
    allowed("node -e \"const u='/'; console.log(u)\"");
    allowed("python3 -c \"print('/etc/passwd')\"");
  });

  it("allows /tmp and $TMPDIR paths", () => {
    allowed("ls /tmp");
    allowed("cat /tmp/verify.log");
    allowed("echo hi > /tmp/verify.log");
    allowed("cat /tmp/verify.log 2>/dev/null | tail -5");
    allowed('echo x > "$TMPDIR/out.txt"');
    allowed(`cat "${TMPDIR}/out.txt"`);
    allowed("cp ok.txt /tmp/ok.txt");
    allowed("mkdir -p /tmp/lw-test && ls /tmp/lw-test");
    allowed("TMP=/tmp/x; echo $TMP");
  });

  it("allows relative paths that resolve inside the workspace", () => {
    allowed("npx vitest --config vitest.config.ts");
    allowed("cd packages/core && npx vitest --config ../../vitest.config.ts");
    allowed("cd packages/core && npx vitest --config ../../vitest.config.ts test/a.txt");
    allowed("cd packages/core && cat ../core/a.txt");
    allowed("cat packages/../ok.txt");
    allowed("cd src && cd .. && cat ok.txt");
    allowed("cd packages/core && cat ../../ok.txt");
    allowed("cat ./ok.txt");
    allowed("cat ok.txt");
  });

  it("rejects real traversal escaping the workspace with a clear hint", () => {
    rejected("cat ../outside/secret.txt", /traversal/i);
    rejected("cat ../outside/secret.txt", /\.\.\/outside\/secret\.txt/);
    rejected(
      "cat ../outside/secret.txt",
      new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    rejected("ls ..", /traversal/i);
    rejected("cat ..\\outside\\secret.txt", /traversal/i);
    rejected("cd .. && ls", /traversal/i);
    rejected("cd packages/core && cat ../../../outside/secret.txt", /traversal/i);
    rejected("cd packages/core && cat ../../..", /traversal/i);
    rejected("find .. -name secret.txt", /traversal/i);
    rejected("echo x > ../escape.txt", /traversal/i);
    rejected("cd src && cd ../../outside", /traversal/i);
    rejected("(cd packages/core && cat ../../../etc/passwd)", /traversal/i);
    rejected("(cd packages/core); cat ../outside/secret.txt", /traversal/i);
    rejected("bash -c 'cat ../outside/secret.txt'", /traversal/i);
    rejected('sh -c "cat ../../../etc/passwd"', /traversal/i);
    rejected("echo $(cat ../outside/secret.txt)", /traversal/i);
    rejected("cat `cat ../outside/secret.txt`", /traversal/i);
  });

  it("rejects absolute paths outside the workspace (and hints allowed root)", () => {
    rejected("cat /etc/passwd", /absolute path outside workspace/i);
    rejected("cat /etc/passwd", /\/etc\/passwd/);
    rejected("cat /etc/passwd", /tmp/);
    rejected("ls /usr/local", /absolute path outside workspace/i);
    rejected("find / -name secret.txt", /absolute path outside workspace/i);
    rejected('cat "/etc/passwd"', /absolute path outside workspace/i);
    rejected("cat '/etc/passwd'", /absolute path outside workspace/i);
    rejected("echo x > /etc/passwd", /absolute path outside workspace/i);
    rejected("cat /etc/passwd | head", /absolute path outside workspace/i);
    rejected("echo $(cat /etc/passwd)", /absolute path outside workspace/i);
    rejected("bash -c 'cat /etc/passwd'", /absolute path outside workspace/i);
    rejected("find /home -name '*.ts'", /absolute path outside workspace/i);
  });

  it("rejects home-directory paths", () => {
    rejected("cat ~/secret.txt", /home-directory/i);
    rejected("ls ~", /home-directory/i);
    rejected("cat ~root/secret.txt", /home-directory/i);
    rejected("cat $HOME/secret.txt", /home-directory/i);
    rejected(`cat "${HOME}/secret.txt"`, /home-directory/i);
    rejected('cat "$HOME/secret.txt"', /home-directory/i);
  });

  it("handles quotes, pipes, redirections, variables and heredocs", () => {
    allowed("echo 'cat ../outside/secret.txt'");
    allowed('echo "cat /etc/passwd"');
    allowed("printf '%s\\n' '/etc/passwd'");
    allowed("echo ../outside");
    allowed("true && echo done");
    allowed("echo ok >/dev/null && echo done");
    allowed("echo error 1>&2");
    allowed("node script.js 2>&1 | tee /tmp/log.txt");
    allowed(
      "cat <<'EOF' > /tmp/notes.txt\n/etc/passwd\n../outside/secret.txt\ngrep '/Users\\|/home'\nEOF",
    );
    allowed("cat <<EOF\n../outside/secret.txt\nEOF");
    allowed("cat <<'EOF'\ncat /etc/passwd\nEOF\necho done");
    allowed('OUT=/tmp/verify.log; echo hi > "$OUT"');
    allowed("export LW_HOME=/tmp/lw-home && node app.js");
    allowed("echo hi >>/tmp/verify.log");
    allowed("cat ok.txt 2>/tmp/err.log");
    rejected("cat ok.txt > ../escape.txt", /traversal/i);
    rejected("cat ok.txt > /etc/out.txt", /absolute path outside workspace/i);
    rejected("cat <<'EOF' > ../escape.txt\nhi\nEOF", /traversal/i);
    rejected("echo hi 1>&2 > ../escape.txt", /traversal/i);
  });

  it("tracks cwd across cd/&&/;/pipes and rejects escaping relative commands", () => {
    allowed("cd packages/core && cat ../../ok.txt");
    rejected("cd packages/core && cat ../../../etc/passwd", /traversal/i);
    rejected("cd packages/core; cat ../../../outside/secret.txt", /traversal/i);
    allowed("cd packages/core && echo hi | cat ../../ok.txt");
    allowed("cd packages && cd core && cat ../../ok.txt");
    rejected("cd .. && cat outside/secret.txt", /traversal/i);
    rejected("cd /etc && ls", /absolute path outside workspace/i);
    allowed("cd /tmp && ls");
    allowed("cd /tmp && cat verify.log");
    rejected("cd /tmp && cat ../etc/passwd", /traversal|absolute path/i);
    allowed("cd /tmp && cat /var/tmp/other.log");
  });

  it("allows absolute paths inside the workspace and safe /dev paths", () => {
    allowed(`cat ${path.join(workspace, "ok.txt")}`);
    allowed(`cd ${workspace} && cat ok.txt`);
    allowed("echo ok > /dev/null");
    allowed("cat < /dev/stdin");
    allowed(`cat ${path.join(workspace, "packages", "..", "ok.txt")}`);
  });

  it("handles command wrappers and common tools", () => {
    allowed("cd packages/core && timeout 30 npx vitest --config ../../vitest.config.ts");
    allowed("timeout 10 curl -s https://example.com/api/v1");
    allowed("env NODE_ENV=test node -e \"console.log('/etc/passwd')\"");
    rejected("timeout 10 cat /etc/passwd", /absolute path outside workspace/i);
    rejected("env cat ../outside/secret.txt", /traversal/i);
    allowed("find . -name '*.ts' -not -path './node_modules/*'");
    rejected("find / -name secret.txt", /absolute path outside workspace/i);
    allowed("find /tmp -name '*.log'");
    allowed("git diff --stat -- packages/core");
    allowed("git --no-pager log --oneline -5");
    rejected("git -C /etc status", /absolute path outside workspace/i);
    allowed(
      "cd packages/cli && pnpm --filter @likewater/cli exec vitest run --config ../../vitest.config.ts",
    );
    allowed("npx tsc --project tsconfig.json --outDir dist");
    allowed("grep -rn --include='*.ts' 'needle' src");
    allowed("grep -rn 'needle' /tmp/verify.log");
    rejected("grep -rn 'needle' /etc", /absolute path outside workspace/i);
    allowed("curl -s https://example.com/api/v1 -o /tmp/out.json");
    rejected("curl -s https://example.com -o /etc/out.json", /absolute path outside workspace/i);
    rejected("curl -s https://example.com -d @../outside/secret.txt", /traversal/i);
    rejected("node ../outside/script.js", /traversal/i);
    allowed("node -e \"require('fs').readFileSync('/etc/passwd')\"");
  });

  it("run_command uses the quote-aware guard end to end", async () => {
    const registry = new ToolRegistry();
    const ctx = { workspaceDir: workspace, allowedTools: ["run_command"] };
    const grepRegex = await registry.execute(
      "run_command",
      { cmd: "grep -rn '/Users\\|/home' src || true" },
      ctx,
    );
    expect(grepRegex.ok).toBe(true);
    const regexClass = await registry.execute(
      "run_command",
      { cmd: "grep -rn '/[^' src || true" },
      ctx,
    );
    expect(regexClass.ok).toBe(true);
    const tmpOut = await registry.execute(
      "run_command",
      { cmd: "echo ok > /tmp/lw-guard-test.log && cat /tmp/lw-guard-test.log" },
      ctx,
    );
    expect(tmpOut.ok).toBe(true);
    expect(tmpOut.output).toContain("ok");
    const urlArg = await registry.execute(
      "run_command",
      { cmd: "echo https://example.com/api/v1" },
      ctx,
    );
    expect(urlArg.ok).toBe(true);
    await expect(
      registry.execute("run_command", { cmd: "cat /etc/passwd" }, ctx),
    ).rejects.toBeInstanceOf(ToolRejectedError);
    await expect(
      registry.execute("run_command", { cmd: "cat ../../etc/hosts" }, ctx),
    ).rejects.toBeInstanceOf(ToolRejectedError);
  });
});
