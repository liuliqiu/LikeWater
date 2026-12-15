import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelAdapter, ModelRequest } from "@likewater/core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { REPO_ROOT } from "../../../tests/helpers/temp-root.js";
import {
  AiSdkAdapter,
  Cassette,
  createCassetteAdapter,
  createModelAdapter,
  createReplayAdapter,
  FakeAdapter,
  loadModelsConfig,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "lw-models-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const REQ: ModelRequest = {
  system: "You are a test model.",
  messages: [{ role: "user", content: "Fix the bug" }],
  temperature: 0,
};

describe("FakeAdapter", () => {
  it("returns scripted text and tool calls deterministically", async () => {
    const adapter = new FakeAdapter({
      id: "fake-1",
      script: [
        { toolCalls: [{ name: "read_file", arguments: { path: "a.txt" } }] },
        { text: "all done", usage: { inputTokens: 100, outputTokens: 50 }, latencyMs: 7 },
      ],
      costPerMTok: { in: 1, out: 2 },
    });
    const first = await adapter.call(REQ);
    expect(first.finishReason).toBe("tool-calls");
    expect(first.toolCalls).toHaveLength(1);
    expect(first.toolCalls[0]?.name).toBe("read_file");
    expect(first.toolCalls[0]?.id).toBe("call_0_0");
    const second = await adapter.call(REQ);
    expect(second.text).toBe("all done");
    expect(second.usage.inputTokens).toBe(100);
    expect(second.usage.outputTokens).toBe(50);
    expect(second.usage.costUsd).toBeCloseTo((100 * 1 + 50 * 2) / 1_000_000, 10);
    expect(second.latencyMs).toBe(7);
    expect(adapter.callCount).toBe(2);
    await expect(adapter.call(REQ)).rejects.toThrow(/script exhausted/);
  });

  it("supports structured output via generateObject and text JSON", async () => {
    const schema = z.object({ answer: z.number() });
    const adapter = new FakeAdapter({
      script: [{ object: { answer: 42 } }, { text: JSON.stringify({ answer: 7 }) }],
    });
    const first = await adapter.generateObject!(REQ, schema);
    expect(first.object.answer).toBe(42);
    const second = await adapter.generateObject!(REQ, schema);
    expect(second.object.answer).toBe(7);
  });

  it("propagates scripted errors", async () => {
    const adapter = new FakeAdapter({ script: [{ throwError: "boom" }] });
    await expect(adapter.call(REQ)).rejects.toThrow("boom");
  });
});

