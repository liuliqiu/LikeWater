import fs from "node:fs";
import path from "node:path";
import {
  appendJsonl,
  generateTraceId,
  loadYamlFile,
  type ModelAdapter,
  type ModelRequest,
  round,
  type SessionState,
  SessionStateSchema,
  toTokenCount,
} from "@likewater/core";
import {
  createModelAdapter,
  findModelConfig,
  isFakeModelEnv,
  loadModelsConfig,
  type ModelConfig,
} from "@likewater/models";
import { findSession, type SessionMetadata, sessionsDir } from "./sessions.js";

export const BTW_MAX_CHARS = 8000;
const MAX_MESSAGES = 6;
const MAX_MESSAGE_CHARS = 1200;

export interface BtwRecord {
  id: string;
  at: string;
  question: string;
  answer: string;
  modelId: string;
  tokens: { input: number; output: number };
  costUsd: number;
  latencyMs: number;
}

export interface BtwOptions {
  sessionId: string;
  question: string;
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  modelId?: string;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(truncated)`;
}

function readTaskInput(taskDir: string | undefined): string | undefined {
  if (!taskDir) return undefined;
  const taskFile = path.join(taskDir, "task.yaml");
  if (!fs.existsSync(taskFile)) return undefined;
  try {
    const raw = loadYamlFile<Record<string, unknown>>(taskFile);
    const input = raw?.input;
    return typeof input === "string" && input.trim().length > 0 ? input : undefined;
  } catch {
    return undefined;
  }
}

function readOptionalText(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const text = fs.readFileSync(filePath, "utf8").trim();
  return text.length > 0 ? text : undefined;
}

function buildContext(
  sessionDir: string,
  session: SessionState,
  metadata: SessionMetadata | undefined,
  question: string,
): string {
  const parts: string[] = [];
  const taskInput = readTaskInput(session.taskDir);
  if (taskInput) {
    parts.push(`主任务 input:\n${truncateText(taskInput, 1500)}`);
  }

  const recentMessages = session.messages.slice(-MAX_MESSAGES);
  if (recentMessages.length > 0) {
    const lines = recentMessages.map((message) => {
      const content =
        message.content.length > MAX_MESSAGE_CHARS
          ? `${message.content.slice(0, MAX_MESSAGE_CHARS)}...(truncated)`
          : message.content;
      return `[${message.role}] ${content}`;
    });
    parts.push(`主对话最近 ${recentMessages.length} 条消息:\n${lines.join("\n")}`);
  } else if (metadata) {
    parts.push(
      `主任务状态: taskId=${metadata.taskId} status=${metadata.status} outcome=${metadata.outcome ?? "-"} turns=${metadata.turns}`,
    );
  }

  const summaryText = readOptionalText(path.join(sessionDir, "summary.md"));
  if (summaryText && recentMessages.length === 0) {
    parts.push(`会话摘要:\n${truncateText(summaryText, 1500)}`);
  }

  parts.push(`旁路追问:\n${question}`);
  return truncateText(parts.join("\n\n"), BTW_MAX_CHARS);
}

function buildRequest(context: string): ModelRequest {
  return {
    system:
      "这是对主任务会话的旁路提问，请基于给定上下文简洁回答。不要声称执行了任何工具或修改了文件。",
    messages: [{ role: "user", content: context }],
    responseFormat: "text",
  };
}

function createBtwAdapter(
  config: ModelConfig,
  env: NodeJS.ProcessEnv,
  fake: boolean,
  question: string,
): ModelAdapter {
  if (!fake && config.provider !== "fake") {
    return createModelAdapter(config, { fake: false, env });
  }
  const step = {
    text: `[fake:${config.id}] 旁路回答：已收到问题「${question}」`,
    usage: { inputTokens: 120, outputTokens: 40 },
    latencyMs: 25,
  };
  return createModelAdapter(config, { fake: true, fakeScript: [step], env });
}

export async function runBtw(options: BtwOptions): Promise<BtwRecord> {
  const env = options.env ?? process.env;
  const sessionDir = path.join(sessionsDir(env), options.sessionId);
  const metadata = findSession(options.sessionId, env);
  const sessionFile = metadata?.sessionFile ?? path.join(sessionDir, "session.json");
  if (!metadata && !fs.existsSync(sessionDir)) {
    throw new Error(`Session not found: ${options.sessionId}`);
  }
  if (!fs.existsSync(sessionFile)) {
    throw new Error(`Session file not found: ${sessionFile} (session ${options.sessionId})`);
  }
  const session = SessionStateSchema.parse(JSON.parse(fs.readFileSync(sessionFile, "utf8")));

  const requestedModelId = options.modelId ?? metadata?.modelId ?? session.modelId;
  const modelsConfig = loadModelsConfig(path.join(options.rootDir, "models", "models.yaml"));
  const config = findModelConfig(modelsConfig, requestedModelId);
  const fake = isFakeModelEnv(env);

  const context = buildContext(sessionDir, session, metadata, options.question);
  const adapter = createBtwAdapter(config, env, fake, options.question);
  const startedAt = Date.now();
  const response = await adapter.call(buildRequest(context));
  const latencyMs = Math.round(
    response.latencyMs > 0 ? response.latencyMs : Date.now() - startedAt,
  );

  const record: BtwRecord = {
    id: generateTraceId("btw"),
    at: new Date().toISOString(),
    question: options.question,
    answer: response.text,
    modelId: config.id,
    tokens: {
      input: toTokenCount(response.usage.inputTokens),
      output: toTokenCount(response.usage.outputTokens),
    },
    costUsd: round(
      typeof response.usage.costUsd === "number" && Number.isFinite(response.usage.costUsd)
        ? response.usage.costUsd
        : 0,
      8,
    ),
    latencyMs,
  };
  appendJsonl(path.join(sessionDir, "btw.jsonl"), record);
  return record;
}
