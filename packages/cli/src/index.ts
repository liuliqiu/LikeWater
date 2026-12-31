#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSessionQueryScope,
  dumpYaml,
  ExecutionReportSchema,
  formatReportSummary,
  isRawDiagnosticsEnabled,
  loadCustomTools,
  normalizeSearchField,
  readTrace,
  redactSensitiveText,
  redactSensitiveValue,
  repoPaths,
  resolveHomeDir,
  resolveRootDir,
  resolveSessionSearchConfig,
  SessionSearchError,
  type SessionSearchField,
  SessionSearchService,
  SessionStateSchema,
  summarizeTrace,
  type TaskSpec,
  type TraceEvent,
  traceCost,
} from "@likewater/core";
import { formatMatrixConsole, loadMatrix, runMatrix } from "@likewater/eval";
import { HarnessLibrary } from "@likewater/harness";
import {
  loadCalibration,
  loadModelScores,
  loadObservedLatency,
  loadTaskFile,
  Pipeline,
  proposeHarnessTuning,
  recomputeScores,
  refreshObservedLatency,
  resolveModelLatency,
} from "@likewater/meta";
import {
  applyPricingOverrideToConfig,
  buildPricingOverride,
  getModelAvailability,
  loadModelsConfig,
  loadModelsConfigWithOverrides,
  loadPricingOverrideForRoot,
  resolveEffectivePricing,
  serializePricingOverride,
} from "@likewater/models";
import { resolveAcpRootDir, runAcp } from "./acp.js";
import { DEFAULT_ACP_TIMEOUT_MS, runAcpDelegate } from "./acp-client.js";
import {
  type BackgroundResultPayload,
  elapsedMsFor,
  formatElapsed,
  isBackgroundJob,
  isProcessAlive,
  listBackgroundSessions,
  readBackgroundResult,
  readBackgroundStatus,
  readLogFrom,
  SESSION_ID_ENV,
  sessionDirFor,
  startBackgroundRun,
  stopBackgroundSession,
  writeBackgroundStatus,
} from "./background.js";
import { runBtw } from "./btw.js";
import {
  type CredentialSource,
  credentialSourcesForModel,
  formatPersonalInitSummary,
  initPersonalConfig,
  loadEffectiveEnv,
} from "./config.js";
import { isDirectRun } from "./direct-run.js";
import { createForkSession } from "./fork.js";
import { formatInitSummary, initProject } from "./init.js";
import { runRepl } from "./repl.js";
import {
  findSession,
  formatSessionStatus,
  listSessionMetadata,
  persistSession,
  type SessionMetadata,
  sessionsDir,
} from "./sessions.js";
import { buildStats, formatStatsTable, type StatsGroupBy } from "./stats.js";
import { createTextTaskDir, persistTextTaskDir } from "./text-task.js";
import { lastAssistantAnswer } from "./tui.js";

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;

function readCliVersion(): string {
  try {
    const pkgPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    if (pkg.version) return pkg.version;
  } catch {
    // Fall through to the baked-in version.
  }
  return "0.1.0";
}

const CLI_VERSION = readCliVersion();

function nodeVersionError(): string | undefined {
  const [majorRaw, minorRaw] = process.versions.node.split(".");
  const major = Number(majorRaw);
  const minor = Number(minorRaw);
  const tooOld =
    !Number.isFinite(major) ||
    major < MIN_NODE_MAJOR ||
    (major === MIN_NODE_MAJOR && (!Number.isFinite(minor) || minor < MIN_NODE_MINOR));
  if (tooOld) {
    return `Error: LikeWater CLI requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} (detected ${process.versions.node}). Please upgrade Node.js and reinstall @likewater/cli.`;
  }
  return undefined;
}

function envFlagEnabled(name: string): boolean {
  return ["1", "true", "yes"].includes((process.env[name] ?? "").trim().toLowerCase());
}

function commandNeedsCredentials(cmd: string | undefined, sub: string | undefined): boolean {
  switch (cmd) {
    case "run":
    case "estimate":
    case "eval":
      return true;
    case "harness":
      return sub === "tune";
    default:
      return false;
  }
}

function hasEnvCredentials(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(
    ([key, value]) =>
      typeof value === "string" && value.trim().length > 0 && /(_API_KEY|_BASE_URL)$/.test(key),
  );
}

function effectiveEnv(parsed: ParsedArgs): ReturnType<typeof loadEffectiveEnv> {
  return loadEffectiveEnv({
    rootDir: resolveRoot(parsed),
    env: process.env,
    configPath: flagString(parsed, "config"),
    allowMissingConfig: true,
  });
}

function hasFirstRunConfig(
  parsed: ParsedArgs,
  effective: ReturnType<typeof loadEffectiveEnv>,
): boolean {
  const roots = new Set<string>([process.cwd()]);
  try {
    roots.add(resolveRoot(parsed));
  } catch {
    // Root discovery is best-effort here; commands report their own errors.
  }
  for (const dir of roots) {
    if (fs.existsSync(path.join(dir, ".env"))) return true;
    if (fs.existsSync(path.join(dir, ".likewater", ".env"))) return true;
  }
  const personalInfo = effective.files.find((file) => file.label === "personal config");
  if (personalInfo && personalInfo.loadedKeys > 0) return true;
  const configInfo = effective.files.find((file) => file.label === "flag/--config");
  if (configInfo && configInfo.loadedKeys > 0) return true;
  return hasEnvCredentials(effective.env);
}

function maybePrintFirstRunHint(parsed: ParsedArgs): void {
  if (envFlagEnabled("LW_NO_FIRST_RUN_CHECK")) return;
  const [cmd, sub] = parsed.positional;
  if (parsed.flags.acp !== undefined || cmd === "delegate") return;
  if (!commandNeedsCredentials(cmd, sub)) return;
  if (envFlagEnabled("LW_FAKE_MODEL")) return;
  const effective = effectiveEnv(parsed);
  if (hasFirstRunConfig(parsed, effective)) return;
  const personalDir = effective.personal.dir;
  console.error(
    [
      "首次使用提示：未检测到项目 .env、个人凭据或模型凭据，真实模型命令可能无法运行。",
      `  1) 运行 \`likewater config init\` 创建个人配置目录（${personalDir}/）并在 credentials.env 填入 provider base URL 与 API key；`,
      "     或复制 .env.example 为 .env（或在项目 .likewater/.env、当前目录放置 .env）；",
      "  2) 运行 `likewater models list` 查看每个模型需要的环境变量与凭据来源；",
      "  3) 只想离线演示可设置 LW_FAKE_MODEL=1（例如 `LW_FAKE_MODEL=1 likewater run --task <task.yaml>`）。",
      "  （可用 --config <file> 指定显式 env 文件；设置 LW_NO_FIRST_RUN_CHECK=1 可关闭此提示。）",
    ].join("\n"),
  );
}

const VALUE_FLAGS = new Set([
  "task",
  "text",
  "workspace",
  "resume",
  "max-turns",
  "model",
  "harness",
  "reporter",
  "from",
  "task-class",
  "kind",
  "pricing-override",
  "pricing-version",
  "matrix",
  "out",
  "max-usd",
  "trace",
  "root",
  "context-mode",
  "isolation",
  "command-timeout-ms",
  "at",
  "config",
  "session",
  "since",
  "until",
  "limit",
  "field",
  "fields",
  "scope",
  "project",
  "outcome",
  "status",
  "by",
  "acp",
  "acp-timeout-ms",
  "workspace-mode",
  "handoff-target",
  "handoff-rollback",
]);

const _BOOLEAN_ONLY_FLAGS = new Set([
  "bg",
  "json",
  "dry-run",
  "no-report",
  "no-score",
  "allow-irreversible",
  "auto",
  "no-color",
  "continue",
  "help",
  "version",
  "force",
  "acp-deny-permission",
]);

/** Remove `--bg` (and its `--bg=true` form) so the child runs the same command in the foreground. */
function stripBackgroundFlag(argv: string[]): string[] {
  const out: string[] = [];
  for (const arg of argv) {
    if (arg === "--bg" || arg === "--bg=true" || arg === "--bg=1") continue;
    out.push(arg);
  }
  return out;
}

/**
 * Resolve the CLI script path to spawn for detached background jobs.
 * Prefers the compiled dist entry next to this module, falling back to argv[1].
 */
