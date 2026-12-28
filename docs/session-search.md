# 本地会话搜索（issue #33）

LikeWater 会把每次运行持久化到 `LW_HOME/sessions/<id>/`（默认 `~/.likewater/sessions/`）。本地会话搜索在**本机、只读、无网络**的前提下，为这些历史会话建立 SQLite 全文索引，让 CLI 与 agent 工具（`session_search` / `session_read`）能够找回以前的提示词、回答、工具调用与报告结论。

## 1. 架构

- 代码位置：
  - `packages/core/src/session-search/`：配置、提取、索引数据库、查询/打分、授权范围、服务、工具参数解析。
  - `packages/core/src/tools.ts`：注册 `session_search` / `session_read` 工具（只读，`toolRequiresApproval` 返回 `false`，`toolSideEffect` 返回 `none`）。
  - `packages/core/src/runtime.ts`：按运行上下文（origin/source/run workspace、task.project、CLI `--project`/`--scope`）构造**不可由模型控制**的授权 scope；当前会话 id 始终被排除；输出前启动后台分片索引。
  - `packages/meta/src/pipeline.ts`：创建/注入 `SessionSearchService`，把 `sessionScopeMode`、`project` 透传给运行时。
  - `packages/cli/src/index.ts`：`likewater sessions search` / `likewater sessions index`。
  - `harnesses/execute-opencode@3.yaml`：在 v2（100 轮）基础上开放 `session_search` / `session_read`。
- 索引位置：`<LW_HOME>/cache/session-search/index.sqlite`（同目录可能有 `-wal`/`-shm`）。目录权限 `0700`，索引文件权限 `0600`（POSIX 下创建与打开时都会 chmod）。
- 存储：SQLite（Node 内置 `node:sqlite`），两张普通表 `sessions`（元数据：workspace 路径、project key、outcome/status/model/harness、fingerprint、extractVersion）与 `docs`（`session_id, field, text, norm`），以及可选的 FTS5 trigram 虚拟表 `docs_fts`。`index_meta` 记录 `schemaVersion`、`extractVersion`、`indexToolResults`、`complete`、`updatedAt`。
- 增量同步：按 `sessions/<id>/` 目录内固定文件集合（`metadata.json`、`session.json`、`messages.json`、`trace.jsonl`、`report.json`、`summary.md`）的大小/mtime/大小与 `extractVersion` 生成 fingerprint；fingerprint 未变则跳过，变化则替换该会话的元数据与文档；目录消失则删除索引记录；`--rebuild`、schemaVersion 变更、extractVersion 变更、`indexToolResults` 开关变化都会触发全量重建。
- 安全边界：只读取会话目录顶层的固定文件；跳过符号链接目录与符号链接文件；**不索引 `workspace/`** 快照；跳过 `metadata.json`/`session.json` 都不存在的空目录/损坏目录；损坏 JSON/缺失文件只记 warning，不崩溃。
- 文件读取上限：读取单个会话文件的安全上限是 `MAX_SESSION_FILE_BYTES`（16MB）；字段文本按 `maxMessageBytes`（默认 1MB）与 `maxToolResultBytes`（默认 4KB）截断，所以大于 `maxMessageBytes` 的 `session.json` 依然能被完整读取并索引/读出。

## 2. 字段与权重

| 字段 | 来源 | 权重 |
| --- | --- | --- |
| `title` | `metadata.title`、`taskId`、workspace 目录名、`project` | 4 |
| `prompt` | `session.json` / `messages.json` 中的 `user` 消息 | 3 |
| `response` | `assistant` 消息文本 | 2 |
| `summary` | `report.json` 的 attribution/recommendations/partial + `summary.md` | 2 |
| `tool-call` | `assistant` 消息里的 `toolCalls`（名称 + 参数摘要） | 1.5 |
| `tool-result` | `role: "tool"` 消息内容（**默认不索引**，`indexToolResults: true` 才索引） | 0.5 |

打分：`score = Σ fieldWeight(field) × max(1, occurrences)`，同分按 `updatedAt` 倒序、再按 sessionId 字典序。每条命中返回 `fields`（按权重排序）、`snippet`、`highlights`（相对 snippet 的 UTF-16 偏移）与 `marked`（`[[...]]` 标记）。

