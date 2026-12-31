#!/usr/bin/env node
// Dependency vulnerability audit for production dependencies.
//
// Usage:
//   scripts/dep-audit.mjs [--out <report.md>] [--input <audit.json>]
//                         [--exceptions <file.json>] [--audit-level <level>]
//
// By default this runs `pnpm audit --prod --json`, applies audited temporary
// exceptions from .github/dependency-audit-exceptions.json (each exception must
// have a reason and an expiry date), writes a readable Markdown report, and
// exits non-zero when any non-excepted advisory is at or above the threshold
// (default: high). See docs/security/dependency-audit.md.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_EXCEPTIONS = path.join(SCRIPT_ROOT, ".github", "dependency-audit-exceptions.json");
const LEVELS = ["info", "low", "moderate", "high", "critical"];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function usage() {
  console.log("Usage: scripts/dep-audit.mjs [options]");
  console.log("  --out <file>             write a Markdown report to this path");
  console.log(
    "  --input <file>           use a saved `pnpm audit --json` output instead of running pnpm",
  );
  console.log(
    "  --exceptions <file>      exception file (default: .github/dependency-audit-exceptions.json)",
  );
  console.log("  --audit-level <level>    fail at or above this severity (default: high)");
  console.log("  --help                   show this help");
}

function parseArgs(argv) {
  const opts = {
    out: null,
    input: null,
    exceptions: DEFAULT_EXCEPTIONS,
    auditLevel: "high",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--out") {
      opts.out = next();
    } else if (arg === "--input") {
      opts.input = next();
    } else if (arg === "--exceptions") {
      opts.exceptions = next();
    } else if (arg === "--audit-level") {
      opts.auditLevel = next();
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!LEVELS.includes(opts.auditLevel)) {
    throw new Error(`invalid --audit-level "${opts.auditLevel}" (expected: ${LEVELS.join(", ")})`);
  }
  return opts;
}

