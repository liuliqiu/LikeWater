import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";

/**
 * Real PTY smoke test for the full-screen pi-tui workbench (issue #31).
 * Spawns the built CLI inside a pseudo-terminal via python3's pty module and
 * drives keyboard input, resizes, approval decisions, cleanup and SIGINT.
 */

const PY_DRIVER = String.raw`
import os, pty, sys, json, time, select, fcntl, termios, struct, signal, base64

def setwinsize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

cfg = json.load(sys.stdin)
pid, fd = pty.fork()
if pid == 0:
    env = os.environ.copy()
    env.update(cfg.get("env", {}))
    os.environ.clear()
    os.environ.update(env)
    os.chdir(cfg["cwd"])
    os.execvp(cfg["cmd"][0], cfg["cmd"])

setwinsize(fd, cfg.get("rows", 30), cfg.get("cols", 100))
out = bytearray()
state = {"exited": False, "exit": None}

def drain_once():
    r, _, _ = select.select([fd], [], [], 0.05)
    if fd in r:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        if data:
            out.extend(data)
    if not state["exited"]:
        try:
            wpid, status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            state["exited"] = True
            return
        if wpid == pid:
            state["exited"] = True
            if os.WIFEXITED(status):
                state["exit"] = {"code": os.WEXITSTATUS(status), "signal": None}
            elif os.WIFSIGNALED(status):
                state["exit"] = {"code": None, "signal": os.WTERMSIG(status)}

def pump(ms, needle=None, start=0):
    end = time.time() + ms / 1000.0
    target = needle.encode() if needle else None
    while time.time() < end:
        drain_once()
        if target and target in bytes(out[start:]):
            return True
        if state["exited"] and not target:
            break
    drain_once()
    return (target in bytes(out[start:])) if target else True

results = []
for step in cfg.get("steps", []):
    t = step["type"]
    if t == "waitFor":
        start = int(step.get("start", 0))
        ok = pump(step.get("timeoutMs", 8000), step["text"], start)
        results.append({"type": t, "text": step["text"], "ok": ok, "offset": len(out)})
    elif t == "write":
        os.write(fd, step["data"].encode())
        results.append({"type": t, "ok": True})
    elif t == "resize":
        setwinsize(fd, step["rows"], step["cols"])
        try:
            os.kill(pid, signal.SIGWINCH)
        except ProcessLookupError:
            pass
        results.append({"type": t, "ok": True})
    elif t == "signal":
        try:
            os.kill(pid, getattr(signal, step["signal"]))
        except ProcessLookupError:
            pass
        results.append({"type": t, "ok": True})
    elif t == "waitExit":
        end = time.time() + step.get("timeoutMs", 8000) / 1000.0
        while time.time() < end and not state["exited"]:
            drain_once()
        results.append({"type": t, "ok": state["exited"], "exit": state["exit"]})
    elif t == "sleep":
        end = time.time() + step["ms"] / 1000.0
        while time.time() < end:
            drain_once()

for _ in range(4):
    drain_once()

if not state["exited"]:
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        _, status = os.waitpid(pid, 0)
        if os.WIFEXITED(status):
            state["exit"] = {"code": os.WEXITSTATUS(status), "signal": None}
        elif os.WIFSIGNALED(status):
            state["exit"] = {"code": None, "signal": os.WTERMSIG(status)}
    except Exception:
        pass
    state["exited"] = True

sys.stdout.write(json.dumps({
    "exit": state["exit"],
    "exited": state["exited"],
    "steps": results,
    "output": base64.b64encode(bytes(out)).decode("ascii"),
}))
`;

let root: string;
let lwHome: string;
let cliPath: string;
let driverPath: string;
let hasPython = false;

const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const ANSI_OSC = new RegExp(`${String.fromCharCode(27)}\\][^\\x07]*\\x07`, "g");
const ANSI_APC = new RegExp(`${String.fromCharCode(27)}_[^\\x07]*\\x07`, "g");

