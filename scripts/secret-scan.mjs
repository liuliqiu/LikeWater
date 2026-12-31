#!/usr/bin/env node
// Local pre-commit secret/path guard (no network or account required).
//
// Usage:
//   scripts/secret-scan.mjs [staged|tree|history|check-paths <paths...>]
//
// `staged` (the default, also used by .githooks/pre-commit) checks the staged
// diff against .gitleaks.toml and blocks raw selfdev artifacts from entering the
// index. Secrets are always passed to gitleaks with --redact and are never
// echoed in full by this script.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RAW_ARTIFACT_BASENAMES = new Set(["session.json", "trace.jsonl", "result.json"]);
// Only direct, date-prefixed daily Markdown summaries are allowed under docs/selfdev/.
// Existing reports such as 2026-12-19-cli.md / 2026-12-20-issues.md match this.
const SELFDEV_ALLOWED = /^docs\/selfdev\/[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[a-z0-9][a-z0-9-]*)?\.md$/;

function usage() {
  console.error("Usage: scripts/secret-scan.mjs [staged|tree|history|check-paths <paths...>]");
  console.error("  staged       scan staged diff and staged path policy (default; pre-commit)");
  console.error("  tree         scan working tree and tracked path policy");
  console.error("  history      scan full git history");
  console.error("  check-paths  check path policy only for supplied paths");
}

function pathViolation(filePath) {
  const rel = filePath.replace(/^\.\//, "").replaceAll("\\", "/");
  if (rel.startsWith("docs/selfdev/")) {
    if (!SELFDEV_ALLOWED.test(rel)) {
      return "docs/selfdev/ only allows direct date-prefixed daily Markdown summaries (YYYY-MM-DD*.md)";
    }
    return null;
  }
  const base = path.posix.basename(rel);
  if (RAW_ARTIFACT_BASENAMES.has(base)) {
    return `raw run artifact filename "${base}" is not allowed in Git`;
  }
  if (base === "task.yaml" && !rel.startsWith("tasksets/")) {
    return "raw task.yaml is only allowed under tasksets/";
  }
  return null;
}

function collectViolations(files) {
  const seen = new Set();
  const violations = [];
  for (const file of files) {
    const rel = file.replace(/^\.\//, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const reason = pathViolation(rel);
    if (reason) violations.push({ file: rel, reason });
  }
  return violations;
}

function reportViolations(violations) {
  console.error("path policy failed: disallowed raw artifact path(s):");
  for (const v of violations) console.error(`  - ${v.file}: ${v.reason}`);
  console.error("Unstage with: git rm --cached -- <path>");
  console.error("See AGENTS.md section 6.5 and docs/security/secret-scan.md.");
}

function gitOutput(root, args) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || "").trim()}`);
  }
  return res.stdout;
}

function stagedFiles(root) {
  return gitOutput(root, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"])
    .split("\0")
    .filter(Boolean);
}

function trackedFiles(root) {
  return gitOutput(root, ["ls-files", "-z"]).split("\0").filter(Boolean);
}

function findGitleaks() {
  const bin = process.env.GITLEAKS_BIN?.trim() || "gitleaks";
  const probe = spawnSync(bin, ["version"], { encoding: "utf8" });
  if (probe.error) {
    if (probe.error.code === "ENOENT") {
      console.error(
        `secret scan failed: gitleaks command not found (${bin}). Install gitleaks on PATH or set GITLEAKS_BIN; the hook fails closed so secrets are not committed unscanned.`,
      );
    } else {
      console.error(`secret scan failed: could not run ${bin}: ${probe.error.message}`);
    }
    return null;
  }
  if (probe.status !== 0) {
    console.error(
      `secret scan failed: ${bin} version exited ${probe.status}: ${(probe.stderr || "").trim()}`,
    );
    return null;
  }
  return bin;
}

function leakSummary(finding) {
  const file = finding.File || finding.file || "(unknown file)";
  const line = finding.StartLine ?? finding.startLine;
  const rule = finding.RuleID || finding.ruleId || "(unknown rule)";
  return `  - ${line ? `${file}:${line}` : file} rule=${rule}`;
}

function runGitleaks(root, mode) {
  const bin = findGitleaks();
  if (!bin) return false;
  const configPath = path.join(root, ".gitleaks.toml");
  if (!fs.existsSync(configPath)) {
    console.error(`secret scan failed: config not found: ${configPath}`);
    return false;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-secret-scan-"));
  const reportPath = path.join(tmpDir, "gitleaks.json");
  try {
    const common = [
      "--config",
      configPath,
      "--redact",
      "--no-banner",
      "--no-color",
      "--report-format",
      "json",
      "--report-path",
      reportPath,
    ];
    let args;
    if (mode === "staged") {
      args = ["git", "--pre-commit", "--staged", ...common, "."];
    } else if (mode === "tree") {
      args = ["dir", ...common, "."];
    } else {
      args = ["git", ...common, "."];
    }
    const res = spawnSync(bin, args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.error) {
      console.error(`secret scan failed: could not run gitleaks: ${res.error.message}`);
      return false;
    }
    if (res.status === 0) {
      console.log(`secret scan passed (${mode}): no leaks found`);
      return true;
    }
    let findings = [];
    if (fs.existsSync(reportPath)) {
      const raw = fs.readFileSync(reportPath, "utf8").trim();
      if (raw) {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          console.error(
            `secret scan failed (${mode}): could not parse gitleaks report: ${err.message}`,
          );
          return false;
        }
        if (Array.isArray(parsed)) findings = parsed;
      }
    }
    if (res.status === 1 && findings.length > 0) {
      console.error(
        `secret scan failed (${mode}): ${findings.length} potential leak(s) found (values redacted):`,
      );
      for (const finding of findings) console.error(leakSummary(finding));
      console.error(
        "Remove the secret, or follow docs/security/secret-scan.md to add a narrow synthetic fixture exception.",
      );
      console.error(
        "If this is a real credential: rotate/revoke it at the provider first (docs/security/incident-response.md).",
      );
      return false;
    }
    console.error(`secret scan failed (${mode}): gitleaks exited ${res.status}`);
    const detail = `${res.stderr || ""}${res.stdout || ""}`.trim();
    if (detail) console.error(detail);
    return false;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  let mode = "staged";
  if (args[0] && !args[0].startsWith("-")) mode = args.shift();
  if (mode === "-h" || mode === "--help" || mode === "help") {
    usage();
    return;
  }
  if (mode === "check-paths") {
    const violations = collectViolations(args);
    if (violations.length > 0) {
      reportViolations(violations);
      process.exitCode = 1;
      return;
    }
    console.log(`path policy passed (${args.length} path(s))`);
    return;
  }
  if (!["staged", "tree", "history"].includes(mode)) {
    console.error(`secret scan failed: unknown mode "${mode}"`);
    usage();
    process.exitCode = 2;
    return;
  }
  const root = SCRIPT_ROOT;
  try {
    if (mode === "staged" || mode === "tree") {
      const files = mode === "staged" ? stagedFiles(root) : trackedFiles(root);
      const violations = collectViolations(files);
      if (violations.length > 0) {
        reportViolations(violations);
        process.exitCode = 1;
        return;
      }
    }
  } catch (err) {
    console.error(`secret scan failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }
  if (!runGitleaks(root, mode)) process.exitCode = 1;
}

main();
