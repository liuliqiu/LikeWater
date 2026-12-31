import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  readTrace,
  redactSensitiveText,
  SessionStateSchema,
  type TaskSpec,
  type ToolApprovalRequest,
  type TraceEvent,
} from "@likewater/core";
import { Pipeline } from "@likewater/meta";
import { runBtw } from "./btw.js";
import { createForkSession } from "./fork.js";
import {
  findSession,
  formatSessionStatus,
  listSessionMetadata,
  persistSession,
  sessionsDir,
} from "./sessions.js";
import { createTextTaskDir, persistTextTaskDir } from "./text-task.js";
import {
  envWantsAscii,
  formatStatusLine,
  matchCommands,
  paint,
  readConversation,
  renderToolTimeline,
  toAscii,
  tokenizeArgs,
  truncateVisible,
} from "./tui.js";
import { canUseFullscreenWorkbench, runWorkbench } from "./workbench.js";

export interface ReplOptions {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  /** Resume an existing session id (e.g. from `-s <id>`). */
  sessionId?: string;
  /** Continue the most recent session (from `-c`/`--continue`). */
  continueLatest?: boolean;
  /** Auto-approve tool/edit runs and map to --allow-irreversible. */
  auto?: boolean;
  /** Color output (default true; disabled by --no-color or NO_COLOR). */
  color?: boolean;
  /** Force the y/N approval prompt even when stdin is not a TTY. */
  requireApproval?: boolean;
  /** Map to --allow-irreversible and auto-approve per-tool prompts. */
  allowIrreversible?: boolean;
  /** Compatibility flag: maps to allow-irreversible; task-level prompts were removed. */
  taskAuto?: boolean;
  /** Optional preselected model for the next run in the full-screen workbench. */
  model?: string;
  /** Optional preselected harness for the next run in the full-screen workbench. */
  harness?: string;
  /** Optional Pipeline factory (tests / embedding can inject fixture adapters). */
  pipelineFactory?: (rootDir: string, env: NodeJS.ProcessEnv) => Pipeline;
}

interface RunOutput {
  status: number | null;
  stdout: string;
  stderr: string;
}

function resolveCliEntry(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const distEntry = path.join(moduleDir, "index.js");
  if (fs.existsSync(distEntry)) return distEntry;
  const srcEntry = path.join(moduleDir, "index.ts");
  if (fs.existsSync(srcEntry)) return srcEntry;
  return process.argv[1] ?? process.argv[0] ?? "likewater";
}

function spawnRun(args: string[], options: ReplOptions): RunOutput {
  const result = spawnSync(process.execPath, [resolveCliEntry(), ...args], {
    cwd: process.cwd(),
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function sumTokens(events: TraceEvent[]): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const event of events) {
    if (event.type !== "model.called") continue;
    input += event.tokens.input;
    output += event.tokens.output;
  }
  return { input, output };
}

function lastContextRatio(
  traceFile: string | undefined,
  sessionId: string,
  env: NodeJS.ProcessEnv,
) {
  const candidates = [traceFile, path.join(sessionsDir(env), sessionId, "trace.jsonl")].filter(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const events = readTrace(candidate);
      let ratio: number | undefined;
      for (const event of events) {
        if (event.type === "context.checked") ratio = event.ratio;
      }
      return { events, ratio };
    } catch {
      // Try the next candidate.
    }
  }
  return { events: [] as TraceEvent[], ratio: undefined };
}

