import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type Component,
  Editor,
  type EditorTheme,
  fuzzyFilter,
  matchesKey,
  type OverlayHandle,
  ProcessTerminal,
  ScrollView,
  type SelectItem,
  SelectList,
  type SelectListTheme,
  type SlashCommand,
  type TUI,
  TuiAltScreen,
  truncateToWidth,
  VStack,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  type ExecutionReport,
  ExecutionReportSchema,
  type SessionMessage,
  SessionStateSchema,
  type TaskEstimate,
  type ToolApprovalRequest,
  type TraceEvent,
  type UiEvent,
} from "@likewater/core";
import { HarnessLibrary } from "@likewater/harness";
import { Pipeline } from "@likewater/meta";
import { loadModelsConfig } from "@likewater/models";
import { listBackgroundSessions, startBackgroundRun } from "./background.js";
import { runBtw } from "./btw.js";
import { createForkSession } from "./fork.js";
import {
  findSession,
  listSessionMetadata,
  persistSession,
  type SessionMetadata,
  sessionsDir,
} from "./sessions.js";
import { createTextTaskDir, persistTextTaskDir } from "./text-task.js";
import { envWantsAscii, readConversation, toAscii, tokenizeArgs } from "./tui.js";
import {
  type ApprovalDecision,
  applyResumeSummary,
  createWorkbenchState,
  hydrateTurns,
  renderApprovalLines,
  renderFooterLines,
  renderHeaderLines,
  renderReportLines,
  renderTranscriptLines,
  type TurnState,
  type WorkbenchAction,
  type WorkbenchState,
  workbenchReducer,
} from "./tui-state.js";

export interface WorkbenchOptions {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  sessionId?: string;
  continueLatest?: boolean;
  auto?: boolean;
  color?: boolean;
  allowIrreversible?: boolean;
  taskAuto?: boolean;
  model?: string;
  harness?: string;
  pipelineFactory?: (rootDir: string, env: NodeJS.ProcessEnv) => Pipeline;
}

function envEnabled(env: NodeJS.ProcessEnv, name: string): boolean {
  return ["1", "true", "yes"].includes((env[name] ?? "").trim().toLowerCase());
}

function resolveCliEntry(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const distEntry = path.join(moduleDir, "index.js");
  if (fs.existsSync(distEntry)) return distEntry;
  const srcEntry = path.join(moduleDir, "index.ts");
  if (fs.existsSync(srcEntry)) return srcEntry;
  return process.argv[1] ?? process.argv[0] ?? "likewater";
}

function gitBranch(cwd: string): string | undefined {
  try {
    const res = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const branch = res.stdout?.trim();
    if (res.status === 0 && branch && branch !== "HEAD") return branch;
  } catch {
    // Not a git repo or git unavailable.
  }
  return undefined;
}

function styleFn(color: boolean, code: number): (text: string) => string {
  if (!color) return (text) => text;
  return (text) => `\x1b[${code}m${text}\x1b[0m`;
}

function selectTheme(color: boolean): SelectListTheme {
  const bold = styleFn(color, 1);
  const cyan = styleFn(color, 36);
  const dim = styleFn(color, 2);
  const red = styleFn(color, 31);
  return {
    selectedPrefix: cyan,
    selectedText: (text) => bold(cyan(text)),
    description: dim,
    scrollInfo: dim,
    noMatch: red,
  };
}

function editorTheme(getColor: () => boolean, ascii: boolean): EditorTheme {
  return {
    borderColor: (text) => {
      const styled = styleFn(getColor(), 2)(text);
      return ascii ? toAscii(styled) : styled;
    },
    get selectList(): SelectListTheme {
      return selectTheme(getColor());
    },
  };
}

/** Editor subclass that uses ASCII scroll borders in ASCII fallback mode. */
class WorkbenchEditor extends Editor {
  private readonly ascii: boolean;
  constructor(tui: TUI, theme: EditorTheme, ascii: boolean) {
    super(tui, theme, { paddingX: 1 });
    this.ascii = ascii;
  }
  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    const line = super.renderTopBorder(width, hiddenLineCount);
    return this.ascii ? toAscii(line) : line;
  }
  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    const line = super.renderBottomBorder(width, hiddenLineCount);
    return this.ascii ? toAscii(line) : line;
  }
}

export interface WorkbenchCommand {
  name: string;
  description: string;
  argumentHint?: string;
}

export const WORKBENCH_COMMANDS: WorkbenchCommand[] = [
  { name: "help", description: "Show commands, keybindings and approval behavior" },
  { name: "status", description: "Show current session status summary" },
  { name: "report", description: "Open the last run report overlay" },
  {
    name: "sessions",
    description: "List stored sessions and resume one",
    argumentHint: "[id]",
  },
  { name: "model", description: "Choose the model for the next run", argumentHint: "[id]" },
  {
    name: "harness",
    description: "Choose the harness for the next run",
    argumentHint: "[id]",
  },
  {
    name: "btw",
    description: "Ask a side question about the current session",
    argumentHint: "<question>",
  },
  { name: "bg", description: "Start a background run", argumentHint: "<text>" },
  {
    name: "fork",
    description: "Fork the current session and run it",
    argumentHint: '[turn] [--model x] [--harness h] [--text "..."]',
  },
  {
    name: "queue",
    description: "Show or withdraw queued messages",
    argumentHint: "[withdraw [n]|clear]",
  },
  { name: "auto", description: "Show/toggle auto-approval for this TUI", argumentHint: "[on|off]" },
  { name: "theme", description: "Toggle colors", argumentHint: "[on|off]" },
  { name: "quit", description: "Exit the TUI", argumentHint: "" },
];

