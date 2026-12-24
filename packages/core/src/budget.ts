import type { ModelMessage, ModelPricingHint, ToolDefinition } from "./model.js";
import { round } from "./util.js";

/** Fractions of a cost budget at which a convergence warning is injected. */
export const BUDGET_WARNING_THRESHOLDS = [0.8, 0.9] as const;

/** Default assumed output tokens for a pre-call cost estimate. */
export const DEFAULT_OUTPUT_TOKENS_ESTIMATE = 500;

export type BudgetEstimateAction = "proceed" | "wrap-up" | "shrink" | "stop";

export interface BudgetPreCallEstimate {
  inputTokens: number;
  outputTokens: number;
  /** Undefined when no model pricing is known for the active model. */
  estimatedCostUsd?: number;
  spentUsd: number;
  limitUsd: number;
  remainingUsd: number;
  ratio: number;
  action: BudgetEstimateAction;
  wrapUp: boolean;
  contextShrunk?: boolean;
}

function safeJsonLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return String(value).length;
  }
}

function messageChars(message: ModelMessage): number {
  let chars = (message.content?.length ?? 0) + 16;
  if (message.name) chars += message.name.length;
  if (message.toolCallId) chars += message.toolCallId.length;
  if (message.toolCalls) {
    for (const call of message.toolCalls) {
      chars += call.id.length + call.name.length + safeJsonLength(call.arguments) + 16;
    }
  }
  return chars;
}

/** Rough char/4 token estimate for a model request (system + tools + messages). */
export function estimateRequestInputTokens(input: {
  system?: string;
  messages: ModelMessage[];
  tools?: ToolDefinition[];
}): number {
  const systemChars = input.system?.length ?? 0;
  const messagesChars = input.messages.reduce((sum, message) => sum + messageChars(message), 0);
  const toolsChars = input.tools && input.tools.length > 0 ? safeJsonLength(input.tools) : 0;
  return Math.max(1, Math.ceil((systemChars + messagesChars + toolsChars + 32) / 4));
}

/** Conservative default output-token estimate for a pre-call cost estimate. */
export function estimateOutputTokens(maxOutputTokens?: number): number {
  if (maxOutputTokens !== undefined && maxOutputTokens > 0) {
    return Math.min(maxOutputTokens, DEFAULT_OUTPUT_TOKENS_ESTIMATE);
  }
  return DEFAULT_OUTPUT_TOKENS_ESTIMATE;
}

/** Estimated USD cost of a call under effective per-million-token pricing. */
export function estimateCallCostUsd(
  pricing: Pick<ModelPricingHint, "costPerMTok">,
  inputTokens: number,
  outputTokens: number,
): number {
  return (
    (inputTokens * pricing.costPerMTok.in + outputTokens * pricing.costPerMTok.out) / 1_000_000
  );
}

export function hasKnownPricing(
  pricing: ModelPricingHint | undefined,
): pricing is ModelPricingHint {
  if (!pricing) return false;
  return (
    Number.isFinite(pricing.costPerMTok.in) &&
    Number.isFinite(pricing.costPerMTok.out) &&
    (pricing.costPerMTok.in > 0 || pricing.costPerMTok.out > 0)
  );
}

export function budgetWarningMessage(input: {
  threshold: number;
  spentUsd: number;
  limitUsd: number;
  remainingUsd: number;
}): string {
  const pct = `${Math.round(input.threshold * 100)}%`;
  const spent = input.spentUsd.toFixed(4);
  const limit = input.limitUsd.toFixed(4);
  const remaining = Math.max(0, input.remainingUsd).toFixed(4);
  if (input.threshold >= 0.9) {
    return `[budget-warning ${pct}] ${pct} of the cost budget is used ($${spent} / $${limit}, remaining $${remaining}). This is the final wrap-up opportunity: stop calling tools and stop starting new work. Summarize completed work, verification status, and unfinished items, then produce the final answer now.`;
  }
  return `[budget-warning ${pct}] ${pct} of the cost budget is used ($${spent} / $${limit}, remaining $${remaining}). Converge now: stop exploring, avoid new work, summarize progress, and finish the task with the remaining budget.`;
}