查询语义：
- 归一化：NFKC + 小写（全角/大小写不敏感、CJK 直接子串匹配）。
- 分词：空白分隔多词为 **AND**（跨会话所有字段）；双引号内为**短语**（保留空格，要求连续出现）；未闭合引号按普通词处理。
- FTS5 trigram 只用于长度 ≥ 3 个码点的词做候选召回；1-2 字符短词（含常见 CJK 二字词）与无 FTS 时走候选扫描，最终都会用加载的文档逐词复核，保证结果一致。
- 过滤：`--field`/`fields`、`--since`/`--until`（`updatedAt`，支持 `YYYY-MM-DD` 或 ISO 时间）、`--outcome`、`--status`、`--model`、`--harness`。
- 分页：`limit`（默认 `maxResults`，上限 `min(maxLimit, 20)`），返回 `totalMatches` 与 `hasMore`；超出时 `note` 提示收窄查询。

## 3. 权限与 project key

- 查询 scope 只由运行时/CLI 决定，**模型工具参数不能传 `scope` / `workspace` / `workspaceDir` / `project` / `sessionScope` / `path`**（会被参数解析拒绝并返回明确错误）。
- 默认 `scope: workspace`：目标会话必须满足「workspace 路径集合有交集」**或**「`projectKey` 相同」。workspace 路径集合来自会话 `metadata.workspaceOrigin`（origin/source/run workspace）、`workspaceDir`、`cwd`，并忽略 `sessions/<id>/workspace` 这类快照副本路径。
- `projectKey` 解析顺序：显式 `project` 标签（`task.yaml` 的 `project`、CLI `--project`、`metadata.project`）→ 主 workspace 的 git 根（`git:<root>`）→ 主 workspace 路径（`path:<abs>`）。因此**同一 git 仓库/同一显式 project 的不同 workspace 副本**可以互相命中；不同项目被拒绝。
- `scope: all` 可以检索本机全部会话，但**只能显式开启**：CLI `--scope all`、`LW_SESSION_SEARCH_SCOPE=all`、`session-search.yaml` 的 `sessionSearch.scope: all`、或 `task.yaml` 的 `sessionSearch.scope: all`（默认关闭为 `workspace`）。
- `session_read` 与搜索使用同一授权规则，跨会话/跨项目读取返回 "session not found or not readable"；当前运行中的会话（`currentSessionId` / traceId）永远不可被搜索或读取。
- 会话正在运行（`status: running` 且 5 小时内更新）会被暂时跳过索引。

## 4. 配置

可选 `session-search.yaml`（放在配置根/`.likewater/`，示例见仓库根目录 [`session-search.yaml`](../session-search.yaml)）：

```yaml
sessionSearch:
  enabled: true
  scope: workspace          # workspace | all（all 仅显式开启）
  indexToolResults: false   # 默认不索引 tool 结果
  maxResults: 10
  maxLimit: 20
  snippetChars: 240
  queryWaitMs: 250
  maxMessageBytes: 1048576
  maxToolResultBytes: 4096
```

优先级：内置默认值 < `session-search.yaml` < 环境变量 < 任务/CLI 覆盖。

环境变量：

| 变量 | 说明 |
| --- | --- |
| `LW_SESSION_SEARCH` | `1/true/yes/on` 或 `0/false/no/off`，总开关 |
| `LW_SESSION_SEARCH_SCOPE` | `workspace`（默认）或 `all`（显式 opt-in） |
| `LW_SESSION_SEARCH_INDEX_TOOL_RESULTS` | 是否索引 tool 结果（默认 false） |
| `LW_SESSION_SEARCH_MAX_RESULTS` | 默认返回条数 |
| `LW_SESSION_SEARCH_MAX_LIMIT` | 最大 `limit` |
| `LW_SESSION_SEARCH_SNIPPET_CHARS` | snippet 字符窗口 |
| `LW_SESSION_SEARCH_QUERY_WAIT_MS` | 查询等待后台索引的毫秒数（默认 250） |
| `LW_SESSION_SEARCH_MAX_MESSAGE_BYTES` | 字段文本截断上限（字节） |
| `LW_SESSION_SEARCH_MAX_TOOL_RESULT_BYTES` | 单个 tool 结果索引截断上限（字节） |

任务级覆盖（`task.yaml`）：

```yaml
project: MyProject          # 显式 project 标签，用于 projectKey 匹配
sessionSearch:
  scope: workspace          # 或显式 all
  enabled: true
```

## 5. CLI

```sh
# 构建/更新索引（CLI 一次性进程会同步跑完增量索引再退出）
likewater sessions index
likewater sessions index --stats
likewater sessions index --rebuild --json
likewater sessions index --project MyProject --json

# 搜索（默认 scope=workspace；--json 输出结构化结果）
likewater sessions search "quorum timeout"
likewater sessions search 'quorum "lease expired"' --limit 5 --field prompt,summary
likewater sessions search quorum --since 2026-01-01 --outcome success
likewater sessions search quorum --scope all          # 显式跨全部本地会话
likewater sessions search quorum --project MyProject --json
```