export function workbenchHelpLines(ascii = false): string[] {
  const lines = [
    "LikeWater TUI — full-screen workbench",
    "",
    "Commands:",
    ...WORKBENCH_COMMANDS.map((cmd) => {
      const usage = cmd.argumentHint ? ` ${cmd.argumentHint}` : "";
      return `  /${cmd.name}${usage}`.padEnd(34) + cmd.description;
    }),
    "  /exit                                Alias for /quit",
    "",
    "Keybindings:",
    "  Enter             Send message (or approve sensitive tool)",
    "  Shift+Enter       Insert newline (Ctrl+J also inserts newline)",
    "  Tab               Accept menu completion / file completion",
    "  Esc               Close menu/overlay; abort the active run when idle of overlays",
    "  Ctrl+O            Expand/collapse tool diffs and output details",
    "  Ctrl+X            Withdraw the most recently queued message",
    "  PageUp / PageDown Scroll transcript (Alt+Up / Alt+Down line by line)",
    "  Ctrl+Home/End     Jump to top / bottom of transcript",
    "  Ctrl+C            Abort active run, or quit when idle",
    "  / then type       Filter the command menu; @ then type completes workspace files",
    "",
    "Approval:",
    "  Sending a message is the task intent — there is no task-level y/N prompt.",
    "  Only sensitive tools (edit_file, write_file, run_command, ...) show the approval",
    "  panel: [Enter] allow once · [a] allow all for this task · [d] deny.",
    "  Denial records tool.rejected (reason user-denied) and the agent continues.",
    "  AUTO in the header/footer means --auto / --allow-irreversible /",
    "  LW_TUI_AUTO_APPROVE=1; --task-auto / LW_TUI_TASK_AUTO remain accepted for",
    "  compatibility (task-level gate removed). Non-interactive runs never prompt.",
    "",
    "Resume: likewater tui -c (latest session) or -s <id>. /btw /bg /fork still work.",
  ];
  return ascii ? lines.map(toAscii) : lines;
}

function commandNames(): string[] {
  return [...WORKBENCH_COMMANDS.map((cmd) => cmd.name), "exit"];
}

export interface FileCompletionEntry {
  value: string;
  label: string;
  description?: string;
}