function helpText(): string {
  return [
    "LikeWater TUI — command palette & shortcuts",
    "",
    "Available commands:",
    "  /help                 Show this help",
    "  /status               Show current (most recent) session status summary",
    "  /report               Open the last run report (full-screen: overlay)",
    "  /btw <question>       Ask a side question about the current session",
    "  /bg <text>            Start a background run for <text>",
    "  /sessions             List stored sessions (full-screen: picker, Enter resumes)",
    "  /model [id]           Choose the model for the next run only (no arg: picker)",
    "  /harness [id]         Choose the harness for the next run only (no arg: picker)",
    "  /queue [withdraw|clear] Show or withdraw queued messages while a run is active",
    '  /fork [turn] [--model x] [--harness h] [--text "..."]',
    "                        Fork the current session (optionally at a turn) and run it",
    "  /auto [on|off]        Show/toggle auto-approval (AUTO badge)",
    "  /theme [on|off]       Toggle ANSI colors",
    "  /quit, /exit          Exit the TUI",
    "",
    "Shortcuts (full-screen TTY workbench):",
    "  Enter                 Send message / approve tool",
    "  Shift+Enter, Ctrl+J   Insert newline in the composer",
    "  Tab                   Accept menu / file completion",
    "  Esc                   Close menu/overlay; abort active run",
    "  Ctrl+O                Expand/collapse tool diffs and output details",
    "  Ctrl+X                Withdraw the latest queued message",
    "  PageUp/PageDown       Scroll transcript (Ctrl+Home/End top/bottom)",
    "  Ctrl+C                Abort active run, or quit when idle",
    "  / then type           Filter command menu; @ then type completes workspace files",
    "  -c, --continue        Start with the most recent session",
    "  -s <id>               Start with a specific session",
    "  --auto                Auto-approve all tools (also --allow-irreversible /",
    "                        LW_TUI_AUTO_APPROVE=1); footer/header shows AUTO",
    "  --task-auto           Compatibility flag (task-level prompt is gone): maps to",
    "                        --allow-irreversible; also LW_TUI_TASK_AUTO=1",
    "  --no-color            Disable ANSI colors (also NO_COLOR=1)",
    "",
    "Any other input runs as a task description (same as `likewater run --text <text>`).",
    "Approval: sending a message is the task intent — no task-level y/N prompt. On a TTY",
    "(or with LW_TUI_APPROVAL=1 / --requireApproval on pipes) only sensitive tools",
    "(edit_file/write_file/run_command/...) prompt; read-only tools never prompt.",
    "Denial records tool.rejected (reason user-denied) and the agent continues.",
    "Non-interactive pipes default to no prompts. --auto/--allow-irreversible/",
    "LW_TUI_AUTO_APPROVE=1 auto-approve every tool; --task-auto/LW_TUI_TASK_AUTO=1 remain",
    "accepted for compatibility.",
  ].join("\n");
}

