import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createHandoffContract,
  createHandoffReceipt,
  findPrivateHandoffLeaks,
  generateHandoffId,
  type HandoffContract,
  HandoffContractSchema,
  HandoffReceiptSchema,
  HandoffValidationError,
  handoffFilePaths,
  isReceiptClaimedComplete,
  readHandoffFiles,
  redactHandoffSecrets,
  renderHandoffBrief,
  summarizeHandoffTraceEvents,
  summarizeTrace,
  TraceEventSchema,
  TraceWriter,
  validateHandoffContractForDirection,
  writeHandoffFiles,
} from "../src/index.js";

function strongToWeak(overrides: Partial<HandoffContract> = {}): HandoffContract {
  return createHandoffContract({
    schemaVersion: 1,
    handoffId: "ho-1",
    taskId: "task-1",
    createdAt: "2026-12-29T00:00:00.000Z",
    direction: "escalate",
    briefProfile: "strong-to-weak",
    from: { targetId: "strong-model", kind: "internal", modelId: "strong-a" },
    to: { targetId: "weak-model", kind: "internal", modelId: "cheap-b" },
    objective: "Add input validation to the sum function",
    originalConstraints: ["Do not change the exported API", "Keep TypeScript strict"],
    acceptanceCriteria: ["npm test passes", "sum rejects non-numeric input"],
    state: {
      workspace: { mode: "copy", dir: "/tmp/ws", baseCommit: "abc123" },
      artifacts: [{ label: "src/sum.ts", ref: "src/sum.ts" }],
      evidence: [{ kind: "test", label: "unit tests", pass: true, summary: "12 passed" }],
      attemptedRoutes: ["direct-edit: edited sum.ts, tests still fail"],
      openIssues: ["Edge case for NaN input not covered"],
    },
    permissions: {
      tools: ["read_file", "write_file"],
      writeScope: "src/sum.ts",
      network: false,
      approvalPolicy: "ask",
      allowIrreversible: false,
    },
    budget: { maxUsd: 0.5, maxTurns: 6, maxLatencyMs: 60000, deadline: "2026-12-30T00:00:00Z" },
    stopConditions: ["tests pass", "budget exhausted"],
    escalateConditions: ["three failed verification attempts", "auth required"],
    rollback: { strategy: "workspace-snapshot", checkpointRef: "snap-1" },
    ownership: {
      initiator: "strong-model",
      executor: "weak-model",
      verifier: "strong-model",
      budgetOwner: "strong-model",
    },
    ...overrides,
  });
}

function weakToStrong(overrides: Partial<HandoffContract> = {}): HandoffContract {
  return createHandoffContract({
    schemaVersion: 1,
    handoffId: "ho-2",
    taskId: "task-2",
    createdAt: "2026-12-29T00:00:00.000Z",
    direction: "escalate",
    briefProfile: "weak-to-strong",
    from: { targetId: "weak-model", kind: "internal", modelId: "cheap-b" },
    to: { targetId: "strong-model", kind: "internal", modelId: "strong-a" },
    objective: "Fix the failing parser tests in lib/parser.ts",
    originalConstraints: ["No new dependencies", "Preserve error codes"],
    acceptanceCriteria: ["All parser tests pass"],
    state: {
      workspace: {
        mode: "copy",
        dir: "/tmp/ws",
        diffRef: "runs/run-1/workspace.diff",
        baseCommit: "def456",
      },
      artifacts: [
        { label: "test output", ref: "runs/run-1/verification.log", summary: "2 failures" },
      ],
      evidence: [
        {
          kind: "test",
          label: "vitest parser",
          pass: false,
          ref: "runs/run-1/verification.log",
          summary: "FAIL src/parser.test.ts: expected 'a' got 'b'",
        },
        { kind: "error", label: "compile error", summary: "TS2322 at parser.ts:42" },
      ],
      attemptedRoutes: [
        "patch-tokenizer: changed lookahead, tests still fail on unicode",
        "revert-and-retry: same 2 failures",
      ],
      openIssues: ["Unicode escape handling in parser.ts"],
    },
    permissions: {
      tools: ["read_file", "write_file"],
      writeScope: "lib/parser.ts",
      network: false,
      approvalPolicy: "ask",
      allowIrreversible: false,
    },
    budget: { maxUsd: 1, maxTurns: 8 },
    stopConditions: ["tests pass", "budget exhausted"],
    escalateConditions: ["need human decision"],
    rollback: { strategy: "git-worktree", checkpointRef: "def456" },
    ownership: {
      initiator: "weak-model",
      executor: "strong-model",
      verifier: "weak-model",
      budgetOwner: "weak-model",
    },
    ...overrides,
  });
}

