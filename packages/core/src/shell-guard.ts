import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Quote-aware, best-effort guard for model-issued shell commands.
 *
 * The command is lexed into simple commands (handling quotes, escapes, control
 * operators, redirections, heredocs and command substitutions) and only
 * arguments / redirect targets that are actual filesystem paths are checked.
 * Regex arguments to grep/awk/sed, URLs/API paths, inline code and heredoc
 * bodies are not treated as filesystem paths. Relative paths are resolved
 * against the tracked shell cwd and allowed when they stay inside the
 * workspace; temp-dir paths (/tmp, $TMPDIR, os.tmpdir()) are allowed.
 *
 * This is NOT a security sandbox; shell obfuscation can bypass it.
 */

type RejectConstructor = new (reason: string) => Error;

const SAFE_ABSOLUTE_PATHS = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"]);

// Braced env-prefix literals, assembled so linters do not flag them as templates.
const HOME_ENV_PREFIX = "$" + "{HOME}";
const TMPDIR_ENV_PREFIX = "$" + "{TMPDIR}";

interface ShellWord {
  value: string;
  raw: string;
  /** Source offsets of this word in the script being checked (for path rewrites). */
  start: number;
  end: number;
}

export interface ShellPathMapping {
  from: string;
  to: string;
}

export interface ShellRewrite {
  start: number;
  end: number;
  replacement: string;
}

type ShellToken =
  | { kind: "word"; word: ShellWord }
  | { kind: "op"; op: string }
  | { kind: "redirect"; op: string; target?: ShellWord; skipCheck: boolean };

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

interface GuardState {
  workspaceAbs: string;
  workspaceReal: string;
  cwd: string;
  temps: string[];
  reject: RejectConstructor;
  depth: number;
  /** Copy-mode path mappings (origin/source absolute root -> run workspace). */
  mappings: ShellPathMapping[];
  /** Rewrites collected when a mapped path is referenced (source offsets). */
  rewrites: ShellRewrite[] | null;
}

function isMeta(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === "|" ||
    ch === "&" ||
    ch === ";" ||
    ch === "<" ||
    ch === ">" ||
    ch === "(" ||
    ch === ")"
  );
}

function extractCommandSub(
  src: string,
  start: number,
): { inner: string; next: number; balanced: boolean } {
  // src[start] === "$" and src[start + 1] === "("
  let i = start + 2;
  let depth = 1;
  let quote: "'" | '"' | null = null;
  while (i < src.length && depth > 0) {
    const ch = src[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      i += 1;
      continue;
    }
    if (ch === "$" && src[i + 1] === "(") {
      depth += 1;
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) break;
      i += 1;
      continue;
    }
    i += 1;
  }
  if (depth !== 0) {
    return { inner: src.slice(start + 2), next: src.length, balanced: false };
  }
  return { inner: src.slice(start + 2, i), next: i + 1, balanced: true };
}

function extractBacktick(src: string, start: number): { inner: string; next: number } {
  let i = start + 1;
  let inner = "";
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      const nxt = src[i + 1]!;
      if (nxt === "`" || nxt === "\\" || nxt === "$") {
        inner += nxt;
        i += 2;
        continue;
      }
      inner += "\\";
      i += 1;
      continue;
    }
    if (ch === "`") {
      return { inner, next: i + 1 };
    }
    inner += ch;
    i += 1;
  }
  return { inner, next: src.length };
}

function readWord(
  src: string,
  start: number,
  substitutions: string[],
): { word: ShellWord; next: number } {
  let i = start;
  let value = "";
  while (i < src.length) {
    const ch = src[i]!;
    if (isMeta(ch)) break;
    if (ch === "'") {
      i += 1;
      while (i < src.length && src[i] !== "'") {
        value += src[i];
        i += 1;
      }
      if (i < src.length && src[i] === "'") i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < src.length && src[i] !== '"') {
        const c = src[i]!;
        if (c === "\\" && i + 1 < src.length) {
          const nxt = src[i + 1]!;
          if (nxt === "\n") {
            i += 2;
            continue;
          }
          if (nxt === "$" || nxt === "`" || nxt === '"' || nxt === "\\") {
            value += nxt;
            i += 2;
            continue;
          }
          // POSIX double quotes preserve the backslash before other chars.
          value += "\\";
          i += 1;
          continue;
        }
        if (c === "$" && src[i + 1] === "(") {
          const sub = extractCommandSub(src, i);
          substitutions.push(sub.inner);
          value += "$__CMDSUB__";
          i = sub.next;
          continue;
        }
        if (c === "`") {
          const sub = extractBacktick(src, i);
          substitutions.push(sub.inner);
          value += "$__CMDSUB__";
          i = sub.next;
          continue;
        }
        value += c;
        i += 1;
      }
      if (i < src.length && src[i] === '"') i += 1;
      continue;
    }
    if (ch === "`") {
      const sub = extractBacktick(src, i);
      substitutions.push(sub.inner);
      value += "$__CMDSUB__";
      i = sub.next;
      continue;
    }
    if (ch === "$" && src[i + 1] === "(") {
      const sub = extractCommandSub(src, i);
      substitutions.push(sub.inner);
      value += "$__CMDSUB__";
      i = sub.next;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= src.length) {
        value += "\\";
        i += 1;
        continue;
      }
      const nxt = src[i + 1]!;
      if (nxt === "\n") {
        i += 2;
        continue;
      }
      // Windows-style traversal such as `..\outside` (escaped by the shell)
      // would otherwise collapse to a harmless-looking word `..outside`.
      const atTraversalBoundary =
        value === ".." || value.endsWith("/..") || value === "." || value.endsWith("\\");
      if (atTraversalBoundary && nxt !== " " && nxt !== "\t" && nxt !== "\r" && nxt !== "\n") {
        value += "/";
        if (nxt === "\\") i += 2;
        else i += 1;
        continue;
      }
      value += nxt;
      i += 2;
      continue;
    }
    value += ch;
    i += 1;
  }
  return { word: { value, raw: src.slice(start, i), start, end: i }, next: i };
}

