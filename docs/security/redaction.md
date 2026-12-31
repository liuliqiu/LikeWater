# 日志、trace 与导出统一脱敏（issue #39）

本文件说明 LikeWater 如何在诊断类输出面上默认脱敏凭据，以及原始诊断开关的用途与风险。安全政策见 [`SECURITY.md`](../../SECURITY.md)，提交前密钥扫描见 [`secret-scan.md`](secret-scan.md)，泄露处置见 [`incident-response.md`](incident-response.md)。

## 1. 统一 redactor

所有纯文本/结构化诊断脱敏都由 `packages/core/src/redaction.ts` 提供：

- `redactSensitiveText(text, options)`：纯文本脱敏。
- `redactSensitiveValue(value, options)`：递归脱敏 JSON 值中的字符串（保持对象键与 JSON 结构合法）。
- `collectKnownSecrets(env, extra)`：收集当前进程环境中凭据类变量（名称如 `*_API_KEY`、`*_TOKEN`、`*_SECRET`、`*_PASSWORD`、`*_CREDENTIAL*`、`*_COOKIE`）以及调用方显式传入的 secret。
- `isRawDiagnosticsEnabled(env)`：读取 `LW_RAW_DIAGNOSTICS=1`（也接受 `true`/`yes`/`on`）。

脱敏规则：

- provider key 前缀：`sk-`、`sk-ant-`、`pk-`、`rk-`、`ak-`、`AIza…`、`xox?-…`；
- GitHub PAT：`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`/`github_pat_`；
- `Authorization:` / `Proxy-Authorization:` / `Cookie:` / `Set-Cookie:` 头整体替换为 `[REDACTED]`（不叠加 `]]`、不破坏已序列化 JSON 的引号结构）；
- `Bearer <token>`；
- URL userinfo（`scheme://user:pass@host` → `scheme://[REDACTED]@host`）；
- JWT（`eyJ….….…`）；
- `password`/`secret`/`token`/`api_key`/`cookie`/`authorization` 等赋值（JSON、YAML、shell、query string）；跳过占位符、`process.env.X` 引用、`null`/`true` 等非凭据值；
- 凭据类本地路径（`~/.aws/credentials`、`~/.ssh/*`、`/home/.../.env` 等）→ `[REDACTED_CREDENTIAL_PATH]`；
- 高熵不透明 token（32–256 字符、大小写+数字且熵 ≥ 3.5）；显式跳过 hex 摘要（git SHA/sha256）、UUID 等结构标识符；
- **当前进程已知 secret 的精确替换**：即使形态不典型（例如 `ALIYUN_TP_API_KEY`、`A2A_TOKEN` 的任意字符串），只要值在已知 secret 集合中就会被精确替换为 `[REDACTED]`。

## 2. 默认脱敏面

以下诊断/导出面默认经过共享 redactor：

| 输出面 | 位置 |
| --- | --- |
| Trace 事件（`trace.jsonl`、`readTrace`、`summarizeTrace`、`trace replay`） | `packages/core/src/trace.ts`（文件权限 `0600`） |
| Session 持久化（`runs/<traceId>/session.json`、`messages.json`、session summary `summary.md`、`sessions show`） | `packages/core/src/runtime.ts`、`packages/cli/src/sessions.ts`、`packages/cli/src/index.ts` |
| Report（`report.json`、`data/reports.jsonl`、trace `report.produced`）中的工具错误/输出文本 | `packages/core/src/runtime.ts` |
| Verifier 日志（`verification.log`，权限 `0600`）与 `verification.result` detail | `packages/core/src/verifier.ts` |
| CLI 输出、错误与日志跟随（`run`/`attach`/`replay`/`show`/顶层错误/state 输出） | `packages/cli/src/index.ts`（`main` 内 console 统一走同一 redactor） |
| REPL/TUI 显示旧会话或工具输出 | `packages/cli/src/tui.ts`、`packages/cli/src/repl.ts` |
| Handoff contract / brief / receipt / ACP external-result | `packages/core/src/handoff.ts`（`redactHandoffSecrets` 委托共享 redactor）、`packages/agents/src/acp-target.ts` |
| A2A 错误、result 文件、日志与回执 | `packages/agents/src/a2a/auth.ts`（`redactA2ASecrets` 委托共享 redactor）、`packages/agents/src/a2a/index.ts` |
| ACP agent/client 诊断日志 | `packages/cli/src/acp.ts`、调用方（A2A/ACP target 与 CLI delegate 的 log/onStatus 已脱敏） |

说明：

- CLI 错误与日志输出路径**共用同一 redactor**（`redactSensitiveText`）。
- 子进程环境不被放宽：`cleanEnv()`（shell/ACP 子进程）仍只保留最小白名单变量；ACP target 的 `envAllowlist` 同样过滤凭据类变量名。
- 不新增任何 provider 配置：脱敏只读取现有环境变量与 `LW_RAW_DIAGNOSTICS`，不要求新的 key/配置项。

## 3. 原始诊断开关 `LW_RAW_DIAGNOSTICS=1`

- 用途：**仅本地调试**。需要在 trace/tool 输出/verifier 日志中查看未经改写的原始文本（例如排查 provider 错误响应、验证脱敏规则）时，临时设置 `LW_RAW_DIAGNOSTICS=1`（或构造 `TraceWriter({ rawDiagnostics: true })`）。
- 影响：trace 事件、verifier 日志、session 持久化与 `report.produced` 不再自动脱敏；只有显式 opt-in 的调用路径生效。
- **泄露风险**：开启后 `traces/`、`runs/`、`sessions/` 与 `verification.log` 可能落盘真实 key/token/cookie/PAT 或带凭据的 URL。请只在隔离目录/临时 `LW_HOME` 下使用，完成排查后立即删除产物，且绝不要把原始诊断产物提交到 Git 或发送到公开渠道（见 [`SECRET`](../../SECURITY.md) 与 `AGENTS.md` 第 6 节）。

## 4. 不改写的内容

- **用户题面/任务输入/模型输入正文**：`task.input`、用户 prompt、发送给模型的 messages 内容保持原样（属于任务数据，不是诊断输出）。持久化时只脱敏 `tool` 消息与 assistant `toolCalls.arguments`，以及工具/错误派生字段。
- 诊断里的正常代码片段、数字、路径、hex 哈希与 UUID 不应被大范围误伤（见 `packages/core/test/redaction.test.ts`）。

## 5. 已知限制

- 高熵 token 识别基于长度/字符类别/Shannon 熵阈值，存在漏检（低熵或非不透明形态的自定义凭据）与理论误伤（高熵但非凭据的长标识符）；非典型形态依赖“进程已知 secret 精确替换”，若 secret 未在当前环境变量或显式 `secrets` 列表中则无法精确匹配。
- 已落盘的旧版原始 session/trace（开启过 `LW_RAW_DIAGNOSTICS` 或旧版本产物）不会自动重写：CLI 读取/显示时会脱敏，但磁盘文件本身需手工清理。
- 脱敏针对“已知模式 + 当前进程已知 secret”，不能替代真正的密钥管理（最小权限、轮换、禁止把 secrets 放入 workspace）。
- 每个自然语言/日志上下文可能包含未识别的自定义敏感格式；不要把该机制视为 DLP 完整方案。