function resolveCliScript(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const distEntry = path.join(moduleDir, "index.js");
  if (fs.existsSync(distEntry)) return distEntry;
  const srcEntry = path.join(moduleDir, "index.ts");
  if (fs.existsSync(srcEntry)) return srcEntry;
  return process.argv[1] ?? process.argv[0] ?? "likewater";
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (arg === "-c" || arg === "--continue") {
      flags.continue = true;
      continue;
    }
    if (arg === "-s" || arg === "--session") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      flags.session = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else if (VALUE_FLAGS.has(body)) {
        const next = argv[i + 1];
        if (next === undefined) throw new Error(`Missing value for --${body}`);
        flags[body] = next;
        i += 1;
      } else {
        flags[body] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function flagString(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === "string" ? value : undefined;
}

function flagBool(parsed: ParsedArgs, name: string): boolean {
  const value = parsed.flags[name];
  return value === true || value === "true" || value === "1";
}

function resolveRoot(parsed: ParsedArgs): string {
  return resolveRootDir({
    root: flagString(parsed, "root"),
    cwd: process.cwd(),
    env: process.env,
  });
}

function cmdInit(parsed: ParsedArgs): void {
  const dirArg = parsed.positional[1] ?? flagString(parsed, "root") ?? process.cwd();
  const result = initProject({ dir: dirArg, force: flagBool(parsed, "force") });
  console.log(formatInitSummary(result, parsed.positional[1]));
}

function cmdConfig(parsed: ParsedArgs): void {
  const sub = parsed.positional[1];
  if (sub !== "init") {
    throw new Error("config requires subcommand init");
  }
  const result = initPersonalConfig({ env: process.env });
  console.log(formatPersonalInitSummary(result));
}

function parseModelFlag(modelFlag: string | undefined): { modelId?: string; fake: boolean } {
  if (!modelFlag) return { fake: false };
  if (modelFlag.startsWith("fake:")) {
    return { modelId: modelFlag.slice("fake:".length), fake: true };
  }
  if (modelFlag === "fake") {
    return { modelId: "strong-a", fake: true };
  }
  return { modelId: modelFlag, fake: false };
}

function createPipeline(parsed: ParsedArgs, extraFake = false): Pipeline {
  const rootDir = resolveRoot(parsed);
  const { env } = loadEffectiveEnv({
    rootDir,
    env: process.env,
    configPath: flagString(parsed, "config"),
  });
  const fakeEnv = ["1", "true", "yes"].includes((env.LW_FAKE_MODEL ?? "").trim().toLowerCase());
  const pricingOverridePath = flagString(parsed, "pricing-override");
  const handoffTargetId = flagString(parsed, "handoff-target");
  const noHandoff = flagBool(parsed, "no-handoff") || envFlagEnabled("LW_NO_HANDOFF");
  const handoffRollback = flagString(parsed, "handoff-rollback");
  if (
    handoffRollback !== undefined &&
    !["workspace-snapshot", "git-worktree", "restore-checkpoint", "none"].includes(handoffRollback)
  ) {
    throw new Error(
      `Invalid --handoff-rollback: ${handoffRollback} (expected workspace-snapshot|git-worktree|restore-checkpoint|none)`,
    );
  }
  return new Pipeline({
    rootDir,
    env,
    fake: extraFake || fakeEnv,
    ...(pricingOverridePath ? { pricingOverridePath } : {}),
    ...(handoffTargetId ? { handoffTargetId } : {}),
    ...(noHandoff ? { handoffEnabled: false } : {}),
  });
}

function printEstimate(estimate: Awaited<ReturnType<Pipeline["estimateTask"]>>): void {
  console.log(`difficulty: ${estimate.difficulty}/5`);
  console.log(`risk: ${estimate.risk}`);
  console.log(`verifiability: ${estimate.verifiability}`);
  console.log(`expectedTurns: ${estimate.expectedTurns}`);
  console.log(`neededCapabilities: ${estimate.neededCapabilities.join(", ") || "-"}`);
  console.log(`expectedCostUsd: ${estimate.expectedCostUsd}`);
  console.log(`expectedLatencyMs: ${estimate.expectedLatencyMs}`);
  console.log(`confidence: ${estimate.confidence}`);
  console.log(`source: ${estimate.source ?? "model"}`);
  if (estimate.ranges) {
    const fmt = (range: number[] | undefined) =>
      range && range.length >= 2 ? `${range[0]}..${range[1]}` : "-";
    console.log(
      `ranges (p25-p75): costUsd=${fmt(estimate.ranges.costUsd)} turns=${fmt(estimate.ranges.turns)} latencyMs=${fmt(estimate.ranges.latencyMs)}`,
    );
  }
  console.log(`reasons: ${estimate.reasons.join("; ")}`);
}

async function cmdEstimate(parsed: ParsedArgs): Promise<void> {
  const taskPath = flagString(parsed, "task");
  if (!taskPath) throw new Error("estimate requires --task <task.yaml>");
  const pipeline = createPipeline(parsed);
  const { task, taskDir } = loadTaskFile(path.resolve(taskPath));
  const estimate = await pipeline.estimateTask(task, taskDir);
  if (flagBool(parsed, "json")) {
    console.log(JSON.stringify(estimate, null, 2));
  } else {
    console.log(`task: ${task.id} (${task.kind})`);
    printEstimate(estimate);
  }
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function formatInt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function sumModelTokens(events: TraceEvent[]): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const event of events) {
    if (event.type !== "model.called") continue;
    input += event.tokens.input;
    output += event.tokens.output;
  }
  return { input, output };
}

interface StatusTracker {
  onEvent: (event: TraceEvent) => void;
}

function createStatusTracker(options: {
  task?: TaskSpec;
  write: (line: string) => void;
}): StatusTracker {
  const { task, write } = options;
  const startedAt = Date.now();
  let turn = 0;
  let modelId = "-";
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let contextRatio: number | undefined;

  const suffix = (): string => {
    const parts: string[] = [];
    const budget = task?.budget;
    if (budget?.maxUsd !== undefined || budget?.maxTurns !== undefined) {
      const remaining: string[] = [];
      if (budget.maxUsd !== undefined) {
        remaining.push(`$${Math.max(0, budget.maxUsd - costUsd).toFixed(2)}`);
      }
      if (budget.maxTurns !== undefined) {
        remaining.push(`${Math.max(0, budget.maxTurns - turn)} 轮`);
      }
      parts.push(`budget 剩余 ${remaining.join(" / ")}`);
    }
    if (contextRatio !== undefined) {
      parts.push(`context ${contextRatio.toFixed(2)}`);
    }
    return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
  };

  const statusLine = (delta?: number): string => {
    const total = inputTokens + outputTokens;
    const deltaText = delta !== undefined ? ` (+${formatInt(delta)})` : "";
    return [
      `model ${modelId} · tokens ${formatInt(total)}${deltaText}`,
      `cost $${costUsd.toFixed(3)}`,
      formatDuration(Date.now() - startedAt),
    ].join(" · ");
  };

  const onEvent = (event: TraceEvent): void => {
    switch (event.type) {
      case "turn.started":
        turn = event.turn;
        if (event.modelId) modelId = event.modelId;
        write(`[turn ${turn}] ${statusLine()}${suffix()}`);
        break;
      case "model.called": {
        modelId = event.modelId;
        const delta = event.tokens.input + event.tokens.output;
        inputTokens += event.tokens.input;
        outputTokens += event.tokens.output;
        costUsd += event.costUsd;
        write(`  ${statusLine(delta)}${suffix()}`);
        break;
      }
      case "tool.called":
        if (event.ok) {
          write(`  → ${event.name} ok (${Math.round(event.latencyMs)}ms)`);
        } else {
          write(`  ✗ ${event.name} failed: ${event.error ?? "error"}`);
        }
        break;
      case "tool.rejected":
        write(`  ✗ tool rejected: ${event.reason}`);
        break;
      case "context.checked":
        contextRatio = event.ratio;
        write(
          `  context.checked ratio=${event.ratio.toFixed(2)} p=${event.probability.toFixed(2)}`,
        );
        break;
      case "verification.result":
        write(`  verification: ${event.pass ? "pass" : "fail"} (${event.checks.length} checks)`);
        break;
      case "escalated":
        write(`  ↑ escalated ${event.fromModelId} → ${event.toModelId}: ${event.reason}`);
        break;
      case "budget.exceeded":
        write(`  ! budget exceeded (${event.kind}): ${event.actual} > ${event.limit}`);
        break;
      case "run.finished":
        write(
          `[done] outcome ${event.outcome} · ${formatInt(inputTokens + outputTokens)} tokens · $${costUsd.toFixed(3)} · ${formatDuration(Date.now() - startedAt)}`,
        );
        break;
      default:
        break;
    }
  };

  return { onEvent };
}

function reconstructRunArgv(parsed: ParsedArgs): string[] {
  const argv: string[] = [...parsed.positional];
  for (const [name, value] of Object.entries(parsed.flags)) {
    if (name === "bg") continue;
    if (value === true) {
      argv.push(`--${name}`);
    } else if (typeof value === "string") {
      argv.push(`--${name}=${value}`);
    }
  }
  return argv;
}

async function cmdAcpDelegate(
  parsed: ParsedArgs,
  options: { command?: string; text?: string } = {},
): Promise<number> {
  const command = options.command ?? flagString(parsed, "acp") ?? process.env.LW_ACP_COMMAND;
  if (!command || command.trim().length === 0) {
    throw new Error(
      'ACP delegation requires a command: pass --acp "<agent command>" or set LW_ACP_COMMAND',
    );
  }
  const text = options.text ?? flagString(parsed, "text");
  if (text === undefined || text.trim().length === 0) {
    throw new Error('ACP delegation requires --text "<task description>"');
  }
  const timeoutRaw = flagString(parsed, "acp-timeout-ms");
  let timeoutMs = DEFAULT_ACP_TIMEOUT_MS;
  if (timeoutRaw !== undefined) {
    const parsedTimeout = Number(timeoutRaw);
    if (!Number.isInteger(parsedTimeout) || parsedTimeout <= 0) {
      throw new Error(
        `Invalid --acp-timeout-ms: ${timeoutRaw} (expected positive integer milliseconds)`,
      );
    }
    timeoutMs = parsedTimeout;
  }
  const rootDir = resolveRoot(parsed);
  const workspaceFlag = flagString(parsed, "workspace");
  const cwd = workspaceFlag ? path.resolve(workspaceFlag) : process.cwd();
  const jsonOutput = flagBool(parsed, "json");
  const controller = new AbortController();
  let interruptCount = 0;
  const onSigint = (): void => {
    interruptCount += 1;
    if (interruptCount === 1) {
      if (!jsonOutput) console.error("[acp] received SIGINT, cancelling external agent…");
      controller.abort();
    } else {
      process.exit(130);
    }
  };
  process.on("SIGINT", onSigint);
  let result: Awaited<ReturnType<typeof runAcpDelegate>>;
  try {
    result = await runAcpDelegate({
      command,
      text,
      cwd,
      rootDir,
      env: process.env,
      version: CLI_VERSION,
      kind: flagString(parsed, "kind"),
      denyPermission: flagBool(parsed, "acp-deny-permission"),
      timeoutMs,
      signal: controller.signal,
      onStatus: jsonOutput ? undefined : (line) => console.error(redactSensitiveText(line)),
      log: jsonOutput ? undefined : (line) => console.error(redactSensitiveText(line)),
    });
  } finally {
    process.off("SIGINT", onSigint);
  }
  const payload = redactSensitiveValue({
    traceId: result.traceId,
    outcome: result.outcome,
    stopReason: result.stopReason,
    answer: result.answer,
    traceFile: result.traceFile,
    resultFile: result.resultFile,
    report: result.report,
    costUsd: result.costUsd,
    latencyMs: result.latencyMs,
    turns: result.turns,
    toolCalls: result.toolCalls,
    permissions: result.permissions,
    externalAgent: result.externalAgent,
    ...(result.error ? { error: result.error } : {}),
  });
  if (jsonOutput) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    const print = (): void => {
      if (result.answer.trim().length > 0) console.log(result.answer.trimEnd());
      console.log(`outcome: ${result.outcome}`);
      console.log(`stopReason: ${result.stopReason}`);
      console.log(`traceId: ${result.traceId}`);
      console.log(`trace: ${result.traceFile}`);
      console.log(`result: ${result.resultFile}`);
      console.log(`externalAgent: ${result.externalAgent.command}`);
      if (result.externalAgent.sessionId) {
        console.log(`externalSessionId: ${result.externalAgent.sessionId}`);
      }
      console.log(`toolCalls: ${result.toolCalls.length}`);
      console.log(`permissions: ${result.permissions.length}`);
      console.log(`costUsd: ${result.costUsd}`);
      console.log(`latencyMs: ${result.latencyMs}`);
    };
    if (result.error) {
      console.error(`Error: ${redactSensitiveText(result.error)}`);
      print();
    } else {
      print();
    }
  }
  return result.outcome === "success" ? 0 : 1;
}