选项：`--limit n`、`--field`/`--fields`（逗号分隔：`title,prompt,response,summary,tool-call,tool-result`）、`--since`/`--until`、`--outcome`、`--status`、`--model`、`--harness`、`--scope workspace|all`、`--project <name>`、`--json`。`sessions index` 支持 `--rebuild`、`--stats`、`--project`、`--json`。输出包含命中数、scope、每条命中的 sessionId/score/outcome/status/fields/snippet（带 `[[...]]` 高亮）以及是否有更多结果。

## 6. Agent 工具

`execute-opencode@3`（以及任何在 `tools.allow` 里显式列出这两个工具的 harness/task）可以使用：

- `session_search({ query, limit?, fields?, since?, until?, outcome?, status?, model?, harness? })`：只读；返回 JSON（`results` 含 `sessionId`、`score`、`fields`、`snippet`、`marked`、`matches`；顶层含 `totalMatches`、`hasMore`、`complete`、`progress`、`scope`）。输出受工具总输出上限截断（`LW_MAX_TOOL_OUTPUT_CHARS` / `maxOutputChars`）。索引不可用（未注入 service 或已关闭）时返回 `ok:false` 与明确 ERROR 文本。
- `session_read({ session_id, include?, turnFrom?, turnTo?, seqFrom?, seqTo?, includeToolOutputs? })`：按 session id 读取授权会话；默认 `include: metadata, summary, messages`（tool 输出默认折叠为 `[tool output omitted: N chars]`，`includeToolOutputs: true` 才展示且按 `maxToolResultBytes` 截断）；`include: trace` 输出精简 trace 事件。当前会话与越权会话一律拒绝。

工具调用会正常记录 `tool.called` trace 事件（含 args 摘要、ok、latency、output 摘要与 truncation 信息）。

## 7. 测试

- `packages/core/test/session-search.test.ts`：字段提取、tool-result 默认关闭/开启、跳过 workspace/与符号链接、大于 `maxMessageBytes` 的 session.json 仍可索引/读取、损坏/缺失文件容错、子串/大小写/NFKC/CJK/版本号/路径/引号短语/多词 AND、字段权重/字段过滤/highlight/limit+hasMore、workspace/project 授权与 scope=all 显式开启、模型参数越权拒绝、索引目录 0700 / 文件 0600、增量更新/删除/重建/extractVersion 与 schemaVersion 变更重建。
- `packages/core/test/session-search-tools.test.ts`：`session_search`/`session_read` 只读无需审批、索引不可用明确报错、输出截断、跨会话读取拒绝、模型参数拒绝；通过 `runTask` + Fake 适配器跑 `session_search → session_read` 集成（同 project 不同 workspace 可命中、跨项目拒绝、当前会话排除、trace 记录 `tool.called`）。
- `packages/cli/test/session-search-cli.test.ts`：临时 `LW_HOME` 下的 `sessions index --json/--stats/--rebuild`、`sessions search` 人类输出/`--json`/`--limit`/`--field`/`--since`/`--outcome`/`--scope workspace|all`/`--project`、默认 workspace scope 与显式 opt-in。这三个用例都会多次 spawn 已构建的 CLI，在并行全量测试下有耗时风险，因此显式设置了 `120000ms` 的用例超时（断言与产品行为不变）。
- `packages/harness/test/session-tools-harness.test.ts`：`execute-opencode@3` 工具集包含 `session_search`/`session_read`，`@1`/`@2` 工具集与提示词不变。

## 8. 已知限制（Phase 2 未做）

- 1-2 字符短词（含常见 CJK 二字词）无法使用 FTS5 trigram，候选阶段需要扫描已授权会话的文档；大索引下可能较慢。
- REPL `/sessions <query>` 与 TUI `/sessions` 内容搜索（Phase 2）尚未实现；当前 REPL/TUI 的 `/sessions` 仍只是会话列表/选择器。
- 不做语义/向量检索、不做跨机器同步；仅检索本机 `LW_HOME` 下已持久化会话。
- 索引在后台分片构建；agent 查询在 `queryWaitMs` 后可能返回 `complete: false` 的部分结果并在 `note` 中提示重试。
- 仅索引固定顶层文件（`metadata.json`、`session.json`、`messages.json`、`trace.jsonl`、`report.json`、`summary.md`），不索引会话的 `workspace/` 快照或任意附加文件。