/** List workspace files/directories (bounded) for `@` completion without external tools. */
export function listWorkspaceEntries(baseDir: string, limit = 200): FileCompletionEntry[] {
  const out: FileCompletionEntry[] = [];
  const skipped = new Set(["node_modules", ".git", "dist", "runs", "traces"]);
  const walk = (dir: string, prefix: string, depth: number): void => {
    if (out.length >= limit || depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
      if (skipped.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push({ value: `${rel}/`, label: `${entry.name}/` });
        walk(path.join(dir, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        out.push({ value: rel, label: entry.name });
      }
    }
  };
  walk(baseDir, "", 0);
  return out;
}

export interface WorkbenchAutocompleteDeps {
  basePath: string;
  modelIds: () => string[];
  harnessIds: () => string[];
  fileEntries?: () => FileCompletionEntry[];
}

/** Slash-command + argument + `@` workspace file completion provider for the pi-tui Editor. */
export class WorkbenchAutocompleteProvider implements AutocompleteProvider {
  readonly triggerCharacters = ["@"];
  private readonly deps: WorkbenchAutocompleteDeps;
  private fileCache?: FileCompletionEntry[];

  constructor(deps: WorkbenchAutocompleteDeps) {
    this.deps = deps;
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    _options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const line = lines[cursorLine] ?? "";
    const before = line.slice(0, cursorCol);
    // `@` workspace file completion anywhere in the message.
    const atMatch = /(?:^|[\s"'(])@([^\s"']*)$/.exec(before);
    if (atMatch) {
      const query = atMatch[1] ?? "";
      const entries = this.files();
      const filtered = fuzzyFilter(entries, query, (item) => item.value).slice(0, 20);
      if (filtered.length === 0) return null;
      const prefix = `@${query}`;
      return {
        prefix,
        items: filtered.map((entry) => ({
          value: entry.value,
          label: entry.label,
          ...(entry.description ? { description: entry.description } : {}),
        })),
      };
    }
    // Slash command name completion at the start of the first line.
    if (cursorLine === 0) {
      const trimmed = before.trimStart();
      if (trimmed.startsWith("/") && !trimmed.includes(" ")) {
        const query = trimmed.slice(1);
        const commands: SlashCommand[] = WORKBENCH_COMMANDS.map((cmd) => ({
          name: cmd.name,
          description: cmd.description,
          ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
        }));
        const items = commands
          .map((cmd) => ({
            name: typeof cmd === "string" ? cmd : cmd.name,
            value: typeof cmd === "string" ? cmd : cmd.name,
            description: typeof cmd === "string" ? "" : (cmd.description ?? ""),
          }))
          .map((entry) => ({
            value: entry.value,
            label: entry.value,
            ...(entry.description ? { description: entry.description } : {}),
          }));
        const filtered = fuzzyFilter(items, query, (item) => item.value);
        if (filtered.length === 0) return null;
        return { prefix: trimmed, items: filtered };
      }
      // Argument completion for /model and /harness.
      if (trimmed.startsWith("/model ") || trimmed.startsWith("/harness ")) {
        const isModel = trimmed.startsWith("/model ");
        const arg = trimmed.slice(isModel ? 7 : 9);
        const pool = isModel
          ? ["auto", ...this.deps.modelIds()]
          : ["auto", ...this.deps.harnessIds()];
        const trimmedArg = arg.trim();
        // Once the argument is already a complete value, close the menu so Enter submits.
        if (trimmedArg.length > 0 && pool.includes(trimmedArg)) return null;
        const items = pool
          .filter((value) => value.toLowerCase().includes(trimmedArg.toLowerCase()))
          .map((value) => ({ value, label: value }));
        if (items.length === 0) return null;
        return { prefix: arg, items };
      }
    }
    return null;
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    const currentLine = lines[cursorLine] ?? "";
    const before = currentLine.slice(0, cursorCol - prefix.length);
    const after = currentLine.slice(cursorCol);
    const next = [...lines];
    if (prefix.startsWith("/")) {
      // Command name completion replaces "/que" with "/queue ".
      const newLine = `${before}/${item.value} ${after}`;
      next[cursorLine] = newLine;
      return { lines: next, cursorLine, cursorCol: before.length + item.value.length + 2 };
    }
    if (prefix.startsWith("@")) {
      const suffix = item.value.endsWith("/") ? "" : " ";
      const newLine = `${before}${item.value}${suffix}${after}`;
      next[cursorLine] = newLine;
      return {
        lines: next,
        cursorLine,
        cursorCol: before.length + item.value.length + suffix.length,
      };
    }
    const newLine = `${before}${item.value}${after}`;
    next[cursorLine] = newLine;
    return { lines: next, cursorLine, cursorCol: before.length + item.value.length };
  }

  shouldTriggerFileCompletion(): boolean {
    return true;
  }

  private files(): FileCompletionEntry[] {
    if (!this.fileCache) {
      this.fileCache = this.deps.fileEntries
        ? this.deps.fileEntries()
        : listWorkspaceEntries(this.deps.basePath);
    }
    return this.fileCache;
  }
}

/** Simple picker overlay built on pi-tui's SelectList with typing-to-filter. */
class PickerComponent implements Component {
  private readonly list: SelectList;
  private filter = "";
  readonly capturesViewportInput = true;
  constructor(
    private readonly title: string,
    items: SelectItem[],
    maxVisible: number,
    theme: SelectListTheme,
    onSelect: (item: SelectItem) => void,
    private readonly ascii: boolean,
  ) {
    this.list = new SelectList(items, maxVisible, theme);
    this.list.onSelect = onSelect;
  }
  render(width: number): string[] {
    const titleLine = truncateToWidth(this.ascii ? toAscii(this.title) : this.title, width);
    const filterLine = truncateToWidth(`filter: ${this.filter || "(type to filter)"}`, width);
    const lines = [titleLine, filterLine, ...this.list.render(width)];
    const hint = truncateToWidth("↑↓ select · Enter confirm · Esc close · type to filter", width);
    lines.push(hint);
    return lines;
  }
  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return;
    if (matchesKey(data, "backspace")) {
      this.filter = this.filter.slice(0, -1);
      this.list.setFilter(this.filter);
      return;
    }
    if (data.length === 1 && data.charCodeAt(0) >= 32) {
      this.filter += data;
      this.list.setFilter(this.filter);
      return;
    }
    this.list.handleInput(data);
  }
  invalidate(): void {}
}

/** Scrollable text overlay (report/help). */
class TextOverlayComponent implements Component {
  private offset = 0;
  readonly capturesViewportInput = true;
  constructor(
    private readonly lines: string[],
    private readonly rows: () => number,
    private readonly ascii: boolean,
    private readonly onClose: () => void,
  ) {}
  render(width: number): string[] {
    const page = Math.max(4, this.rows() - 6);
    const maxOffset = Math.max(0, this.lines.length - page);
    if (this.offset > maxOffset) this.offset = maxOffset;
    const body = this.lines.slice(this.offset, this.offset + page);
    const out = body.map((line) => {
      const text = this.ascii ? toAscii(line) : line;
      return visibleWidth(text) <= width ? text : truncateToWidth(text, width);
    });
    const footer = `— ${this.offset + 1}-${Math.min(this.offset + page, this.lines.length)}/${this.lines.length} · ↑↓ PgUp/PgDn scroll · Esc/Enter close —`;
    out.push(truncateToWidth(this.ascii ? toAscii(footer) : footer, width));
    return out;
  }
  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q") {
      this.onClose();
      return;
    }
    if (data === "k" || matchesKey(data, "up")) this.offset = Math.max(0, this.offset - 1);
    else if (data === "j" || matchesKey(data, "down")) this.offset += 1;
    else if (matchesKey(data, "pageUp"))
      this.offset = Math.max(0, this.offset - Math.max(4, this.rows() - 6));
    else if (matchesKey(data, "pageDown")) this.offset += Math.max(4, this.rows() - 6);
    else if (data === "g" || matchesKey(data, "home")) this.offset = 0;
    else if (data === "G" || matchesKey(data, "end")) this.offset = this.lines.length;
  }
  invalidate(): void {}
}

interface ActiveRun {
  controller: AbortController;
  promise: Promise<void>;
  pendingApproval?: {
    resolve: (approved: boolean) => void;
    request: ToolApprovalRequest;
  };
}

/** Interactive full-screen workbench controller (event driven). */
class WorkbenchController {
  state: WorkbenchState;
  readonly env: NodeJS.ProcessEnv;
  readonly rootDir: string;
  currentSessionId?: string;
  editor?: Editor;
  tui?: TUI;
  overlayHandle?: OverlayHandle;
  onChange: () => void = () => {};
  private active?: ActiveRun;
  private shuttingDown = false;
  private started = false;
  private allowAllForTask = false;
  private modelCache?: string[];
  private harnessCache?: string[];
  private resolveQuit?: (code: number) => void;
  readonly quitPromise: Promise<number>;

  constructor(private readonly options: WorkbenchOptions) {
    this.env = options.env ?? process.env;
    this.rootDir = options.rootDir;
    const color = options.color ?? !envEnabled(this.env, "NO_COLOR");
    const autoApprove =
      options.auto === true ||
      options.allowIrreversible === true ||
      envEnabled(this.env, "LW_TUI_AUTO_APPROVE");
    this.state = createWorkbenchState({
      rootDir: options.rootDir,
      ...(gitBranch(process.cwd()) ? { branch: gitBranch(process.cwd()) } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.harness ? { harness: options.harness } : {}),
      autoApprove,
      color,
      width: process.stdout.columns || 100,
      height: process.stdout.rows || 30,
      bgCount: listBackgroundSessions(this.env).filter((s) => s.status === "running").length,
    });
    this.quitPromise = new Promise<number>((resolve) => {
      this.resolveQuit = resolve;
    });
  }

  dispatch(action: WorkbenchAction): void {
    this.state = workbenchReducer(this.state, action);
    if (this.started) this.onChange();
  }

  markStarted(): void {
    this.started = true;
  }

  get autoApprove(): boolean {
    return this.state.header.autoApprove || this.allowAllForTask;
  }

  get rows(): number {
    return process.stdout.rows || 30;
  }

  get cols(): number {
    return process.stdout.columns || 100;
  }

  async init(): Promise<void> {
    let sessionId = this.options.sessionId;
    if (!sessionId && this.options.continueLatest) {
      sessionId = listSessionMetadata(this.env)[0]?.id;
    }
    if (sessionId) {
      const metadata = findSession(sessionId, this.env);
      if (!metadata) {
        this.dispatch({
          type: "system.answer",
          user: "session",
          answer: `Session not found: ${sessionId}`,
          now: Date.now(),
        });
      } else {
        this.hydrateSession(metadata);
        this.systemAnswer("session", `Resumed session ${metadata.id}`);
      }
    }
  }

  hydrateSession(metadata: SessionMetadata): void {
    const view = readConversation(metadata.id, this.env);
    const turns = hydrateTurns(view.messages, view.events);
    let report: ExecutionReport | undefined;
    if (metadata.reportFile && fs.existsSync(metadata.reportFile)) {
      try {
        report = ExecutionReportSchema.parse(
          JSON.parse(fs.readFileSync(metadata.reportFile, "utf8")),
        );
      } catch {
        report = undefined;
      }
    }
    this.currentSessionId = metadata.id;
    this.state = workbenchReducer(this.state, {
      type: "hydrate",
      turns,
      sessionId: metadata.id,
      ...(metadata.outcome ? { outcome: metadata.outcome } : {}),
      turnsCount: metadata.turns,
      costUsd: metadata.costUsd,
      modelId: metadata.modelId,
      harnessId: metadata.harnessId,
      ...(report ? { report } : {}),
      ...(metadata.estimate ? { estimate: metadata.estimate } : {}),
      now: Date.now(),
    });
    this.dispatch({ type: "header.patch", patch: { outcome: metadata.outcome ?? "resumed" } });
    this.onChange();
  }

  private createPipeline(): Pipeline {
    return this.options.pipelineFactory
      ? this.options.pipelineFactory(this.rootDir, this.env)
      : new Pipeline({ rootDir: this.rootDir, env: this.env });
  }

  submit(rawText: string): void {
    const text = rawText.trim();
    if (text.length === 0) return;
    if (text.startsWith("/")) {
      void this.handleCommand(text);
      return;
    }
    if (this.state.running || this.active) {
      this.dispatch({ type: "queue.push", text });
      return;
    }
    this.startTaskRun(text);
  }

  private beginTurn(text: string): void {
    this.allowAllForTask = false;
    this.dispatch({ type: "submit", text, now: Date.now() });
  }

  private startTaskRun(text: string): void {
    this.beginTurn(text);
    const run = this.attachRun(async (signal, onEvent, onUiEvent) => {
      const pipeline = this.createPipeline();
      const textTask = createTextTaskDir({ text });
      try {
        const result = await pipeline.run({
          task: textTask.task,
          taskDir: textTask.taskDir,
          allowIrreversible:
            this.options.auto === true ||
            this.options.allowIrreversible === true ||
            this.options.taskAuto === true ||
            envEnabled(this.env, "LW_TUI_TASK_AUTO") ||
            envEnabled(this.env, "LW_TUI_AUTO_APPROVE"),
          ...(this.state.header.selectedModel ? { modelId: this.state.header.selectedModel } : {}),
          ...(this.state.header.selectedHarness
            ? { harnessId: this.state.header.selectedHarness }
            : {}),
          signal,
          onEvent,
          onUiEvent,
          onToolApproval: (request) => this.requestToolApproval(request),
        });
        persistTextTaskDir(textTask.taskDir, result.runDir);
        const persisted = persistSession({ result, env: this.env });
        this.currentSessionId = persisted.id;
        this.dispatch({
          type: "run.finish",
          result,
          sessionId: persisted.id,
          now: Date.now(),
        });
      } finally {
        fs.rmSync(textTask.taskDir, { recursive: true, force: true });
      }
    });
    void run;
  }

  private startRunWithSession(
    displayText: string,
    sessionFile: string,
    sessionIdOverride: string | undefined,
    onAfter?: () => void,
  ): void {
    this.beginTurn(displayText);
    const run = this.attachRun(async (signal, onEvent, onUiEvent) => {
      const pipeline = this.createPipeline();
      const result = await pipeline.run({
        resumePath: sessionFile,
        allowIrreversible:
          this.options.auto === true ||
          this.options.allowIrreversible === true ||
          this.options.taskAuto === true ||
          envEnabled(this.env, "LW_TUI_TASK_AUTO") ||
          envEnabled(this.env, "LW_TUI_AUTO_APPROVE"),
        signal,
        onEvent,
        onUiEvent,
        onToolApproval: (request) => this.requestToolApproval(request),
      });
      const persisted = persistSession({
        result,
        env: this.env,
        ...(sessionIdOverride ? { sessionId: sessionIdOverride } : {}),
      });
      this.currentSessionId = persisted.id;
      this.dispatch({
        type: "run.finish",
        result,
        sessionId: persisted.id,
        now: Date.now(),
      });
      onAfter?.();
    });
    void run;
  }

  private attachRun(
    execute: (
      signal: AbortSignal,
      onEvent: (event: TraceEvent) => void,
      onUiEvent: (event: UiEvent) => void,
    ) => Promise<void>,
  ): Promise<void> {
    const controller = new AbortController();
    const active: ActiveRun = { controller, promise: Promise.resolve() };
    this.active = active;
    const onEvent = (event: TraceEvent): void => {
      this.dispatch({ type: "run.event", event });
    };
    const onUiEvent = (event: UiEvent): void => {
      this.dispatch({ type: "ui.event", event, now: Date.now() });
    };
    active.promise = execute(controller.signal, onEvent, onUiEvent)
      .catch((error: unknown) => {
        this.dispatch({
          type: "run.finish",
          error: (error as Error).message,
          now: Date.now(),
        });
      })
      .finally(() => {
        if (active.pendingApproval) {
          active.pendingApproval.resolve(false);
          active.pendingApproval = undefined;
        }
        if (this.active === active) this.active = undefined;
        this.allowAllForTask = false;
        this.onChange();
        if (this.shuttingDown) {
          this.resolveQuit?.(0);
          return;
        }
        this.pumpQueue();
      });
    return active.promise;
  }

  private pumpQueue(): void {
    if (this.shuttingDown || this.active || this.state.running) return;
    if (this.state.queue.length === 0) return;
    const next = this.state.queue[0]!;
    this.dispatch({ type: "queue.withdraw", index: 0 });
    this.submit(next);
  }

  private requestToolApproval(request: ToolApprovalRequest): Promise<boolean> {
    if (this.autoApprove) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      if (!this.active) {
        resolve(false);
        return;
      }
      this.active.pendingApproval = { resolve, request };
    });
  }

  decideApproval(decision: ApprovalDecision): void {
    const active = this.active;
    const pending = active?.pendingApproval;
    if (active) active.pendingApproval = undefined;
    if (decision === "all") this.allowAllForTask = true;
    this.dispatch({ type: "approval.decision", decision });
    pending?.resolve(decision !== "deny");
  }

  abortActive(): void {
    const active = this.active;
    if (!active) return;
    if (active.pendingApproval) {
      const pending = active.pendingApproval;
      active.pendingApproval = undefined;
      pending.resolve(false);
    }
    active.controller.abort();
    this.dispatch({
      type: "notice",
      text: "aborting active run… (session will remain resumable)",
      tone: "warn",
    });
  }

  requestQuit(code = 0): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.active) {
      const active = this.active;
      if (active.pendingApproval) {
        const pending = active.pendingApproval;
        active.pendingApproval = undefined;
        pending.resolve(false);
      }
      active.controller.abort();
      void active.promise.finally(() => this.resolveQuit?.(code));
    } else {
      this.resolveQuit?.(code);
    }
  }

  interrupt(): void {
    if (this.active) {
      this.requestQuit(0);
    } else {
      this.requestQuit(0);
    }
  }

  closeOverlay(): void {
    this.overlayHandle?.hide();
    this.overlayHandle = undefined;
    if (this.state.overlay) this.dispatch({ type: "overlay.close" });
  }

  openOverlay(
    component: Component,
    kind: NonNullable<WorkbenchState["overlay"]>,
    options: {
      width?: number | `${number}%`;
      minWidth?: number;
      maxHeight?: number | `${number}%`;
    } = {},
  ): void {
    this.closeOverlay();
    if (!this.tui) return;
    this.dispatch({ type: "overlay.open", overlay: kind });
    this.overlayHandle = this.tui.showOverlay(component, {
      width: options.width ?? "90%",
      ...(options.minWidth !== undefined ? { minWidth: options.minWidth } : {}),
      maxHeight: options.maxHeight ?? "85%",
      margin: 1,
      anchor: "center",
    });
  }

  modelIds(): string[] {
    if (!this.modelCache) {
      try {
        const config = loadModelsConfig(path.join(this.rootDir, "models", "models.yaml"));
        this.modelCache = config.models.map((model) => model.id);
      } catch {
        this.modelCache = [];
      }
    }
    return this.modelCache;
  }

  harnessIds(): string[] {
    if (!this.harnessCache) {
      try {
        const library = new HarnessLibrary({
          dir: path.join(this.rootDir, "harnesses"),
          create: false,
        });
        const ids: string[] = [];
        for (const spec of library.listSpecs()) {
          if (spec.id.startsWith("estimate-") || spec.id.startsWith("report-")) continue;
          if (!ids.includes(spec.id)) ids.push(spec.id);
        }
        this.harnessCache = ids;
      } catch {
        this.harnessCache = [];
      }
    }
    return this.harnessCache;
  }

  systemAnswer(label: string, answer: string): void {
    this.dispatch({ type: "system.answer", user: label, answer, now: Date.now() });
  }

  openPicker(
    kind: "sessions" | "model" | "harness",
    title: string,
    items: SelectItem[],
    onSelect: (item: SelectItem) => void,
  ): void {
    const comp = new PickerComponent(
      title,
      items,
      Math.max(4, Math.min(12, this.rows - 8)),
      selectTheme(this.state.header.color),
      (item) => {
        this.closeOverlay();
        onSelect(item);
      },
      this.ascii,
    );
    this.openOverlay(comp, { kind }, { minWidth: 40 });
  }

  get ascii(): boolean {
    return envWantsAscii(this.env);
  }

  openTextOverlay(kind: "report" | "help", titleLines: string[]): void {
    const comp = new TextOverlayComponent(
      titleLines,
      () => this.rows,
      this.ascii,
      () => this.closeOverlay(),
    );
    this.openOverlay(comp, { kind }, { minWidth: 40 });
  }

  async handleCommand(line: string): Promise<void> {
    const space = line.search(/\s/);
    const command = space < 0 ? line : line.slice(0, space);
    const arg = space < 0 ? "" : line.slice(space + 1).trim();
    switch (command) {
      case "/quit":
      case "/exit":
        this.requestQuit(0);
        return;
      case "/help":
        this.openTextOverlay("help", workbenchHelpLines(this.ascii));
        return;
      case "/status":
        this.showStatus();
        return;
      case "/report":
        this.openReport();
        return;
      case "/sessions":
        if (arg) this.resumeSessionById(arg);
        else this.openSessionsPicker();
        return;
      case "/model":
        this.handleSelection("model", arg);
        return;
      case "/harness":
        this.handleSelection("harness", arg);
        return;
      case "/auto":
        this.handleAuto(arg);
        return;
      case "/theme":
        this.handleTheme(arg);
        return;
      case "/queue":
        this.handleQueue(arg);
        return;
      case "/btw":
        if (!arg) this.systemAnswer("btw", "Usage: /btw <question>");
        else await this.askBtw(arg);
        return;
      case "/bg":
        if (!arg) this.systemAnswer("bg", "Usage: /bg <text>");
        else this.startBg(arg);
        return;
      case "/fork":
        this.handleFork(arg);
        return;
      case "/":
        this.openTextOverlay("help", workbenchHelpLines(this.ascii));
        return;
      default:
        this.systemAnswer(
          "error",
          `Unknown command: ${command} (type /help for available commands)`,
        );
        return;
    }
  }

  private showStatus(): void {
    const id = this.currentSessionId;
    if (!id) {
      this.systemAnswer("status", "No active session.");
      return;
    }
    const session = findSession(id, this.env);
    const header = this.state.header;
    const lines = [
      `id: ${id}`,
      `outcome: ${session?.outcome ?? header.outcome ?? "-"}`,
      `turns: ${session?.turns ?? header.turns}`,
      `tokens: input=${header.tokensIn} output=${header.tokensOut} total=${header.tokensIn + header.tokensOut}`,
      `costUsd: ${session?.costUsd ?? header.costUsd}`,
      `context: ${header.contextPct}%`,
    ];
    this.systemAnswer("status", lines.join("\n"));
  }

  private openReport(): void {
    const report = this.state.lastReport;
    const lines = renderReportLines(report, {
      traceId: report?.traceId ?? this.state.header.sessionId,
      ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
    });
    this.openTextOverlay("report", lines);
  }

  private openSessionsPicker(): void {
    const sessions = listSessionMetadata(this.env);
    if (sessions.length === 0) {
      this.systemAnswer(
        "sessions",
        `No sessions stored yet (looked in ${sessionsDir(this.env)}). Run a task first.`,
      );
      return;
    }
    const items: SelectItem[] = sessions.map((session) => ({
      value: session.id,
      label: `${session.id} · ${session.taskId}`,
      description: `${session.outcome ?? session.status} · turns ${session.turns} · $${(session.costUsd ?? 0).toFixed(4)} · ${session.updatedAt}`,
    }));
    this.openPicker("sessions", "Sessions — Enter resumes the selected session", items, (item) => {
      this.resumeSessionById(item.value);
    });
  }

  private resumeSessionById(id: string): void {
    if (this.active || this.state.running) {
      this.systemAnswer("sessions", "A run is active; wait for it to finish before resuming.");
      return;
    }
    const metadata = findSession(id, this.env);
    if (!metadata) {
      this.systemAnswer("sessions", `Session not found: ${id}`);
      return;
    }
    this.hydrateSession(metadata);
    this.systemAnswer("sessions", `resumed session ${metadata.id}`);
  }

  private handleSelection(kind: "model" | "harness", arg: string): void {
    const apply = (value: string | null): void => {
      if (kind === "model") this.dispatch({ type: "selection", model: value });
      else this.dispatch({ type: "selection", harness: value });
      this.systemAnswer(
        kind,
        `${kind} for next run: ${value ?? "auto"}${this.state.running ? " (active run unchanged)" : ""}`,
      );
    };
    if (arg) {
      if (arg === "auto") {
        apply(null);
        return;
      }
      const pool = kind === "model" ? this.modelIds() : this.harnessIds();
      if (!pool.includes(arg)) {
        this.systemAnswer(
          kind,
          `Unknown ${kind}: ${arg}. Available: ${pool.join(", ") || "(none)"}`,
        );
        return;
      }
      apply(arg);
      return;
    }
    const pool = kind === "model" ? this.modelIds() : this.harnessIds();
    const items: SelectItem[] = [
      { value: "", label: "auto", description: "let LikeWater route the next run" },
      ...pool.map((id) => ({ value: id, label: id })),
    ];
    const current =
      kind === "model" ? this.state.header.selectedModel : this.state.header.selectedHarness;
    this.openPicker(
      kind,
      `${kind === "model" ? "Model" : "Harness"} for next run`,
      items,
      (item) => {
        apply(item.value.length > 0 ? item.value : null);
        void current;
      },
    );
  }

  private handleAuto(arg: string): void {
    let enabled: boolean;
    if (arg === "on") enabled = true;
    else if (arg === "off") enabled = false;
    else enabled = !this.state.header.autoApprove;
    this.dispatch({ type: "auto", enabled });
    this.systemAnswer("auto", `auto-approve: ${enabled ? "on (AUTO badge shown)" : "off"}`);
  }

  private handleTheme(arg: string): void {
    let color = this.state.header.color;
    if (arg === "on" || arg === "color") color = true;
    else if (arg === "off" || arg === "none" || arg === "mono") color = false;
    else color = !color;
    this.dispatch({ type: "header.patch", patch: { color } });
    this.systemAnswer("theme", `color ${color ? "on" : "off"}`);
  }

  private handleQueue(arg: string): void {
    const parts = arg.split(/\s+/).filter(Boolean);
    if (parts[0] === "clear") {
      this.dispatch({ type: "queue.clear" });
      this.systemAnswer("queue", "queue cleared");
      return;
    }
    if (parts[0] === "withdraw" || parts[0] === "drop") {
      if (this.state.queue.length === 0) {
        this.systemAnswer("queue", "queue is empty");
        return;
      }
      const index = parts[1] !== undefined ? Number(parts[1]) - 1 : undefined;
      this.dispatch({
        type: "queue.withdraw",
        ...(index !== undefined && Number.isFinite(index) ? { index } : {}),
      });
      this.systemAnswer("queue", "withdrew queued message");
      return;
    }
    if (this.state.queue.length === 0) {
      this.systemAnswer("queue", "queue is empty");
      return;
    }
    this.systemAnswer("queue", this.state.queue.map((item, i) => `${i + 1}. ${item}`).join("\n"));
  }

  private async askBtw(question: string): Promise<void> {
    if (!this.currentSessionId) {
      this.systemAnswer("btw", "No active session. Run a task first, then use /btw <question>.");
      return;
    }
    try {
      const record = await runBtw({
        sessionId: this.currentSessionId,
        question,
        rootDir: this.rootDir,
        env: this.env,
      });
      this.systemAnswer("btw", record.answer);
    } catch (error) {
      this.systemAnswer("btw", `error: ${(error as Error).message}`);
    }
  }

  private startBg(text: string): void {
    const args = ["run", "--root", this.rootDir, "--text", text, "--bg"];
    if (this.state.header.autoApprove) args.push("--allow-irreversible");
    const started = startBackgroundRun({
      argv: args,
      cliScript: resolveCliEntry(),
      env: this.env,
      cwd: process.cwd(),
    });
    this.systemAnswer("bg", `background session: ${started.sessionId}`);
    this.dispatch({
      type: "header.patch",
      patch: {
        bgCount: listBackgroundSessions(this.env).filter((s) => s.status === "running").length,
      },
    });
  }

  private handleFork(arg: string): void {
    if (this.state.running || this.active) {
      this.systemAnswer("fork", "A run is active; wait for it to finish before /fork.");
      return;
    }
    if (!this.currentSessionId) {
      this.systemAnswer("fork", "No active session. Run a task first, then use /fork.");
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
        this.systemAnswer("fork", `Unknown /fork argument: ${token}`);
        return;
      }
    }
    const session = findSession(this.currentSessionId, this.env);
    if (!session) {
      this.systemAnswer("fork", `Session not found: ${this.currentSessionId}`);
      return;
    }
    if (!fs.existsSync(session.sessionFile)) {
      this.systemAnswer("fork", `Session file not found: ${session.sessionFile}`);
      return;
    }
    const source = SessionStateSchema.parse(
      JSON.parse(fs.readFileSync(session.sessionFile, "utf8")),
    );
    let atTurn: number | undefined;
    if (turn !== undefined) {
      const parsedAt = Number(turn);
      if (!Number.isInteger(parsedAt) || parsedAt < 0) {
        this.systemAnswer("fork", `Invalid --at: ${turn} (expected non-negative integer)`);
        return;
      }
      atTurn = parsedAt;
    }
    let fork: ReturnType<typeof createForkSession>;
    try {
      fork = createForkSession({
        source,
        sourceId: session.id,
        rootDir: this.rootDir,
        env: this.env,
        atTurn,
        modelId: model ?? this.state.header.selectedModel,
        harnessId: harness ?? this.state.header.selectedHarness,
        text,
      });
    } catch (error) {
      this.systemAnswer("fork", `error: ${(error as Error).message}`);
      return;
    }
    if (fork.clamped) {
      this.systemAnswer(
        "fork",
        `--at ${fork.clamped.requested} out of range; clamped to ${fork.clamped.effective} (available turns: ${fork.clamped.available})`,
      );
    }
    const display = text ?? `${source.taskId} (fork of ${session.id}, ${fork.session.turns} turns)`;
    const sourceId = session.id;
    this.startRunWithSession(display, fork.sessionFile, fork.id, () => {
      this.dispatch({
        type: "notice",
        text: `forkedFrom ${sourceId} · forkedAtTurn ${fork.session.turns}`,
        tone: "info",
      });
    });
  }
}