export function budgetWrapUpMessage(input: {
  spentUsd: number;
  limitUsd: number;
  remainingUsd: number;
  estimatedCostUsd?: number;
}): string {
  const spent = input.spentUsd.toFixed(4);
  const limit = input.limitUsd.toFixed(4);
  const remaining = Math.max(0, input.remainingUsd).toFixed(4);
  const estimate =
    input.estimatedCostUsd !== undefined
      ? ` The next full call was estimated at $${input.estimatedCostUsd.toFixed(4)}.`
      : "";
  return `[budget-wrap-up] Remaining cost budget is $${remaining} (spent $${spent} / $${limit}).${estimate} Tools are disabled for this final wrap-up turn: do not start new tasks; summarize completed work, verification status, and unfinished items, then produce the final answer now.`;
}

export interface ShrinkMessagesInput {
  messages: ModelMessage[];
  system?: string;
  tools?: ToolDefinition[];
  pricing: ModelPricingHint;
  remainingBudgetUsd: number;
  outputTokens: number;
}

export interface ShrinkMessagesResult {
  fits: boolean;
  messages: ModelMessage[];
  estimatedCostUsd?: number;
  estimatedInputTokens?: number;
}

function truncateMessage(message: ModelMessage, limit: number): ModelMessage {
  const content =
    message.content.length > limit
      ? `${message.content.slice(0, limit)}${limit > 0 ? "…" : ""}`
      : message.content;
  const next: ModelMessage = { role: message.role, content };
  if (message.toolCallId) next.toolCallId = message.toolCallId;
  if (message.name) next.name = message.name;
  if (message.toolCalls && limit > 0) next.toolCalls = message.toolCalls;
  return next;
}

/**
 * Try to shrink the message history so a final wrap-up model call (with tools
 * disabled) fits within the remaining budget. Keeps the first user task message
 * plus the most recent turns, progressively truncating large tool outputs.
 */
export function shrinkMessagesForBudget(input: ShrinkMessagesInput): ShrinkMessagesResult {
  const { messages, system, pricing, remainingBudgetUsd, outputTokens } = input;
  const outputCost = estimateCallCostUsd(pricing, 0, outputTokens);
  if (remainingBudgetUsd < outputCost) {
    return { fits: false, messages };
  }
  const inputPricePerToken = pricing.costPerMTok.in / 1_000_000;
  const allowedInputTokens =
    inputPricePerToken > 0
      ? Math.floor((remainingBudgetUsd - outputCost) / inputPricePerToken)
      : Number.POSITIVE_INFINITY;
  if (Number.isFinite(allowedInputTokens) && allowedInputTokens < 8) {
    return { fits: false, messages };
  }

  const firstUserIndex = messages.findIndex((message) => message.role === "user");
  const firstUser = firstUserIndex >= 0 ? messages[firstUserIndex] : undefined;
  const recentCounts = [4, 2, 1];
  const truncationLimits = [800, 300, 120];

  for (const recentCount of recentCounts) {
    for (const limit of truncationLimits) {
      let selected: ModelMessage[];
      if (firstUser) {
        const others = messages.filter((_, index) => index !== firstUserIndex);
        selected = [firstUser, ...others.slice(-recentCount)];
      } else {
        selected = messages.slice(-recentCount);
      }
      const reduced = selected.map((message) => truncateMessage(message, limit));
      const inputTokens = estimateRequestInputTokens({ system, messages: reduced, tools: [] });
      const estimatedCostUsd = estimateCallCostUsd(pricing, inputTokens, outputTokens);
      if (estimatedCostUsd <= remainingBudgetUsd) {
        return {
          fits: true,
          messages: reduced,
          estimatedCostUsd,
          estimatedInputTokens: inputTokens,
        };
      }
    }
  }
  return { fits: false, messages };
}

/** Round a pre-call estimate for trace/report persistence. */
export function roundedEstimate(value: number | undefined): number | undefined {
  return value === undefined ? undefined : round(value, 8);
}
