import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentTargetDescriptor,
  createHandoffContract,
  createHandoffReceipt,
  type HandoffDecision,
  type HandoffExecutionRequest,
  handoffFilePaths,
  writeHandoffFiles,
} from "@likewater/core";
import { describe, expect, it } from "vitest";
import {
  AcpAgentTarget,
  evaluateAcpPermission,
  intersectHandoffPermissions,
  mapAcpToolCall,
} from "../src/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = path.join(HERE, "fixtures", "mock-acp-agent.mjs");

function tmp(prefix = "lw-agents-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mockCommand(mode: string): string {
  return `"${process.execPath}" "${MOCK_AGENT}" ${mode}`;
}

function descriptor(overrides: Partial<AgentTargetDescriptor> = {}): AgentTargetDescriptor {
  return {
    id: "external-acp",
    kind: "acp",
    label: "External ACP agent",
    command: mockCommand("standard"),
    capabilities: { tools: true, workspaceWrite: true, taskKinds: ["code-fix", "task"] },
    costModel: { unit: "time", perSecondUsd: 0.001 },
    permissions: {
      approvalPolicy: "none",
      tools: ["read_file", "edit_file", "write_file", "run_command"],
      allowIrreversible: false,
    },
    trust: 0.8,
    ...overrides,
  };
}

function makeContract(overrides: Record<string, unknown> = {}) {
  return createHandoffContract({
    schemaVersion: 1,
    handoffId: "ho-test-1",
    taskId: "task-1",
    createdAt: "2026-12-30T00:00:00.000Z",
    direction: "delegate",
    briefProfile: "strong-to-weak",
    from: { targetId: "like-water", kind: "internal" },
    to: { targetId: "external-acp", kind: "acp" },
    objective:
      "Write result.txt so the verifier passes. Do not print <reasoning>private</reasoning>.",
    originalConstraints: ["only touch result.txt"],
    acceptanceCriteria: ["verifier passes"],
    permissions: {
      tools: ["read_file", "edit_file", "write_file", "run_command"],
      writeScope: ".",
      network: false,
      approvalPolicy: "none",
      allowIrreversible: false,
    },
    stopConditions: ["verifier passes"],
    escalateConditions: ["verifier fails"],
    rollback: { strategy: "none" },
    ownership: { initiator: "like-water" },
    ...overrides,
  });
}

function makeDecision(): HandoffDecision {
  return {
    handoffId: "ho-test-1",
    taskId: "task-1",
    action: "handoff",
    direction: "delegate",
    briefProfile: "strong-to-weak",
    from: { targetId: "like-water", kind: "internal" },
    selected: { targetId: "external-acp", kind: "acp" },
    triggers: [{ code: "verification-failed", detail: "local failed" }],
    reasons: ["test"],
    candidates: [],
  };
}

function request(
  workspaceDir: string,
  runDir: string,
  overrides: Partial<HandoffExecutionRequest> = {},
): HandoffExecutionRequest {
  const contract = makeContract();
  const briefText = "<!-- likewater-handoff-brief v1 -->\n# Handoff Brief\nWrite result.txt.\n";
  writeHandoffFiles(contract, { runDir, handoffId: contract.handoffId });
  return {
    contract,
    decision: makeDecision(),
    brief: briefText,
    briefRef: handoffFilePaths({ runDir, handoffId: contract.handoffId }).briefPath,
    workspaceDir,
    runDir,
    task: {
      id: "task-1",
      kind: "task",
      input: "write result.txt",
      sideEffect: "reversible",
      tools: ["read_file", "write_file"],
      verifiers: [{ type: "command", cmd: "test -f result.txt" }],
    },
    ...overrides,
  };
}