function listSessionsText(env: NodeJS.ProcessEnv): string {
  const sessions = listSessionMetadata(env);
  if (sessions.length === 0) {
    return `No sessions stored yet (looked in ${sessionsDir(env)}). Run a task first.`;
  }
  const headers = ["id", "status", "outcome", "task", "updatedAt", "turns", "costUsd"];
  const rows = sessions.map((s) => [
    s.id,
    formatSessionStatus(s.status, s.pauseReason),
    s.outcome ?? "-",
    s.taskId,
    s.updatedAt,
    String(s.turns),
    `$${(s.costUsd ?? 0).toFixed(4)}`,
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const formatRow = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join("  ")
      .trimEnd();
  return [formatRow(headers), ...rows.map(formatRow)].join("\n");
}

function envEnabled(env: NodeJS.ProcessEnv, name: string): boolean {
  return ["1", "true", "yes"].includes((env[name] ?? "").trim().toLowerCase());
}

/**
 * Interactive TUI/REPL (works with piped stdin too, no TTY required).
 * Reads lines from input, executes tasks / commands, and renders a conversation
 * view (answer, tool timeline, diffs) plus a compact status bar.
 */
export async function runRepl(options: ReplOptions): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  let colorOn = options.color ?? !envEnabled(env, "NO_COLOR");
  const ascii = envWantsAscii(env);
  const stdinIsTty = Boolean((input as NodeJS.ReadStream).isTTY);
  const autoApprove =
    options.auto === true ||
    options.allowIrreversible === true ||
    envEnabled(env, "LW_TUI_AUTO_APPROVE");
  const taskAuto =
    !autoApprove && (options.taskAuto === true || envEnabled(env, "LW_TUI_TASK_AUTO"));
  // Default interactive flow: no task-level prompt; only sensitive tools ask.
  // Pipes/non-TTY keep no-prompt behavior unless LW_TUI_APPROVAL=1 / requireApproval.
  const approvalPromptNeeded =
    options.requireApproval === true ||
    envEnabled(env, "LW_TUI_APPROVAL") ||
    (stdinIsTty && !autoApprove);
  const terminalWidth = Number((output as NodeJS.WriteStream).columns) || 0;
  const clip = (line: string): string =>
    terminalWidth > 0 ? truncateVisible(line, terminalWidth) : line;
  const write = (line: string): void => {
    output.write(`${clip(ascii ? toAscii(line) : line)}\n`);
  };

  if (canUseFullscreenWorkbench({ input: options.input, output: options.output }, env)) {
    return runWorkbench({
      rootDir: options.rootDir,
      env,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.continueLatest ? { continueLatest: options.continueLatest } : {}),
      ...(options.auto ? { auto: options.auto } : {}),
      ...(options.allowIrreversible ? { allowIrreversible: options.allowIrreversible } : {}),
      ...(options.taskAuto ? { taskAuto: options.taskAuto } : {}),
      ...(options.color !== undefined ? { color: options.color } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.harness ? { harness: options.harness } : {}),
      ...(options.pipelineFactory ? { pipelineFactory: options.pipelineFactory } : {}),
    });
  }

  let currentSessionId: string | undefined;
  if (options.sessionId) {
    const session = findSession(options.sessionId, env);
    if (session) currentSessionId = session.id;
    else write(`Session not found: ${options.sessionId}`);
  } else if (options.continueLatest) {
    const latest = listSessionMetadata(env)[0];
    if (latest) currentSessionId = latest.id;
  }

  const statusLine = (): string => {
    if (!currentSessionId) return "[status | no active session]";
    const session = findSession(currentSessionId, env);
    const { events, ratio } = lastContextRatio(session?.traceFile, currentSessionId, env);
    const costUsd = session?.costUsd ?? 0;
    const contextPct = Math.round((ratio ?? 0) * 100);
    return formatStatusLine({
      sessionId: currentSessionId,
      outcome: session?.outcome,
      turns: session?.turns,
      tokens: sumTokens(events),
      costUsd,
      contextPct,
    });
  };

  const printStatus = (): void => {
    write(statusLine());
  };

  const renderConversation = (sessionId: string): void => {
    const view = readConversation(sessionId, env);
    if (view.userMessages.length > 0) {
      write(paint(`you> ${view.userMessages[view.userMessages.length - 1]}`, "36", colorOn));
    }
    if (view.answer) {
      write(paint(`assistant> ${view.answer}`, "1", colorOn));
    }
    const toolOutputs = view.messages
      .filter((message) => message.role === "tool")
      .map((message) => message.content ?? "");
    const timeline = renderToolTimeline(view.events, {
      color: colorOn,
      width: terminalWidth || 100,
      maxDiffLines: 40,
      toolOutputs,
    });
    if (timeline) {
      write("tools:");
      for (const line of timeline.split("\n")) write(line);
    }
    const finalEvent = [...view.events].reverse().find((e) => e.type === "run.finished");
    if (finalEvent && finalEvent.type === "run.finished") {
      write(
        `summary: outcome ${finalEvent.outcome} · turns ${finalEvent.turns ?? "-"} · cost $${finalEvent.costUsd.toFixed(3)}`,
      );
    }
  };

  const createPipeline = (): Pipeline =>
    options.pipelineFactory
      ? options.pipelineFactory(options.rootDir, env)
      : new Pipeline({ rootDir: options.rootDir, env });

  const approveToolCall = async (request: ToolApprovalRequest): Promise<boolean> => {
    if (autoApprove || !approvalPromptNeeded) return true;
    const argsText = (() => {
      try {
        const raw = typeof request.args === "string" ? request.args : JSON.stringify(request.args);
        return raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
      } catch {
        return String(request.args);
      }
    })();
    const idSuffix = request.toolCallId ? ` (${request.toolCallId})` : "";
    return promptYesNo(`tool ${request.toolName}${idSuffix} ${argsText} — allow once? [y/N]`);
  };

  const printRunSummaryLines = (sessionId: string): void => {
    const view = readConversation(sessionId, env);
    if (view.answer) write(`answer: ${redactSensitiveText(view.answer)}`);
    write(`sessionId: ${sessionId}`);
  };

  const runTextTask = async (text: string, background: boolean): Promise<void> => {
    if (background) {
      const args = ["run", "--root", options.rootDir, "--text", text, "--bg"];
      if (autoApprove || taskAuto) args.push("--allow-irreversible");
      const result = spawnRun(args, options);
      const stdout = result.stdout.trimEnd();
      if (stdout) {
        for (const line of stdout.split("\n")) write(redactSensitiveText(line));
      }
      if (result.status !== 0) {
        const stderr = result.stderr.trimEnd();
        if (stderr) errorOutput.write(`${redactSensitiveText(stderr)}\n`);
        return;
      }
      const match = /started background session (\S+)/.exec(result.stdout);
      if (match?.[1]) write(`background session: ${match[1]}`);
      return;
    }
    const pipeline = createPipeline();
    const textTask = createTextTaskDir({ text });
    let persistedId: string | undefined;
    try {
      const result = await pipeline.run({
        task: textTask.task,
        taskDir: textTask.taskDir,
        allowIrreversible: autoApprove || taskAuto,
        onToolApproval: approveToolCall,
      });
      persistTextTaskDir(textTask.taskDir, result.runDir);
      const persisted = persistSession({ result, env });
      persistedId = persisted.id;
    } finally {
      fs.rmSync(textTask.taskDir, { recursive: true, force: true });
    }
    if (persistedId) {
      currentSessionId = persistedId;
      printRunSummaryLines(persistedId);
      renderConversation(persistedId);
    }
  };

  const showStatus = (): void => {
    if (!currentSessionId) {
      write("No active session.");
      return;
    }
    const session = findSession(currentSessionId, env);
    if (!session) {
      write(`Session not found: ${currentSessionId}`);
      return;
    }
    const { events } = lastContextRatio(session.traceFile, currentSessionId, env);
    const tokens = sumTokens(events);
    write(`id: ${session.id}`);
    write(`outcome: ${session.outcome ?? "-"}`);
    write(`turns: ${session.turns}`);
    write(
      `tokens: input=${tokens.input} output=${tokens.output} total=${tokens.input + tokens.output}`,
    );
    write(`costUsd: ${session.costUsd}`);
  };

  const askBtw = async (question: string): Promise<void> => {
    if (!currentSessionId) {
      write("No active session. Run a task first, then use /btw <question>.");
      return;
    }
    const record = await runBtw({
      sessionId: currentSessionId,
      question,
      rootDir: options.rootDir,
      env,
    });
    write(record.answer);
  };

  const forkSession = async (arg: string): Promise<void> => {
    if (!currentSessionId) {
      write("No active session. Run a task first, then use /fork.");
      return;
    }
    const tokens = tokenizeArgs(arg);
    let model: string | undefined;
    let harness: string | undefined;
    let text: string | undefined;
    let turn: string | undefined;
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token === "--model") {
        model = tokens[i + 1];
        i += 1;
      } else if (token.startsWith("--model=")) {
        model = token.slice("--model=".length);
      } else if (token === "--harness") {
        harness = tokens[i + 1];
        i += 1;
      } else if (token.startsWith("--harness=")) {
        harness = token.slice("--harness=".length);
      } else if (token === "--text") {
        text = tokens[i + 1];
        i += 1;
      } else if (token.startsWith("--text=")) {
        text = token.slice("--text=".length);
      } else if (token === "--at") {
        turn = tokens[i + 1];
        i += 1;
      } else if (token.startsWith("--at=")) {
        turn = token.slice("--at=".length);
      } else if (turn === undefined && /^\d+$/.test(token)) {
        turn = token;
      } else {
        write(`Unknown /fork argument: ${token}`);
        return;
      }
    }
    const session = findSession(currentSessionId, env);
    if (!session) {
      write(`Session not found: ${currentSessionId}`);
      return;
    }
    if (!fs.existsSync(session.sessionFile)) {
      write(`Session file not found: ${session.sessionFile}`);
      return;
    }
    const source = SessionStateSchema.parse(
      JSON.parse(fs.readFileSync(session.sessionFile, "utf8")),
    );
    let atTurn: number | undefined;
    if (turn !== undefined) {
      const parsedAt = Number(turn);
      if (!Number.isInteger(parsedAt) || parsedAt < 0) {
        write(`Invalid --at: ${turn} (expected non-negative integer)`);
        return;
      }
      atTurn = parsedAt;
    }
    const fork = createForkSession({
      source,
      sourceId: session.id,
      rootDir: options.rootDir,
      env,
      atTurn,
      modelId: model,
      harnessId: harness,
      text,
    });
    if (fork.clamped) {
      errorOutput.write(
        `--at ${fork.clamped.requested} out of range; clamped to ${fork.clamped.effective} (available turns: ${fork.clamped.available})\n`,
      );
    }
    const pipeline = createPipeline();
    const result = await pipeline.run({
      resumePath: fork.sessionFile,
      allowIrreversible: autoApprove || taskAuto,
      onToolApproval: approveToolCall,
    });
    const persisted = persistSession({ result, env, sessionId: fork.id });
    currentSessionId = persisted.id;
    printRunSummaryLines(persisted.id);
    renderConversation(persisted.id);
    write(`forkedFrom: ${session.id}`);
    write(`forkedAtTurn: ${fork.session.turns}`);
  };

  const rl = readline.createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  const lines = rl[Symbol.asyncIterator]();
  const prompt = (): void => {
    output.write("likewater> ");
  };

  const promptYesNo = async (promptText: string): Promise<boolean> => {
    write(promptText);
    const answer = await lines.next();
    if (answer.done) return false;
    const reply = String(answer.value ?? "")
      .trim()
      .toLowerCase();
    return reply === "y" || reply === "yes";
  };

  /** Task-level y/N prompt removed: sending a message is the task intent. */
  const requestApproval = async (description: string): Promise<boolean> => {
    void description;
    return true;
  };

  if (currentSessionId) {
    write(`Resumed session ${currentSessionId}`);
    renderConversation(currentSessionId);
    printStatus();
  }

  prompt();
  for (;;) {
    const next = await lines.next();
    if (next.done) break;
    const line = String(next.value ?? "").trim();
    if (line.length === 0) {
      prompt();
      continue;
    }
    try {
      if (line === "/") {
        write("Commands: /help /status /btw /bg /sessions /fork /theme /quit");
        printStatus();
        prompt();
        continue;
      }
      if (!line.startsWith("/")) {
        const approved = await requestApproval(`run "${line}" (may edit files / run commands)`);
        if (!approved) {
          write("Rejected: task not run.");
          printStatus();
          prompt();
          continue;
        }
        await runTextTask(line, false);
        printStatus();
      } else {
        const space = line.search(/\s/);
        const command = space < 0 ? line : line.slice(0, space);
        const arg = space < 0 ? "" : line.slice(space + 1).trim();
        const known = [
          "/help",
          "/status",
          "/btw",
          "/bg",
          "/sessions",
          "/fork",
          "/theme",
          "/quit",
          "/exit",
        ];
        if (!known.includes(command)) {
          const matches = matchCommands(command);
          if (matches.length > 0) {
            write(`Did you mean: ${matches.join(" ")}`);
            printStatus();
            prompt();
            continue;
          }
          write(`Unknown command: ${command} (type /help for available commands)`);
          printStatus();
          prompt();
          continue;
        }
        switch (command) {
          case "/help":
            write(helpText());
            printStatus();
            break;
          case "/status":
            showStatus();
            printStatus();
            break;
          case "/btw":
            if (!arg) write("Usage: /btw <question>");
            else await askBtw(arg);
            printStatus();
            break;
          case "/bg":
            if (!arg) write("Usage: /bg <text>");
            else await runTextTask(arg, true);
            printStatus();
            break;
          case "/sessions":
            write(listSessionsText(env));
            printStatus();
            break;
          case "/fork": {
            const approved = await requestApproval("fork + run (may edit files / run commands)");
            if (!approved) write("Rejected: fork not run.");
            else await forkSession(arg);
            printStatus();
            break;
          }
          case "/theme": {
            if (arg === "on" || arg === "color") colorOn = true;
            else if (arg === "off" || arg === "none" || arg === "mono") colorOn = false;
            else colorOn = !colorOn;
            write(`theme: color ${colorOn ? "on" : "off"}`);
            printStatus();
            break;
          }
          case "/quit":
          case "/exit":
            printStatus();
            rl.close();
            return 0;
          default:
            write(`Unknown command: ${command} (type /help for available commands)`);
            printStatus();
            break;
        }
      }
    } catch (error) {
      write(`Error: ${redactSensitiveText((error as Error).message)}`);
      printStatus();
    }
    prompt();
  }
  return 0;
}