function TranscriptComponent(controller: WorkbenchController): Component {
  let lastState: WorkbenchState | undefined;
  let lastWidth = -1;
  let lastAscii = false;
  let cacheLines: string[] = [];
  return {
    render(width: number): readonly string[] {
      const state = controller.state;
      const ascii = controller.ascii;
      if (state === lastState && width === lastWidth && ascii === lastAscii) return cacheLines;
      const lines = renderTranscriptLines(state, {
        width,
        now: state.now,
        color: state.header.color,
        details: state.detailsExpanded,
      });
      lastState = state;
      lastWidth = width;
      lastAscii = ascii;
      cacheLines = lines.map((line) => {
        const text = ascii ? toAscii(line) : line;
        return visibleWidth(text) <= width ? text : truncateToWidth(text, width);
      });
      return cacheLines;
    },
    invalidate(): void {
      lastState = undefined;
      lastWidth = -1;
      cacheLines = [];
    },
  };
}

function HeaderComponent(controller: WorkbenchController): Component {
  return {
    render(width: number): readonly string[] {
      const state = controller.state;
      const lines = renderHeaderLines(state, width).map((line) => {
        const text = controller.ascii ? toAscii(line) : line;
        return visibleWidth(text) <= width ? text : truncateToWidth(text, width);
      });
      return lines;
    },
    invalidate(): void {},
  };
}