describe("ACP permission intersection and mapping", () => {
  it("contract ∩ target never expands permissions (tools, approval, irreversible)", () => {
    const contract = {
      tools: ["read_file", "write_file"],
      writeScope: ".",
      network: false,
      approvalPolicy: "ask" as const,
      allowIrreversible: false,
    };
    const target = {
      tools: ["write_file", "run_command"],
      approvalPolicy: "human-required" as const,
      allowIrreversible: true,
      network: true,
    };
    const effective = intersectHandoffPermissions(contract, target);
    expect(effective.tools).toEqual(["write_file"]);
    expect(effective.approvalPolicy).toBe("human-required");
    expect(effective.network).toBe(false);
    expect(effective.allowIrreversible).toBe(false);
    // Contract cannot expand beyond target tools either.
    const expanded = intersectHandoffPermissions(
      { ...contract, tools: ["read_file", "write_file", "run_command"] },
      { ...target, tools: ["read_file"], approvalPolicy: "none", allowIrreversible: false },
    );
    expect(expanded.tools).toEqual(["read_file"]);
  });

  it("maps ACP tool calls to LikeWater tool names and irreversible flags", () => {
    expect(mapAcpToolCall({ kind: "edit", title: "Edit x" }).toolNames).toEqual([
      "edit_file",
      "write_file",
    ]);
    expect(mapAcpToolCall({ kind: "read", title: "Read x" }).toolNames).toEqual(["read_file"]);
    expect(mapAcpToolCall({ kind: "execute", title: "Run cmd" }).irreversible).toBe(true);
    expect(mapAcpToolCall({ kind: "search", title: "grep x" }).toolNames).toEqual([
      "grep",
      "glob",
      "list_dir",
    ]);
    expect(mapAcpToolCall({ kind: "mystery", title: "?" }).toolNames).toEqual(["acp:mystery"]);
  });

  it("allows only when contract and target both permit the tool and approval policy allows", async () => {
    const base = {
      contractPermissions: {
        tools: ["write_file", "edit_file"],
        writeScope: ".",
        network: false,
        approvalPolicy: "none" as const,
        allowIrreversible: false,
      },
      targetPermissions: { tools: ["write_file"], approvalPolicy: "none" as const },
      workspaceDir: "/tmp/ws",
    };
    const request = {
      toolCallId: "call-1",
      toolCall: { kind: "edit", title: "Edit result.txt", rawInput: { path: "result.txt" } },
      options: [],
    };
    const allowed = await evaluateAcpPermission(request, base);
    expect(allowed.allowed).toBe(true);

    // Tool not in contract tools => denied.
    const notInContract = await evaluateAcpPermission(
      { ...request, toolCall: { kind: "execute", title: "Run rm -rf" } },
      base,
    );
    expect(notInContract.allowed).toBe(false);
    expect(notInContract.reason).toContain("not allowed by handoff contract");

    // Tool in contract but not in target tools => denied (intersection).
    const notInTarget = await evaluateAcpPermission(
      { ...request, toolCall: { kind: "edit", title: "Edit", rawInput: { path: "result.txt" } } },
      { ...base, targetPermissions: { tools: ["read_file"], approvalPolicy: "none" } },
    );
    expect(notInTarget.allowed).toBe(false);
    expect(notInTarget.reason).toContain("target permissions");

    // approvalPolicy=ask without callback => conservative denial.
    const askNoChannel = await evaluateAcpPermission(request, {
      ...base,
      contractPermissions: { ...base.contractPermissions, approvalPolicy: "ask" },
    });
    expect(askNoChannel.allowed).toBe(false);
    expect(askNoChannel.reason).toContain("approval channel");

    // approvalPolicy=ask with callback => allowed when callback returns true.
    const askApproved = await evaluateAcpPermission(request, {
      ...base,
      contractPermissions: { ...base.contractPermissions, approvalPolicy: "ask" },
      approval: async () => true,
    });
    expect(askApproved.allowed).toBe(true);

    // approvalPolicy=deny always denies.
    const denied = await evaluateAcpPermission(request, {
      ...base,
      contractPermissions: { ...base.contractPermissions, approvalPolicy: "deny" },
    });
    expect(denied.allowed).toBe(false);

    // Irreversible requires allowIrreversible on both sides.
    const irreversibleRequest = {
      ...request,
      toolCall: { kind: "execute", title: "Run tests" },
    };
    const irreversibleDenied = await evaluateAcpPermission(irreversibleRequest, {
      contractPermissions: {
        ...base.contractPermissions,
        tools: ["run_command"],
        allowIrreversible: true,
      },
      targetPermissions: { tools: ["run_command"], allowIrreversible: false },
      workspaceDir: "/tmp/ws",
    });
    expect(irreversibleDenied.allowed).toBe(false);
    expect(irreversibleDenied.reason).toContain("irreversible");

    // writeScope enforcement.
    const outsideScope = await evaluateAcpPermission(
      {
        ...request,
        toolCall: { kind: "edit", rawInput: { path: "../outside.txt" } },
      },
      { ...base, contractPermissions: { ...base.contractPermissions, writeScope: "src" } },
    );
    expect(outsideScope.allowed).toBe(false);
    expect(outsideScope.reason).toContain("writeScope");
  });
});