function skipHeredocBodies(src: string, start: number, pending: PendingHeredoc[]): number {
  let i = start;
  for (const hd of pending) {
    while (i < src.length) {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? src.length : nl;
      let line = src.slice(i, end);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const cmp = hd.stripTabs ? line.replace(/^\t+/, "") : line;
      i = nl === -1 ? src.length : nl + 1;
      if (cmp === hd.delimiter) break;
    }
  }
  return i;
}

function tokenizeShell(src: string): { tokens: ShellToken[]; substitutions: string[] } {
  const tokens: ShellToken[] = [];
  const substitutions: string[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let i = 0;
  const n = src.length;

  const readRedirectTarget = (j: number): { target?: ShellWord; next: number } => {
    let k = j;
    while (k < n && (src[k] === " " || src[k] === "\t" || src[k] === "\r")) k += 1;
    if (k >= n || src[k] === "\n" || isMeta(src[k]!)) return { next: k };
    const { word, next } = readWord(src, k, substitutions);
    return { target: word, next };
  };

  const parseRedirect = (start: number, fdEnd: number): number => {
    // fdEnd points at the first < or > character.
    let op = "";
    let j = fdEnd;
    if (src.startsWith("<<<", j)) {
      op = "<<<";
      j += 3;
    } else if (src.startsWith("<<-", j)) {
      op = "<<-";
      j += 3;
    } else if (src.startsWith("<<", j)) {
      op = "<<";
      j += 2;
    } else if (src.startsWith("&>>", start)) {
      op = "&>>";
      j = start + 3;
    } else if (src.startsWith("&>", start)) {
      op = "&>";
      j = start + 2;
    } else if (src.startsWith(">>", j)) {
      op = ">>";
      j += 2;
    } else if (src.startsWith(">|", j)) {
      op = ">|";
      j += 2;
    } else if (src.startsWith(">&", j)) {
      op = ">&";
      j += 2;
    } else if (src.startsWith("<>", j)) {
      op = "<>";
      j += 2;
    } else if (src.startsWith("<&", j)) {
      op = "<&";
      j += 2;
    } else if (src[j] === ">") {
      op = ">";
      j += 1;
    } else {
      op = "<";
      j += 1;
    }
    if (op === "<<" || op === "<<-") {
      const { target, next } = readRedirectTarget(j);
      if (target) {
        pendingHeredocs.push({ delimiter: target.value, stripTabs: op === "<<-" });
      }
      return next;
    }
    const { target, next } = readRedirectTarget(j);
    let skipCheck = false;
    if (op === "<<<") skipCheck = true;
    if ((op === ">&" || op === "<&") && target && /^(?:\d+|-)$/.test(target.value)) {
      skipCheck = true;
    }
    tokens.push({ kind: "redirect", op, ...(target ? { target } : {}), skipCheck });
    return next;
  };

  while (i < n) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (ch === "#") {
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ kind: "op", op: "\n" });
      i += 1;
      if (pendingHeredocs.length > 0) {
        i = skipHeredocBodies(src, i, pendingHeredocs);
        pendingHeredocs.length = 0;
      }
      continue;
    }
    if (src.startsWith("&&", i)) {
      tokens.push({ kind: "op", op: "&&" });
      i += 2;
      continue;
    }
    if (src.startsWith("||", i)) {
      tokens.push({ kind: "op", op: "||" });
      i += 2;
      continue;
    }
    if (src.startsWith(";;", i)) {
      tokens.push({ kind: "op", op: ";;" });
      i += 2;
      continue;
    }
    if (src.startsWith("&>>", i) || src.startsWith("&>", i)) {
      i = parseRedirect(i, i);
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      tokens.push({ kind: "op", op: ch });
      i += 1;
      continue;
    }
    if (ch === ">" || ch === "<") {
      i = parseRedirect(i, i);
      continue;
    }
    // Optional fd prefix before a redirect: 2>, 2>&1, 1>>file
    if (ch >= "0" && ch <= "9") {
      let fdEnd = i;
      while (fdEnd < n && src[fdEnd]! >= "0" && src[fdEnd]! <= "9") fdEnd += 1;
      if (fdEnd > i && fdEnd < n && (src[fdEnd] === ">" || src[fdEnd] === "<")) {
        i = parseRedirect(i, fdEnd);
        continue;
      }
    }
    const { word, next } = readWord(src, i, substitutions);
    if (next === i) {
      i += 1;
      continue;
    }
    tokens.push({ kind: "word", word });
    i = next;
  }
  return { tokens, substitutions };
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function tempRoots(): string[] {
  const roots = new Set<string>();
  const add = (p: string | undefined): void => {
    if (!p || !path.isAbsolute(p)) return;
    roots.add(path.resolve(p));
  };
  add("/tmp");
  add("/var/tmp");
  add("/private/tmp");
  add("/private/var/folders");
  add(os.tmpdir());
  add(process.env.TMPDIR);
  add(process.env.TEMP);
  add(process.env.TMP);
  return [...roots];
}