async function cmdRun(
  parsed: ParsedArgs,
  rawArgv?: string[],
  sessionIdOverride?: string,
): Promise<void> {
  const bgJob = isBackgroundJob(process.env);
  if (flagBool(parsed, "bg") && !bgJob) {
    const childArgv = stripBackgroundFlag(rawArgv ?? reconstructRunArgv(parsed));
    const started = startBackgroundRun({
      argv: childArgv,
      cliScript: resolveCliScript(),
      env: process.env,
      cwd: process.cwd(),
    });
    console.log(`started background session ${started.sessionId}`);
    return;
  }
  const bgSessionId = bgJob ? process.env[SESSION_ID_ENV]?.trim() || undefined : undefined;
  const resumePath = flagString(parsed, "resume");
  const taskPath = flagString(parsed, "task");
  const textFlag = flagString(parsed, "text");
  if (taskPath !== undefined && textFlag !== undefined) {
    throw new Error(
      "run accepts either --task <task.yaml> or --text <description>, not both (--task and --text are mutually exclusive)",
    );
  }
  if (resumePath !== undefined && textFlag !== undefined) {
    throw new Error("run accepts either --resume <session.json> or --text <description>, not both");
  }
  if (resumePath === undefined && taskPath === undefined && textFlag === undefined) {
    throw new Error(
      "run requires --task <task.yaml>, --text <description>, or --resume <session.json>",
    );
  }
  const maxTurnsFlag = flagString(parsed, "max-turns");
  let maxTurns: number | undefined;
  if (maxTurnsFlag !== undefined) {
    const parsedMaxTurns = Number(maxTurnsFlag);
    if (!Number.isInteger(parsedMaxTurns) || parsedMaxTurns <= 0) {
      throw new Error(`Invalid --max-turns: ${maxTurnsFlag} (expected positive integer)`);
    }
    maxTurns = parsedMaxTurns;
  }
  const modelFlag = parseModelFlag(flagString(parsed, "model"));
  const pipeline = createPipeline(parsed, modelFlag.fake);
  const reporterFlag = flagString(parsed, "reporter");
  if (reporterFlag && reporterFlag !== "auto" && reporterFlag !== "deterministic") {
    throw new Error(`Invalid --reporter: ${reporterFlag} (expected auto|deterministic)`);
  }
  const contextModeFlag = flagString(parsed, "context-mode");
  if (contextModeFlag && contextModeFlag !== "on" && contextModeFlag !== "off") {
    throw new Error(`Invalid --context-mode: ${contextModeFlag} (expected on|off)`);
  }
  const isolationFlag = flagString(parsed, "isolation");
  if (isolationFlag !== undefined && isolationFlag !== "none" && isolationFlag !== "container") {
    throw new Error(`Invalid --isolation: ${isolationFlag} (expected none|container)`);
  }
  const commandTimeoutFlag = flagString(parsed, "command-timeout-ms");
  let commandTimeoutMs: number | undefined;
  if (commandTimeoutFlag !== undefined) {
    const parsedTimeout = Number(commandTimeoutFlag);
    if (
      commandTimeoutFlag.trim() === "" ||
      !Number.isInteger(parsedTimeout) ||
      parsedTimeout <= 0
    ) {
      throw new Error(
        `Invalid --command-timeout-ms: ${commandTimeoutFlag} (expected positive integer milliseconds)`,
      );
    }
    commandTimeoutMs = parsedTimeout;
  }
  const workspaceModeFlag = flagString(parsed, "workspace-mode");
  if (
    workspaceModeFlag !== undefined &&
    workspaceModeFlag !== "copy" &&
    workspaceModeFlag !== "worktree" &&
    workspaceModeFlag !== "in-place"
  ) {
    throw new Error(
      `Invalid --workspace-mode: ${workspaceModeFlag} (expected copy|worktree|in-place)`,
    );
  }
  const workspaceMode: "copy" | "worktree" | "inPlace" | undefined =
    workspaceModeFlag === undefined
      ? undefined
      : workspaceModeFlag === "in-place"
        ? "inPlace"
        : workspaceModeFlag === "worktree"
          ? "worktree"
          : "copy";
  let textTask: ReturnType<typeof createTextTaskDir> | undefined;
  if (textFlag !== undefined) {
    textTask = createTextTaskDir({
      text: textFlag,
      kind: flagString(parsed, "kind"),
      workspaceDir: flagString(parsed, "workspace"),
    });
  }
  const jsonOutput = flagBool(parsed, "json");
  const statusEnabled = !jsonOutput;
  let statusTask = textTask?.task;
  if (!statusTask && taskPath) {
    try {
      statusTask = loadTaskFile(path.resolve(taskPath)).task;
    } catch {
      // Status display is best-effort; errors surface from pipeline.run below.
    }
  }
  // Status lines go to stderr so stdout stays machine-parseable (and clean for --json).
  const statusTracker = statusEnabled
    ? createStatusTracker({
        task: statusTask,
        write: (line) => console.error(line),
      })
    : undefined;
  const harnessIdFlag = flagString(parsed, "harness");
  if (bgSessionId) {
    writeBackgroundStatus(
      bgSessionId,
      {
        status: "running",
        pid: process.pid,
        taskId: statusTask?.id,
        modelId: modelFlag.modelId,
        harnessId: harnessIdFlag,
      },
      process.env,
    );
  }
  const runOnEvent = (event: TraceEvent): void => {
    statusTracker?.onEvent(event);
    if (!bgSessionId) return;
    if (event.type === "dispatch.decided") {
      writeBackgroundStatus(
        bgSessionId,
        {
          modelId: event.decision.modelId,
          harnessId: event.decision.harnessId,
          traceId: event.traceId,
        },
        process.env,
      );
    } else if (event.type === "turn.started") {
      writeBackgroundStatus(bgSessionId, { turns: event.turn }, process.env);
    } else if (event.type === "run.finished") {
      writeBackgroundStatus(
        bgSessionId,
        {
          turns: event.turns ?? undefined,
          costUsd: event.costUsd,
          outcome: event.outcome,
          traceId: event.traceId,
        },
        process.env,
      );
    }
  };
  let result: Awaited<ReturnType<Pipeline["run"]>> | undefined;
  try {
    result = await pipeline.run({
      taskPath: taskPath ? path.resolve(taskPath) : undefined,
      task: textTask?.task,
      taskDir: textTask?.taskDir,
      workspaceMode,
      ...(workspaceMode === "inPlace"
        ? {
            workspaceDir: flagString(parsed, "workspace")
              ? path.resolve(flagString(parsed, "workspace") as string)
              : process.cwd(),
          }
        : {}),
      resumePath: resumePath ? path.resolve(resumePath) : undefined,
      maxTurns,
      modelId: modelFlag.modelId,
      harnessId: harnessIdFlag,
      dryRun: flagBool(parsed, "dry-run"),
      noReport: flagBool(parsed, "no-report"),
      allowIrreversible: flagBool(parsed, "allow-irreversible") || flagBool(parsed, "auto"),
      reporterMode: reporterFlag as "auto" | "deterministic" | undefined,
      contextMode: contextModeFlag as "on" | "off" | undefined,
      isolationMode: isolationFlag,
      commandTimeoutMs,
      recompute: !flagBool(parsed, "no-score"),
      ...(flagString(parsed, "handoff-rollback")
        ? {
            handoffRollbackStrategy: flagString(parsed, "handoff-rollback") as
              | "workspace-snapshot"
              | "git-worktree"
              | "restore-checkpoint"
              | "none",
          }
        : {}),
      ...(flagString(parsed, "project") ? { project: flagString(parsed, "project") } : {}),
      ...(parseSessionSearchScopeFlag(parsed)
        ? { sessionScopeMode: parseSessionSearchScopeFlag(parsed) }
        : {}),
      onEvent: bgSessionId ? runOnEvent : statusTracker?.onEvent,
    });
  } catch (error) {
    if (bgSessionId) {
      writeBackgroundStatus(
        bgSessionId,
        { status: "failed", endedAt: new Date().toISOString(), error: (error as Error).message },
        process.env,
      );
    }
    throw error;
  } finally {
    if (textTask) {
      if (result) persistTextTaskDir(textTask.taskDir, result.runDir);
      fs.rmSync(textTask.taskDir, { recursive: true, force: true });
    }
  }
  if (!result) throw new Error("run failed without producing a result");
  const persistedSession = persistSession({
    result,
    ...(bgSessionId
      ? { sessionId: bgSessionId }
      : sessionIdOverride
        ? { sessionId: sessionIdOverride }
        : {}),
    ...(statusTask?.project || flagString(parsed, "project")
      ? { project: flagString(parsed, "project") ?? statusTask?.project }
      : {}),
  });
  const decisionEvent = result.events.find((e) => e.type === "dispatch.decided");
  const tokens = sumModelTokens(result.events);
  const sessionFile = path.join(result.runDir, "session.json");
  const sessionPath = fs.existsSync(sessionFile) ? sessionFile : undefined;
  let answer: string | undefined;
  try {
    const persisted = JSON.parse(fs.readFileSync(persistedSession.sessionFile, "utf8")) as {
      messages?: Parameters<typeof lastAssistantAnswer>[0];
    };
    if (persisted.messages) answer = lastAssistantAnswer(persisted.messages);
  } catch {
    // Best-effort answer extraction.
  }
  const payload = {
    traceId: result.traceId,
    outcome: result.outcome,
    turns: result.turns,
    tokens,
    costUsd: result.costUsd,
    latencyMs: result.latencyMs,
    estimate: result.estimate,
    report: result.report ?? null,
    traceFile: result.tracePath,
    ...(sessionPath ? { sessionFile: sessionPath } : {}),
    sessionId: persistedSession.id,
    sessionDir: path.dirname(persistedSession.sessionFile),
    ...(answer !== undefined ? { answer } : {}),
  };
  if (bgSessionId) {
    const dir = sessionDirFor(bgSessionId, process.env);
    fs.writeFileSync(
      path.join(dir, "result.json"),
      `${JSON.stringify(payload satisfies BackgroundResultPayload, null, 2)}\n`,
      "utf8",
    );
    writeBackgroundStatus(
      bgSessionId,
      {
        status: "completed",
        endedAt: new Date().toISOString(),
        modelId: persistedSession.modelId,
        harnessId: persistedSession.harnessId,
        turns: result.turns,
        costUsd: result.costUsd,
        outcome: result.outcome,
        traceId: result.traceId,
        pid: process.pid,
      },
      process.env,
    );
  }
  if (jsonOutput) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (answer !== undefined) {
    console.log(`answer: ${answer}`);
  }
  console.log(`traceId: ${result.traceId}`);
  console.log(`trace: ${result.tracePath}`);
  console.log(`workspace: ${result.workspaceDir}`);
  console.log(`outcome: ${result.outcome}`);
  if (bgSessionId) {
    console.log(`backgroundSession: ${bgSessionId}`);
  }
  if (decisionEvent && decisionEvent.type === "dispatch.decided") {
    console.log(
      `dispatch: ${decisionEvent.decision.modelId} × ${decisionEvent.decision.harnessId}`,
    );
  }
  console.log(`costUsd: ${result.costUsd}`);
  console.log(`turns: ${result.turns}`);
  console.log(`latencyMs: ${result.latencyMs}`);
  console.log(
    `tokens: input=${tokens.input} output=${tokens.output} total=${tokens.input + tokens.output}`,
  );
  if (sessionPath) console.log(`session: ${sessionPath}`);
  console.log(`sessionId: ${persistedSession.id}`);
  console.log(`sessionDir: ${path.dirname(persistedSession.sessionFile)}`);
  const report = result.report;
  const observedDifficulty = report?.observedDifficulty ?? result.estimate.difficulty;
  console.log(
    `预估 vs 实际: difficulty ${result.estimate.difficulty} → ${observedDifficulty}; turns ${result.estimate.expectedTurns} → ${result.turns}; cost $${result.estimate.expectedCostUsd} → $${result.costUsd}; latency ${result.estimate.expectedLatencyMs}ms → ${result.latencyMs}ms`,
  );
  if (flagBool(parsed, "dry-run")) {
    console.log("dry-run: execution skipped after estimate + dispatch");
    return;
  }
  if (report) {
    console.log(`reporter: ${report.reporter ?? "deterministic"}`);
    console.log(`observedDifficulty: ${report.observedDifficulty}/5`);
    console.log(`calibration: ${JSON.stringify(report.calibration)}`);
    console.log(`attribution: ${report.attribution.join(", ") || "-"}`);
    console.log(`recommendations: ${report.recommendations.join("; ")}`);
  }
  if (!flagBool(parsed, "no-score") && report) {
    console.log(
      `scores: ${repoPaths(pipeline.rootDir).modelsScoresPath} (${pipeline.rootDir}/data/calibration.json)`,
    );
  }
  if (result.outcome === "human") {
    console.log("blocked: irreversible task requires --allow-irreversible");
  }
}