describe("AcpAgentTarget execution", () => {
  it("runs a fake ACP agent, captures answer/tool/diff evidence, and does not treat end_turn as verification", async () => {
    const root = tmp();
    const workspaceDir = path.join(root, "workspace");
    const runDir = path.join(root, "runs", "trace-1");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const promptFile = path.join(root, "prompt.txt");
    const envFile = path.join(root, "env.json");
    process.env.MOCK_PROMPT_FILE = promptFile;
    process.env.MOCK_ENV_FILE = envFile;
    delete process.env.LW_API_KEY;
    process.env.LW_API_KEY = "sk-should-not-leak";
    try {
      const target = new AcpAgentTarget({
        descriptor: descriptor({
          command: mockCommand("write-fix"),
          envAllowlist: ["PATH", "HOME", "MOCK_PROMPT_FILE", "MOCK_ENV_FILE"],
          maxPromptChars: 600,
        }),
        env: process.env,
      });
      const result = await target.execute(request(workspaceDir, runDir));
      // Receipt status is completed (receiver claim) even though end_turn is not verification.
      expect(result.receipt.status).toBe("completed");
      expect(result.receipt.stopReason).toBe("end_turn");
      expect(result.receipt.claimedResult).toContain("Hello world (done)");
      expect(result.receipt.costUsd).toBeGreaterThanOrEqual(0);
      expect(result.receipt.permissionDecisions).toBeUndefined();
      expect(fs.readFileSync(path.join(workspaceDir, "result.txt"), "utf8")).toBe("ok");
      expect(result.toolCalls.length).toBe(1);
      expect(result.toolCalls[0]?.diff?.path).toBe("result.txt");
      expect(result.evidenceRefs.length).toBeGreaterThan(0);
      const externalResult = path.join(runDir, "handoff", "ho-test-1", "external-result.json");
      expect(fs.existsSync(externalResult)).toBe(true);
      // Brief sent as prompt, private reasoning stripped and prompt bounded.
      const prompt = fs.readFileSync(promptFile, "utf8");
      expect(prompt).toContain("Write result.txt");
      expect(prompt).not.toContain("<reasoning>private</reasoning>");
      expect(prompt.length).toBeLessThanOrEqual(700);
      // Environment is allowlisted: secrets are not propagated to the external agent.
      const envKeys = JSON.parse(fs.readFileSync(envFile, "utf8")) as string[];
      expect(envKeys).not.toContain("LW_API_KEY");
      expect(envKeys).toContain("PATH");
    } finally {
      delete process.env.MOCK_PROMPT_FILE;
      delete process.env.MOCK_ENV_FILE;
      delete process.env.LW_API_KEY;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects capability mismatch before spawning the external agent", async () => {
    const root = tmp();
    const workspaceDir = path.join(root, "workspace");
    const runDir = path.join(root, "runs", "trace-2");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const target = new AcpAgentTarget({
      descriptor: descriptor({
        capabilities: { tools: true, workspaceWrite: true, taskKinds: ["refactor"] },
        command: mockCommand("write-fix"),
      }),
    });
    const result = await target.execute(request(workspaceDir, runDir));
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.error).toContain("capability-mismatch");
    expect(result.receipt.error).toContain("taskKinds");
    expect(fs.existsSync(path.join(workspaceDir, "result.txt"))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails cleanly on unsupported protocolVersion, non-zero exit and timeout/cancel", async () => {
    const root = tmp();
    const workspaceDir = path.join(root, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    try {
      const badInit = await new AcpAgentTarget({
        descriptor: descriptor({ command: mockCommand("bad-init") }),
      }).execute(request(workspaceDir, path.join(root, "runs", "t-badinit")));
      expect(badInit.receipt.status).toBe("failed");
      expect(badInit.receipt.error).toContain("protocolVersion");

      const exitError = await new AcpAgentTarget({
        descriptor: descriptor({ command: mockCommand("exit-error") }),
      }).execute(request(workspaceDir, path.join(root, "runs", "t-exit")));
      expect(exitError.receipt.status).toBe("failed");
      expect(exitError.receipt.error).toContain("exited unexpectedly");

      const timeoutAgent = await new AcpAgentTarget({
        descriptor: descriptor({ command: mockCommand("hang"), timeoutMs: 400 }),
      }).execute(request(workspaceDir, path.join(root, "runs", "t-timeout")));
      expect(timeoutAgent.receipt.status).toBe("failed");
      expect(timeoutAgent.receipt.error).toContain("timed out");

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const cancelled = await new AcpAgentTarget({
        descriptor: descriptor({ command: mockCommand("hang"), timeoutMs: 5000 }),
      }).execute(
        request(workspaceDir, path.join(root, "runs", "t-cancel"), { signal: controller.signal }),
      );
      expect(cancelled.receipt.status).toBe("cancelled");
      expect(cancelled.receipt.stopReason).toBe("cancelled");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  it("maps session/request_permission through contract/target policy and records decisions", async () => {
    const root = tmp();
    const workspaceDir = path.join(root, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    try {
      // approvalPolicy none => allow_once, tool allowed.
      const allowed = await new AcpAgentTarget({
        descriptor: descriptor({
          command: mockCommand("permission"),
          permissions: {
            approvalPolicy: "none",
            tools: ["edit_file", "write_file"],
            allowIrreversible: false,
          },
        }),
      }).execute(request(workspaceDir, path.join(root, "runs", "t-perm-allow")));
      expect(allowed.receipt.status).toBe("completed");
      expect(allowed.receipt.permissionDecisions?.[0]?.allowed).toBe(true);
      expect(allowed.receipt.permissionDecisions?.[0]?.optionId).toBe("allow_once");
      expect(allowed.receipt.claimedResult).toContain("permission=allowed");
      expect(fs.readFileSync(path.join(workspaceDir, "result.txt"), "utf8")).toBe("ok");

      // approvalPolicy ask without approval callback => denied.
      const denied = await new AcpAgentTarget({
        descriptor: descriptor({
          command: mockCommand("permission"),
          permissions: {
            approvalPolicy: "ask",
            tools: ["edit_file", "write_file"],
            allowIrreversible: false,
          },
        }),
      }).execute(request(workspaceDir, path.join(root, "runs", "t-perm-deny")));
      expect(denied.receipt.permissionDecisions?.[0]?.allowed).toBe(false);
      expect(denied.receipt.permissionDecisions?.[0]?.optionId).toBe("reject_once");
      expect(denied.receipt.claimedResult).toContain("permission=denied");

      // approvalPolicy ask with callback approving => allowed.
      const approved = await new AcpAgentTarget({
        descriptor: descriptor({
          command: mockCommand("permission"),
          permissions: {
            approvalPolicy: "ask",
            tools: ["edit_file", "write_file"],
            allowIrreversible: false,
          },
        }),
      }).execute(
        request(workspaceDir, path.join(root, "runs", "t-perm-ask"), {
          onToolApproval: async () => true,
        }),
      );
      expect(approved.receipt.permissionDecisions?.[0]?.allowed).toBe(true);
      expect(approved.receipt.claimedResult).toContain("permission=allowed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});

describe("AcpAgentTarget cost and receipt helpers", () => {
  it("marks costUnknown for token-based cost models and never fakes 0", () => {
    const receipt = createHandoffReceipt({
      schemaVersion: 1,
      handoffId: "ho-1",
      receivedAt: "2026-12-30T00:00:00.000Z",
      status: "completed",
      costUnknown: true,
    });
    expect(receipt.costUsd).toBeUndefined();
    expect(receipt.costUnknown).toBe(true);
  });
});