function rejected(state: GuardState, reason: string): Error {
  return new state.reject(reason);
}

function allowedRootFor(state: GuardState): string {
  // When cwd is inside the workspace (the common case), relative paths may only
  // resolve inside the workspace. When cwd was explicitly changed to a temp dir
  // (e.g. `cd /tmp`), relative paths may resolve inside that temp root.
  if (isInside(state.workspaceAbs, state.cwd) || isInside(state.workspaceReal, state.cwd)) {
    return state.workspaceAbs;
  }
  for (const temp of state.temps) {
    if (isInside(temp, state.cwd)) return temp;
  }
  return state.workspaceAbs;
}

function isAllowedAbsolute(state: GuardState, resolved: string): boolean {
  if (SAFE_ABSOLUTE_PATHS.has(resolved)) return true;
  if (isInside(state.workspaceAbs, resolved) || isInside(state.workspaceReal, resolved))
    return true;
  for (const temp of state.temps) {
    if (isInside(temp, resolved)) return true;
  }
  return false;
}

function shellQuoteWord(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function mapAbsolutePath(resolved: string, state: GuardState): string | undefined {
  if (state.mappings.length === 0) return undefined;
  for (const mapping of state.mappings) {
    const from = path.resolve(mapping.from);
    const to = path.resolve(mapping.to);
    if (resolved === from) return to;
    if (resolved.startsWith(from + path.sep)) {
      const rel = path.relative(from, resolved);
      return path.join(to, rel);
    }
  }
  return undefined;
}

function recordRewrite(
  state: GuardState,
  word: ShellWord | undefined,
  value: string,
  mapped: string,
  offsetInWord?: number,
): void {
  if (!state.rewrites || !word) return;
  let offset = offsetInWord;
  if (offset === undefined) {
    if (word.value === value) offset = 0;
    else {
      const idx = word.value.indexOf(value);
      if (idx === -1) return;
      offset = idx;
    }
  }
  if (word.value.slice(offset, offset + value.length) !== value) return;
  const newValue = word.value.slice(0, offset) + mapped + word.value.slice(offset + value.length);
  state.rewrites.push({
    start: word.start,
    end: word.end,
    replacement: shellQuoteWord(newValue),
  });
}

function checkPathToken(
  value: string,
  state: GuardState,
  word?: ShellWord,
  offsetInWord?: number,
): string | undefined {
  if (!value || value === "-") return undefined;
  const v = value.includes("\\") ? value.replace(/\\/g, "/") : value;
  if (
    v === "~" ||
    v.startsWith("~/") ||
    /^~[A-Za-z0-9._-]+(?:\/|$)/.test(v) ||
    v.startsWith("$HOME") ||
    v.startsWith(HOME_ENV_PREFIX)
  ) {
    throw rejected(
      state,
      `home-directory paths are not allowed in shell commands: ${value} (allowed root: ${state.workspaceAbs})`,
    );
  }
  if (v.startsWith("$TMPDIR") || v.startsWith(TMPDIR_ENV_PREFIX)) return undefined;
  if (v.includes("$") || v.includes("`")) return undefined;
  if (v.startsWith("/")) {
    const resolved = path.resolve(v);
    if (isInside(state.workspaceAbs, resolved) || isInside(state.workspaceReal, resolved)) {
      return resolved;
    }
    const mapped = mapAbsolutePath(resolved, state);
    if (mapped !== undefined) {
      if (!state.rewrites) {
        throw rejected(
          state,
          `origin path mapping is not supported inside a nested shell script: ${value} (allowed root: ${state.workspaceAbs})`,
        );
      }
      recordRewrite(state, word, value, mapped, offsetInWord);
      return mapped;
    }
    if (isAllowedAbsolute(state, resolved)) return resolved;
    const hints: string[] = [
      `allowed root: ${state.workspaceAbs}`,
      "temp dirs like /tmp and $TMPDIR are allowed",
    ];
    if (state.mappings.length > 0) {
      hints.push(`mapped origins: ${state.mappings.map((m) => `${m.from} -> ${m.to}`).join(", ")}`);
    }
    throw rejected(
      state,
      `absolute path outside workspace is not allowed: ${value} (${hints.join("; ")})`,
    );
  }
  if (!v.includes("/") && v !== "." && v !== "..") return undefined;
  const resolved = path.resolve(state.cwd, v);
  const root = allowedRootFor(state);
  const allowed =
    isInside(state.workspaceAbs, resolved) ||
    isInside(state.workspaceReal, resolved) ||
    (root !== state.workspaceAbs && isInside(root, resolved));
  if (allowed) return resolved;
  throw rejected(
    state,
    `shell command path traversal escapes workspace: ${value} (allowed root: ${root})`,
  );
}

function looksLikePathArg(word: ShellWord): boolean {
  const v = word.value;
  if (!v || v === "-") return false;
  if (v === "." || v === ".." || v.startsWith("./") || v.startsWith("../") || v.startsWith("~")) {
    return true;
  }
  if (v.startsWith("/")) return !v.startsWith("//") && !v.includes("://");
  if (v.startsWith("$TMPDIR") || v.startsWith(TMPDIR_ENV_PREFIX)) return true;
  if (v.startsWith("$HOME") || v.startsWith(HOME_ENV_PREFIX)) return true;
  if (v.includes("://")) return false;
  if (v.includes("/")) return true;
  if (v.includes("\\") && (v.includes("..\\") || v.startsWith(".\\"))) return true;
  return false;
}

function isAssignment(word: ShellWord): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.raw);
}

