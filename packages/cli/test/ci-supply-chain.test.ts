import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { REPO_ROOT } from "../../../tests/helpers/temp-root.js";

const WORKFLOW_DIR = path.join(REPO_ROOT, ".github", "workflows");
const AUDIT_SCRIPT = path.join(REPO_ROOT, "scripts", "dep-audit.mjs");
const DEPENDABOT = path.join(REPO_ROOT, ".github", "dependabot.yml");
const SHA_PATTERN = /^[0-9a-f]{40}$/;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function workflowFiles(): string[] {
  return fs
    .readdirSync(WORKFLOW_DIR)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => path.join(WORKFLOW_DIR, name));
}

function runAudit(args: string[]) {
  return spawnSync(process.execPath, [AUDIT_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
  });
}

function auditJson(advisories: Record<string, unknown>[] = []) {
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  for (const adv of advisories) {
    const severity = String(adv.severity ?? "info").toLowerCase() as keyof typeof counts;
    if (severity in counts) counts[severity] += 1;
  }
  return JSON.stringify({
    advisories,
    metadata: { vulnerabilities: counts, dependencies: 20, totalDependencies: 36 },
  });
}

describe("CI supply chain hardening", () => {
  it("pins every third-party action to a 40-char SHA with a trailing version comment", () => {
    const files = workflowFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const usesLines = text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("- uses:") || line.startsWith("uses:"));
      expect(usesLines.length, `${file} should contain at least one action`).toBeGreaterThan(0);
      for (const line of usesLines) {
        expect(line, `${file}: ${line}`).not.toMatch(/@v\d/i);
        expect(line, `${file}: ${line}`).not.toMatch(/@(main|master)\b/);
        const match = line.match(/uses:\s*([^\s@]+)@([^\s#]+)\s+#\s*(v\S+)\s*$/);
        expect(
          match,
          `${file}: expected pinned uses line with # vX.Y.Z, got: ${line}`,
        ).not.toBeNull();
        const sha = (match as RegExpMatchArray)[2];
        expect(sha, `${file}: ${line}`).toMatch(SHA_PATTERN);
      }
    }
  });

  it("keeps least-privilege permissions and non-persisting checkout", () => {
    for (const file of workflowFiles()) {
      const raw = fs.readFileSync(file, "utf8");
      const doc = parseYaml(raw) as {
        permissions?: unknown;
        jobs?: Record<string, { permissions?: unknown; steps?: Array<Record<string, unknown>> }>;
      };
      expect(doc.permissions, `${file} top-level permissions`).toEqual({ contents: "read" });
      expect(raw).not.toContain("pull_request_target");
      expect(raw).not.toMatch(/contents:\s*write/);
      for (const job of Object.values(doc.jobs ?? {})) {
        expect(job.permissions).toBeUndefined();
        for (const step of job.steps ?? []) {
          const uses = typeof step.uses === "string" ? step.uses : "";
          if (uses.startsWith("actions/checkout@")) {
            const withBlock = (step.with ?? {}) as Record<string, unknown>;
            expect(withBlock["persist-credentials"], `${file}: checkout persist-credentials`).toBe(
              false,
            );
          }
        }
      }
    }
  });

  it("configures Dependabot for github-actions and npm on a weekly schedule", () => {
    const raw = fs.readFileSync(DEPENDABOT, "utf8");
    const doc = parseYaml(raw) as {
      version?: number;
      updates?: Array<{
        "package-ecosystem"?: string;
        schedule?: { interval?: string };
        "open-pull-requests-limit"?: number;
        groups?: Record<string, { "update-types"?: string[] }>;
      }>;
    };
    expect(doc.version).toBe(2);
    const updates = doc.updates ?? [];
    const ecosystems = updates.map((u) => u["package-ecosystem"]).sort();
    expect(ecosystems).toEqual(["github-actions", "npm"]);
    for (const update of updates) {
      expect(update.schedule?.interval).toBe("weekly");
      expect(update["open-pull-requests-limit"]).toBeGreaterThan(0);
      expect(update["open-pull-requests-limit"]).toBeLessThanOrEqual(10);
      const groupTypes = Object.values(update.groups ?? {}).flatMap(
        (group) => group["update-types"] ?? [],
      );
      expect(groupTypes.some((type) => type.startsWith("minor") || type.startsWith("patch"))).toBe(
        true,
      );
    }
  });

  it("retains the secret scan workflow with pinned gitleaks action", () => {
    const raw = fs.readFileSync(path.join(WORKFLOW_DIR, "secret-scan.yml"), "utf8");
    const doc = parseYaml(raw) as { jobs?: Record<string, { steps?: unknown[] }> };
    expect(Object.keys(doc.jobs ?? {})).toContain("secret-scan");
    expect(raw).toContain("gitleaks/gitleaks-action@");
    expect(raw).toContain("GITLEAKS_CONFIG: .gitleaks.toml");
  });

  it("has a dependency audit workflow with schedule and report upload", () => {
    const raw = fs.readFileSync(path.join(WORKFLOW_DIR, "dependency-audit.yml"), "utf8");
    const doc = parseYaml(raw) as {
      on?: { schedule?: unknown; pull_request?: unknown; push?: unknown };
      jobs?: Record<string, { steps?: Array<Record<string, unknown>> }>;
    };
    expect(doc.on?.schedule).toBeDefined();
    expect(doc.on?.pull_request).toBeDefined();
    expect(doc.on?.push).toBeDefined();
    expect(raw).toContain("scripts/dep-audit.mjs");
    expect(raw).toContain("--audit-level high");
    expect(raw).toContain("actions/upload-artifact@");
  });
});

describe("dependency audit script", () => {
  it("passes with zero advisories and writes a readable report", () => {
    const dir = tempDir("lw-audit-ok-");
    const input = path.join(dir, "audit.json");
    const out = path.join(dir, "report.md");
    fs.writeFileSync(input, auditJson(), "utf8");
    const res = runAudit(["--input", input, "--out", out]);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    const report = fs.readFileSync(out, "utf8");
    expect(report).toContain("# Dependency Audit Report");
    expect(report).toContain("Result: PASS");
    expect(report).toContain("No known vulnerabilities");
  });

  it("fails on high and critical advisories and lists them in the report", () => {
    const dir = tempDir("lw-audit-high-");
    const input = path.join(dir, "audit.json");
    const out = path.join(dir, "report.md");
    fs.writeFileSync(
      input,
      auditJson([
        {
          id: 1099999,
          github_advisory_id: "GHSA-aaaa-bbbb-cccc",
          module_name: "example-high",
          severity: "high",
          title: "High severity issue",
          vulnerable_versions: "<1.2.3",
          patched_versions: ">=1.2.3",
          findings: [{ version: "1.0.0" }],
        },
        {
          id: 1099998,
          github_advisory_id: "GHSA-dddd-eeee-ffff",
          module_name: "example-critical",
          severity: "critical",
          title: "Critical severity issue",
          vulnerable_versions: "<2.0.0",
          patched_versions: ">=2.0.0",
          findings: [{ version: "1.5.0" }],
        },
      ]),
      "utf8",
    );
    const res = runAudit(["--input", input, "--out", out]);
    expect(res.status).not.toBe(0);
    const report = fs.readFileSync(out, "utf8");
    expect(report).toContain("Result: FAIL");
    expect(report).toContain("GHSA-aaaa-bbbb-cccc");
    expect(report).toContain("example-critical");
    expect(res.stderr).toContain("dependency audit failed");
  });

  it("does not fail on moderate advisories below the high threshold", () => {
    const dir = tempDir("lw-audit-mod-");
    const input = path.join(dir, "audit.json");
    const out = path.join(dir, "report.md");
    fs.writeFileSync(
      input,
      auditJson([
        {
          id: 1077777,
          github_advisory_id: "GHSA-mod0-0000-0000",
          module_name: "example-mod",
          severity: "moderate",
          title: "Moderate issue",
          vulnerable_versions: "<1.1.1",
          patched_versions: ">=1.1.1",
          findings: [{ version: "1.0.0" }],
        },
      ]),
      "utf8",
    );
    const res = runAudit(["--input", input, "--out", out]);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    const report = fs.readFileSync(out, "utf8");
    expect(report).toContain("Result: PASS");
    expect(report).toContain("GHSA-mod0-0000-0000");
  });

  it("honors an active exception with reason and expiry, and rejects expired or malformed ones", () => {
    const dir = tempDir("lw-audit-exc-");
    const input = path.join(dir, "audit.json");
    const highAdvisory = {
      id: 1099999,
      github_advisory_id: "GHSA-aaaa-bbbb-cccc",
      module_name: "example-high",
      severity: "high",
      title: "High severity issue",
      vulnerable_versions: "<1.2.3",
      patched_versions: ">=1.2.3",
      findings: [{ version: "1.0.0" }],
    };
    fs.writeFileSync(input, auditJson([highAdvisory]), "utf8");

    const activeFile = path.join(dir, "active.json");
    const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    fs.writeFileSync(
      activeFile,
      JSON.stringify({
        exceptions: [
          {
            id: "GHSA-aaaa-bbbb-cccc",
            package: "example-high",
            severity: "high",
            reason: "tracked in issue #41; upstream fix pending release",
            expires: future,
          },
        ],
      }),
      "utf8",
    );
    const out = path.join(dir, "report.md");
    const active = runAudit(["--input", input, "--out", out, "--exceptions", activeFile]);
    expect(active.status, `${active.stdout}\n${active.stderr}`).toBe(0);
    const report = fs.readFileSync(out, "utf8");
    expect(report).toContain("Result: PASS");
    expect(report).toContain("Applied exceptions");
    expect(report).toContain("upstream fix pending release");

    const expiredFile = path.join(dir, "expired.json");
    fs.writeFileSync(
      expiredFile,
      JSON.stringify({
        exceptions: [
          {
            id: "GHSA-aaaa-bbbb-cccc",
            reason: "expired exception",
            expires: "2020-01-01",
          },
        ],
      }),
      "utf8",
    );
    const expired = runAudit(["--input", input, "--exceptions", expiredFile]);
    expect(expired.status).not.toBe(0);
    expect(expired.stderr).toContain("GHSA-aaaa-bbbb-cccc");

    const malformedFile = path.join(dir, "malformed.json");
    fs.writeFileSync(
      malformedFile,
      JSON.stringify({
        exceptions: [{ id: "GHSA-aaaa-bbbb-cccc", reason: "" }],
      }),
      "utf8",
    );
    const malformed = runAudit(["--input", input, "--exceptions", malformedFile]);
    expect(malformed.status).not.toBe(0);
    expect(malformed.stderr).toContain("reason");
    expect(malformed.stderr).toContain("expires");
  });

  it("fails closed when pnpm audit output cannot be parsed", () => {
    const dir = tempDir("lw-audit-bad-");
    const input = path.join(dir, "audit.json");
    fs.writeFileSync(input, "not json", "utf8");
    const res = runAudit(["--input", input]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("could not parse");
  });
});