function FooterComponent(controller: WorkbenchController): Component {
  return {
    render(width: number): readonly string[] {
      const state = controller.state;
      const lines = renderFooterLines(state, width).map((line) => {
        const text = controller.ascii ? toAscii(line) : line;
        return visibleWidth(text) <= width ? text : truncateToWidth(text, width);
      });
      return lines;
    },
    invalidate(): void {},
  };
}

function QueueComponent(controller: WorkbenchController): Component {
  return {
    render(width: number): readonly string[] {
      const queue = controller.state.queue;
      if (queue.length === 0) return [];
      return queue.map((item, index) => {
        const line = `  queued ${index + 1}: ${item.replace(/\s+/g, " ")} (Ctrl+X withdraw latest)`;
        const text = controller.ascii ? toAscii(line) : line;
        return truncateToWidth(text, width);
      });
    },
    invalidate(): void {},
  };
}

function ApprovalComponent(controller: WorkbenchController): Component {
  return {
    render(width: number): readonly string[] {
      const approval = controller.state.approval;
      if (!approval) return [];
      const lines = renderApprovalLines(approval, width);
      const ascii = controller.ascii;
      return lines.map((line) => {
        const text = ascii ? toAscii(line) : line;
        return truncateToWidth(text, width);
      });
    },
    invalidate(): void {},
  };
}