describe("HandoffContractSchema", () => {
  it("parses a valid strong-to-weak contract and applies defaults", () => {
    const contract = strongToWeak();
    expect(HandoffContractSchema.parse(contract).schemaVersion).toBe(1);
    const minimalDefaults = createHandoffContract({
      schemaVersion: 1,
      handoffId: "ho-min",
      taskId: "t",
      createdAt: "2026-12-29T00:00:00.000Z",
      direction: "delegate",
      briefProfile: "strong-to-weak",
      from: { targetId: "a", kind: "internal" },
      to: { targetId: "b", kind: "acp" },
      objective: "x",
      originalConstraints: ["c"],
      acceptanceCriteria: ["a"],
      ownership: { initiator: "a" },
    });
    expect(minimalDefaults.permissions.network).toBe(false);
    expect(minimalDefaults.permissions.approvalPolicy).toBe("ask");
    expect(minimalDefaults.permissions.allowIrreversible).toBe(false);
    expect(minimalDefaults.ownership.verifier).toBe("a");
    expect(minimalDefaults.ownership.executor).toBe("b");
    expect(minimalDefaults.rollback.strategy).toBe("none");
  });

  it("rejects invalid direction, profile, enum values and missing required fields", () => {
    const base = strongToWeak();
    expect(() => HandoffContractSchema.parse({ ...base, direction: "teleport" })).toThrow();
    expect(() => HandoffContractSchema.parse({ ...base, briefProfile: "sideways" })).toThrow();
    expect(() =>
      HandoffContractSchema.parse({
        ...base,
        permissions: { ...base.permissions, approvalPolicy: "auto" },
      }),
    ).toThrow();
    expect(() =>
      HandoffContractSchema.parse({ ...base, to: { targetId: "b", kind: "carrier-pigeon" } }),
    ).toThrow();
    expect(() =>
      HandoffContractSchema.parse({ ...base, rollback: { strategy: "magic" } }),
    ).toThrow();
    expect(() => HandoffContractSchema.parse({ ...base, schemaVersion: 2 })).toThrow();
    const { objective: _omitted, ...withoutObjective } = base;
    expect(() => HandoffContractSchema.parse(withoutObjective)).toThrow();
    const { ownership: _noOwn, ...withoutOwnership } = base;
    expect(() => HandoffContractSchema.parse(withoutOwnership)).toThrow();
  });
});

describe("HandoffReceiptSchema", () => {
  it("parses valid receipts and rejects bad enums / fake costs", () => {
    const receipt = createHandoffReceipt({
      schemaVersion: 1,
      handoffId: "ho-1",
      receivedAt: "2026-12-29T00:10:00.000Z",
      status: "completed",
      claimedResult: "Implemented validation",
      artifacts: [{ label: "diff", ref: "runs/run-1/handoff/ho-1/brief.md" }],
      evidence: [{ kind: "test", label: "tests", pass: true }],
      nextAction: "complete",
    });
    expect(HandoffReceiptSchema.parse(receipt).status).toBe("completed");
    expect(isReceiptClaimedComplete(receipt)).toBe(true);

    const unknownCost = createHandoffReceipt({
      schemaVersion: 1,
      handoffId: "ho-1",
      receivedAt: "2026-12-29T00:10:00.000Z",
      status: "failed",
      costUnknown: true,
      nextAction: "retry",
    });
    expect(unknownCost.costUsd).toBeUndefined();

    expect(() => HandoffReceiptSchema.parse({ ...receipt, status: "super-done" })).toThrow();
    expect(() => HandoffReceiptSchema.parse({ ...receipt, nextAction: "panic" })).toThrow();
    expect(() =>
      HandoffReceiptSchema.parse({ ...receipt, costUnknown: true, costUsd: 0.5 }),
    ).toThrow();
  });
});