function printResultSummary(result: BackgroundResultPayload): void {
  console.log(`sessionId: ${result.sessionId}`);
  console.log(`traceId: ${result.traceId}`);
  console.log(`outcome: ${result.outcome}`);
  console.log(`turns: ${result.turns}`);
  console.log(`costUsd: ${result.costUsd}`);
  console.log(`latencyMs: ${result.latencyMs}`);
  console.log(
    `tokens: input=${result.tokens.input} output=${result.tokens.output} total=${result.tokens.input + result.tokens.output}`,
  );
  console.log(`trace: ${result.traceFile}`);
  console.log(`sessionDir: ${result.sessionDir}`);
  if (result.sessionFile) console.log(`session: ${result.sessionFile}`);
}

function cpuElapsedText(entry: {
  status: string;
  startedAt?: string;
  endedAt?: string;
  updatedAt?: string;
}): string {
  return formatElapsed(elapsedMsFor(entry));
}

function cmdPs(): void {
  const entries = listBackgroundSessions(process.env);
  if (entries.length === 0) {
    console.log(
      `No background sessions found (looked in ${sessionsDir(process.env)}). Run \`likewater run --task <task.yaml> --bg\` to start one.`,
    );
    return;
  }
  const headers = ["id", "status", "pid", "elapsed", "task", "turns", "costUsd", "outcome"];
  const rows = entries.map((entry) => {
    const alive = entry.status === "running" && isProcessAlive(entry.pid);
    const statusText =
      entry.status === "running" && !alive
        ? "running?"
        : formatSessionStatus(entry.status, entry.pauseReason);
    return [
      entry.id,
      statusText,
      entry.pid !== undefined ? String(entry.pid) : "-",
      cpuElapsedText(entry),
      entry.taskId,
      String(entry.turns),
      `$${(entry.costUsd ?? 0).toFixed(4)}`,
      entry.outcome ?? "-",
    ];
  });
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const formatRow = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join("  ")
      .trimEnd();
  console.log(formatRow(headers));
  for (const row of rows) console.log(formatRow(row));
}

function cmdStatus(parsed: ParsedArgs): number {
  const id = parsed.positional[1];
  if (!id) throw new Error("status requires <id>");
  const dir = sessionDirFor(id, process.env);
  if (!fs.existsSync(dir)) {
    console.log(`Session not found: ${id}`);
    return 1;
  }
  const status = readBackgroundStatus(id, process.env);
  const result = readBackgroundResult(id, process.env);
  if (!status && !result) {
    const session = findSession(id, process.env);
    if (!session) {
      console.log(`Session not found: ${id}`);
      return 1;
    }
    console.log(`id: ${session.id}`);
    console.log(`status: ${session.status}`);
    console.log(`outcome: ${session.outcome ?? "-"}`);
    console.log(`taskId: ${session.taskId}`);
    console.log(`turns: ${session.turns}`);
    console.log(`costUsd: ${session.costUsd}`);
    return 0;
  }
  const effectiveStatus = status?.status ?? (result?.outcome ? "completed" : "unknown");
  console.log(`id: ${id}`);
  console.log(`status: ${effectiveStatus}`);
  if (status?.pid !== undefined) {
    console.log(`pid: ${status.pid}${isProcessAlive(status.pid) ? "" : " (not running)"}`);
  }
  if (status?.startedAt) console.log(`startedAt: ${status.startedAt}`);
  if (status?.updatedAt) console.log(`updatedAt: ${status.updatedAt}`);
  if (status?.endedAt) console.log(`endedAt: ${status.endedAt}`);
  console.log(`elapsed: ${cpuElapsedText({ ...status, status: effectiveStatus })}`);
  const taskId = status?.taskId ?? "-";
  console.log(`taskId: ${taskId}`);
  if (status?.modelId) console.log(`modelId: ${status.modelId}`);
  if (status?.harnessId) console.log(`harnessId: ${status.harnessId}`);
  console.log(`turns: ${result?.turns ?? status?.turns ?? 0}`);
  console.log(`costUsd: ${result?.costUsd ?? status?.costUsd ?? 0}`);
  console.log(`outcome: ${result?.outcome ?? status?.outcome ?? "-"}`);
  if (status?.traceId ?? result?.traceId) {
    console.log(`traceId: ${result?.traceId ?? status?.traceId}`);
  }
  if (status?.error) console.log(`error: ${status.error}`);
  if (status?.logFile) console.log(`log: ${status.logFile}`);
  if (result) console.log(`resultFile: ${path.join(dir, "result.json")}`);
  return 0;
}