/** Whether the current invocation should open the full-screen pi-tui workbench. */
export function canUseFullscreenWorkbench(
  options: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    forcePlain?: boolean;
  },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (options.forcePlain) return false;
  if (envEnabled(env, "CI") || envEnabled(env, "LW_PLAIN")) return false;
  if (env.LW_PLAIN === "1") return false;
  // Custom streams (tests/embedding) keep the plain path.
  if (options.input !== undefined || options.output !== undefined) return false;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Run the full-screen interactive workbench on a real TTY using @earendil-works/pi-tui. */
export async function runWorkbench(options: WorkbenchOptions): Promise<number> {
  const controller = new WorkbenchController(options);
  const ascii = controller.ascii;
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, false, undefined, {
    mouse: false,
    scrollToEndIndicator: () => {
      const text = ascii ? "v new output (End/PgDn)" : "↓ new output (End/PgDn)";
      return controller.state.header.color ? `\x1b[7m${text}\x1b[0m` : text;
    },
  });
  controller.tui = tui;

  const transcript = TranscriptComponent(controller);
  const scroll = new ScrollView(transcript, {
    follow: "end",
    primary: true,
    overscroll: "contain",
    scrollbar: "auto",
    scrollbarTrackStyle: styleFn(controller.state.header.color, 90),
    scrollbarThumbStyle: styleFn(controller.state.header.color, 37),
  });

  const theme = editorTheme(() => controller.state.header.color, ascii);
  const editor = new WorkbenchEditor(tui, theme, ascii);
  controller.editor = editor;
  editor.onSubmit = (text) => {
    controller.submit(text);
    if (controller.state.header.color !== undefined) tui.requestRender();
  };
  editor.onChange = () => {
    tui.requestRender();
  };
  const provider = new WorkbenchAutocompleteProvider({
    basePath: process.cwd(),
    modelIds: () => controller.modelIds(),
    harnessIds: () => controller.harnessIds(),
  });
  editor.setAutocompleteProvider(provider);
  editor.onSubmit = (text) => {
    controller.submit(text);
    tui.requestRender();
  };

  const header = HeaderComponent(controller);
  const footer = FooterComponent(controller);
  const queue = QueueComponent(controller);
  const approval = ApprovalComponent(controller);

  const layout = new VStack([
    { component: header, basis: "auto", shrink: 0, minSize: 1 },
    { component: scroll, basis: 0, grow: 1, minSize: 1 },
    { component: queue, basis: "auto", shrink: 0, minSize: 0 },
    {
      component: approval,
      basis: "auto",
      shrink: 1,
      minSize: 1,
      visible: () => Boolean(controller.state.approval),
    },
    {
      component: editor,
      basis: "auto",
      shrink: 1,
      minSize: 1,
      visible: () => !controller.state.approval,
    },
    { component: footer, basis: "auto", shrink: 0, minSize: 1 },
  ]);

  controller.onChange = () => {
    tui.requestRender();
  };
  tui.setLayoutRoot(layout);
  tui.setFocus(editor);

  // Global key handling: approval panel, overlays, abort, details, queue withdraw, scroll.
  tui.addInputListener((data) => {
    const state = controller.state;
    if (state.approval) {
      if (matchesKey(data, "enter")) {
        controller.decideApproval("once");
        return { consume: true };
      }
      if (data === "a" || data === "A") {
        controller.decideApproval("all");
        return { consume: true };
      }
      if (
        data === "d" ||
        data === "D" ||
        matchesKey(data, "escape") ||
        matchesKey(data, "ctrl+c")
      ) {
        controller.decideApproval("deny");
        return { consume: true };
      }
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+o")) {
      controller.dispatch({ type: "toggle.details" });
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+x")) {
      if (state.queue.length > 0) {
        controller.dispatch({ type: "queue.withdraw" });
        controller.systemAnswer("queue", "withdrew last queued message");
      }
      return { consume: true };
    }
    if (matchesKey(data, "escape")) {
      if (editor.isShowingAutocomplete()) return undefined;
      if (state.overlay) {
        controller.closeOverlay();
        return { consume: true };
      }
      if (controller.state.running) {
        controller.abortActive();
        return { consume: true };
      }
      return undefined;
    }
    if (matchesKey(data, "ctrl+c")) {
      if (state.running || controller.autoApprove === false) {
        // Ctrl+C aborts an active run; when idle it exits.
      }
      // Check active run via state.running.
      if (state.running) controller.abortActive();
      else controller.requestQuit(0);
      return { consume: true };
    }
    if (matchesKey(data, "alt+up")) {
      tui.scrollBy(-1);
      return { consume: true };
    }
    if (matchesKey(data, "alt+down")) {
      tui.scrollBy(1);
      return { consume: true };
    }
    return undefined;
  });

  await controller.init();
  tui.start();
  controller.markStarted();
  tui.requestRender();

  const onResize = (): void => {
    controller.dispatch({
      type: "resize",
      width: process.stdout.columns || 100,
      height: process.stdout.rows || 30,
    });
  };
  process.stdout.on("resize", onResize);

  const ticker = setInterval(() => {
    if (controller.state.running || controller.state.approval) {
      controller.dispatch({ type: "tick", now: Date.now() });
    }
  }, 500);
  ticker.unref();

  const onSignal = (): void => {
    controller.interrupt();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);

  try {
    return await controller.quitPromise;
  } finally {
    clearInterval(ticker);
    process.stdout.off("resize", onResize);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    try {
      tui.stop();
    } catch {
      // Terminal may already be gone.
    }
  }
}