describe("direction-aware brief", () => {
  it("strong-to-weak brief contains objective, constraints, acceptance, permissions, stop/escalate", () => {
    const contract = strongToWeak();
    expect(validateHandoffContractForDirection(contract).ok).toBe(true);
    const { brief, bytes } = renderHandoffBrief(contract);
    expect(bytes).toBeGreaterThan(0);
    for (const needle of [
      "## Objective",
      "Add input validation",
      "## Original Constraints",
      "Do not change the exported API",
      "## Acceptance Criteria",
      "npm test passes",
      "## Permissions",
      "writeScope: src/sum.ts",
      "read_file, write_file",
      "approvalPolicy: ask",
      "## Stop Conditions",
      "tests pass",
      "## Escalate Conditions",
      "three failed verification attempts",
      "## Rollback",
      "workspace-snapshot",
      "verifier=strong-model",
    ]) {
      expect(brief).toContain(needle);
    }
  });

  it("strong-to-weak validation reports explicit issues when required fields are missing", () => {
    const contract = strongToWeak();
    const missing = {
      ...contract,
      objective: "",
      originalConstraints: [],
      acceptanceCriteria: ["   "],
      permissions: { ...contract.permissions, tools: [], writeScope: undefined },
      stopConditions: [],
      escalateConditions: [],
    };
    const validation = validateHandoffContractForDirection(missing);
    expect(validation.ok).toBe(false);
    expect(validation.status).toBe("needs-input");
    const fields = validation.issues.map((i) => i.field);
    for (const field of [
      "objective",
      "originalConstraints",
      "acceptanceCriteria",
      "permissions.tools",
      "permissions.writeScope",
      "stopConditions",
      "escalateConditions",
    ]) {
      expect(fields).toContain(field);
    }
    expect(() => renderHandoffBrief(missing)).toThrow(HandoffValidationError);
    try {
      renderHandoffBrief(missing);
    } catch (error) {
      expect((error as HandoffValidationError).status).toBe("needs-input");
    }
  });

  it("weak-to-strong brief carries task, constraints, workspace/diff/artifacts, evidence, routes, open issues", () => {
    const contract = weakToStrong();
    expect(validateHandoffContractForDirection(contract).ok).toBe(true);
    const { brief } = renderHandoffBrief(contract);
    for (const needle of [
      "Fix the failing parser tests",
      "No new dependencies",
      "diffRef: runs/run-1/workspace.diff",
      "runs/run-1/verification.log",
      "FAIL src/parser.test.ts",
      "TS2322 at parser.ts:42",
      "patch-tokenizer: changed lookahead",
      "Unicode escape handling in parser.ts",
      "All parser tests pass",
    ]) {
      expect(brief).toContain(needle);
    }
    expect(findPrivateHandoffLeaks(brief)).toEqual([]);
    expect(brief).not.toMatch(/\b(reasoning|thought|chain-of-thought)\b/i);
  });

  it("weak-to-strong strips private reasoning and scrub secrets", () => {
    const contract = weakToStrong({
      state: {
        workspace: { dir: "/tmp/ws", diffRef: "runs/run-1/diff.patch" },
        artifacts: [{ label: "log", ref: "runs/run-1/verification.log" }],
        evidence: [
          {
            kind: "test",
            label: "tests",
            pass: false,
            summary:
              "<reasoning>secret chain of thought</reasoning> AssertionError: expected 1 got 2",
          },
        ],
        attemptedRoutes: ["route-a: failed on edge case"],
        openIssues: ["edge case"],
      },
    });
    const { brief } = renderHandoffBrief(contract);
    expect(brief).not.toContain("secret chain of thought");
    expect(brief).toContain("AssertionError");
    expect(findPrivateHandoffLeaks(brief)).toEqual([]);
  });

  it("weak-to-strong validation rejects missing evidence/routes/open issues", () => {
    const contract = weakToStrong();
    const missing = {
      ...contract,
      objective: "",
      state: {
        workspace: {},
        artifacts: [],
        evidence: [{ kind: "note" as const, label: "just a note" }],
        attemptedRoutes: [],
        openIssues: [],
      },
    };
    const validation = validateHandoffContractForDirection(missing);
    expect(validation.ok).toBe(false);
    expect(validation.status).toBe("needs-input");
    const fields = validation.issues.map((i) => i.field);
    expect(fields).toContain("objective");
    expect(fields).toContain("state.workspace");
    expect(fields).toContain("state.evidence");
    expect(fields).toContain("state.attemptedRoutes");
    expect(fields).toContain("state.openIssues");
    expect(() => renderHandoffBrief(missing)).toThrow();
  });

  it("rejects executor as sole verifier and same from/to targets", () => {
    const contract = strongToWeak();
    const badVerifier = {
      ...contract,
      ownership: { ...contract.ownership, verifier: contract.ownership.executor },
    };
    expect(validateHandoffContractForDirection(badVerifier).issues.map((i) => i.field)).toContain(
      "ownership.verifier",
    );
    // Initiator-as-verifier is fine; human verifier is fine too.
    expect(
      validateHandoffContractForDirection({
        ...contract,
        ownership: { ...contract.ownership, verifier: "human-reviewer" },
      }).ok,
    ).toBe(true);
    const sameTarget = {
      ...contract,
      to: { ...contract.to, targetId: contract.from.targetId },
    };
    expect(validateHandoffContractForDirection(sameTarget).issues.map((i) => i.field)).toContain(
      "to.targetId",
    );
  });
});