async function cmdAttach(parsed: ParsedArgs): Promise<number> {
  const id = parsed.positional[1];
  if (!id) throw new Error("attach requires <id>");
  const dir = sessionDirFor(id, process.env);
  if (!fs.existsSync(dir)) {
    console.log(`Session not found: ${id}`);
    return 1;
  }
  const logFile = path.join(dir, "run.log");
  let logOffset = 0;
  const flushLog = (): void => {
    if (!fs.existsSync(logFile)) return;
    const { text, offset } = readLogFrom(logFile, logOffset);
    if (text) {
      const safeText = redactSensitiveText(text);
      process.stdout.write(safeText.endsWith("\n") ? safeText : `${safeText}\n`);
    }
    logOffset = offset;
  };
  const printOutcome = (): void => {
    flushLog();
    const result = readBackgroundResult(id, process.env);
    const status = readBackgroundStatus(id, process.env);
    console.log("");
    if (result) {
      console.log(`--- result (${id}) ---`);
      printResultSummary(result);
    } else if (status) {
      console.log(
        `session ${id} status: ${status.status}${status.error ? ` (${status.error})` : ""}`,
      );
    } else {
      console.log(`session ${id} finished (no result.json found)`);
    }
  };
  const initialStatus = readBackgroundStatus(id, process.env);
  if (initialStatus?.status !== "running") {
    const result = readBackgroundResult(id, process.env);
    if (result) {
      flushLog();
      printResultSummary(result);
      return result.outcome === "success" ? 0 : 0;
    }
    if (initialStatus) {
      console.log(`session ${id} is not running (status: ${initialStatus.status})`);
      return initialStatus.status === "completed" ? 0 : 1;
    }
    console.log(`session ${id} has no background status or result.`);
    return 1;
  }
  // Follow until the status leaves "running" (or the process dies).
  const pollMs = 100;
  const maxWaitMs = Number(process.env.LW_ATTACH_TIMEOUT_MS ?? "") || 120_000;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    flushLog();
    const status = readBackgroundStatus(id, process.env);
    if (!status) break;
    if (status.status !== "running") break;
    if (!isProcessAlive(status.pid)) {
      // Give the child a brief moment to flush its final status/result.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const settled = readBackgroundStatus(id, process.env);
      if (settled?.status !== "running") break;
      writeBackgroundStatus(
        id,
        {
          status: "failed",
          endedAt: new Date().toISOString(),
          error: "process exited unexpectedly",
        },
        process.env,
      );
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  printOutcome();
  return 0;
}

async function cmdStop(parsed: ParsedArgs): Promise<number> {
  const id = parsed.positional[1];
  if (!id) throw new Error("stop requires <id>");
  const outcome = await stopBackgroundSession(id, process.env);
  console.log(outcome.message);
  if (outcome.stopped) return 0;
  if (outcome.notRunning) return 0;
  return 1;
}

function cmdScoreRecompute(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  const from = flagString(parsed, "from");
  const result = recomputeScores(rootDir, {
    reportsPath: from ? path.resolve(from) : undefined,
  });
  console.log(`scores: ${result.scoresPath} (${result.scores.entries.length} entries)`);
  console.log(
    `calibration: ${result.calibrationPath} (${Object.keys(result.calibration.kinds).length} kinds)`,
  );
  console.log(
    `observed-latency: ${result.observedLatencyPath} (${Object.keys(result.observedLatency.models).length} models)`,
  );
}

function cmdScoreShow(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  let scores = loadModelScores(rootDir);
  if (!scores) {
    recomputeScores(rootDir);
    scores = loadModelScores(rootDir);
  }
  if (!scores) {
    console.log("No scores available.");
    return;
  }
  const classFilter = flagString(parsed, "task-class");
  const entries = scores.entries.filter((e) => !classFilter || e.taskClass === classFilter);
  console.log(
    "model       taskClass     static  measured                samples  w_meas  blended  source",
  );
  for (const e of entries) {
    const staticText = e.static ? e.static.value.toFixed(3) : "-";
    const measuredText = e.measured
      ? `${(e.measured.successRate * 100).toFixed(1)}% (first-pass ${(e.measured.firstPassRate * 100).toFixed(1)}%)`
      : "-";
    console.log(
      [
        e.modelId.padEnd(11),
        e.taskClass.padEnd(13),
        staticText.padStart(6),
        measuredText.padEnd(23),
        String(e.measured?.samples ?? 0).padStart(7),
        e.weightMeasured.toFixed(3).padStart(7),
        e.blended.toFixed(4).padStart(8),
        e.source,
      ].join("  "),
    );
  }
}

function cmdCalibrationShow(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  let calibration = loadCalibration(rootDir);
  if (!calibration && fs.existsSync(repoPaths(rootDir).reportsJsonl)) {
    recomputeScores(rootDir);
    calibration = loadCalibration(rootDir);
  }
  if (!calibration || Object.keys(calibration.kinds).length === 0) {
    console.log("No calibration data yet (run some tasks first).");
  } else {
    const kindFilter = flagString(parsed, "kind");
    const kinds = Object.entries(calibration.kinds).filter(
      ([kind]) => !kindFilter || kind === kindFilter,
    );
    console.log("kind          samples  meanDifficultyError  meanCostRatio  meanLatencyRatio");
    for (const [kind, stats] of kinds) {
      console.log(
        [
          kind.padEnd(13),
          String(stats.samples).padStart(7),
          stats.meanDifficultyError.toFixed(3).padStart(20),
          stats.meanCostRatio.toFixed(3).padStart(14),
          stats.meanLatencyRatio.toFixed(3).padStart(17),
        ].join("  "),
      );
    }
  }

  // Observed latency backfill summary (from traces).
  const observed = loadObservedLatency(rootDir);
  if (observed && Object.keys(observed.models).length > 0) {
    console.log("");
    console.log("observed latency p95 (from traces):");
    console.log("model                   samples  p95LatencyMs  meanLatencyMs  source");
    for (const entry of Object.values(observed.models)) {
      console.log(
        [
          entry.modelId.padEnd(22),
          String(entry.samples).padStart(7),
          entry.p95LatencyMs.toFixed(2).padStart(12),
          entry.meanLatencyMs.toFixed(2).padStart(13),
          entry.source,
        ].join("  "),
      );
    }
  }
}

function cmdCalibrationRefresh(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  const result = refreshObservedLatency(rootDir);
  console.log(
    `observed-latency: ${result.path} (${Object.keys(result.file.models).length} models)`,
  );
  for (const entry of Object.values(result.file.models)) {
    console.log(
      `  ${entry.modelId}: samples=${entry.samples} p95=${entry.p95LatencyMs}ms mean=${entry.meanLatencyMs}ms`,
    );
  }
  if (Object.keys(result.file.models).length === 0) {
    console.log("  No model.called latency samples found in traces yet.");
  }
}

function sourceLabel(sources: CredentialSource[]): string {
  return sources.length > 0 ? sources.join(" + ") : "-";
}

function cmdModelsList(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  const effective = loadEffectiveEnv({
    rootDir,
    env: process.env,
    configPath: flagString(parsed, "config"),
  });
  const loaded = loadModelsConfigWithOverrides(path.join(rootDir, "models", "models.yaml"), {
    rootDir,
    ...(flagString(parsed, "pricing-override")
      ? { overridePath: flagString(parsed, "pricing-override") as string }
      : {}),
  });
  const config = loaded.config;
  const observed = loadObservedLatency(rootDir);
  const now = new Date();
  const headers = [
    "id",
    "tier",
    "provider",
    "model",
    "credentials",
    "missing env",
    "source",
    "latencyP95Ms",
    "observedP95Ms",
    "pricing",
  ];
  const rows = config.models.map((model) => {
    const availability = getModelAvailability(model, effective.env);
    const sources = credentialSourcesForModel(
      {
        baseUrlEnv: availability.baseUrlEnv,
        apiKeyEnv: availability.apiKeyEnv,
      },
      effective,
    );
    const latency = resolveModelLatency(model, observed);
    const observedEntry = observed?.models[model.id];
    const pricing = resolveEffectivePricing(model, {
      now,
      ...(loaded.override ? { overrideVersion: loaded.override.fileHash } : {}),
    });
    const pricingLabel = [
      pricing.version,
      pricing.source === "override-file" ? "override" : "base",
      pricing.nightDiscountApplied ? `night×${pricing.nightDiscountFactor}` : undefined,
      `$${pricing.costPerMTok.in}/$${pricing.costPerMTok.out}`,
    ]
      .filter(Boolean)
      .join(" ");
    return [
      model.id,
      model.tier ?? "-",
      model.provider,
      model.model,
      availability.available ? "ready" : "missing",
      availability.available ? "-" : availability.missingEnv.join(", "),
      sourceLabel(sources),
      `${latency.latencyP95Ms}${latency.source === "observed" ? "*" : ""}`,
      observedEntry
        ? `${observedEntry.p95LatencyMs} (n=${observedEntry.samples}${observedEntry.samples >= (observed?.minSamples ?? 3) ? "" : ", static fallback"})`
        : "-",
      pricingLabel,
    ];
  });
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const formatRow = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join("  ")
      .trimEnd();
  console.log(formatRow(headers));
  for (const row of rows) console.log(formatRow(row));
}

function cmdModelsRefresh(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  const modelsPath = path.join(rootDir, "models", "models.yaml");
  const baseConfig = loadModelsConfig(modelsPath);
  const overridePathFlag = flagString(parsed, "pricing-override");
  const overridePath = overridePathFlag
    ? path.resolve(overridePathFlag)
    : repoPaths(rootDir).pricingOverridePath;

  // 1) Observed latency backfill from traces (always).
  const latencyResult = refreshObservedLatency(rootDir);
  console.log(
    `observed-latency: ${latencyResult.path} (${Object.keys(latencyResult.file.models).length} models)`,
  );

  // 2) Pricing override: explicit file (validate) or generated models.yaml snapshot.
  const explicitPricing = overridePathFlag !== undefined;
  if (explicitPricing) {
    const loadedOverride = loadPricingOverrideForRoot(rootDir, overridePath);
    if (!loadedOverride) {
      throw new Error(`Pricing override file not found: ${overridePath}`);
    }
    const applied = applyPricingOverrideToConfig(baseConfig, loadedOverride);
    console.log(`pricing-override: ${overridePath} (valid, version=${loadedOverride.fileHash})`);
    console.log(
      `pricing-override models: ${Object.keys(loadedOverride.models).join(", ") || "(none)"}`,
    );
    console.log(
      `effective models: ${applied.models.map((model) => `${model.id}=${resolveEffectivePricing(model).version}`).join(", ")}`,
    );
    return;
  }

  const version = flagString(parsed, "pricing-version") ?? `manual-${new Date().toISOString()}`;
  const override = buildPricingOverride({
    models: baseConfig.models,
    version,
    updatedAt: new Date().toISOString(),
    source: "models.yaml",
  });
  fs.mkdirSync(path.dirname(overridePath), { recursive: true });
  fs.writeFileSync(overridePath, serializePricingOverride(override), "utf8");
  console.log(`pricing-override: ${overridePath} (generated from models.yaml, version=${version})`);
  if (flagBool(parsed, "from-traces")) {
    console.log(
      "  note: --from-traces refreshes observed latency; pricing override mirrors models.yaml",
    );
  }
}

function cmdHarnessList(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  const harnessDir = path.join(rootDir, "harnesses");
  const library = new HarnessLibrary({
    dir: harnessDir,
    create: false,
    extraToolNames: loadCustomTools(rootDir).map((def) => def.name),
  });
  const entries = library.list();
  console.log(`root: ${rootDir}`);
  console.log(`harnesses: ${harnessDir}`);
  if (entries.length === 0) {
    console.log(`No harnesses found in ${harnessDir} (root=${rootDir})`);
    if (
      rootDir === path.resolve(process.cwd()) &&
      !fs.existsSync(path.join(rootDir, "models", "models.yaml"))
    ) {
      console.log(
        "Hint: run from a LikeWater repo root, pass --root <dir>, or set LW_ROOT to select the config root.",
      );
    }
    return;
  }
  console.log("id                 version  level   createdBy  target");
  for (const entry of entries) {
    const target = entry.target ? JSON.stringify(entry.target) : "-";
    console.log(
      [
        entry.id.padEnd(18),
        String(entry.version).padStart(7),
        entry.level.padEnd(7),
        entry.createdBy.padEnd(10),
        target,
      ].join("  "),
    );
  }
}

function cmdHarnessShow(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  const idRef = parsed.positional[2];
  if (!idRef) throw new Error("harness show requires <id or id@version>");
  const library = new HarnessLibrary({
    dir: path.join(rootDir, "harnesses"),
    extraToolNames: loadCustomTools(rootDir).map((def) => def.name),
  });
  const compiled = library.load(idRef);
  console.log(dumpYaml(compiled.spec).trimEnd());
  console.log(`\n# compiled slots: ${compiled.slots.join(", ")}`);
  console.log(`# allowed tools: ${compiled.allowedTools.join(", ") || "(none)"}`);
}

async function cmdHarnessTune(parsed: ParsedArgs): Promise<void> {
  const rootDir = resolveRoot(parsed);
  const harnessId = parsed.positional[2];
  if (!harnessId) throw new Error("harness tune requires <harnessId>");
  const proposal = await proposeHarnessTuning({ rootDir, harnessId });
  console.log(`harness: ${proposal.harnessId}`);
  console.log(`baseVersion: ${proposal.baseVersion}`);
  console.log(`changed: ${proposal.changed}`);
  console.log(`reasons: ${proposal.reasons.join(", ")}`);
  console.log(`savedVersion: ${proposal.savedVersion ?? "-"}`);
}

async function cmdEvalRun(parsed: ParsedArgs): Promise<void> {
  const matrixPath = flagString(parsed, "matrix");
  const outDir = flagString(parsed, "out");
  if (!matrixPath) throw new Error("eval run requires --matrix <matrix.yaml>");
  if (!outDir) throw new Error("eval run requires --out <dir>");
  const rootDir = resolveRoot(parsed);
  const { env } = loadEffectiveEnv({
    rootDir,
    env: process.env,
    configPath: flagString(parsed, "config"),
  });
  const fakeEnv = ["1", "true", "yes"].includes((env.LW_FAKE_MODEL ?? "").trim().toLowerCase());
  const maxUsdFlag = flagString(parsed, "max-usd");
  let maxUsd: number | undefined;
  if (maxUsdFlag !== undefined) {
    const parsedMaxUsd = Number(maxUsdFlag);
    if (maxUsdFlag.trim() === "" || !Number.isFinite(parsedMaxUsd) || parsedMaxUsd < 0) {
      throw new Error(`Invalid --max-usd: ${maxUsdFlag} (expected non-negative number)`);
    }
    maxUsd = parsedMaxUsd;
  }
  const matrix = loadMatrix(path.resolve(matrixPath));
  console.log(
    `Running matrix: taskset=${matrix.taskset} models=[${matrix.models.join(", ")}] harnesses=[${matrix.harnesses.join(", ")}] repeats=${matrix.repeats} mode=${fakeEnv ? "fake" : "live"}${maxUsd !== undefined ? ` maxUsd=$${maxUsd}` : ""}`,
  );
  const result = await runMatrix({
    rootDir,
    matrix,
    outDir: path.resolve(outDir),
    env,
    fake: fakeEnv,
    ...(maxUsd !== undefined ? { maxUsd } : {}),
    onRun: (row) => {
      console.log(
        `  ${row.taskId} ${row.modelId}×${row.harnessId} r${row.repeat}: ${row.outcome} turns=${row.turns} cost=$${row.costUsd.toFixed(6)}`,
      );
    },
  });
  console.log("");
  console.log(formatMatrixConsole(result.report));
  console.log("");
  console.log(`source: ${result.report.source}`);
  if (result.report.costGuard.budgetExceeded) {
    console.log(
      `cost guard: budget exceeded (maxUsd=$${result.report.costGuard.maxUsd}, spent=$${result.report.costGuard.spentUsd.toFixed(6)}, skippedRuns=${result.report.costGuard.skippedRuns})${result.report.costGuard.reason ? ` — ${result.report.costGuard.reason}` : ""}`,
    );
  } else if (result.report.costGuard.maxUsd !== null) {
    console.log(
      `cost guard: within budget (maxUsd=$${result.report.costGuard.maxUsd}, spent=$${result.report.costGuard.spentUsd.toFixed(6)})`,
    );
  }
  console.log(`report.json: ${result.reportJsonPath}`);
  console.log(`report.md:   ${result.reportMdPath}`);
}

function cmdStats(parsed: ParsedArgs): void {
  const byRaw = flagString(parsed, "by") ?? "model";
  if (byRaw !== "model" && byRaw !== "kind" && byRaw !== "day") {
    throw new Error(`Invalid --by value: ${byRaw} (expected model|kind|day)`);
  }
  const by: StatsGroupBy = byRaw;
  const rootDir = resolveRoot(parsed);
  const since = flagString(parsed, "since");
  const payload = buildStats({ rootDir, by, since });
  if (payload.totals.runs === 0) {
    if (flagBool(parsed, "json")) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log("No runs found.");
    }
    return;
  }
  if (flagBool(parsed, "json")) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(formatStatsTable(payload));
  }
}