function stripTerminal(data: Buffer): string {
  return data.toString("utf8").replace(ANSI_SGR, "").replace(ANSI_OSC, "").replace(ANSI_APC, "");
}

interface PtyResult {
  exit: { code: number | null; signal: number | null } | null;
  exited: boolean;
  steps: Array<{ type: string; text?: string; ok: boolean; exit?: unknown }>;
  output: string;
}

function runPty(scenario: {
  args: string[];
  cols?: number;
  rows?: number;
  env?: Record<string, string | undefined>;
  steps: Array<Record<string, unknown>>;
}): { raw: Buffer; result: PtyResult } {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  for (const key of [
    "CI",
    "LW_PLAIN",
    "LW_ASCII",
    "LW_CASSETTE",
    "LW_CASSETTE_FILE",
    "LW_BASE_URL",
    "LW_API_KEY",
    "LW_TUI_APPROVAL",
    "LW_TUI_AUTO_APPROVE",
    "LW_TUI_TASK_AUTO",
    "NO_COLOR",
  ]) {
    delete cleanEnv[key];
  }
  cleanEnv.LW_HOME = lwHome;
  cleanEnv.LW_FAKE_MODEL = "1";
  cleanEnv.TERM = "xterm-256color";
  for (const [key, value] of Object.entries(scenario.env ?? {})) {
    if (value === undefined) delete cleanEnv[key];
    else cleanEnv[key] = value;
  }
  const config = {
    cmd: [process.execPath, cliPath, ...scenario.args],
    cwd: root,
    cols: scenario.cols ?? 100,
    rows: scenario.rows ?? 30,
    env: {} as Record<string, string>,
    steps: scenario.steps,
  };
  const proc = spawnSync("python3", [driverPath], {
    cwd: root,
    env: cleanEnv,
    input: JSON.stringify(config),
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  expect(proc.status, proc.stderr).toBe(0);
  const result = JSON.parse(proc.stdout) as PtyResult;
  return { raw: Buffer.from(result.output, "base64"), result };
}

function seedSession(): string {
  const taskPath = path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");
  const env: NodeJS.ProcessEnv = { ...process.env, LW_HOME: lwHome, LW_FAKE_MODEL: "1" };
  const res = spawnSync(
    process.execPath,
    [cliPath, "run", "--root", root, "--task", taskPath, "--json"],
    { cwd: root, env, encoding: "utf8", timeout: 60000 },
  );
  expect(res.status, res.stderr).toBe(0);
  return (JSON.parse(res.stdout) as { sessionId: string }).sessionId;
}

beforeEach(() => {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    throw new Error(`CLI dist not found at ${dist}; run pnpm build before tests`);
  }
  cliPath = dist;
  hasPython =
    spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0 &&
    process.platform !== "win32";
  root = createTempRoot("lw-cli-tui-pty-");
  lwHome = path.join(root, "home");
  driverPath = path.join(root, "pty-driver.py");
  fs.writeFileSync(driverPath, PY_DRIVER, "utf8");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("likewater TUI full-screen PTY smoke", () => {
  it("drives keyboard input, resizes, approves/denies sensitive tools and restores the terminal", () => {
    if (!hasPython) return;
    const sessionId = seedSession();
    const { raw, result } = runPty({
      args: ["tui", "-s", sessionId, "--no-color"],
      cols: 100,
      rows: 30,
      steps: [
        { type: "waitFor", text: "you>", timeoutMs: 8000 },
        { type: "waitFor", text: "Resumed" },
        { type: "write", data: "/status\r" },
        { type: "waitFor", text: "outcome: success", timeoutMs: 8000 },
        // Resize narrow -> tall without crashing; process must keep rendering.
        { type: "resize", cols: 60, rows: 18 },
        { type: "waitFor", text: "likewater", timeoutMs: 4000 },
        { type: "resize", cols: 160, rows: 40 },
        { type: "waitFor", text: "likewater", timeoutMs: 4000 },
        // Keyboard input: /model command selects the next-run model only.
        { type: "write", data: "/model cheap-b\r" },
        { type: "waitFor", text: "model for next run: cheap-b", timeoutMs: 8000 },
        // Sensitive tool approval: deny -> tool.rejected (user-denied), agent continues.
        { type: "write", data: "/fork\r" },
        { type: "waitFor", text: "APPROVAL REQUIRED", timeoutMs: 12000 },
        { type: "write", data: "d" },
        { type: "waitFor", text: "user-denied", timeoutMs: 12000 },
        { type: "waitFor", text: "outcome success", timeoutMs: 12000 },
        // Sensitive tool approval: Enter allows once and the tool executes.
        { type: "write", data: "/fork\r" },
        { type: "waitFor", text: "APPROVAL REQUIRED", timeoutMs: 12000 },
        { type: "write", data: "\r" },
        { type: "waitFor", text: "[ok] write_file", timeoutMs: 12000 },
        { type: "write", data: "/quit\r" },
        { type: "waitExit", timeoutMs: 8000 },
      ],
    });
    const steps = result.steps;
    for (const step of steps) {
      expect(step.ok, `step ${JSON.stringify(step)}`).toBe(true);
    }
    expect(result.exit).toEqual({ code: 0, signal: null });

    const decoded = raw.toString("utf8");
    // Real full-screen renderer: enters alternate screen and restores terminal on exit.
    expect(decoded).toContain("\x1b[?1049h");
    expect(decoded).toContain("\x1b[?1049l");
    expect(decoded).toContain("\x1b[?25h");
    expect(decoded).toContain("\x1b[?2004h");
    expect(decoded).toContain("\x1b[?2004l");

    const text = stripTerminal(raw);
    expect(text).toContain("model for next run: cheap-b");
    expect(text).toContain("APPROVAL REQUIRED · write_file");
    expect(text).toContain("[Enter] allow once · [a] allow all for this task · [d] deny");
    expect(text).toContain("user-denied");
    expect(text).toContain("[ok] write_file");
    expect(text).toContain("run card · est difficulty");
    expect(text).toContain("verdict · completed · open report: /report");
    // Final screen restored to scrollback after leaving alternate screen.
    expect(text).toContain("you>");
  }, 120000);

  it("SIGINT exits cleanly and restores the terminal (no leftover alternate screen)", () => {
    if (!hasPython) return;
    const { raw, result } = runPty({
      args: ["tui", "--no-color"],
      cols: 80,
      rows: 24,
      steps: [
        { type: "waitFor", text: "Type a message", timeoutMs: 8000 },
        { type: "write", data: "hello" },
        { type: "waitFor", text: "hello", timeoutMs: 4000 },
        { type: "signal", signal: "SIGINT" },
        { type: "waitExit", timeoutMs: 8000 },
      ],
    });
    for (const step of result.steps) {
      expect(step.ok, `step ${JSON.stringify(step)}`).toBe(true);
    }
    expect(result.exit).toEqual({ code: 0, signal: null });
    const decoded = raw.toString("utf8");
    const enter = decoded.lastIndexOf("\x1b[?1049h");
    const exit = decoded.lastIndexOf("\x1b[?1049l");
    expect(enter).toBeGreaterThanOrEqual(0);
    // Terminal is restored after the alternate screen was entered.
    expect(exit).toBeGreaterThan(enter);
    const tail = decoded.slice(exit);
    expect(tail).toContain("\x1b[?25h");
    expect(tail).not.toContain("\x1b[?1049h");
    // Bracketed paste is disabled during stop() (before leaving the alternate screen).
    const pasteOn = decoded.lastIndexOf("\x1b[?2004h");
    const pasteOff = decoded.lastIndexOf("\x1b[?2004l");
    expect(pasteOn).toBeGreaterThanOrEqual(0);
    expect(pasteOff).toBeGreaterThan(pasteOn);
  }, 90000);
});
