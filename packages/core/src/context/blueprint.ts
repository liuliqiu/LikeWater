import type { Blueprint, TurnGroup } from "./types.js";

export interface BlueprintTopic {
  label: string;
  tokenCount: number;
  hot: number;
}

export interface GenerateBlueprintArgs {
  totalContextTokens: number;
  compressionRatio?: number;
  targetBlueprintTokens?: number;
  groups: TurnGroup[];
  topics?: BlueprintTopic[];
  taskGoal?: string;
}

export const BLUEPRINT_HINT = "需要具体细节时调用 context_query。";
const DEFAULT_COMPRESSION_RATIO = 0.125;

/** Estimate tokens from text; the single source of truth for blueprint.tokens. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateChars(text: string, maxChars: number): string {
  const normalized = collapse(text);
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}…`;
}

interface WeightedLine {
  line: string;
  weight: number;
}

function render(args: {
  ratio: number;
  totalContextTokens: number;
  budget: number;
  taskGoal?: string;
  archivedLine: string;
  groupLines: string[];
  topicLines: string[];
}): string {
  const sections: string[] = [];
  sections.push(
    `[compressed context blueprint · ratio=${args.ratio} · ${args.totalContextTokens} tok → ${args.budget} tok]`,
  );
  if (args.taskGoal) sections.push(`Task: ${args.taskGoal}`);
  if (args.archivedLine) sections.push(args.archivedLine);
  if (args.groupLines.length > 0) sections.push(["Groups:", ...args.groupLines].join("\n"));
  if (args.topicLines.length > 0) sections.push(["Topics:", ...args.topicLines].join("\n"));
  sections.push(BLUEPRINT_HINT);
  return sections.join("\n");
}

export function generateBlueprint(args: GenerateBlueprintArgs): Blueprint {
  const ratio = args.compressionRatio ?? DEFAULT_COMPRESSION_RATIO;
  const totalContextTokens = Math.max(0, Math.round(args.totalContextTokens));
  const ratioBudget = Math.max(0, Math.round(totalContextTokens * ratio));
  const budget =
    args.targetBlueprintTokens !== undefined
      ? Math.min(ratioBudget, Math.max(0, Math.round(args.targetBlueprintTokens)))
      : ratioBudget;

  const groups = args.groups;
  const fromSeq = groups.length > 0 ? Math.min(...groups.map((g) => g.startSeq)) : 0;
  const toSeq = groups.length > 0 ? Math.max(...groups.map((g) => g.endSeq)) : 0;

  const groupsField = groups.map((group) => ({
    turnGroupId: group.turnGroupId,
    label: truncateChars(group.userText, 50),
    turnCount: group.turnCount,
    tokenCount: group.tokenCount,
  }));

  const sortedTopics = [...(args.topics ?? [])].sort(
    (a, b) => b.hot * b.tokenCount - a.hot * a.tokenCount,
  );
  const topicsField = sortedTopics.map((topic) => ({
    label: topic.label,
    tokenCount: topic.tokenCount,
    hot: topic.hot,
  }));

  const originalGroupLines: WeightedLine[] = groups.map((group, index) => ({
    line: `- turn#${index + 1}: ${truncateChars(group.userText, 50)}（${group.turnCount} 轮，${group.tokenCount} tok）`,
    weight: group.tokenCount,
  }));
  const originalTopicLines: WeightedLine[] = sortedTopics.map((topic) => ({
    line: `- ${topic.label}（${topic.tokenCount} tok, hot=${topic.hot}）`,
    weight: topic.hot * topic.tokenCount,
  }));

  // Mutable render inputs, trimmed lowest-weight-first when over budget.
  const activeGroups = [...originalGroupLines];
  const activeTopics = [...originalTopicLines];
  let taskGoal: string | undefined = args.taskGoal ? truncateChars(args.taskGoal, 80) : undefined;
  let archivedLine = `Archived: turns ${fromSeq}–${toSeq}, ${groups.length} groups`;

  const build = (): string =>
    render({
      ratio,
      totalContextTokens,
      budget,
      taskGoal,
      archivedLine,
      groupLines: activeGroups.map((entry) => entry.line),
      topicLines: activeTopics.map((entry) => entry.line),
    });

  let text = build();

  const dropLowest = (entries: WeightedLine[]): void => {
    let dropIndex = entries.length - 1;
    for (let i = entries.length - 2; i >= 0; i--) {
      if ((entries[i]?.weight ?? 0) <= (entries[dropIndex]?.weight ?? 0)) dropIndex = i;
    }
    entries.splice(dropIndex, 1);
  };

  // 1. Trim topics (lowest hot*size first).
  while (estimateTokens(text) > budget && activeTopics.length > 0) {
    dropLowest(activeTopics);
    text = build();
  }

  // 2. Trim groups (lowest tokenCount first).
  while (estimateTokens(text) > budget && activeGroups.length > 0) {
    dropLowest(activeGroups);
    text = build();
  }

  // 3. Trim task goal.
  while (estimateTokens(text) > budget && taskGoal) {
    taskGoal =
      taskGoal.length > 8 ? truncateChars(taskGoal, Math.floor(taskGoal.length / 2)) : undefined;
    text = build();
  }

  // 4. Drop archive summary.
  if (estimateTokens(text) > budget && archivedLine) {
    archivedLine = "";
    text = build();
  }

  // 5. Last-resort hard clip to guarantee ceil(len/4) <= budget.
  if (estimateTokens(text) > budget) {
    text = text.slice(0, Math.max(0, budget * 4));
  }

  return {
    text,
    tokens: estimateTokens(text),
    compressionRatio: ratio,
    totalContextTokens,
    range: { fromSeq, toSeq },
    groups: groupsField,
    topics: topicsField,
    hint: BLUEPRINT_HINT,
  };
}