function cmdReplay(parsed: ParsedArgs): void {
  const tracePath = flagString(parsed, "trace");
  if (!tracePath) throw new Error("replay requires --trace <trace.jsonl>");
  const events = readTrace(path.resolve(tracePath));
  console.log(
    redactSensitiveText(`Trace replay: ${path.resolve(tracePath)} (${events.length} events)`),
  );
  console.log(redactSensitiveText(summarizeTrace(events)));
  const finished = [...events].reverse().find((e) => e.type === "run.finished");
  const report = [...events].reverse().find((e) => e.type === "report.produced");
  console.log("");
  console.log(`total model cost: $${traceCost(events).toFixed(6)}`);
  if (finished && finished.type === "run.finished") {
    console.log(
      `outcome: ${finished.outcome} latencyMs=${finished.latencyMs} turns=${finished.turns ?? 0}`,
    );
  }
  if (report && report.type === "report.produced") {
    console.log(`observedDifficulty: ${report.report.observedDifficulty}/5`);
    console.log(`attribution: ${report.report.attribution.join(", ") || "-"}`);
  }
}

function cmdToolsList(parsed: ParsedArgs): void {
  const rootDir = resolveRoot(parsed);
  const tools = loadCustomTools(rootDir);
  if (tools.length === 0) {
    console.log("No custom tools defined in tools/.");
    return;
  }
  console.log("name                timeoutMs  maxOutputBytes  description");
  for (const tool of tools) {
    console.log(
      [
        tool.name.padEnd(18),
        String(tool.timeoutMs).padStart(9),
        String(tool.maxOutputBytes).padStart(15),
        tool.description,
      ].join("  "),
    );
  }
}

function cmdSessionsList(parsed: ParsedArgs): void {
  void parsed;
  const sessions = listSessionMetadata(process.env);
  if (sessions.length === 0) {
    console.log(
      `No sessions stored yet (looked in ${sessionsDir(process.env)}). Run \`likewater run --task <task.yaml>\` first.`,
    );
    return;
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
  console.log(formatRow(headers));
  for (const row of rows) console.log(formatRow(row));
}

function renderSessionSummary(session: SessionMetadata): string | undefined {
  // Prefer a stored report.json so the readable summary can be regenerated on the fly
  // from structured data; fall back to the persisted summary.md.
  if (session.reportFile && fs.existsSync(session.reportFile)) {
    try {
      const report = ExecutionReportSchema.parse(
        JSON.parse(fs.readFileSync(session.reportFile, "utf8")),
      );
      let tokens: { input: number; output: number; total?: number } | undefined;
      const tracePath = path.join(path.dirname(session.summaryFile), "trace.jsonl");
      if (fs.existsSync(tracePath)) {
        try {
          let input = 0;
          let output = 0;
          let saw = false;
          for (const event of readTrace(tracePath)) {
            if (event.type !== "model.called") continue;
            saw = true;
            input += event.tokens.input;
            output += event.tokens.output;
          }
          if (saw) tokens = { input, output, total: input + output };
        } catch {
          tokens = undefined;
        }
      }
      return formatReportSummary(report, {
        traceId: session.traceId,
        traceFile: session.traceFile,
        tokens,
      });
    } catch {
      // Fall through to the stored summary file.
    }
  }
  if (fs.existsSync(session.summaryFile)) {
    return fs.readFileSync(session.summaryFile, "utf8").trimEnd();
  }
  return undefined;
}

function cmdSessionsShow(parsed: ParsedArgs, idArg?: string): void {
  const id = idArg ?? parsed.positional[2];
  if (!id) throw new Error("sessions show requires <id>");
  const session = findSession(id, process.env);
  if (!session) throw new Error(`Session not found: ${id}`);
  console.log(`id: ${session.id}`);
  console.log(`traceId: ${session.traceId}`);
  console.log(`taskId: ${session.taskId}`);
  console.log(`status: ${formatSessionStatus(session.status, session.pauseReason)}`);
  console.log(`outcome: ${session.outcome ?? "-"}`);
  console.log(`modelId: ${session.modelId}`);
  console.log(`harnessId: ${session.harnessId}`);
  console.log(`turns: ${session.turns}`);
  console.log(`costUsd: ${session.costUsd}`);
  console.log(`createdAt: ${session.createdAt}`);
  console.log(`updatedAt: ${session.updatedAt}`);
  console.log(`trace: ${session.traceFile}`);
  console.log(`workspace: ${session.workspaceDir}`);
  if (session.workspaceOrigin) {
    console.log(`workspaceMode: ${session.workspaceOrigin.mode}`);
    if (session.workspaceOrigin.originWorkspaceDir) {
      console.log(`workspaceOrigin: ${session.workspaceOrigin.originWorkspaceDir}`);
    }
    if (session.workspaceOrigin.baseCommit) {
      console.log(`baseCommit: ${session.workspaceOrigin.baseCommit}`);
    }
    if (session.workspaceOrigin.baseSnapshot) {
      console.log(`baseSnapshot: ${session.workspaceOrigin.baseSnapshot}`);
    }
    if (session.workspaceOrigin.sourceWorkspaceDir) {
      console.log(`sourceWorkspaceDir: ${session.workspaceOrigin.sourceWorkspaceDir}`);
    }
    if (session.workspaceOrigin.sourceDirty !== undefined) {
      console.log(`sourceDirty: ${session.workspaceOrigin.sourceDirty}`);
    }
  }
  console.log(`sessionFile: ${session.sessionFile}`);
  if (session.reportFile) console.log(`reportFile: ${session.reportFile}`);
  console.log(`summaryFile: ${session.summaryFile}`);
  console.log("");
  const summary = renderSessionSummary(session);
  if (summary) {
    console.log(redactSensitiveText(summary));
  } else {
    console.log("(summary.md not found)");
  }
}

async function cmdFork(parsed: ParsedArgs): Promise<void> {
  const id = parsed.positional[1];
  if (!id) throw new Error("fork requires <sessionId>");
  const session = findSession(id, process.env);
  if (!session) throw new Error(`Session not found: ${id}`);
  if (!fs.existsSync(session.sessionFile)) {
    throw new Error(`Session file not found: ${session.sessionFile}`);
  }
  const source = SessionStateSchema.parse(JSON.parse(fs.readFileSync(session.sessionFile, "utf8")));
  const atFlag = flagString(parsed, "at");
  let atTurn: number | undefined;
  if (atFlag !== undefined) {
    const parsedAt = Number(atFlag);
    if (!Number.isInteger(parsedAt) || parsedAt < 0) {
      throw new Error(`Invalid --at: ${atFlag} (expected non-negative integer)`);
    }
    atTurn = parsedAt;
  }
  const modelRaw = flagString(parsed, "model");
  const modelFlag = parseModelFlag(modelRaw);
  const harnessIdFlag = flagString(parsed, "harness");
  const rootDir = resolveRoot(parsed);
  const fork = createForkSession({
    source,
    sourceId: session.id,
    rootDir,
    env: loadEffectiveEnv({
      rootDir,
      env: process.env,
      configPath: flagString(parsed, "config"),
    }).env,
    atTurn,
    modelId: modelFlag.modelId,
    harnessId: harnessIdFlag,
    text: flagString(parsed, "text"),
  });
  if (fork.clamped) {
    console.error(
      `--at ${fork.clamped.requested} out of range; clamped to ${fork.clamped.effective} (available turns: ${fork.clamped.available})`,
    );
  }
  const flags: Record<string, string | boolean> = { resume: fork.sessionFile };
  for (const name of [
    "json",
    "dry-run",
    "no-report",
    "no-score",
    "reporter",
    "context-mode",
    "allow-irreversible",
    "config",
  ]) {
    const value = parsed.flags[name];
    if (value !== undefined) flags[name] = value;
  }
  if (modelRaw !== undefined) flags.model = modelRaw;
  await cmdRun({ positional: ["run"], flags }, undefined, fork.id);
  if (!flagBool(parsed, "json")) {
    console.log(`forkedFrom: ${session.id}`);
    console.log(`forkedAtTurn: ${fork.session.turns}`);
  }
}

async function cmdBtw(parsed: ParsedArgs): Promise<void> {
  const id = parsed.positional[1];
  if (!id) throw new Error('btw requires <sessionId> and "<question>"');
  const question = parsed.positional.slice(2).join(" ").trim();
  if (!question)
    throw new Error('btw requires a non-empty question: likewater btw <sessionId> "<question>"');
  const rootDir = resolveRoot(parsed);
  const modelFlag = parseModelFlag(flagString(parsed, "model"));
  const record = await runBtw({
    sessionId: id,
    question,
    rootDir,
    env: process.env,
    modelId: modelFlag.modelId,
  });
  if (flagBool(parsed, "json")) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    console.log(record.answer);
  }
}

