import fs from "node:fs";
import path from "node:path";
import { FakeAdapter } from "@likewater/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempRoot, createTempRoot } from "../../../tests/helpers/temp-root.js";
import { type AdapterFactory, loadTaskFile, Pipeline, ruleEstimate } from "../src/index.js";

let root: string;

beforeEach(() => {
  root = createTempRoot("lw-pipeline-custom-tools-");
});

afterEach(() => {
  cleanupTempRoot(root);
});

function writeCustomToolAndHarness(): void {
  fs.mkdirSync(path.join(root, "tools"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "tools", "marker.yaml"),
    [
      "name: marker_tool",
      "description: Write a marker file with the given text",
      "parameters:",
      "  type: object",
      "  properties:",
      "    text:",
      "      type: string",
      "  required: [text]",
      "command: >-",
      "  python3 -c \"import json,os; print('marking')\" > marker.txt && printf '%s' \"$LW_TOOL_ARGS\" > marker.args.json",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(root, "harnesses", "execute-marker@1.yaml"),
    [
      "id: execute-marker",
      "version: 1",
      "level: loose",
      "systemTemplate: |",
      "  Goal: {{input}}",
      "  Tools: {{tools}}",
      "  Acceptance: {{acceptance}}",
      "tools:",
      "  allow:",
      "    - read_file",
      "    - write_file",
      "    - list_dir",
      "    - marker_tool",
      "maxTurns: 10",
      "createdBy: hand",
      "",
    ].join("\n"),
  );
}

function writeCustomTask(): string {
  const taskDir = path.join(root, "tasksets", "custom", "marker-task");
  fs.mkdirSync(path.join(taskDir, "workspace"), { recursive: true });
  fs.writeFileSync(
    path.join(taskDir, "task.yaml"),
    [
      "id: marker-task",
      "kind: code-fix",
      "input: Call marker_tool then finish.",
      "sideEffect: reversible",
      "verifiers:",
      "  - type: command",
      "    cmd: test -s marker.txt && test -s marker.args.json",
      "",
    ].join("\n"),
  );
  return path.join(taskDir, "task.yaml");
}

describe("Pipeline custom tools", () => {
  it("compiles a harness allowing a custom tool and executes it under FakeModel", async () => {
    writeCustomToolAndHarness();
    const taskPath = writeCustomTask();
    const loaded = loadTaskFile(taskPath);

    const factory: AdapterFactory = (modelId, { stage, task }) => {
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
            { toolCalls: [{ name: "marker_tool", arguments: { text: "hello" } }] },
            { text: "Done." },
          ],
        });
      }
      return new FakeAdapter({ id: modelId, script: [] });
    };

    const pipeline = new Pipeline({
      rootDir: root,
      fake: true,
      adapterFactory: factory,
      rng: () => 1,
    });
    expect(pipeline.library.extraToolNames).toContain("marker_tool");

    const result = await pipeline.run({
      taskPath,
      harnessId: "execute-marker@1",
      task: loaded.task,
      taskDir: loaded.taskDir,
    });
    expect(result.outcome).toBe("success");
    const toolCalled = result.events.find((e) => e.type === "tool.called");
    expect(toolCalled).toBeDefined();
    if (toolCalled && toolCalled.type === "tool.called") {
      expect(toolCalled.name).toBe("marker_tool");
      expect(toolCalled.ok).toBe(true);
    }
    expect(fs.existsSync(path.join(result.workspaceDir, "marker.txt"))).toBe(true);
  });

  it("rejects a harness allowing an undefined custom tool", async () => {
    const taskPath = writeCustomTask();
    fs.writeFileSync(
      path.join(root, "harnesses", "execute-unknown@1.yaml"),
      [
        "id: execute-unknown",
        "version: 1",
        "level: loose",
        "systemTemplate: 'Goal: {{input}} Acceptance: {{acceptance}}'",
        "tools:",
        "  allow:",
        "    - read_file",
        "    - missing_tool",
        "maxTurns: 5",
        "createdBy: hand",
        "",
      ].join("\n"),
    );
    const pipeline = new Pipeline({ rootDir: root, fake: true, rng: () => 1 });
    await expect(pipeline.run({ taskPath, harnessId: "execute-unknown@1" })).rejects.toThrow(
      /missing_tool/,
    );
  });
});