const NON_PATH_VALUE_OPTIONS = new Set([
  "-e",
  "-t",
  "-m",
  "-g",
  "-S",
  "-G",
  "-u",
  "-x",
  "--regexp",
  "--regex",
  "--eval",
  "--expression",
  "--testNamePattern",
  "--test-name-pattern",
  "--grep",
  "--grep-invert",
  "--filter",
  "--pattern",
  "--query",
  "--message",
  "--title",
  "--description",
  "--url",
  "--header",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--format",
  "--pretty",
  "--sort",
  "--sortr",
  "--glob",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--color",
  "--colour",
  "--label",
  "--author",
  "--since",
  "--until",
  "--type",
  "--type-not",
  "--max-count",
  "--max-depth",
  "-A",
  "-B",
  "-C",
  "-n",
  "-P",
]);

const PATHISH_OPTION_NAME =
  /(^|[-_])(config|file|path|dir|directory|output|out|destination|dest|prefix|cwd|root|target|manifest|lockfile|log|input|source|template|report)([-_]|$)/i;

function isPathishOptionName(name: string): boolean {
  const normalized = name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  return PATHISH_OPTION_NAME.test(normalized);
}

const PATH_SHORT_OPTIONS = new Set(["-o", "-C", "-d"]);
const SHORT_NON_PATH_VALUE_OPTIONS = new Set(["-e", "-t", "-m", "-g", "-S", "-G", "-u"]);

const WRAPPER_COMMANDS = new Set([
  "timeout",
  "env",
  "sudo",
  "nice",
  "nohup",
  "time",
  "command",
  "exec",
  "stdbuf",
  "xargs",
]);

const ECHO_LIKE_COMMANDS = new Set([
  "echo",
  "printf",
  "true",
  "false",
  ":",
  "exit",
  "return",
  "set",
  "export",
  "unset",
  "alias",
  "unalias",
  "pwd",
  "which",
  "type",
  "sleep",
  "seq",
  "date",
  "whoami",
  "id",
  "uname",
  "hostname",
  "trap",
  "wait",
  "shift",
]);

const CURL_LIKE_COMMANDS = new Set(["curl", "wget", "http", "https", "xh", "httpie"]);
const GREP_LIKE_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "ugrep"]);
const AWK_LIKE_COMMANDS = new Set(["awk", "gawk", "mawk", "nawk"]);
const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const CODE_COMMANDS = new Set(["node", "python", "python3", "perl", "ruby", "php", "deno", "bun"]);
const TEST_LIKE_COMMANDS = new Set(["test", "[", "[[", "exists"]);

/** Consume an option argument for a short-flag cluster; returns how many extra words to skip. */
function shortClusterExtra(
  v: string,
  args: ShellWord[],
  i: number,
  patternMode: "grep" | "sed" | "awk",
  state: GuardState,
  onPattern: () => void,
): number {
  // v starts with "-" and not "--"
  for (let k = 1; k < v.length; k += 1) {
    const c = v[k]!;
    if (patternMode === "grep") {
      if (c === "e") {
        onPattern();
        return k < v.length - 1 ? 0 : 1;
      }
      if (c === "f") {
        onPattern();
        if (k < v.length - 1) {
          checkPathToken(v.slice(k + 1), state, args[i], k + 1);
          return 0;
        }
        if (i + 1 < args.length) checkPathToken(args[i + 1]!.value, state, args[i + 1]);
        return 1;
      }
      if (c === "A" || c === "B" || c === "C" || c === "m") {
        return k < v.length - 1 ? 0 : 1;
      }
    } else if (patternMode === "sed") {
      if (c === "e") {
        onPattern();
        return k < v.length - 1 ? 0 : 1;
      }
      if (c === "f") {
        onPattern();
        if (k < v.length - 1) {
          checkPathToken(v.slice(k + 1), state, args[i], k + 1);
          return 0;
        }
        if (i + 1 < args.length) checkPathToken(args[i + 1]!.value, state, args[i + 1]);
        return 1;
      }
    } else {
      if (c === "f" || c === "e") {
        onPattern();
        if (k < v.length - 1) {
          if (c === "f") checkPathToken(v.slice(k + 1), state, args[i], k + 1);
          return 0;
        }
        if (c === "f" && i + 1 < args.length)
          checkPathToken(args[i + 1]!.value, state, args[i + 1]);
        return 1;
      }
      if (c === "F" || c === "v") {
        return k < v.length - 1 ? 0 : 1;
      }
    }
  }
  return 0;
}