describe("handoff file persistence", () => {
  it("writes and re-reads contract/brief/receipt under runs/<traceId>/handoff/<handoffId>/", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-handoff-"));
    try {
      const runDir = path.join(root, "runs", "run-1");
      const contract = weakToStrong();
      const receipt = createHandoffReceipt({
        schemaVersion: 1,
        handoffId: contract.handoffId,
        receivedAt: "2026-12-29T00:10:00.000Z",
        status: "completed",
        claimedResult: "Patched parser",
        costUsd: 0.02,
        latencyMs: 1500,
        nextAction: "complete",
      });
      const result = writeHandoffFiles(contract, {
        runDir,
        handoffId: contract.handoffId,
        receipt,
      });
      expect(result.dir).toBe(path.join(runDir, "handoff", contract.handoffId));
      expect(fs.existsSync(path.join(result.dir, "contract.json"))).toBe(true);
      expect(fs.existsSync(path.join(result.dir, "brief.md"))).toBe(true);
      expect(fs.existsSync(path.join(result.dir, "receipt.json"))).toBe(true);

      const roundtrip = readHandoffFiles({ runDir, handoffId: contract.handoffId });
      expect(roundtrip.contract).toEqual(contract);
      expect(roundtrip.brief).toContain("Fix the failing parser tests");
      expect(roundtrip.receipt?.status).toBe("completed");
      expect(roundtrip.receipt?.costUsd).toBe(0.02);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("truncates oversized evidence with marker + ref, keeping criteria/constraints intact", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-handoff-trunc-"));
    try {
      const runDir = path.join(root, "runs", "run-2");
      const longSummary = "E".repeat(5000);
      const contract = weakToStrong({
        state: {
          workspace: { dir: "/tmp/ws", diffRef: "runs/run-2/diff.patch" },
          artifacts: [{ label: "log", ref: "runs/run-2/verification.log" }],
          evidence: [
            {
              kind: "test",
              label: "huge test log",
              pass: false,
              ref: "runs/run-2/verification.log",
              summary: longSummary,
            },
          ],
          attemptedRoutes: ["route-a: failed"],
          openIssues: ["edge case"],
        },
      });
      const rendered = renderHandoffBrief(contract, { maxEvidenceChars: 200, maxTotalChars: 4000 });
      expect(rendered.truncated).toBe(true);
      expect(rendered.truncatedEvidence).toContain("huge test log");
      expect(rendered.brief).toContain("truncated=true");
      expect(rendered.brief).toContain("ref=runs/run-2/verification.log");
      expect(rendered.brief).not.toContain(longSummary);
      expect(rendered.brief).toContain("No new dependencies");
      expect(rendered.brief).toContain("All parser tests pass");

      const wrote = writeHandoffFiles(contract, {
        runDir,
        handoffId: contract.handoffId,
        briefOptions: { maxEvidenceChars: 200, maxTotalChars: 4000 },
      });
      expect(wrote.truncated).toBe(true);
      const roundtrip = readHandoffFiles({ runDir, handoffId: contract.handoffId });
      expect(roundtrip.brief).toContain("truncated=true");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("scrubs secrets from contract, brief and receipt files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-handoff-secret-"));
    try {
      const runDir = path.join(root, "runs", "run-3");
      const contract = weakToStrong({
        state: {
          workspace: { dir: "/tmp/ws", diffRef: "runs/run-3/diff.patch" },
          artifacts: [
            { label: "env", ref: "/home/user/.env", summary: "OPENAI_API_KEY=sk-abcdefghijklmnop" },
          ],
          evidence: [
            {
              kind: "error",
              label: "auth failure",
              summary:
                // Synthetic value used only to assert redaction; not a real credential.
                "Authorization: Bearer abcdefghijklmnopqrstuvwxyz OPENAI_API_KEY=sk-live-1234567890", // gitleaks:allow
            },
          ],
          attemptedRoutes: ["route-a: failed"],
          openIssues: ["needs key at ~/.aws/credentials"],
        },
      });
      const receipt = createHandoffReceipt({
        schemaVersion: 1,
        handoffId: contract.handoffId,
        receivedAt: "2026-12-29T00:10:00.000Z",
        status: "failed",
        error: "Authorization: Bearer top-secret-token-value",
        costUnknown: true,
      });
      writeHandoffFiles(contract, { runDir, handoffId: contract.handoffId, receipt });
      const paths = handoffFilePaths({ runDir, handoffId: contract.handoffId });
      const allText = [
        fs.readFileSync(paths.contractPath, "utf8"),
        fs.readFileSync(paths.briefPath, "utf8"),
        fs.readFileSync(paths.receiptPath, "utf8"),
      ].join("\n");
      expect(allText).not.toContain("sk-live-1234567890");
      expect(allText).not.toContain("top-secret-token-value");
      expect(allText).not.toContain("sk-abcdefghijklmnop");
      expect(allText).not.toContain("/home/user/.env");
      expect(allText).not.toContain("~/.aws/credentials");
      expect(allText).not.toContain("abcdefghijklmnopqrstuvwxyz");
      expect(redactHandoffSecrets("token sk-1234567890abcdef")).not.toContain(
        "sk-1234567890abcdef",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid handoff ids that could escape the run directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-handoff-path-"));
    try {
      expect(() =>
        writeHandoffFiles(weakToStrong(), { runDir: root, handoffId: "../escape" }),
      ).toThrow(/invalid handoffId/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("handoff trace events", () => {
  const base = {
    traceId: "tr-handoff",
    at: "2026-12-29T00:00:00.000Z",
  };

  it("writes, reads, summarizes and folds handoff lifecycle events", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-handoff-trace-"));
    try {
      const writer = new TraceWriter({
        traceId: "tr-handoff",
        rootDir: root,
        date: "2026-12-29",
      });
      writer.emit({ type: "run.started", taskId: "task-1" });
      writer.emit({
        type: "handoff.decided",
        handoffId: "ho-1",
        direction: "escalate",
        fromTargetId: "cheap-b",
        toTargetId: "strong-a",
        reason: "verification failed twice",
        policyVersion: "p1",
      });
      writer.emit({
        type: "handoff.sent",
        handoffId: "ho-1",
        toTargetId: "strong-a",
        briefRef: "runs/run-1/handoff/ho-1/brief.md",
        briefBytes: 1024,
      });
      writer.emit({
        type: "handoff.received",
        handoffId: "ho-1",
        status: "completed",
        receiptRef: "runs/run-1/handoff/ho-1/receipt.json",
        artifactRefs: ["a1"],
        evidenceRefs: ["e1"],
      });
      writer.emit({
        type: "verification.result",
        pass: true,
        checks: [{ type: "command", pass: true, detail: "exit 0" }],
        handoffId: "ho-1",
      });
      writer.emit({
        type: "handoff.verified",
        handoffId: "ho-1",
        pass: true,
        checks: [{ type: "command", pass: true, detail: "exit 0" }],
      });
      writer.emit({
        type: "handoff.failed",
        handoffId: "ho-2",
        reason: "budget exhausted",
        recoverable: true,
      });
      writer.emit({ type: "run.finished", outcome: "success", costUsd: 0.01, latencyMs: 100 });

      const summaryLines = summarizeTrace(writer.events).split("\n");
      expect(summaryLines.some((line) => line.includes("handoff.decided ho-1 escalate"))).toBe(
        true,
      );
      expect(summaryLines.some((line) => line.includes("handoff.sent ho-1"))).toBe(true);
      expect(
        summaryLines.some((line) => line.includes("handoff.received ho-1 status=completed")),
      ).toBe(true);
      expect(summaryLines.some((line) => line.includes("handoff.verified ho-1 pass=true"))).toBe(
        true,
      );
      expect(summaryLines.some((line) => line.includes("handoff.failed ho-2"))).toBe(true);

      const folded = summarizeHandoffTraceEvents(writer.events);
      const ho1 = folded.find((h) => h.handoffId === "ho-1");
      expect(ho1).toBeDefined();
      expect(ho1?.direction).toBe("escalate");
      expect(ho1?.fromTargetId).toBe("cheap-b");
      expect(ho1?.toTargetId).toBe("strong-a");
      expect(ho1?.reason).toBe("verification failed twice");
      expect(ho1?.policyVersion).toBe("p1");
      expect(ho1?.briefRef).toBe("runs/run-1/handoff/ho-1/brief.md");
      expect(ho1?.status).toBe("completed");
      expect(ho1?.artifactRefs).toEqual(["a1"]);
      expect(ho1?.pass).toBe(true);
      expect(ho1?.checks?.[0]?.type).toBe("command");
      const ho2 = folded.find((h) => h.handoffId === "ho-2");
      expect(ho2?.failedReason).toBe("budget exhausted");
      expect(ho2?.recoverable).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates handoff event shapes and keeps verification.result handoffId optional", () => {
    const legacyVerification = TraceEventSchema.parse({
      ...base,
      seq: 0,
      type: "verification.result",
      pass: true,
      checks: [],
    });
    expect(legacyVerification.type).toBe("verification.result");

    const linked = TraceEventSchema.parse({
      ...base,
      seq: 1,
      type: "verification.result",
      pass: false,
      checks: [{ type: "command", pass: false }],
      handoffId: "ho-1",
    });
    if (linked.type === "verification.result") expect(linked.handoffId).toBe("ho-1");

    expect(() =>
      TraceEventSchema.parse({
        ...base,
        seq: 2,
        type: "handoff.decided",
        handoffId: "ho-1",
        direction: "teleport",
        fromTargetId: "a",
        toTargetId: "b",
        reason: "x",
      }),
    ).toThrow();
    expect(() =>
      TraceEventSchema.parse({
        ...base,
        seq: 3,
        type: "handoff.received",
        handoffId: "ho-1",
        status: "unknown-status",
      }),
    ).toThrow();
    expect(() =>
      TraceEventSchema.parse({
        ...base,
        seq: 4,
        type: "handoff.sent",
        handoffId: "ho-1",
        toTargetId: "b",
        briefRef: "",
      }),
    ).toThrow();

    const generated = generateHandoffId();
    expect(generated.startsWith("ho-")).toBe(true);
    expect(generated.length).toBeGreaterThan(6);
  });
});
