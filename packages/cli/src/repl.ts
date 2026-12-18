import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { readTrace, type TraceEvent } from "@likewater/core";
import { runBtw } from "./btw.js";
import { findSession, listSessionMetadata, sessionsDir } from "./sessions.js";

interface ReplOptions {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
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

function extractField(output: string, field: string): string | undefined {
  const match = new RegExp(`^${field}:\\s+(.+)$`, "m").exec(output);
  return match?.[1]?.trim();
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
    "Available commands:",
    "  /help                 Show this help",
    "  /status               Show current (most recent) session status summary",
    "  /btw <question>       Ask a side question about the current session",
    "  /bg <text>            Start a background run for <text>",
    "  /sessions             List stored sessions",
    "  /quit, /exit          Exit the REPL",
    "Any other input runs as a task description (same as `likewater run --text <text>`).",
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
    s.status,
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

/**
 * Interactive REPL (works with piped stdin too, no TTY required).
 * Reads lines from input, executes tasks / commands, and writes a TUI-like status line.
 */
export async function runRepl(options: ReplOptions): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const write = (line: string): void => {
    output.write(`${line}\n`);
  };

  let currentSessionId: string | undefined;

  const statusLine = (): string => {
    if (!currentSessionId) return "[status | no active session]";
    const session = findSession(currentSessionId, env);
    const { ratio } = lastContextRatio(session?.traceFile, currentSessionId, env);
    const costUsd = session?.costUsd ?? 0;
    const contextPct = Math.round((ratio ?? 0) * 100);
    return `[status | session ${currentSessionId} | outcome ${session?.outcome ?? "-"} | turns ${session?.turns ?? 0} | cost $${costUsd.toFixed(3)} | context ${contextPct}%]`;
  };

  const printStatus = (): void => {
    write(statusLine());
  };

  const runTextTask = (text: string, background: boolean): void => {
    const args = ["run", "--root", options.rootDir, "--text", text];
    if (background) args.push("--bg");
    const result = spawnRun(args, options);
    const stdout = result.stdout.trimEnd();
    if (stdout) write(stdout);
    if (result.status !== 0) {
      const stderr = result.stderr.trimEnd();
      if (stderr) errorOutput.write(`${stderr}\n`);
      return;
    }
    if (background) {
      const match = /started background session (\S+)/.exec(result.stdout);
      if (match?.[1]) write(`background session: ${match[1]}`);
      return;
    }
    const sessionId = extractField(result.stdout, "sessionId");
    if (sessionId) currentSessionId = sessionId;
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

  const rl = readline.createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  const prompt = (): void => {
    output.write("likewater> ");
  };

  prompt();
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line.length === 0) {
      prompt();
      continue;
    }
    try {
      if (!line.startsWith("/")) {
        runTextTask(line, false);
        printStatus();
      } else {
        const space = line.search(/\s/);
        const command = space < 0 ? line : line.slice(0, space);
        const arg = space < 0 ? "" : line.slice(space + 1).trim();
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
            else runTextTask(arg, true);
            printStatus();
            break;
          case "/sessions":
            write(listSessionsText(env));
            printStatus();
            break;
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
      write(`Error: ${(error as Error).message}`);
      printStatus();
    }
    prompt();
  }
  return 0;
}