function parseSessionSearchScopeFlag(parsed: ParsedArgs): "workspace" | "all" | undefined {
  const raw = flagString(parsed, "scope")?.trim().toLowerCase();
  if (raw === undefined) return undefined;
  if (raw === "workspace" || raw === "all") return raw;
  throw new Error(`Invalid --scope: ${raw} (expected workspace|all)`);
}

function sessionSearchScopeFromCli(
  parsed: ParsedArgs,
  mode: "workspace" | "all" | undefined,
  project?: string,
) {
  const workspacePaths: string[] = [];
  const cwd = process.cwd();
  workspacePaths.push(cwd);
  const explicitProject = project ?? flagString(parsed, "project");
  return buildSessionQueryScope({
    ...(mode ? { mode } : {}),
    workspacePaths,
    ...(explicitProject ? { explicitProject } : {}),
    mainWorkspace: cwd,
  });
}

async function cmdSessionsSearch(parsed: ParsedArgs): Promise<number> {
  const query = parsed.positional.slice(2).join(" ").trim();
  if (!query) throw new Error("sessions search requires <query>");
  const rootDir = resolveRoot(parsed);
  const config = resolveSessionSearchConfig(rootDir, process.env);
  const service = new SessionSearchService({ rootDir, env: process.env });
  const flagScope = parseSessionSearchScopeFlag(parsed);
  const explicitScope = parsed.flags.scope !== undefined;
  // Explicit CLI --scope overrides config; otherwise config scope applies (default workspace).
  const mode: "workspace" | "all" = flagScope ?? config.scope;
  const limitRaw = flagString(parsed, "limit");
  let limit: number | undefined;
  if (limitRaw !== undefined) {
    const parsedLimit = Number(limitRaw);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      throw new Error(`Invalid --limit: ${limitRaw} (expected positive integer)`);
    }
    limit = parsedLimit;
  }
  const fieldsRaw = flagString(parsed, "field") ?? flagString(parsed, "fields");
  let fields: SessionSearchField[] | undefined;
  if (fieldsRaw !== undefined) {
    const parsedFields: SessionSearchField[] = [];
    for (const part of fieldsRaw.split(",")) {
      const field = normalizeSearchField(part);
      if (!field) throw new Error(`Invalid --field: ${part}`);
      parsedFields.push(field);
    }
    fields = parsedFields;
  }
  const scope = sessionSearchScopeFromCli(parsed, mode);
  // One-shot CLI: finish the incremental index synchronously before searching so
  // the process never exits with an unref'd timer still pending.
  service.runSync();
  let response: Awaited<ReturnType<SessionSearchService["search"]>>;
  try {
    response = await service.search({
      query,
      ...(limit !== undefined ? { limit } : {}),
      ...(fields ? { fields } : {}),
      ...(flagString(parsed, "since") ? { since: flagString(parsed, "since") as string } : {}),
      ...(flagString(parsed, "until") ? { until: flagString(parsed, "until") as string } : {}),
      ...(flagString(parsed, "outcome")
        ? { outcome: flagString(parsed, "outcome") as string }
        : {}),
      ...(flagString(parsed, "status") ? { status: flagString(parsed, "status") as string } : {}),
      ...(flagString(parsed, "model") ? { model: flagString(parsed, "model") as string } : {}),
      ...(flagString(parsed, "harness")
        ? { harness: flagString(parsed, "harness") as string }
        : {}),
      scope,
      waitForIndex: true,
    });
  } finally {
    service.close();
  }
  void explicitScope;
  if (flagBool(parsed, "json")) {
    console.log(JSON.stringify(response, null, 2));
    return 0;
  }
  if (response.results.length === 0) {
    const note = response.complete ? "" : " (index still building; retry shortly)";
    console.log(`No sessions matched "${query}" in scope ${response.scope}${note}.`);
    return 0;
  }
  console.log(
    `Found ${response.totalMatches} matching session(s) for "${query}" (scope ${response.scope}${response.hasMore ? `, showing top ${response.results.length}` : ""}):`,
  );
  for (let i = 0; i < response.results.length; i += 1) {
    const hit = response.results[i]!;
    console.log("");
    console.log(
      `${i + 1}. ${hit.sessionId}  score=${hit.score}  outcome=${hit.outcome ?? "-"}  status=${hit.status ?? "-"}`,
    );
    if (hit.taskId) console.log(`   task: ${hit.taskId}`);
    if (hit.updatedAt) console.log(`   updated: ${hit.updatedAt}`);
    console.log(`   fields: ${hit.fields.join(", ")}`);
    console.log(`   snippet: ${hit.marked}`);
    if (hit.modelId || hit.harnessId) {
      console.log(`   model: ${hit.modelId ?? "-"}  harness: ${hit.harnessId ?? "-"}`);
    }
  }
  if (response.hasMore) {
    console.log("");
    console.log("(more matches exist; narrow the query or add --since/--outcome/--field/--limit)");
  }
  return 0;
}

function cmdSessionsIndex(parsed: ParsedArgs): number {
  const rootDir = resolveRoot(parsed);
  const service = new SessionSearchService({ rootDir, env: process.env });
  const rebuild = flagBool(parsed, "rebuild") || flagString(parsed, "rebuild") === "true";
  const statsOnly = flagBool(parsed, "stats");
  const project = flagString(parsed, "project");
  const stats =
    statsOnly && !rebuild
      ? service.getStats({ sync: true, project })
      : service.runSync({ rebuild, ...(project ? { project } : {}) });
  service.close();
  if (flagBool(parsed, "json")) {
    console.log(JSON.stringify(stats, null, 2));
    return 0;
  }
  console.log(`sessions: ${stats.totalSessions}`);
  console.log(`indexed: ${stats.indexed}`);
  console.log(`skipped: ${stats.skipped}`);
  console.log(`removed: ${stats.removed}`);
  console.log(`errors: ${stats.errors}`);
  console.log(`docs: ${stats.docs}`);
  console.log(`dbBytes: ${stats.dbBytes}`);
  console.log(`rebuilt: ${stats.rebuilt}`);
  console.log(`elapsedMs: ${stats.elapsedMs}`);
  if (stats.errorDetails && stats.errorDetails.length > 0) {
    console.log("issues:");
    for (const issue of stats.errorDetails.slice(0, 20)) {
      console.log(`  - ${issue.sessionId ? `${issue.sessionId}: ` : ""}${issue.reason}`);
    }
  }
  return 0;
}

async function cmdSessionsResume(parsed: ParsedArgs): Promise<void> {
  const id = parsed.positional[2];
  if (!id) throw new Error("sessions resume requires <id>");
  const session = findSession(id, process.env);
  if (!session) throw new Error(`Session not found: ${id}`);
  const sessionFile = session.sessionFile;
  if (!fs.existsSync(sessionFile)) {
    throw new Error(`Session file not found: ${sessionFile}`);
  }
  const flags: Record<string, string | boolean> = { ...parsed.flags, resume: sessionFile };
  delete flags.task;
  delete flags.text;
  await cmdRun({ positional: ["run"], flags });
}

