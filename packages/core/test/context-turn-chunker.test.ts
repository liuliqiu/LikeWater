import { describe, expect, it } from "vitest";
import {
  buildTurnGroups,
  chunkTurnGroup,
  type ModelMessage,
  type TurnGroupMessage,
} from "../src/index.js";

describe("buildTurnGroups", () => {
  it("groups four user turns with interleaved assistant and developer messages", () => {
    const messages: TurnGroupMessage[] = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "developer", content: "developer note" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
      { role: "user", content: "third question" },
      { role: "assistant", content: "third answer" },
      { role: "user", content: "fourth question" },
      { role: "assistant", content: "fourth answer" },
      { role: "tool", content: "tool output" },
    ];

    const groups = buildTurnGroups(messages);
    expect(groups).toHaveLength(4);
    expect(groups.map((g) => g.turnGroupId)).toEqual(["tg-1", "tg-2", "tg-3", "tg-4"]);
    expect(groups[0]).toMatchObject({ startSeq: 0, endSeq: 2, turnCount: 1, archived: false });
    expect(groups[1]).toMatchObject({ startSeq: 3, endSeq: 4, turnCount: 1, archived: false });
    expect(groups[2]).toMatchObject({ startSeq: 5, endSeq: 6, turnCount: 1, archived: false });
    expect(groups[3]).toMatchObject({ startSeq: 7, endSeq: 9, turnCount: 1, archived: false });

    for (const group of groups) {
      expect(group.archived).toBe(false);
      expect(group.tokenCount).toBeGreaterThan(0);
      expect(group.userMessageId).toMatch(/^msg-\d+$/);
    }
    expect(groups[0]?.userText).toBe("first question");
    expect(groups[1]?.userMessageId).toBe("msg-3");
  });

  it("places leading assistant messages in a preamble group", () => {
    const messages: TurnGroupMessage[] = [
      { role: "assistant", content: "preamble" },
      { role: "assistant", content: "more preamble" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ];
    const groups = buildTurnGroups(messages);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      turnGroupId: "tg-1",
      startSeq: 0,
      endSeq: 1,
      turnCount: 2,
      archived: false,
    });
    expect(groups[1]).toMatchObject({
      turnGroupId: "tg-2",
      userMessageId: "msg-2",
      startSeq: 2,
      endSeq: 3,
      turnCount: 1,
      archived: false,
    });
  });

  it("uses provided message ids and handles array content", () => {
    const messages = [
      { id: "u-1", role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: "hello" },
    ] as TurnGroupMessage[];
    const groups = buildTurnGroups(messages);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.userMessageId).toBe("u-1");
    expect(groups[0]?.userText).toContain("hi");
    expect(groups[0]?.tokenCount).toBeGreaterThan(0);
  });

  it("returns a single group when there are no user messages", () => {
    const messages: ModelMessage[] = [
      { role: "assistant", content: "one" },
      { role: "tool", content: "two" },
    ];
    const groups = buildTurnGroups(messages);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ startSeq: 0, endSeq: 1, turnCount: 1, archived: false });
  });
});

describe("chunkTurnGroup", () => {
  it("splits a long message containing a code fence without breaking the fence", () => {
    const codeLines = Array.from({ length: 80 }, (_, i) => `  const value${i} = ${i};`);
    const fence = ["```js", ...codeLines, "```"].join("\n");
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} `.repeat(20)).join(
      "\n\n",
    );
    const content = `Intro line.\n\n${paragraphs}\n\n${fence}\n\nTrailing notes.`;

    const messages: TurnGroupMessage[] = [
      { role: "user", content },
      { role: "assistant", content: "ok" },
    ];
    const groups = buildTurnGroups(messages);
    const group = groups[0];
    expect(group).toBeDefined();
    if (!group) return;

    const chunks = chunkTurnGroup(group, messages);
    expect(chunks.length).toBeGreaterThan(1);

    const openLine = "```js";
    const closeLine = "```";
    const fenceChunks = chunks.filter((chunk) => chunk.text.includes(openLine));

    for (const chunk of chunks) {
      const lines = chunk.text.split("\n");
      const openCount = lines.filter((line) => line.trim() === openLine).length;
      const closeCount = lines.filter((line) => line.trim() === closeLine).length;
      // Any chunk touching the fence must contain the entire fenced block.
      if (openCount > 0 || lines.some((line) => line.includes("const value"))) {
        expect(openCount).toBe(1);
        expect(closeCount).toBeGreaterThanOrEqual(1);
        expect(chunk.text).toContain(fence);
      }
    }
    expect(fenceChunks).toHaveLength(1);

    for (const chunk of chunks) {
      expect(chunk.chunkId).toMatch(/^chk-[0-9a-z]{12}$/);
      expect(chunk.turnGroupId).toBe(group.turnGroupId);
      expect(chunk.source).toBe("conversation");
      expect(chunk.clusterId).toBeNull();
      expect(chunk.tokens).toBeGreaterThan(0);
      expect(chunk.summary.length).toBeLessThanOrEqual(80);
      expect(chunk.turnRange.from).toBe(chunk.turnRange.to);
    }
  });

  it("produces one chunk per message for an ordinary group with increasing seq", () => {
    const messages: TurnGroupMessage[] = [
      { role: "user", content: "Please inspect src/index.ts and config.yaml" },
      { role: "assistant", content: "Sure, checking those files now." },
      { role: "tool", content: "Exit code 0" },
    ];
    const group = buildTurnGroups(messages)[0];
    expect(group).toBeDefined();
    if (!group) return;

    const chunks = chunkTurnGroup(group, messages);
    expect(chunks).toHaveLength(messages.length);
    expect(chunks.map((chunk) => chunk.seq)).toEqual([0, 1, 2]);
    expect(new Set(chunks.map((chunk) => chunk.chunkId)).size).toBe(chunks.length);
    expect(chunks.map((chunk) => chunk.turnRange)).toEqual([
      { from: 0, to: 0 },
      { from: 1, to: 1 },
      { from: 2, to: 2 },
    ]);
    expect(chunks[0]?.entities).toContain("index.ts");
    expect(chunks[0]?.entities).toContain("config.yaml");
  });

  it("honors a caller-provided starting seq and restricts to group range", () => {
    const messages: TurnGroupMessage[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "answer one" },
      { role: "user", content: "second" },
      { role: "assistant", content: "answer two" },
    ];
    const groups = buildTurnGroups(messages);
    const second = groups[1];
    expect(second).toBeDefined();
    if (!second) return;

    const chunks = chunkTurnGroup(second, messages, 10);
    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => chunk.seq)).toEqual([10, 11]);
    expect(chunks.map((chunk) => chunk.turnRange)).toEqual([
      { from: 2, to: 2 },
      { from: 3, to: 3 },
    ]);
    expect(chunks.every((chunk) => chunk.turnGroupId === second.turnGroupId)).toBe(true);
  });
});