function checkGrepArgs(args: ShellWord[], state: GuardState): void {
  let patternSupplied = false;
  let afterDoubleDash = false;
  let i = 0;
  while (i < args.length) {
    const v = args[i]!.value;
    if (!afterDoubleDash && v === "--") {
      afterDoubleDash = true;
      i += 1;
      continue;
    }
    if (!afterDoubleDash && v.startsWith("-") && v !== "-") {
      if (v.startsWith("--")) {
        const eq = v.indexOf("=");
        if (eq !== -1) {
          const name = v.slice(0, eq);
          const val = v.slice(eq + 1);
          if (name === "--regexp") patternSupplied = true;
          else if (name === "--file") {
            patternSupplied = true;
            checkPathToken(val, state, args[i], eq + 1);
          } else if (name === "--exclude-from" || name === "--include-from") {
            checkPathToken(val, state, args[i], eq + 1);
          }
          i += 1;
          continue;
        }
        if (v === "--regexp") {
          patternSupplied = true;
          i += 2;
          continue;
        }
        if (v === "--file") {
          patternSupplied = true;
          if (i + 1 < args.length) checkPathToken(args[i + 1]!.value, state, args[i + 1]);
          i += 2;
          continue;
        }
        if (v === "--exclude-from" || v === "--include-from") {
          if (i + 1 < args.length) checkPathToken(args[i + 1]!.value, state, args[i + 1]);
          i += 2;
          continue;
        }
        if (GREP_VALUE_OPTIONS.has(v)) {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      const extra = shortClusterExtra(v, args, i, "grep", state, () => {
        patternSupplied = true;
      });
      i += 1 + extra;
      continue;
    }
    if (!patternSupplied) {
      patternSupplied = true;
      i += 1;
      continue;
    }
    checkPathToken(v, state, args[i]);
    i += 1;
  }
}

const GREP_VALUE_OPTIONS = new Set([
  "--after-context",
  "--before-context",
  "--context",
  "--max-count",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--glob",
  "--type",
  "--type-not",
  "--threads",
  "--max-depth",
  "--sort",
  "--color",
  "--colour",
  "--binary-files",
  "--devices",
  "--directories",
  "--label",
]);

function checkSedArgs(args: ShellWord[], state: GuardState, awkMode: boolean): void {
  let scriptSupplied = false;
  let afterDoubleDash = false;
  let i = 0;
  while (i < args.length) {
    const v = args[i]!.value;
    if (!afterDoubleDash && v === "--") {
      afterDoubleDash = true;
      i += 1;
      continue;
    }
    if (!afterDoubleDash && v.startsWith("-") && v !== "-") {
      if (v.startsWith("--")) {
        const eq = v.indexOf("=");
        const name = eq === -1 ? v : v.slice(0, eq);
        const val = eq === -1 ? undefined : v.slice(eq + 1);
        if (name === "--expression" || name === "--file") {
          scriptSupplied = true;
          if (name === "--file") {
            if (val !== undefined) checkPathToken(val, state, args[i], eq + 1);
            else if (i + 1 < args.length) checkPathToken(args[i + 1]!.value, state, args[i + 1]);
          }
          i += val === undefined ? 2 : 1;
          continue;
        }
        if (awkMode && (name === "--field-separator" || name === "--assign")) {
          i += val === undefined ? 2 : 1;
          continue;
        }
        if (!awkMode && name === "--in-place" && val !== undefined) {
          if (val.startsWith(".") || val.includes("/")) checkPathToken(val, state, args[i], eq + 1);
        }
        i += 1;
        continue;
      }
      if (!awkMode && /^-[A-Za-z]*e/.test(v)) {
        scriptSupplied = true;
        const extra = shortClusterExtra(v, args, i, "sed", state, () => {
          scriptSupplied = true;
        });
        i += 1 + extra;
        continue;
      }
      if (v.startsWith("-f") && !awkMode) {
        scriptSupplied = true;
        const extra = shortClusterExtra(v, args, i, "sed", state, () => {
          scriptSupplied = true;
        });
        i += 1 + extra;
        continue;
      }
      if (awkMode) {
        const extra = shortClusterExtra(v, args, i, "awk", state, () => {
          scriptSupplied = true;
        });
        i += 1 + extra;
        continue;
      }
      i += 1;
      continue;
    }
    if (!scriptSupplied) {
      scriptSupplied = true;
      i += 1;
      continue;
    }
    checkPathToken(v, state, args[i]);
    i += 1;
  }
}

function checkFindArgs(args: ShellWord[], state: GuardState): void {
  for (const w of args) {
    const v = w.value;
    if (v.startsWith("-") || v === "!" || v === "(" || v === ")") break;
    checkPathToken(v, state, w);
  }
}

const CURL_PATH_OPTIONS = new Set([
  "-o",
  "--output",
  "-D",
  "--dump-header",
  "-c",
  "--cookie-jar",
  "-K",
  "--config",
  "-T",
  "--upload-file",
  "--output-dir",
  "--cacert",
  "--cert",
  "--key",
  "--capath",
  "--trace",
  "--trace-ascii",
  "-O",
  "--output-document",
  "-P",
  "--directory-prefix",
  "-a",
  "--append-output",
  "-i",
  "--input-file",
  "--session",
  "--auth-file",
]);

function checkCurlArgs(args: ShellWord[], state: GuardState): void {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (v === "--") break;
    if (!v.startsWith("-") || v === "-") continue; // URLs / API paths are not filesystem paths
    if (v.startsWith("--") && v.includes("=")) {
      const eq = v.indexOf("=");
      const name = v.slice(0, eq);
      const val = v.slice(eq + 1);
      if (CURL_PATH_OPTIONS.has(name)) checkPathToken(val, state, args[i], eq + 1);
      else if (
        (name === "--data" || name === "--data-binary" || name === "--data-raw") &&
        val.startsWith("@")
      ) {
        checkPathToken(val.slice(1), state, args[i], eq + 2);
      }
      continue;
    }
    if (CURL_PATH_OPTIONS.has(v)) {
      if (i + 1 < args.length) {
        checkPathToken(args[i + 1]!.value, state, args[i + 1]);
        i += 1;
      }
      continue;
    }
    if (v === "-d" || v === "--data" || v === "--data-binary" || v === "--data-raw") {
      const next = args[i + 1]?.value;
      if (next && next.startsWith("@")) checkPathToken(next.slice(1), state, args[i + 1], 1);
      i += 1;
      continue;
    }
    if (v.length > 2 && !v.startsWith("--")) {
      const flag = v.slice(0, 2);
      if (CURL_PATH_OPTIONS.has(flag)) {
        checkPathToken(v.slice(2), state, args[i], 2);
      } else if (flag === "-d" && v.slice(2).startsWith("@")) {
        checkPathToken(v.slice(3), state, args[i], 3);
      }
    }
  }
}

function checkCodeArgs(cmdName: string, args: ShellWord[], state: GuardState): void {
  const codeOptions = new Set(
    cmdName === "python" || cmdName === "python3"
      ? ["-c"]
      : cmdName === "php"
        ? ["-r"]
        : ["-e", "-p", "--eval", "--print"],
  );
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i]!;
    const v = w.value;
    if (v === "--") {
      for (let j = i + 1; j < args.length; j += 1) {
        if (looksLikePathArg(args[j]!)) checkPathToken(args[j]!.value, state, args[j]);
      }
      return;
    }
    if (v.startsWith("-") && v !== "-") {
      if (codeOptions.has(v) || v.startsWith("--eval=") || v.startsWith("--print=")) {
        i += 1;
        continue;
      }
      if (cmdName === "perl" && /^-[A-Za-z]*e[A-Za-z]*$/.test(v)) {
        i += 1;
        continue;
      }
      if (cmdName === "node" && (v === "-e" || v === "--eval")) {
        i += 1;
        continue;
      }
      continue;
    }
    if ((cmdName === "deno" || cmdName === "bun") && v === "eval" && args[i + 1]) {
      i += 1;
      continue;
    }
    if (looksLikePathArg(w)) checkPathToken(v, state, w);
  }
}