describe("Cassette", () => {
  it("records requests/responses and replays without the inner adapter", async () => {
    const dir = tempDir();
    const filePath = path.join(dir, "cassette.json");
    const inner = new FakeAdapter({
      id: "fake-cassette",
      script: [
        { text: "recorded answer", usage: { inputTokens: 11, outputTokens: 7, costUsd: 0.001 } },
        { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
      ],
      defaultLatencyMs: 33,
    });
    const recording = createCassetteAdapter({ adapter: inner, filePath, mode: "record" });
    const req1: ModelRequest = { messages: [{ role: "user", content: "one" }] };
    const req2: ModelRequest = { messages: [{ role: "user", content: "two" }], tools: [] };
    const r1 = await recording.call(req1);
    const r2 = await recording.call(req2);
    expect(r1.text).toBe("recorded answer");
    expect(r2.toolCalls[0]?.name).toBe("list_dir");
    expect(fs.existsSync(filePath)).toBe(true);

    let innerCalled = false;
    const shell: ModelAdapter = {
      id: "fake-cassette",
      capabilities: new FakeAdapter({ script: [] }).capabilities,
      async call() {
        innerCalled = true;
        throw new Error("network must not be called during replay");
      },
    };
    const cassette = new Cassette(filePath, "replay");
    const replay = cassette.wrap(shell);
    const p1 = await replay.call(req1);
    const p2 = await replay.call(req2);
    expect(innerCalled).toBe(false);
    expect(p1.text).toBe("recorded answer");
    expect(p1.usage.inputTokens).toBe(11);
    expect(p1.latencyMs).toBe(33);
    expect(p2.toolCalls[0]?.name).toBe("list_dir");
    await expect(replay.call({ messages: [{ role: "user", content: "unknown" }] })).rejects.toThrow(
      /replay miss/i,
    );
  });

  it("replays committed fixture cassette (no network, no key)", async () => {
    const fixture = path.join(REPO_ROOT, "tests/fixtures/cassettes/sample.json");
    expect(fs.existsSync(fixture)).toBe(true);
    const adapter = createReplayAdapter({
      filePath: fixture,
      id: "mock-strong",
      capabilities: {
        tools: true,
        structuredOutput: true,
        streaming: false,
        contextWindow: 128000,
      },
      mode: "replay",
    });
    const request = {
      system: "You are a LikeWater test model. Reply concisely.",
      messages: [{ role: "user" as const, content: "Say hello from cassette." }],
      temperature: 0,
    };
    const response = await adapter.call(request);
    expect(response.text).toContain("hello from cassette");
    expect(response.usage.inputTokens).toBeGreaterThan(0);
    expect(response.finishReason).toBe("stop");
  });

  it("replays structured generateObject from cassette", async () => {
    const dir = tempDir();
    const filePath = path.join(dir, "cass.json");
    const schema = z.object({ answer: z.number() });
    const inner = new FakeAdapter({ id: "fake-obj", script: [{ object: { answer: 9 } }] });
    const recording = createCassetteAdapter({ adapter: inner, filePath, mode: "record" });
    await recording.generateObject!(REQ, schema);
    const replay = createCassetteAdapter({
      adapter: new FakeAdapter({ script: [] }),
      filePath,
      mode: "replay",
    });
    const result = await replay.generateObject!(REQ, schema);
    expect(result.object.answer).toBe(9);
  });
});

describe("model config & adapter factory", () => {
  it("loads models/models.yaml and never contains literal API keys", () => {
    const config = loadModelsConfig(path.join(REPO_ROOT, "models", "models.yaml"));
    expect(config.models.length).toBeGreaterThanOrEqual(2);
    expect(config.models.map((m) => m.id)).toContain("strong-a");
    expect(config.models.map((m) => m.id)).toContain("cheap-b");
    for (const model of config.models) {
      expect(model.apiKeyEnv).toBeTruthy();
      expect(JSON.stringify(model)).not.toMatch(/sk-[a-zA-Z0-9]/);
    }
  });

  it("real adapter fails clearly without env key, while fake mode works", () => {
    const config = loadModelsConfig(path.join(REPO_ROOT, "models", "models.yaml")).models[0]!;
    expect(() => new AiSdkAdapter(config, {})).toThrow(/Missing base URL env var/);
    expect(() => new AiSdkAdapter(config, { LW_BASE_URL: "http://localhost:1/v1" })).toThrow(
      /Missing API key env var/,
    );
    const fake = createModelAdapter(config, {
      fake: true,
      fakeScript: [{ text: "hi" }],
      env: {},
    });
    expect(fake.id).toBe(config.id);
  });

  it("createModelAdapter replay mode does not require keys", async () => {
    const config = loadModelsConfig(path.join(REPO_ROOT, "models", "models.yaml")).models[0]!;
    const fixture = path.join(REPO_ROOT, "tests/fixtures/cassettes/sample.json");
    const adapter = createModelAdapter(config, {
      cassetteMode: "replay",
      cassetteFile: fixture,
      env: {},
    });
    const response = await adapter.call({
      system: "You are a LikeWater test model. Reply concisely.",
      messages: [{ role: "user", content: "Say hello from cassette." }],
      temperature: 0,
    });
    expect(response.text).toContain("hello from cassette");
  });
});
