import fs from "node:fs";
import path from "node:path";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { type AdapterFactory, Pipeline, ruleEstimate } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-command-timeout-pipeline-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

/** Execute stage runs one run_command call with the given arguments. */
function commandFactory(args: Record<string, unknown>): AdapterFactory {
  return (modelId, { stage, task }) => {
    if (stage === "estimate") {
      return new FakeAdapter({
        id: modelId,
        script: [{ object: ruleEstimate(task) }, { object: ruleEstimate(task) }],
      });
    }
    if (stage === "execute") {
      return new FakeAdapter({
        id: modelId,
        script: [{ toolCalls: [{ name: "run_command", arguments: args }] }, { text: "Done." }],
      });
    }
    return new FakeAdapter({ id: modelId, script: [] });
  };
}

async function runToolCall(
  args: Record<string, unknown>,
  options: {
    commandTimeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    taskTimeoutMs?: number;
  } = {},
) {
  const taskPath = TASK_PATH();
  if (options.taskTimeoutMs !== undefined) {
    const yaml = fs.readFileSync(taskPath, "utf8");
    fs.writeFileSync(
      taskPath,
      `${yaml.replace(/\n$/, "\n")}commandTimeoutMs: ${options.taskTimeoutMs}\n`,
    );
  }
  const pipeline = new Pipeline({
    rootDir: root,
    fake: true,
    adapterFactory: commandFactory(args),
    rng: () => 1,
    ...(options.env ? { env: options.env } : {}),
  });
  const result = await pipeline.run({
    taskPath,
    ...(options.commandTimeoutMs !== undefined
      ? { commandTimeoutMs: options.commandTimeoutMs }
      : {}),
  });
  const event = result.events.find((e) => e.type === "tool.called" && e.name === "run_command");
  return { result, event };
}

describe("pipeline run_command timeout wiring", () => {
  it("per-call timeoutMs lets a longer command succeed over a short CLI default", async () => {
    const { event } = await runToolCall(
      { cmd: "sleep 1.2 && echo slow-ok", timeoutMs: 5000 },
      { commandTimeoutMs: 200 },
    );
    expect(event?.type).toBe("tool.called");
    if (event?.type === "tool.called") {
      expect(event.ok).toBe(true);
      expect(event.output).toContain("slow-ok");
    }
  }, 20000);

  it("task.yaml commandTimeoutMs raises the default timeout for slow commands", async () => {
    const { event } = await runToolCall(
      { cmd: "sleep 1.2 && echo task-ok" },
      { taskTimeoutMs: 5000 },
    );
    expect(event?.type).toBe("tool.called");
    if (event?.type === "tool.called") {
      expect(event.ok).toBe(true);
      expect(event.output).toContain("task-ok");
    }
  }, 20000);

  it("CLI commandTimeoutMs override beats task.yaml default and reports the used timeout", async () => {
    const started = Date.now();
    const { event } = await runToolCall(
      { cmd: "sleep 5" },
      { taskTimeoutMs: 60_000, commandTimeoutMs: 200 },
    );
    expect(event?.type).toBe("tool.called");
    if (event?.type === "tool.called") {
      expect(event.ok).toBe(false);
      expect(event.error).toBe("timeout");
      expect(event.output).toContain("[timed out after 200ms]");
    }
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20000);

  it("reads LW_COMMAND_TIMEOUT_MS from the pipeline env", async () => {
    const started = Date.now();
    const { event } = await runToolCall(
      { cmd: "sleep 5" },
      { env: { ...process.env, LW_COMMAND_TIMEOUT_MS: "200" } },
    );
    expect(event?.type).toBe("tool.called");
    if (event?.type === "tool.called") {
      expect(event.ok).toBe(false);
      expect(event.error).toBe("timeout");
      expect(event.output).toContain("[timed out after 200ms]");
    }
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20000);
});
