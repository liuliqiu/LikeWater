import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { Pipeline, ruleEstimate } from "@likewater/meta";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot, REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import { runRepl } from "../src/repl.js";
import {
  matchCommands,
  renderToolDiff,
  renderToolTimeline,
  stripAnsi,
  truncateVisible,
  visibleWidth,
} from "../src/tui.js";

let root: string;
let cliPath: string;
let lwHome: string;

function ensureBuilt(): void {
  const dist = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!fs.existsSync(dist)) {
    execFileSync("pnpm", ["-r", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

function runTui(args: string[], input: string, env: Record<string, string | undefined> = {}) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  cleanEnv.XDG_CONFIG_HOME = path.join(os.tmpdir(), "lw-test-xdg-empty");
  cleanEnv.APPDATA = path.join(os.tmpdir(), "lw-test-appdata-empty");
  delete cleanEnv.LW_CASSETTE;
  delete cleanEnv.LW_CASSETTE_FILE;
  delete cleanEnv.LW_BASE_URL;
  delete cleanEnv.LW_API_KEY;
  delete cleanEnv.LW_TUI_AUTO_APPROVE;
  delete cleanEnv.LW_TUI_APPROVAL;
  delete cleanEnv.LW_TUI_TASK_AUTO;
  cleanEnv.LW_HOME = lwHome;
  cleanEnv.LW_FAKE_MODEL = "1";
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete cleanEnv[key];
    else cleanEnv[key] = value;
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv,
    input,
    encoding: "utf8",
    timeout: 60000,
  });
}

beforeEach(() => {
  ensureBuilt();
  cliPath = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  root = createTempRoot("lw-cli-tui-");
  lwHome = path.join(root, "home");
});

afterEach(() => {
  cleanupTempRoot(root);
});

describe("TUI helpers", () => {
  it("truncateVisible respects visible widths (ANSI + CJK)", () => {
    expect(truncateVisible("hello", 10)).toBe("hello");
    expect(truncateVisible("hello world", 5)).toBe("hell…");
    expect(truncateVisible("你好世界", 4)).toBe("你…");
    expect(visibleWidth("你好")).toBe(4);
    expect(stripAnsi("\x1b[32mok\x1b[0m")).toBe("ok");
    expect(truncateVisible("\x1b[32mhello\x1b[0m", 3)).toBe("\x1b[32mhe…");
    expect(truncateVisible("anything", 0)).toBe("");
  });

  it("renderToolDiff produces +/- lines for edit_file and write_file", () => {
    const edit = renderToolDiff(
      "edit_file",
      JSON.stringify({ path: "a.js", old_string: "x = 1", new_string: "x = 2" }),
    );
    expect(edit).toContain("--- a/a.js");
    expect(edit).toContain("-x = 1");
    expect(edit).toContain("+x = 2");

    const write = renderToolDiff(
      "write_file",
      JSON.stringify({ path: "b.txt", content: "hello\nworld" }),
    );
    expect(write).toContain("+++ b/b.txt");
    expect(write).toContain("+hello");
    expect(write).toContain("+world");

    const long = renderToolDiff(
      "write_file",
      JSON.stringify({
        path: "big.txt",
        content: Array.from({ length: 80 }, (_, i) => `l${i}`).join("\n"),
      }),
      10,
    );
    expect(long!.split("\n").length).toBe(10);
    expect(long).toContain("more lines");

    expect(renderToolDiff("read_file", JSON.stringify({ path: "a" }))).toBeUndefined();
    expect(renderToolDiff("edit_file", "not json")).toBeUndefined();
  });

  it("matchCommands offers palette matches", () => {
    expect(matchCommands("/")).toContain("/status");
    expect(matchCommands("/fo")).toEqual(["/fork"]);
    expect(matchCommands("hello")).toEqual([]);
  });

  it("renderToolTimeline shows ok/fail, diff and command output", () => {
    const events = [
      {
        seq: 1,
        ts: "",
        traceId: "t",
        type: "tool.called",
        name: "edit_file",
        args: '{"path":"a.js","old_string":"old","new_string":"new"}',
        ok: true,
        latencyMs: 5,
      },
      {
        seq: 2,
        ts: "",
        traceId: "t",
        type: "tool.called",
        name: "run_command",
        args: '{"command":"echo hi"}',
        ok: false,
        error: "exit 1",
        latencyMs: 10,
      },
    ] as unknown as Parameters<typeof renderToolTimeline>[0];
    const out = renderToolTimeline(events, { toolOutputs: ["", "hi"] });
    expect(out).toContain("✓ edit_file a.js ok");
    expect(out).toContain("-old");
    expect(out).toContain("+new");
    expect(out).toContain("✗ run_command echo hi failed: exit 1");
    expect(out).toContain("$ echo hi");
    expect(out).toContain("output: hi");
  });
});