function checkShellArgs(args: ShellWord[], state: GuardState): void {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (v === "--") break;
    if (v.startsWith("-") && v !== "-") {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(v)) {
        const script = args[i + 1]?.value;
        if (script !== undefined) checkScript(script, state);
        return;
      }
      continue;
    }
    break;
  }
}

function processGenericArgs(args: ShellWord[], state: GuardState): void {
  let afterDoubleDash = false;
  let i = 0;
  while (i < args.length) {
    const w = args[i]!;
    const v = w.value;
    if (!afterDoubleDash && v === "--") {
      afterDoubleDash = true;
      i += 1;
      continue;
    }
    if (!afterDoubleDash && v.startsWith("-") && v !== "-") {
      if (v.startsWith("--")) {
        const eq = v.indexOf("=");
        if (eq !== -1) {
          const name = v.slice(0, eq);
          const val = v.slice(eq + 1);
          if (isPathishOptionName(name)) checkPathToken(val, state, args[i], eq + 1);
          i += 1;
          continue;
        }
        if (NON_PATH_VALUE_OPTIONS.has(v)) {
          i += 2;
          continue;
        }
        if (isPathishOptionName(v) && i + 1 < args.length) {
          checkPathToken(args[i + 1]!.value, state, args[i + 1]);
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (NON_PATH_VALUE_OPTIONS.has(v) || SHORT_NON_PATH_VALUE_OPTIONS.has(v)) {
        i += 2;
        continue;
      }
      if (PATH_SHORT_OPTIONS.has(v)) {
        if (i + 1 < args.length) checkPathToken(args[i + 1]!.value, state, args[i + 1]);
        i += 2;
        continue;
      }
      if (v.length > 2) {
        const flag = v.slice(0, 2);
        if (PATH_SHORT_OPTIONS.has(flag)) {
          checkPathToken(v.slice(2), state, args[i], 2);
        }
      }
      i += 1;
      continue;
    }
    if (looksLikePathArg(w)) checkPathToken(v, state, w);
    i += 1;
  }
}

function commandBasename(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function checkCommandWord(word: ShellWord, state: GuardState): void {
  const v = word.value;
  if (!v || v.includes("$") || v.includes("`")) return;
  if (
    v === "~" ||
    v.startsWith("~/") ||
    /^~[A-Za-z0-9._-]+(?:\/|$)/.test(v) ||
    v.startsWith("$HOME") ||
    v.startsWith(HOME_ENV_PREFIX)
  ) {
    throw rejected(
      state,
      `home-directory paths are not allowed in shell commands: ${v} (allowed root: ${state.workspaceAbs})`,
    );
  }
  if (v.includes("/") || v.startsWith(".")) checkPathToken(v, state, word);
}

function updateCwdFromCd(args: ShellWord[], state: GuardState): void {
  let afterDoubleDash = false;
  let target: ShellWord | undefined;
  for (const w of args) {
    const v = w.value;
    if (!afterDoubleDash && v === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && v.startsWith("-") && v !== "-") continue;
    target = w;
    break;
  }
  if (!target) return;
  const v = target.value;
  if (v === "-") return;
  const checked = checkPathToken(v, state, target);
  const effective = checked ?? v;
  const normalized = effective.includes("\\") ? effective.replace(/\\/g, "/") : effective;
  if (normalized.includes("$") || normalized.includes("`")) return;
  state.cwd = path.isAbsolute(normalized)
    ? path.resolve(normalized)
    : path.resolve(state.cwd, normalized);
}

function unwrapCommand(
  cmdName: string,
  args: ShellWord[],
  state: GuardState,
): { cmdName: string; args: ShellWord[] } | null {
  let name = cmdName;
  let rest = args;
  let guard = 0;
  while (WRAPPER_COMMANDS.has(name) && guard < 8) {
    guard += 1;
    const currentName = name;
    let i = 0;
    if (currentName === "timeout") {
      while (i < rest.length && rest[i]!.value.startsWith("-")) {
        const v = rest[i]!.value;
        if (v === "-s" || v === "--signal" || v === "-k" || v === "--kill-after") i += 1;
        i += 1;
      }
      if (i < rest.length) i += 1; // duration
    } else if (currentName === "env") {
      while (i < rest.length) {
        const v = rest[i]!.value;
        if (v === "--") {
          i += 1;
          break;
        }
        if (v.startsWith("-") && v !== "-") {
          if (v === "-u" || v === "--unset") i += 1;
          if (v === "-C" || v === "--chdir") {
            if (rest[i + 1]) checkPathToken(rest[i + 1]!.value, state, rest[i + 1]);
            i += 1;
          }
          i += 1;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) {
          i += 1;
          continue;
        }
        break;
      }
    } else if (currentName === "nice") {
      while (i < rest.length && rest[i]!.value.startsWith("-")) {
        if (rest[i]!.value === "-n" || rest[i]!.value === "--adjustment") i += 1;
        i += 1;
      }
    } else if (currentName === "xargs") {
      while (i < rest.length && rest[i]!.value.startsWith("-")) {
        const v = rest[i]!.value;
        if (v === "-a" || v === "--arg-file") {
          if (rest[i + 1]) checkPathToken(rest[i + 1]!.value, state, rest[i + 1]);
          i += 2;
          continue;
        }
        if (
          v === "-I" ||
          v === "-L" ||
          v === "-n" ||
          v === "-P" ||
          v === "-s" ||
          v === "-d" ||
          v === "-E" ||
          v === "--replace" ||
          v === "--max-args" ||
          v === "--max-procs" ||
          v === "--delimiter"
        ) {
          i += 1;
        }
        i += 1;
      }
    } else if (currentName === "stdbuf") {
      while (i < rest.length && rest[i]!.value.startsWith("-")) {
        const v = rest[i]!.value;
        if (v === "-i" || v === "-o" || v === "-e") i += 1;
        i += 1;
      }
    } else if (currentName === "sudo") {
      while (i < rest.length && rest[i]!.value.startsWith("-")) {
        const v = rest[i]!.value;
        if (["-u", "-g", "-C", "-D", "-p", "-r", "-t", "-T", "-U"].includes(v)) i += 1;
        i += 1;
      }
    } else {
      // nohup, time, command, exec
      while (i < rest.length && rest[i]!.value.startsWith("-")) i += 1;
    }
    if (i >= rest.length) return null;
    const inner = rest[i]!;
    checkCommandWord(inner, state);
    name = commandBasename(inner.value);
    rest = rest.slice(i + 1);
  }
  return { cmdName: name, args: rest };
}

function processSimpleCommand(
  words: ShellWord[],
  redirects: Array<{ target?: ShellWord; skipCheck: boolean }>,
  state: GuardState,
): void {
  for (const r of redirects) {
    if (r.target && !r.skipCheck) checkPathToken(r.target.value, state, r.target);
  }
  let idx = 0;
  while (idx < words.length && isAssignment(words[idx]!)) idx += 1;
  if (idx >= words.length) return;

  const cmdWord = words[idx]!;
  idx += 1;
  checkCommandWord(cmdWord, state);
  const outerName = commandBasename(cmdWord.value);
  const unwrapped = unwrapCommand(outerName, words.slice(idx), state);
  if (unwrapped === null) return;
  const effectiveName = unwrapped.cmdName;
  const args = unwrapped.args;

  if (effectiveName === "cd" || effectiveName === "pushd") {
    updateCwdFromCd(args, state);
    return;
  }
  if (TEST_LIKE_COMMANDS.has(effectiveName)) {
    for (const w of args) {
      const v = w.value;
      if (v === "--" || v === "!" || v === "(" || v === ")") continue;
      if (v.startsWith("-") && v !== "-") continue;
      if (looksLikePathArg(w)) checkPathToken(v, state, w);
    }
    return;
  }
  if (effectiveName === "popd") return;
  if (GREP_LIKE_COMMANDS.has(effectiveName)) {
    checkGrepArgs(args, state);
    return;
  }
  if (effectiveName === "sed") {
    checkSedArgs(args, state, false);
    return;
  }
  if (AWK_LIKE_COMMANDS.has(effectiveName)) {
    checkSedArgs(args, state, true);
    return;
  }
  if (effectiveName === "find") {
    checkFindArgs(args, state);
    return;
  }
  if (CURL_LIKE_COMMANDS.has(effectiveName)) {
    checkCurlArgs(args, state);
    return;
  }
  if (ECHO_LIKE_COMMANDS.has(effectiveName)) return;
  if (SHELL_COMMANDS.has(effectiveName)) {
    checkShellArgs(args, state);
    return;
  }
  if (CODE_COMMANDS.has(effectiveName)) {
    checkCodeArgs(effectiveName, args, state);
    return;
  }
  if (effectiveName === "git") {
    let i = 0;
    while (i < args.length) {
      const v = args[i]!.value;
      if (v === "-C" || v === "--git-dir" || v === "--work-tree") {
        if (args[i + 1]) checkPathToken(args[i + 1]!.value, state, args[i + 1]);
        i += 2;
        continue;
      }
      if (v.startsWith("--git-dir=") || v.startsWith("--work-tree=")) {
        checkPathToken(v.slice(v.indexOf("=") + 1), state, args[i], v.indexOf("=") + 1);
        i += 1;
        continue;
      }
      if (v.startsWith("-C") && v.length > 2) {
        checkPathToken(v.slice(2), state, args[i], 2);
        i += 1;
        continue;
      }
      if (v === "-c" || v === "--config-env") {
        i += 2;
        continue;
      }
      if (v.startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= args.length) return;
    const sub = args[i]!.value;
    const rest = args.slice(i + 1);
    if (sub === "grep") checkGrepArgs(rest, state);
    else processGenericArgs(rest, state);
    return;
  }
  processGenericArgs(args, state);
}

function checkScript(script: string, state: GuardState): void {
  if (state.depth > 8) return;
  const nextState: GuardState = {
    ...state,
    depth: state.depth + 1,
    rewrites: state.depth === 0 ? state.rewrites : null,
  };
  const { tokens, substitutions } = tokenizeShell(script);
  for (const sub of substitutions) checkScript(sub, { ...nextState, cwd: state.cwd });
  let words: ShellWord[] = [];
  let redirects: Array<{ target?: ShellWord; skipCheck: boolean }> = [];
  const cwdStack: string[] = [];
  const flush = (): void => {
    if (words.length > 0 || redirects.length > 0) {
      processSimpleCommand(words, redirects, nextState);
      words = [];
      redirects = [];
    }
  };
  for (const token of tokens) {
    if (token.kind === "word") {
      words.push(token.word);
    } else if (token.kind === "redirect") {
      redirects.push({
        ...(token.target ? { target: token.target } : {}),
        skipCheck: token.skipCheck,
      });
    } else {
      if (token.op === "(") {
        flush();
        cwdStack.push(nextState.cwd);
        continue;
      }
      flush();
      if (token.op === ")") {
        const restored = cwdStack.pop();
        if (restored !== undefined) nextState.cwd = restored;
      }
    }
  }
  flush();
  state.cwd = nextState.cwd;
}

/**
 * Best-effort guard for model-issued shell commands: reject path traversal
 * escaping the workspace, home-directory paths and absolute paths outside the
 * workspace. Temp directories (/tmp, $TMPDIR, os.tmpdir()) are allowed, and
 * relative paths that stay inside the workspace after lexical resolution are
 * allowed.
 */
export interface ShellGuardOptions {
  /** Copy-mode mappings: absolute paths under `from` are remapped into `to`. */
  mappings?: ShellPathMapping[];
  /** When provided, mapped paths record source rewrites here (top-level script). */
  rewrites?: ShellRewrite[];
}

/**
 * Check (and optionally collect rewrite offsets for) a model-issued shell
 * command. With `options.mappings`, absolute paths under a mapped origin are
 * allowed and rewritten into the workspace copy; paths outside both the
 * workspace and the mapped origins are rejected with an actionable hint.
 */
export function assertShellCommandAllowedWith(
  cmd: string,
  workspaceDir: string,
  reject: RejectConstructor = class extends Error {
    readonly reason: string;
    constructor(reason: string) {
      super(reason);
      this.name = "ToolRejectedError";
      this.reason = reason;
    }
  },
  options: ShellGuardOptions = {},
): void {
  const workspaceAbs = path.resolve(workspaceDir);
  let workspaceReal = workspaceAbs;
  try {
    if (fs.existsSync(workspaceAbs)) workspaceReal = fs.realpathSync(workspaceAbs);
  } catch {
    // fall back to lexical path
  }
  const state: GuardState = {
    workspaceAbs,
    workspaceReal,
    cwd: workspaceAbs,
    temps: tempRoots(),
    reject,
    depth: 0,
    mappings: (options.mappings ?? []).map((mapping) => ({
      from: path.resolve(mapping.from),
      to: path.resolve(mapping.to),
    })),
    rewrites: options.rewrites ?? null,
  };
  checkScript(cmd, state);
}

function applyRewrites(cmd: string, rewrites: ShellRewrite[]): string {
  if (rewrites.length === 0) return cmd;
  // Drop overlapping rewrites, then apply right-to-left so offsets stay valid.
  const sorted = [...rewrites].sort((a, b) => a.start - b.start || b.end - a.end);
  const accepted: ShellRewrite[] = [];
  let lastEnd = -1;
  for (const rewrite of sorted) {
    if (rewrite.start < lastEnd) continue;
    accepted.push(rewrite);
    lastEnd = rewrite.end;
  }
  let out = cmd;
  for (let i = accepted.length - 1; i >= 0; i -= 1) {
    const rewrite = accepted[i]!;
    out = out.slice(0, rewrite.start) + rewrite.replacement + out.slice(rewrite.end);
  }
  return out;
}

export interface RewriteShellCommandResult {
  command: string;
  rewritten: boolean;
  mappings: ShellPathMapping[];
}

/**
 * Validate a shell command and rewrite absolute paths under mapped origins
 * (copy-mode origin/source workspaces) to the run workspace copy.
 */
export function rewriteShellCommandPaths(
  cmd: string,
  workspaceDir: string,
  mappings: ShellPathMapping[],
  reject: RejectConstructor,
): RewriteShellCommandResult {
  const rewrites: ShellRewrite[] = [];
  assertShellCommandAllowedWith(cmd, workspaceDir, reject, {
    mappings,
    rewrites,
  });
  const normalizedMappings = mappings.map((mapping) => ({
    from: path.resolve(mapping.from),
    to: path.resolve(mapping.to),
  }));
  if (rewrites.length === 0) {
    return { command: cmd, rewritten: false, mappings: normalizedMappings };
  }
  const command = applyRewrites(cmd, rewrites);
  // Re-validate the rewritten command so every path is inside the workspace.
  assertShellCommandAllowedWith(command, workspaceDir, reject);
  return { command, rewritten: true, mappings: normalizedMappings };
}
