import fs from "node:fs";
import path from "node:path";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { type AdapterFactory, Pipeline, ruleEstimate } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-isolation-pipeline-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

const TASK_PATH = () => path.join(root, "tasksets", "core-v0", "cf-sum-range", "task.yaml");

/** Adapter factory whose execute stage runs one `run_command` tool call. */
function commandFactory(): AdapterFactory {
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
        script: [
          {
            toolCalls: [{ name: "run_command", arguments: { cmd: "echo pipeline-ran > out.txt" } }],
          },
          { text: "Done." },
        ],
      });
    }
    return new FakeAdapter({ id: modelId, script: [] });
  };
}

async function runCommandIsolationEvents(
  options: { isolationMode?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<Array<string | undefined>> {
  const pipeline = new Pipeline({
    rootDir: root,
    fake: true,
    adapterFactory: commandFactory(),
    rng: () => 1,
    ...(options.env ? { env: options.env } : {}),
  });
  const result = await pipeline.run({
    taskPath: TASK_PATH(),
    ...(options.isolationMode ? { isolationMode: options.isolationMode } : {}),
  });
  expect(result.events.some((e) => e.type === "tool.called" && e.name === "run_command")).toBe(
    true,
  );
  return result.events
    .filter((e) => e.type === "tool.called" && e.name === "run_command")
    .map((e) => (e.type === "tool.called" ? e.isolation : undefined));
}

describe("pipeline isolation config wiring", () => {
  it("defaults to isolation none and records it in tool.called trace events", async () => {
    await expect(runCommandIsolationEvents()).resolves.toEqual(["none"]);
  });

  it("reads isolation.yaml from root and mode override wins", async () => {
    fs.writeFileSync(
      path.join(root, "isolation.yaml"),
      ["mode: container", "image: likewater-missing-image:test", "fallback: local", ""].join("\n"),
    );
    // CLI --isolation none wins over isolation.yaml + task isolation.
    await expect(runCommandIsolationEvents({ isolationMode: "none" })).resolves.toEqual(["none"]);
    // Without the override, container mode with a missing image + fallback=local records fallback.
    await expect(runCommandIsolationEvents()).resolves.toEqual(["fallback"]);
  });

  it("honors LW_ISOLATION from the pipeline env", async () => {
    fs.writeFileSync(
      path.join(root, "isolation.yaml"),
      ["mode: container", "image: likewater-missing-image:test", "fallback: local", ""].join("\n"),
    );
    await expect(
      runCommandIsolationEvents({ env: { ...process.env, LW_ISOLATION: "none" } }),
    ).resolves.toEqual(["none"]);
  });

  it("task.yaml isolation overrides root isolation.yaml", async () => {
    fs.writeFileSync(path.join(root, "isolation.yaml"), "mode: none\n");
    // Rewrite the task with isolation: container (missing image + fallback local).
    const taskFile = TASK_PATH();
    const yaml = fs.readFileSync(taskFile, "utf8");
    fs.writeFileSync(
      taskFile,
      yaml.replace(/\n$/, "\n") +
        "isolation:\n  mode: container\n  image: likewater-missing-image:test\n  fallback: local\n",
    );
    await expect(runCommandIsolationEvents()).resolves.toEqual(["fallback"]);
  });
});
