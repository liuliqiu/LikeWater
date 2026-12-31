# Security Policy

LikeWater（若水）是一个本地优先的 Agent/CLI 项目。本文件说明如何私下报告安全问题、哪些版本受支持，以及凭据与运行数据的配置边界。

## Supported versions

| 版本                          | 状态          | 说明                             |
| ----------------------------- | ------------- | -------------------------------- |
| `main`（最新开发分支）        | Supported     | 安全修复优先合入 `main`          |
| `0.1.x`（当前预发布线）       | Supported     | 仅当前最新补丁/提交              |
| 更早快照、fork 或未跟踪的构建 | Not supported | 请先复现于 `main` 或最新 `0.1.x` |

LikeWater 尚未发布稳定的长期支持（LTS）版本；安全修复不承诺回移植到旧提交或旧 tag。

## Reporting a vulnerability

**请私下报告，不要公开披露。**

- 首选：通过 GitHub 仓库的 **Security → Report a vulnerability**（Private vulnerability reporting）提交私有安全公告。
- 如果该入口不可用，或问题涉及维护者私下渠道：请直接联系维护者（维护者公开资料中的私下联系方式），不要在公开 issue、discussion、PR、聊天截图或日志中粘贴漏洞细节、利用代码、真实 API key/token 或个人数据。
- 公开 issue 只适合报告“非敏感”的文档/链接问题；**不要**把漏洞复现细节、真实凭据或带凭据的日志发到公开 issue。

报告中请尽量包含（不含真实密钥）：

- 受影响的版本/commit、操作系统与 Node.js 版本；
- 最小复现步骤与影响范围（例如：本地配置读取、ACP/A2A、工具执行、路径守卫、Docker 隔离）；
- 是否已经导致凭据或数据暴露；
- 你希望如何署名（可选）。

**合成数据 / 最小 PoC 是受欢迎的**：请用明显占位符或合成值（如 `sk-example-...`、`<your-token>`、`<user>@example.com`、`~/code/<repo>`）构造最小复现，不要使用真实 key、真实内网地址、个人绝对路径或真实用户数据。

## What not to submit

请勿在 issue、PR、文档、测试 fixture、截图、提交信息或 trace/日志中提交：

- 真实 API key、Bearer token、GitHub PAT、密码、cookie、私钥/证书、SSH 密钥；
- `.env`、`.likewater/.env`、个人配置目录 `credentials.env` 或任何本地 secret 文件内容；
- 带凭据的 URL、`Authorization` 头、带 token 的 curl 命令；
- 真实服务器 IP/内网地址/生产 URL、真实账号/邮箱、个人绝对路径（统一使用 `~/...` 或相对路径）；
- 原始 session/trace/运行日志/环境变量 dump（详见 `AGENTS.md` 第 6 节）。

示例与 fixture 必须使用占位符或合成假值，例如 `sk-example-...`、`<your-token>`、`Bearer <token>`、`<user>@<server>`。测试用的合成值按 [`docs/security/secret-scan.md`](docs/security/secret-scan.md) 做**精确**的 fixture 例外（同行 `gitleaks:allow`、该值本身的精确 regex 或审核过的 `.gitleaksignore` 指纹），不得恢复整目录白名单，也不要删除或关闭扫描。

## Configuration & trust boundaries

LikeWater 的凭据与运行数据边界：

- **凭据只来自环境/本地凭据文件**：`models/models.yaml` 只保存环境变量名（如 `ALIYUN_TP_API_KEY`、`DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`、`A2A_TOKEN`、`A2A_API_KEY`），不保存 key 本身。CLI 按优先级合并 `--config <file>` > `<root>/.likewater/.env` > `<root>/.env` > 个人配置 `$XDG_CONFIG_HOME/likewater/credentials.env`（Windows 为 `%APPDATA%\likewater\credentials.env`）> 进程环境变量。
- **本地凭据文件权限**：`credentials.env` 应为 `0600`、所在目录为 `0700`（`likewater config init` 会创建并校正权限）；`.env`、`.likewater/`、`runs/`、`traces/`、`results/` 与本地数据在 `.gitignore` 中，绝不能提交。
- **密钥不落盘、不打印**：模型/ACP/A2A 的错误与 trace 不应记录 key（诊断输出默认经共享 redactor 脱敏，详见 [`docs/security/redaction.md`](docs/security/redaction.md)；`LW_RAW_DIAGNOSTICS=1` 仅本地调试且会保留原始值）；`likewater models list` 只显示凭据来源和就绪状态，不打印 key。跨项目/跨主机复制会话、trace、备份或 shell 历史时，请按可能含敏感数据对待。
- **子进程/交接环境**：ACP/A2A 交接默认使用最小环境，API key/密钥类变量不应透传；`run_command` 默认会清理宿主环境变量（但 shell 不是安全沙箱），Docker 后端提供更强隔离，仍不要把 secrets 放进 workspace。
- **A2A/远程目标**：`A2A_TOKEN` / `A2A_API_KEY` 只从环境读取；`agentCardUrl` 仅允许 `http`/`https`，`http://` 仅允许 localhost 且需显式 `allowInsecureLocalhost: true`。不要把远程 token、真实目标地址或带 token 的 Agent Card 提交进仓库。
- **运行数据与归档**：`runs/`、`traces/`、`results/`、`data/*`、`LW_HOME`（默认 `~/.likewater`）下的 sessions/trace/日志可能包含任务内容与上下文；`docs/selfdev/` 只允许人工脱敏后的 `YYYY-MM-DD.md`。本仓库不要求也不建议提交运行数据。

## If a secret is exposed

**先轮换/吊销，再清理**——仅删除文件或提交不能使已泄露的 key 失效。完整步骤、命令模板与纸面演练见：

- [`docs/security/incident-response.md`](docs/security/incident-response.md)

该 runbook 覆盖 API key、A2A token、`.env`/`credentials.env`、shell 历史/trace/session、Git 历史与 CI 日志的处置顺序（先止血 → 查滥用 → 清范围 → 恢复与验证），以及仍缺的自动化清单。

## Scope

本政策覆盖本仓库代码与文档（CLI、核心 Runtime、模型适配、ACP/A2A、隔离与配置读取等）。以下不在本仓库安全政策范围内：

- 第三方 provider（模型/云服务）自身的安全问题——请直接报告给对应 provider；
- 用户本机环境、第三方 agent/编辑器或 Docker daemon 本身的安全问题；
- 已明确记录为“非安全边界”的行为（例如默认 `run_command` 不是安全沙箱、workspace 内文件对任务可见、`docs/` 中声明的已知限制），除非能以合成数据证明存在绕过或新的凭据泄漏路径。