function printHelp(): void {
  console.log(`likewater — LikeWater P1 CLI

Usage:
  likewater [tui|repl] [--auto|--allow-irreversible] [--task-auto] [-c] [-s <id>] [--no-color]
                                         Interactive TUI (no arguments enters TUI);
                                         reads lines from stdin, renders answer + tool
                                         timeline/diffs + status bar; supports /help /status
                                         /btw /bg /sessions /fork /theme /quit, plain text
                                         runs a task; -c continues latest, -s <id> resumes;
                                         on a TTY each edit/command tool call awaits y/N
                                         approval (LW_TUI_APPROVAL=1 forces prompts on pipes);
                                         --auto/--allow-irreversible or LW_TUI_AUTO_APPROVE=1
                                         auto-approve every tool; --task-auto or
                                         LW_TUI_TASK_AUTO=1 auto-approve task-level only and still
                                         prompt per tool; --no-color disables ANSI
  likewater init     [dir] [--force]
  likewater estimate --task <task.yaml> [--json]
  likewater run      --task <task.yaml> [--model m] [--harness h] [--dry-run]
                     [--isolation none|container] [--command-timeout-ms n]
                     [--no-report] [--no-score] [--allow-irreversible] [--json]
                     [--reporter auto|deterministic] [--context-mode on|off]
  likewater run      --resume <session.json> [--max-turns n] [--no-report]
                     [--no-score] [--reporter auto|deterministic]
  likewater run      --text "<task description>" [--kind k] [--workspace dir]
                     [--model m] [--harness h] [--dry-run] [--no-report]
                     [--no-score] [--json] [--reporter auto|deterministic]
                     [--context-mode on|off]
  likewater score recompute [--from data/reports.jsonl]
  likewater score show [--task-class k]
  likewater calibration show [--kind k]
  likewater calibration refresh          Backfill observed latency p95 from traces
  likewater stats [--since <7d|24h|ISO date>] [--by model|kind|day] [--json]
                                         Local trace statistics (runs/outcomes/tokens/cost/latency)
  likewater models list [--pricing-override <file>]
  likewater models refresh [--from-traces] [--pricing-override <file>] [--pricing-version <label>]
                                         Refresh observed latency + pricing override
  likewater config init                  Create personal config dir with config.yaml + credentials.env (0600)
  likewater harness list
  likewater harness show <id[@version]>
  likewater harness tune <harnessId>
  likewater tools list
  likewater eval run --matrix <yaml> --out <dir> [--max-usd n]
  likewater replay --trace <jsonl>
  likewater sessions list
  likewater sessions show <id>
  likewater show <id>                    Alias for sessions show <id>
  likewater sessions search <query> [--limit n] [--since <date>] [--until <date>]
                     [--outcome <o>] [--status s] [--field f] [--scope workspace|all]
                     [--project <name>] [--model m] [--harness h] [--json]
                                         Full-text search local historical sessions (local, read-only)
  likewater sessions index [--rebuild] [--stats] [--project <name>] [--json]
                                         Build/update the local session search index
  likewater sessions resume <id> [--max-turns n]
                                         Continue any session (including finished+success) in its
                                         workspace/trace, appending turns; use fork to branch off
                                         into a new session instead.
  likewater fork <sessionId> [--at <turn>] [--model <id>] [--harness <id>]
                     [--text "<new task description>"] [--json]
  likewater btw <sessionId> "<question>" [--model <id>] [--json]
                     Side question on a session (appends to btw.jsonl, never touches trace)
  likewater acp [--root <dir>]           Run as an ACP (Agent Client Protocol) agent over
                                         stdio: newline-delimited JSON-RPC 2.0 on stdin/stdout,
                                         logs on stderr. Supports initialize, session/new,
                                         session/load, session/prompt, session/cancel, and
                                         session/request_permission for irreversible tasks.
                                         Runs in-place in the session cwd; --root/LW_ROOT select
                                         the LikeWater config root, LW_HOME stores runs/sessions.
  likewater run --text "<task>" --acp "<agent cmd>" [--acp-deny-permission]
                     [--acp-timeout-ms n] [--workspace dir] [--kind k] [--json]
                                         Act as an ACP client: spawn the external ACP agent,
                                         initialize + session/new + session/prompt, stream
                                         assistant/tool updates, auto-answer permission requests
                                         (allow_once by default, reject with --acp-deny-permission),
                                         and record a LikeWater trace + report + result.json.
  likewater delegate --acp "<agent cmd>" --text "<task>" [--acp-deny-permission]
                     [--acp-timeout-ms n] [--workspace dir] [--kind k] [--json]
                                         Alias for: run --text ... --acp ... (also reads
                                         LW_ACP_COMMAND when --acp is omitted).
  likewater run --workspace-mode copy|worktree|in-place [--workspace dir]
                                         copy (default): copy the task fixture into
                                         runs/<traceId>/workspace (origin paths remapped);
                                         worktree: detached git worktree of the fixture
                                         (dirty source snapshotted, source untouched);
                                         in-place: edit the target workspace directly.
  likewater run ... --handoff-target <id> [--handoff-rollback none|workspace-snapshot]
                                         Automatic handoff (issues #36/#37) requires handoff.yaml
                                         handoff.enabled=true plus a kind: acp target (with command)
                                         or kind: a2a target (with agentCardUrl + auth env).
                                         Overrides: --handoff-target <id> forces that external target
                                         (implies enabled), --no-handoff disables automatic
                                         handoff for this run. Failed handoffs can be rolled back
                                         to a workspace checkpoint (default workspace-snapshot).
                                         A2A credentials are read from env only (bearer/API key);
                                         unsupported schemes (OAuth/mTLS/card signatures) are refused.
  likewater run ... --bg                 Run in the background (prints session id)
  likewater ps                           List background/recent sessions
  likewater status <id>                  Show background session status/result
  likewater attach <id>                  Follow a background session until done
  likewater stop <id>                    Stop a running background session

Global options:
  --root <dir>   Override repository root (priority: --root > LW_ROOT > nearest ancestor
                 containing .likewater/ or models/models.yaml > cwd)
  --config <f>   Explicit env file with provider credentials (highest precedence)
  --help         Show this help
  -v, --version  Show version

Project setup:
  likewater init [dir] [--force]
    Creates <dir>/.likewater/ with context.yaml, config.yaml, minimal models/scoring
    config, harnesses and a runnable tasks/hello/task.yaml. Refuses to overwrite an
    existing .likewater/ unless --force is passed.
    Then run: LW_FAKE_MODEL=1 likewater run --task .likewater/tasks/hello/task.yaml

Offline demo mode:
  LW_FAKE_MODEL=1 likewater run --task tasksets/core-v0/cf-sum-range/task.yaml
  LW_FAKE_MODEL=1 likewater run --text "say hi" [--kind task]
  likewater run --model fake:strong-a --task tasksets/core-v0/cf-sum-range/task.yaml`);
}

/** Route CLI console output through the shared redactor (issue #39). */
function installRedactingConsole(): void {
  if (isRawDiagnosticsEnabled()) return;
  const marker = "__lwRedactedConsole";
  const globalWithMarker = globalThis as Record<string, unknown>;
  if (globalWithMarker[marker]) return;
  globalWithMarker[marker] = true;
  const wrap =
    (original: (...args: unknown[]) => void) =>
    (...args: unknown[]): void => {
      original(...args.map((arg) => (typeof arg === "string" ? redactSensitiveText(arg) : arg)));
    };
  console.log = wrap(console.log.bind(console));
  console.error = wrap(console.error.bind(console));
  console.warn = wrap(console.warn.bind(console));
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  installRedactingConsole();
  const versionError = nodeVersionError();
  if (versionError) {
    console.error(versionError);
    return 1;
  }
  const parsed = parseArgs(argv);
  if (flagBool(parsed, "version") || parsed.positional[0] === "-v") {
    console.log(CLI_VERSION);
    return 0;
  }
  if (flagBool(parsed, "help")) {
    printHelp();
    return 0;
  }
  if (parsed.positional.length === 0) {
    const rootDir = resolveRoot(parsed);
    return runRepl({
      rootDir,
      env: loadEffectiveEnv({
        rootDir,
        env: process.env,
        configPath: flagString(parsed, "config"),
      }).env,
      sessionId: flagString(parsed, "session"),
      continueLatest: flagBool(parsed, "continue"),
      auto: flagBool(parsed, "auto"),
      allowIrreversible: flagBool(parsed, "allow-irreversible"),
      taskAuto: flagBool(parsed, "task-auto"),
      ...(flagString(parsed, "model") ? { model: flagString(parsed, "model") } : {}),
      ...(flagString(parsed, "harness") ? { harness: flagString(parsed, "harness") } : {}),
      ...(flagBool(parsed, "no-color") ? { color: false } : {}),
    });
  }
  maybePrintFirstRunHint(parsed);
  const [cmd, sub] = parsed.positional;
  switch (cmd) {
    case "repl":
    case "tui": {
      const rootDir = resolveRoot(parsed);
      return runRepl({
        rootDir,
        env: loadEffectiveEnv({
          rootDir,
          env: process.env,
          configPath: flagString(parsed, "config"),
        }).env,
        sessionId: flagString(parsed, "session"),
        continueLatest: flagBool(parsed, "continue"),
        auto: flagBool(parsed, "auto"),
        allowIrreversible: flagBool(parsed, "allow-irreversible"),
        taskAuto: flagBool(parsed, "task-auto"),
        ...(flagString(parsed, "model") ? { model: flagString(parsed, "model") } : {}),
        ...(flagString(parsed, "harness") ? { harness: flagString(parsed, "harness") } : {}),
        ...(flagBool(parsed, "no-color") ? { color: false } : {}),
      });
    }
    case "acp":
      await runAcp({
        env: process.env,
        cwd: process.cwd(),
        version: CLI_VERSION,
        rootDir: resolveAcpRootDir({
          root: flagString(parsed, "root"),
          cwd: process.cwd(),
          env: process.env,
        }),
        configPath: flagString(parsed, "config"),
      });
      return 0;
    case "init":
      cmdInit(parsed);
      return 0;
    case "config":
      cmdConfig(parsed);
      return 0;
    case "estimate":
      await cmdEstimate(parsed);
      return 0;
    case "run":
      if (flagString(parsed, "acp") !== undefined) {
        if (
          flagString(parsed, "task") !== undefined ||
          flagString(parsed, "resume") !== undefined
        ) {
          throw new Error("--acp delegation only supports --text <description>");
        }
        return cmdAcpDelegate(parsed);
      }
      await cmdRun(parsed, argv);
      return 0;
    case "delegate":
      return cmdAcpDelegate(parsed);
    case "ps":
      cmdPs();
      return 0;
    case "status":
      return cmdStatus(parsed);
    case "attach":
      return cmdAttach(parsed);
    case "stop":
      return cmdStop(parsed);
    case "score":
      if (sub === "recompute") {
        cmdScoreRecompute(parsed);
        return 0;
      }
      if (sub === "show") {
        cmdScoreShow(parsed);
        return 0;
      }
      throw new Error("score requires subcommand recompute|show");
    case "calibration":
      if (sub === "show" || sub === undefined) {
        cmdCalibrationShow(parsed);
        return 0;
      }
      if (sub === "refresh") {
        cmdCalibrationRefresh(parsed);
        return 0;
      }
      throw new Error("calibration requires subcommand show|refresh");
    case "stats":
      cmdStats(parsed);
      return 0;
    case "models":
      if (sub === "list") {
        cmdModelsList(parsed);
        return 0;
      }
      if (sub === "refresh") {
        cmdModelsRefresh(parsed);
        return 0;
      }
      throw new Error("models requires subcommand list|refresh");
    case "harness":
      if (sub === "list") {
        cmdHarnessList(parsed);
        return 0;
      }
      if (sub === "show") {
        cmdHarnessShow(parsed);
        return 0;
      }
      if (sub === "tune") {
        await cmdHarnessTune(parsed);
        return 0;
      }
      throw new Error("harness requires subcommand list|show|tune");
    case "tools":
      if (sub === "list") {
        cmdToolsList(parsed);
        return 0;
      }
      throw new Error("tools requires subcommand list");
    case "eval":
      if (sub === "run") {
        await cmdEvalRun(parsed);
        return 0;
      }
      throw new Error("eval requires subcommand run");
    case "replay":
      cmdReplay(parsed);
      return 0;
    case "fork":
      await cmdFork(parsed);
      return 0;
    case "btw":
      await cmdBtw(parsed);
      return 0;
    case "show":
      cmdSessionsShow(parsed, sub);
      return 0;
    case "sessions":
      if (sub === "list") {
        cmdSessionsList(parsed);
        return 0;
      }
      if (sub === "show") {
        cmdSessionsShow(parsed);
        return 0;
      }
      if (sub === "resume") {
        await cmdSessionsResume(parsed);
        return 0;
      }
      if (sub === "search") {
        return await cmdSessionsSearch(parsed);
      }
      if (sub === "index") {
        return cmdSessionsIndex(parsed);
      }
      throw new Error("sessions requires subcommand list|show|resume|search|index");
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

if (isDirectRun(process.argv[1])) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`Error: ${redactSensitiveText((error as Error).message)}`);
      process.exitCode = 1;
    },
  );
}