describe("likewater TUI (piped stdin)", () => {
  it("plain input renders answer, tool timeline/diff and status bar", () => {
    const res = runTui(["tui", "--no-color"], "把 hello 写进 hello.txt\n/quit\n");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("assistant> ");
    expect(res.stdout).toContain("Done. Fake model has no reference solution script");
    expect(res.stdout).toContain("tools:");
    expect(res.stdout).toContain("✓ list_dir");
    expect(res.stdout).toContain("summary: outcome success");
    expect(res.stdout).toMatch(/\[status \| session \S+ \| outcome success .*tokens \d+ .*cost \$/);
    expect(res.stdout).not.toContain("\x1b[");
  }, 60000);

  it("resumed session renders write_file diff and /fork without session is graceful", () => {
    const empty = runTui(["tui", "--no-color"], "/fork\n/quit\n");
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toContain("No active session");

    const taskPath = path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");
    const run = spawnSync(
      process.execPath,
      [cliPath, "run", "--root", root, "--task", taskPath, "--json"],
      {
        cwd: root,
        env: { ...process.env, LW_HOME: lwHome, LW_FAKE_MODEL: "1" },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    expect(run.status, run.stderr).toBe(0);
    const payload = JSON.parse(run.stdout) as { sessionId: string };
    expect(payload.sessionId).toBeTruthy();

    const resumed = runTui(["-s", payload.sessionId, "--no-color"], "/quit\n");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain(`Resumed session ${payload.sessionId}`);
    expect(resumed.stdout).toContain("assistant> Done. Applied the reference solution files.");
    expect(resumed.stdout).toContain("write_file sum.js ok");
    expect(resumed.stdout).toContain("+++ b/sum.js");
    expect(resumed.stdout).toContain("+");
    expect(resumed.stdout).toMatch(/\[status \| session \S+ \| outcome success/);
  }, 60000);

  it("/help lists all commands including /fork and shortcuts; / lists palette", () => {
    const res = runTui(["repl", "--no-color"], "/help\n/\n/status\n/quit\n");
    expect(res.status, res.stderr).toBe(0);
    for (const cmd of [
      "/help",
      "/status",
      "/btw",
      "/bg",
      "/sessions",
      "/fork",
      "/theme",
      "/quit",
    ]) {
      expect(res.stdout).toContain(cmd);
    }
    expect(res.stdout).toContain("--auto");
    expect(res.stdout).toContain("--task-auto");
    expect(res.stdout).toContain("LW_TUI_TASK_AUTO");
    expect(res.stdout).toContain("--no-color");
    expect(res.stdout).toContain("Commands:");
    expect(res.stdout).toContain("no active session");
  });

  it("runs a task, /status, /btw, /fork and -c resumes the latest session", () => {
    const res = runTui(
      ["tui", "--no-color"],
      '把 hello 写进 hello.txt\n/status\n/btw 这个任务要干什么\n/fork --text "另一个任务"\n/quit\n',
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("outcome: success");
    expect(res.stdout).toContain("tokens: input=");
    expect(res.stdout).toContain("旁路回答");
    expect(res.stdout).toContain("answer: ");
    expect(res.stdout).toContain("sessionId: fork-");
    expect(res.stdout).toContain("summary: outcome success");

    const resumed = runTui(["-c", "--no-color"], "/status\n/quit\n");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain("Resumed session fork-");
    expect(resumed.stdout).toContain("outcome: success");
    expect(resumed.stdout).toMatch(/\[status \| session fork-\S+ \| outcome success/);
  }, 120000);

  it("sending a message is the task intent: no task-level approval prompt on pipes", () => {
    // Even with LW_TUI_APPROVAL=1 a read-only fake run never prompts for a task-level y/N;
    // sensitive-tool approval is covered in the per-tool test below.
    const res = runTui(["tui", "--no-color"], "do something\n/quit\n", {
      LW_TUI_APPROVAL: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).not.toContain("Approve run");
    expect(res.stdout).not.toContain("Rejected: task not run.");
    expect(res.stdout).toContain("assistant> ");
    expect(res.stdout).toMatch(/\[status \| session \S+ \| outcome success/);

    // Default non-TTY pipe behavior stays no-prompt.
    const piped = runTui(["tui", "--no-color"], "piped default\n/quit\n");
    expect(piped.status, piped.stderr).toBe(0);
    expect(piped.stdout).not.toContain("Approve");
    expect(piped.stdout).toContain("assistant> ");
  }, 120000);

  it("LW_TUI_AUTO_APPROVE skips the approval prompt", () => {
    const res = runTui(["tui"], "do something\n/quit\n", { LW_TUI_AUTO_APPROVE: "1" });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).not.toContain("Approve");
    expect(res.stdout).toContain("assistant> ");
  }, 60000);

  it("per-tool approval prompts reject or accept edit/command calls in the TUI pipeline", async () => {
    const capture = (): { stream: Writable; text: () => string } => {
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(String(chunk));
          callback();
        },
      });
      return { stream, text: () => chunks.join("") };
    };
    const run = async (
      input: string,
      options: {
        requireApproval?: boolean;
        auto?: boolean;
        taskAuto?: boolean;
        env?: Record<string, string>;
      },
    ) => {
      const output = capture();
      const errorOutput = capture();
      const env: NodeJS.ProcessEnv = { LW_HOME: lwHome, LW_FAKE_MODEL: "1", ...options.env };
      const status = await runRepl({
        rootDir: root,
        env,
        input: Readable.from([input]),
        output: output.stream,
        errorOutput: errorOutput.stream,
        color: false,
        requireApproval: options.requireApproval,
        auto: options.auto,
        taskAuto: options.taskAuto,
        pipelineFactory: (rootDir, pipelineEnv) =>
          new Pipeline({
            rootDir,
            env: pipelineEnv,
            fake: true,
            rng: () => 1,
            adapterFactory: (modelId, { stage, task }) => {
              if (stage === "estimate") {
                const step = { object: ruleEstimate(task) };
                return new FakeAdapter({ id: modelId, script: [step, step] });
              }
              if (stage === "execute") {
                return new FakeAdapter({
                  id: modelId,
                  script: [
                    {
                      toolCalls: [
                        { name: "write_file", arguments: { path: "approved.txt", content: "ok" } },
                      ],
                    },
                    { text: "Done." },
                  ],
                });
              }
              return new FakeAdapter({ id: modelId, script: [] });
            },
          }),
      });
      return { status, stdout: output.text(), stderr: errorOutput.text() };
    };

    // Interactive pipeline: no task-level prompt, per-tool denial n.
    const denied = await run("do something\nn\n/quit\n", { requireApproval: true });
    expect(denied.status, denied.stderr).toBe(0);
    expect(denied.stdout).not.toContain("Approve run");
    expect(denied.stdout).toContain("tool write_file");
    expect(denied.stdout).toContain("rejected: user-denied");
    expect(denied.stdout).toContain("outcome success");
    const deniedSession = fs.readdirSync(path.join(lwHome, "sessions"))[0]!;
    expect(
      fs.existsSync(path.join(lwHome, "sessions", deniedSession, "workspace", "approved.txt")),
    ).toBe(false);

    // Interactive pipeline: no task-level prompt, per-tool approval y.
    const accepted = await run("do something else\ny\n/quit\n", { requireApproval: true });
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(accepted.stdout).not.toContain("Approve run");
    expect(accepted.stdout).toContain("tool write_file");
    expect(accepted.stdout).not.toContain("user-denied");
    expect(accepted.stdout).toContain("✓ write_file");
    const sessions = fs.readdirSync(path.join(lwHome, "sessions"));
    const acceptedSession = sessions.find((id) => id !== deniedSession)!;
    expect(
      fs.existsSync(path.join(lwHome, "sessions", acceptedSession, "workspace", "approved.txt")),
    ).toBe(true);

    // --auto / LW_TUI_AUTO_APPROVE auto-approves without any prompt.
    const auto = await run("auto approved\n/quit\n", { requireApproval: true, auto: true });
    expect(auto.status, auto.stderr).toBe(0);
    expect(auto.stdout).not.toContain("Approve ");
    expect(auto.stdout).toContain("✓ write_file");
    const autoSession = fs
      .readdirSync(path.join(lwHome, "sessions"))
      .find((id) => id !== deniedSession && id !== acceptedSession)!;

    // --task-auto is a compatibility flag: still no task-level prompt, still asks per tool (deny).
    const taskAutoDenied = await run("task auto denied\nn\n/quit\n", {
      requireApproval: true,
      taskAuto: true,
    });
    expect(taskAutoDenied.status, taskAutoDenied.stderr).toBe(0);
    expect(taskAutoDenied.stdout).not.toContain("Approve run");
    expect(taskAutoDenied.stdout).toContain("tool write_file");
    expect(taskAutoDenied.stdout).toContain("rejected: user-denied");
    const taskAutoDeniedSession = fs
      .readdirSync(path.join(lwHome, "sessions"))
      .find((id) => id !== deniedSession && id !== acceptedSession && id !== autoSession)!;
    expect(
      fs.existsSync(
        path.join(lwHome, "sessions", taskAutoDeniedSession, "workspace", "approved.txt"),
      ),
    ).toBe(false);

    // LW_TUI_TASK_AUTO=1: no task prompt, per-tool prompt still asked (accept path).
    const taskAutoAccepted = await run("task auto accepted\ny\n/quit\n", {
      requireApproval: true,
      env: { LW_TUI_TASK_AUTO: "1" },
    });
    expect(taskAutoAccepted.status, taskAutoAccepted.stderr).toBe(0);
    expect(taskAutoAccepted.stdout).not.toContain("Approve run");
    expect(taskAutoAccepted.stdout).toContain("tool write_file");
    expect(taskAutoAccepted.stdout).not.toContain("user-denied");
    expect(taskAutoAccepted.stdout).toContain("✓ write_file");
    const taskAutoAcceptedSession = fs
      .readdirSync(path.join(lwHome, "sessions"))
      .find(
        (id) =>
          id !== deniedSession &&
          id !== acceptedSession &&
          id !== autoSession &&
          id !== taskAutoDeniedSession,
      )!;
    expect(
      fs.existsSync(
        path.join(lwHome, "sessions", taskAutoAcceptedSession, "workspace", "approved.txt"),
      ),
    ).toBe(true);

    // Default (no switches, requireApproval): no task-level prompt, per-tool prompt still asks.
    const defaultTask = await run("default asks\nn\n/quit\n", { requireApproval: true });
    expect(defaultTask.status, defaultTask.stderr).toBe(0);
    expect(defaultTask.stdout).not.toContain("Approve run");
    expect(defaultTask.stdout).toContain("tool write_file");
    expect(defaultTask.stdout).toContain("rejected: user-denied");
    expect(defaultTask.stdout).toContain("outcome success");

    // Non-TTY without requireApproval/LW_TUI_APPROVAL never prompts, even for sensitive tools.
    const noPrompt = await run("silent default\n/quit\n", {});
    expect(noPrompt.status, noPrompt.stderr).toBe(0);
    expect(noPrompt.stdout).not.toContain("tool write_file");
    expect(noPrompt.stdout).not.toContain("user-denied");
    expect(noPrompt.stdout).toContain("✓ write_file");
  }, 60000);

  it("/sessions lists stored sessions and /theme toggles color", () => {
    const res = runTui(["tui"], "hello\n/sessions\n/theme off\n/theme\n/quit\n", {
      LW_TUI_AUTO_APPROVE: "1",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("updatedAt");
    expect(res.stdout).toContain("theme: color off");
    expect(res.stdout).toContain("theme: color on");
    expect(res.stdout).toContain("\x1b[36myou>");
  }, 60000);
});