function severityRank(severity) {
  const idx = LEVELS.indexOf(String(severity).toLowerCase());
  return idx === -1 ? 0 : idx;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function isValidDate(value) {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function loadExceptions(file, errors) {
  if (!fs.existsSync(file)) {
    errors.push(`exception file not found: ${file}`);
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    errors.push(`could not parse exception file ${file}: ${err.message}`);
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.exceptions)) {
    errors.push(`exception file ${file} must contain an "exceptions" array`);
    return [];
  }
  const exceptions = [];
  parsed.exceptions.forEach((entry, index) => {
    const where = `${file} exceptions[${index}]`;
    if (!entry || typeof entry !== "object") {
      errors.push(`${where} must be an object`);
      return;
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
    const expires = typeof entry.expires === "string" ? entry.expires.trim() : "";
    const pkg = typeof entry.package === "string" ? entry.package.trim() : "";
    if (!id) errors.push(`${where} requires an advisory id (for example GHSA-xxxx-xxxx-xxxx)`);
    if (!reason) errors.push(`${where} requires a non-empty "reason"`);
    if (!isValidDate(expires)) {
      errors.push(`${where} requires "expires" in YYYY-MM-DD format`);
    }
    if (entry.severity !== undefined && !LEVELS.includes(String(entry.severity).toLowerCase())) {
      errors.push(`${where} has invalid severity "${entry.severity}"`);
    }
    if (id && reason && isValidDate(expires)) {
      exceptions.push({
        id,
        package: pkg || null,
        severity: entry.severity ? String(entry.severity).toLowerCase() : null,
        reason,
        expires,
      });
    }
  });
  return exceptions;
}

function runPnpmAudit(cwd) {
  const res = spawnSync("pnpm", ["audit", "--prod", "--json"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw new Error(`could not run pnpm audit: ${res.error.message}`);
  const stdout = (res.stdout || "").trim();
  if (!stdout) {
    throw new Error(
      `pnpm audit produced no JSON (exit ${res.status}): ${(res.stderr || "").trim()}`,
    );
  }
  return stdout;
}

function parseAudit(raw, source) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`could not parse ${source}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`${source} did not contain a JSON object`);
  }
  const errors = parsed.error
    ? [typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error)]
    : [];
  const advisories = [];
  const rawAdvisories = parsed.advisories;
  const entries = Array.isArray(rawAdvisories)
    ? rawAdvisories
    : rawAdvisories && typeof rawAdvisories === "object"
      ? Object.values(rawAdvisories)
      : [];
  for (const adv of entries) {
    if (!adv || typeof adv !== "object") continue;
    const findings = Array.isArray(adv.findings) ? adv.findings : [];
    const versions = [
      ...new Set(
        findings
          .map((f) => (f && typeof f.version === "string" ? f.version : null))
          .filter(Boolean),
      ),
    ];
    advisories.push({
      id: String(adv.github_advisory_id || adv.id || adv.ghsa_id || "(unknown)"),
      numericId: adv.id !== undefined ? String(adv.id) : null,
      packageName: String(adv.module_name || adv.package || "(unknown)"),
      severity: String(adv.severity || "info").toLowerCase(),
      title: String(adv.title || "(no title)"),
      url: typeof adv.url === "string" ? adv.url : null,
      vulnerableVersions: String(adv.vulnerable_versions || adv.range || "unknown"),
      patchedVersions: String(adv.patched_versions || "unknown"),
      versions,
    });
  }
  const vulnCounts = parsed.metadata?.vulnerabilities;
  const counts = {};
  for (const level of LEVELS) {
    const value = vulnCounts && Number.isFinite(vulnCounts[level]) ? vulnCounts[level] : 0;
    counts[level] = value;
  }
  const reportedTotal = Object.values(counts).reduce((sum, n) => sum + n, 0);
  if (advisories.length === 0 && reportedTotal > 0) {
    errors.push(
      `audit metadata reports ${reportedTotal} vulnerabilities but no advisory details were provided`,
    );
  }
  return {
    errors,
    advisories,
    counts,
    metadata: parsed.metadata && typeof parsed.metadata === "object" ? parsed.metadata : {},
  };
}

function matchException(exception, advisory) {
  const wanted = exception.id.toLowerCase();
  const candidates = [advisory.id, advisory.numericId]
    .filter((v) => typeof v === "string")
    .map((v) => v.toLowerCase());
  if (!candidates.includes(wanted)) return false;
  if (exception.package && exception.package !== advisory.packageName) return false;
  if (exception.severity && exception.severity !== advisory.severity) return false;
  return true;
}

function cell(value) {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ");
}

function buildReport({
  generatedAt,
  auditLevel,
  thresholdRank,
  advisories,
  counts,
  metadata,
  appliedExceptions,
  expiredExceptions,
  unusedExceptions,
  failures,
  errors,
  inputSource,
}) {
  const lines = [];
  lines.push("# Dependency Audit Report");
  lines.push("");
  lines.push(`- Generated: ${generatedAt}`);
  lines.push(`- Scope: production dependencies (\`pnpm audit --prod\`)`);
  if (inputSource) lines.push(`- Input: ${inputSource}`);
  lines.push(`- Threshold: fail on severity >= ${auditLevel}`);
  if (Number.isFinite(metadata.dependencies)) {
    lines.push(`- Production dependencies audited: ${metadata.dependencies}`);
  }
  if (metadata.totalDependencies !== undefined) {
    lines.push(`- Total dependencies: ${metadata.totalDependencies}`);
  }
  lines.push(`- Result: ${failures.length > 0 || errors.length > 0 ? "FAIL" : "PASS"}`);
  lines.push(
    `- Vulnerabilities: critical ${counts.critical}, high ${counts.high}, moderate ${counts.moderate}, low ${counts.low}, info ${counts.info}`,
  );
  lines.push("");

  if (errors.length > 0) {
    lines.push("## Audit errors");
    lines.push("");
    for (const err of errors) lines.push(`- ${err}`);
    lines.push("");
  }

  lines.push("## Findings");
  lines.push("");
  if (advisories.length === 0) {
    lines.push("No known vulnerabilities reported for production dependencies.");
  } else {
    lines.push("| Severity | Package | Advisory | Title | Vulnerable | Patched | Status |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const adv of advisories) {
      const atOrAbove = severityRank(adv.severity) >= thresholdRank;
      const active = failures.includes(adv);
      let status = "below threshold (triage)";
      if (active) status = "FAIL";
      else if (atOrAbove) {
        const applied = appliedExceptions.find((item) => item.advisory === adv);
        status = applied ? `excepted until ${applied.exception.expires}` : "below threshold";
      }
      const id = adv.url ? `[${adv.id}](${adv.url})` : adv.id;
      lines.push(
        `| ${cell(adv.severity)} | ${cell(adv.packageName)} | ${cell(id)} | ${cell(adv.title)} | ${cell(adv.vulnerableVersions)} | ${cell(adv.patchedVersions)} | ${cell(status)} |`,
      );
    }
  }
  lines.push("");

  if (appliedExceptions.length > 0) {
    lines.push("## Applied exceptions");
    lines.push("");
    lines.push("| Advisory | Package | Severity | Reason | Expires |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const item of appliedExceptions) {
      const e = item.exception;
      lines.push(
        `| ${cell(item.advisory.id)} | ${cell(item.advisory.packageName)} | ${cell(item.advisory.severity)} | ${cell(e.reason)} | ${cell(e.expires)} |`,
      );
    }
    lines.push("");
  }

  if (expiredExceptions.length > 0) {
    lines.push("## Expired exceptions (not applied)");
    lines.push("");
    for (const item of expiredExceptions) {
      lines.push(
        `- ${item.advisory.id} (${item.advisory.packageName}, ${item.advisory.severity}) — exception expired ${item.exception.expires}: ${item.exception.reason}`,
      );
    }
    lines.push("");
  }

  if (unusedExceptions.length > 0) {
    lines.push("## Unused exceptions");
    lines.push("");
    for (const e of unusedExceptions) {
      lines.push(
        `- ${e.id}${e.package ? ` (${e.package})` : ""} — expires ${e.expires}: ${e.reason}`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`dep audit failed: ${err.message}`);
    usage();
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    usage();
    return;
  }

  const errors = [];
  let raw;
  try {
    raw = opts.input
      ? fs.readFileSync(path.resolve(opts.input), "utf8")
      : runPnpmAudit(SCRIPT_ROOT);
  } catch (err) {
    console.error(`dep audit failed: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  let audit;
  try {
    audit = parseAudit(raw, opts.input ? path.resolve(opts.input) : "pnpm audit output");
  } catch (err) {
    console.error(`dep audit failed: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  errors.push(...audit.errors);

  const exceptionList = loadExceptions(path.resolve(opts.exceptions), errors);
  const today = todayUtc();
  const thresholdRank = severityRank(opts.auditLevel);
  const failures = [];
  const appliedExceptions = [];
  const expiredExceptions = [];
  const unusedExceptions = [];

  for (const advisory of audit.advisories) {
    const atOrAbove = severityRank(advisory.severity) >= thresholdRank;
    if (!atOrAbove) continue;
    const matching = exceptionList.filter((e) => matchException(e, advisory));
    const active = matching.filter((e) => e.expires >= today);
    const expired = matching.filter((e) => e.expires < today);
    for (const e of active) appliedExceptions.push({ advisory, exception: e });
    for (const e of expired) expiredExceptions.push({ advisory, exception: e });
    if (active.length === 0) failures.push(advisory);
  }

  for (const exception of exceptionList) {
    const matchesAny = audit.advisories.some((adv) => matchException(exception, adv));
    const matchesApplied = appliedExceptions.some((item) => item.exception === exception);
    const matchesExpired = expiredExceptions.some((item) => item.exception === exception);
    if (!matchesAny || (!matchesApplied && !matchesExpired)) {
      unusedExceptions.push(exception);
    }
  }

  const report = buildReport({
    generatedAt: new Date().toISOString(),
    auditLevel: opts.auditLevel,
    thresholdRank,
    advisories: audit.advisories,
    counts: audit.counts,
    metadata: audit.metadata,
    appliedExceptions,
    expiredExceptions,
    unusedExceptions,
    failures,
    errors,
    inputSource: opts.input ? path.resolve(opts.input) : null,
  });

  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${report}\n`, "utf8");
    console.log(`dep audit report written: ${outPath}`);
  }

  if (errors.length > 0) {
    console.error("dependency audit failed (configuration/audit errors):");
    for (const err of errors) console.error(`  - ${err}`);
    process.exitCode = 1;
    return;
  }

  if (failures.length > 0) {
    console.error(
      `dependency audit failed: ${failures.length} vulnerability(ies) at or above "${opts.auditLevel}" (values/report):`,
    );
    for (const adv of failures) {
      console.error(`  - ${adv.severity} ${adv.packageName} ${adv.id}: ${adv.title}`);
    }
    console.error(
      "Fix or avoid the vulnerable dependency, or add a time-limited exception with reason in .github/dependency-audit-exceptions.json (docs/security/dependency-audit.md).",
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `dependency audit passed (threshold ${opts.auditLevel}): critical ${audit.counts.critical}, high ${audit.counts.high}, moderate ${audit.counts.moderate}, low ${audit.counts.low}, info ${audit.counts.info}` +
      (appliedExceptions.length > 0
        ? `; ${appliedExceptions.length} time-limited exception(s) applied`
        : ""),
  );
}

main();
