# LikeWater（若水）

> 上善若水，水善利万物而不争。——《道德经》第八章

**LikeWater / 若水** 是一个“模型感知型 Agent”项目：不把大模型当作可替换零件，而是按模型能力与任务情境，匹配不同的约束强度（harness）、路由与协作方式。

本仓库已实现 **P1 闭环**（估计 → 分派 → 执行 → 校验 → 复盘 → 评分/校准），并在此基础上补齐了交互与运维能力：

已实现：

- **核心闭环**：Estimator、Router v0、Runtime 执行循环（预算/升级/不可逆 human）、Verifier、模型 Reporter + 确定性回退、scoring/calibration、`replay`、`eval` 矩阵、harness 库（含 100 轮长任务 `execute-opencode@2` 与带会话搜索工具的 `execute-opencode@3`）。
- **交互式 TUI（全屏工作台）**：`likewater` / `likewater tui` / `likewater repl` 在真实 TTY 下使用 `@earendil-works/pi-tui` 打开全屏工作台（固定 header / 可滚动 transcript / 固定多行 composer + footer），支持流式答案、实时工具行与耗时、`Ctrl+O` 展开/收起 diff 与输出、run card（预估 vs 实际 + 校验）、`/report` overlay、`/` 命令菜单与 `@` 文件补全、`/sessions` / `/model` / `/harness` 选择器、busy 排队与撤回、`Esc` 取消；非 TTY / 管道 / CI 自动回退为无转义序列的纯文本 REPL。审批默认不再逐条询问任务级 y/N，仅在敏感工具（`edit_file`/`write_file`/`run_command` 等，非只读）前弹出审批面板（`Enter` allow once / `a` allow all for this task / `d` deny），拒绝记录 `tool.rejected`（`reason: "user-denied"`）并让 agent 继续；`--auto` / `--allow-irreversible` / `LW_TUI_AUTO_APPROVE=1` 自动放行（header/footer 显示 `AUTO`），`--task-auto` / `LW_TUI_TASK_AUTO=1` 作为兼容参数保留（映射 `--allow-irreversible`）。
- **会话与后台**：持久化会话（`LW_HOME`，默认 `~/.likewater`）、`sessions list/show/resume`、`show`、`--bg` 后台运行、`ps`/`status`/`attach`/`stop`、`fork` 分叉、`btw` 旁路问答。
- **本地会话搜索（issue #33）**：`likewater sessions search <query>` / `likewater sessions index` 在本机只读检索历史会话；`execute-opencode@3` 开放只读工具 `session_search` / `session_read`；默认 `scope: workspace`（同 workspace 或同 project key），`scope: all` 必须显式开启，模型参数不能指定 scope/workspace/project。索引位于 `<LW_HOME>/cache/session-search/index.sqlite`（目录 0700 / 文件 0600），详见 [`docs/session-search.md`](docs/session-search.md)。
- **ACP agent（Phase A）**：`likewater acp` 作为 ACP agent 运行在 stdio 上（initialize / session/new / load / prompt / cancel / request_permission），可被 Zed / Neovim / Orca 等 ACP client 驱动；`session/new {cwd}` 作为目标工作区 **in-place** 执行（不复制到 runs/），LikeWater 配置根由 `--root`/`LW_ROOT`/发现/安装目录解析，运行数据写 `LW_HOME` 与配置根。
- **ACP client（Phase B）**：`likewater run --text "<任务>" --acp "<外部 agent 命令>"`（或 `likewater delegate --acp ... --text ...`，亦可用 `LW_ACP_COMMAND`）作为 ACP client 启动外部 agent 子进程，走 initialize / session/new / session/prompt，接收 `session/update` 流（答案 + 工具调用/diff 摘要），自动应答 `session/request_permission`（默认 allow_once，`--acp-deny-permission` 拒绝），并产出 LikeWater trace + 报告 + `runs/<traceId>/result.json`。
- **个人配置目录**：`config init` 创建 `$XDG_CONFIG_HOME/likewater/`（Windows 为 `%APPDATA%\likewater\`）下的 `config.yaml` + `credentials.env`（0600），凭据合并优先级与 `--config`、`models list` 来源列。
- **模型调用可靠性**：重试/指数退避/超时/错误翻译/按 provider 熔断、`LW_MODEL_*` 环境变量、trace 中的 `model.retry` 事件。
- **可观测性与上下文**：`likewater stats` 本地 trace 统计、估算器非零基线（未提供 modelConfig 时使用 kind 基线 + 默认价格/延迟）、`context_tool` 上下文压缩/检索/驱逐（`--context-mode on`，支持模型级 `cacheHitRatio`/`cacheWritePremium` 回本调度）。
- **价格与延迟反馈**：`data/pricing-override.yaml`（或 `--pricing-override <file>`）价格覆盖/夜间折扣配置，`models.yaml` 支持 `pricing.override`/`costOverride`/`nightDiscount`/`pricingVersion`；实际生效价格来源/版本记录到 `model.called`/报告/`run.finished`；从 trace 回填观测延迟 p95（`data/observed-latency.json`）并在路由/估计/`models list` 中使用（`likewater models refresh`、`likewater calibration refresh`）。
- **命令执行隔离**：`run_command` 支持 Docker 容器后端（`isolation: container`，`--isolation none|container` / `LW_ISOLATION` / 根 `isolation.yaml` / 任务级 `isolation`），默认 `none` 保持原有本地执行；容器挂载 workspace、禁用网络、非 root、只读约束清理、超时销毁容器，并在 `tool.called` trace 中记录实际 `isolation`（`none|container|fallback`）。
- **run_command 可配置超时**：默认仍为 60s，但支持 per-call `timeoutMs`（正整数毫秒，上限 600000ms）、任务级 `task.yaml` 的 `commandTimeoutMs`、harness `commandTimeoutMs`、CLI `--command-timeout-ms n` 与环境变量 `LW_COMMAND_TIMEOUT_MS`；优先级 per-call > CLI/env > task > harness > 60s。超时后会杀掉进程树并在输出中给出 `[timed out after <timeoutMs>ms]`。
- **测试**：约 713 个 vitest 测试（单测 + FakeModel 集成 + cassette 回放 + e2e）；另有 5 个 Docker 容器隔离集成测试，在无 Docker 权限或缺少本地镜像的环境自动 skip，有 Docker 时运行通过。

尚未实现：

- 小模型打分路由 / harness 动态生成（P2/P3 方向）；
- Web UI；
- 普通 `likewater run` / ACP 的逐工具交互审批（当前逐工具回调仅在 TUI/REPL 中接线；ACP 仍只在不可逆任务前发 `session/request_permission`）。

详细规格见 [`docs/p1-plan.md`](docs/p1-plan.md)，P1 实际运行记录与已知限制见 [`docs/p1-report.md`](docs/p1-report.md)，全部 harness 说明与执行模板（原有模板 + opencode/pi/freehand 风格模板 + `execute-opencode@2` 100 轮版本 + `execute-opencode@3` 会话搜索版本）见 [`docs/harnesses.md`](docs/harnesses.md)，本地会话搜索架构与配置见 [`docs/session-search.md`](docs/session-search.md)。

### 目录

- [安装](#安装)
- [配置](#配置)
- [配置安全与泄露应急](#配置安全与泄露应急)
- [快速开始](#快速开始)
- [命令参考](#命令参考)
- [交互式 TUI（全屏工作台）](#交互式-tui全屏工作台)
- [会话：后台、fork 与 btw](#会话后台fork-与-btw)
- [本地会话搜索](#本地会话搜索)
- [ACP（Agent Client Protocol）](#acpagent-client-protocol)
- [context_tool](#context_tool)
- [run_command 超时配置](#run_command-超时配置)
- [run_command 隔离（Docker 容器后端）](#run_command-隔离docker-容器后端)
- [价格与延迟反馈](#价格与延迟反馈)
- [自定义工具、harness 与评测](#自定义工具harness-与评测)
- [架构与包结构](#架构与包结构)
- [开发与测试](#开发与测试)
- [已知限制](#已知限制)

## 安装

要求 **Node.js >= 22.19**（`@earendil-works/pi-tui` 要求，见 `packages/cli/package.json` 的 `engines`；低版本会直接报错退出）。

发布后：

```sh
npm i -g @likewater/cli           # 全局安装，之后直接用 likewater
npx @likewater/cli <cmd>          # 或者不安装，临时运行
```

本地未发布时（在本仓库内开发/试用）：

```sh
pnpm install
pnpm build
npm link packages/cli            # 把 likewater 链接到全局
# 或者不 link，直接用：
pnpm exec likewater <cmd>        # 等价于 node packages/cli/dist/index.js
```

首次运行自检：

```sh
likewater --version              # 打印 CLI 版本（0.1.0）
likewater --help                 # 查看全部子命令与参数
```

首次运行真实模型命令（`run`/`estimate`/`eval`/`harness tune`）时，如果当前目录/仓库根目录没有 `.env`（或项目 `.likewater/.env`），也没有个人配置凭据/任何 `*_API_KEY`/`*_BASE_URL` 环境变量，CLI 会在 stderr 打印**首次使用提示**（告知如何用 `likewater config init` 创建个人配置目录、如何配置 `.env`、如何用 `likewater models list` 查看所需环境变量与凭据来源、如何用 `LW_FAKE_MODEL=1` 离线演示）。设置 `LW_NO_FIRST_RUN_CHECK=1` 可关闭提示。

## 配置

### 个人配置目录（每用户，跨项目复用）

不再需要每个项目都放一份 `.env`。LikeWater 支持每用户配置目录：

- Linux/macOS：`$XDG_CONFIG_HOME/likewater/`（未设置 `XDG_CONFIG_HOME` 时为 `~/.config/likewater/`）
- Windows：`%APPDATA%\likewater\`

目录内两个文件：

- `config.yaml`：非敏感的配置模板/说明（不要放密钥）；
- `credentials.env`：密钥与 base URL（模式 `0600`，仅当前用户可读写）。

初始化（可重复运行，已存在的文件不会被覆盖，权限会被重新校正）：

```sh
likewater config init
```

该命令创建目录（`0700`）与模板文件、确保 `credentials.env` 为 `0600` 并检查/报告权限，然后打印生成路径与下一步提示。之后把 provider 的 base URL / API key 填进 `credentials.env` 即可在所有项目复用。

### 凭据加载与优先级

CLI 会把下列来源合并成一个有效环境，**冲突时高优先级覆盖低优先级**（高 → 低）：

1. `--config <file>`：显式指定的 env 文件（全局参数，最高优先级；文件不存在会报错）
2. 项目 `<root>/.likewater/.env`（`likewater init` 生成的项目级凭据）
3. 仓库/根 `<root>/.env`
4. 个人配置目录 `credentials.env`
5. 进程环境变量（最低优先级，作为兜底）

`run`/`estimate`/`eval`/`harness tune` 的 Pipeline、`models list` 的模型可用性、以及 fork/btw/REPL 都使用这份合并后的 env。`--config` 是全局参数，例如：

```sh
likewater --config ./secrets.env models list
likewater --config ./secrets.env run --task tasksets/core-v0/cf-sum-range/task.yaml
```

### `.env`

复制 `.env.example` 为 `.env`（已 gitignore），按需填写：

```sh
# 阿里云百炼 Token Plan（个人版，OpenAI 兼容）；key 以 sk-sp- 开头
ALIYUN_TP_BASE_URL=https://your-aliyun-token-plan-endpoint/v1
ALIYUN_TP_API_KEY=...

# DeepSeek 官方直连（对比模型 deepseek-flash-direct）
DEEPSEEK_BASE_URL=https://api.deepseek.com/v1
DEEPSEEK_API_KEY=...

# 离线演示（不需要任何 key，确定性脚本化模型）
LW_FAKE_MODEL=1

# 自定义 sessions/后台任务存储目录（默认 ~/.likewater）
LW_HOME=/path/to/likewater-home
```

`.env` 会从解析出的仓库根目录加载（`init` 生成的 `.likewater/.env` 同样生效），并与个人配置目录 `credentials.env` 及进程环境按上述优先级合并。key 与 base URL **只从环境变量/个人凭据读取，不进仓库**；`models.yaml` 只保存环境变量名。只配阿里云一组时，`deepseek-flash-direct` 会因缺 `DEEPSEEK_*` 被标为不可用并自动剔除，不影响主力模型运行。

### 配置安全与泄露应急

- 公开安全政策与私下漏洞报告渠道见 [`SECURITY.md`](SECURITY.md)（支持版本、配置/信任边界、不要提交真实 key 或个人数据；欢迎用合成数据提供最小 PoC）。
- 凭据边界：key 只来自环境变量或本地凭据文件（`.env`、`.likewater/.env`、`--config <file>`、个人配置 `credentials.env`）；`credentials.env` 应为 `0600`、目录 `0700`，不要提交 `.env`/`credentials.env` 或把 secrets 放进 workspace。A2A 的 `A2A_TOKEN` / `A2A_API_KEY` 同样只从环境读取。
- **如果 API key / A2A token / 凭据文件泄露**：先按 [`docs/security/incident-response.md`](docs/security/incident-response.md) **在 provider 侧吊销/轮换**，再查用量/本地 trace/session 与 `credentials.env`/`.env` 副本，确认轮换后才清理工作区、Git 历史、CI 日志与归档；不要先把删除 commit 当成已解决。该 runbook 也包含纸面演练与仍缺的自动化清单。
- **诊断输出默认脱敏（issue #39）**：trace、session、`verification.log`、report、CLI 输出/错误/日志、handoff/A2A/ACP 错误与结果默认经过统一 redactor；临时查看原始诊断需显式 `LW_RAW_DIAGNOSTICS=1`（有泄露风险，仅本地调试并清理产物）。默认脱敏面、规则与限制见 [`docs/security/redaction.md`](docs/security/redaction.md)。
- **提交前本地扫描（建议每个 clone 安装一次）**：运行 `git config core.hooksPath .githooks` 启用 `.githooks/pre-commit`；commit 前会用 `.gitleaks.toml` 扫描 staged diff（密钥值 redact，只报文件/行/规则）并拒绝 `docs/selfdev/` 原始运行产物（`session.json`/`trace.jsonl`/`task.yaml`/`result.json`，即使 `git add -f`）。也可手工执行 `pnpm secret-scan:staged`、`pnpm secret-scan`、`pnpm secret-scan:history`。`.gitleaks.toml` 不再放行整个测试目录；合成 fixture 例外只允许同行 `gitleaks:allow`、该值本身的精确 regex 或审核过的 `.gitleaksignore` 指纹。安装、加白流程与失败处理见 [`docs/security/secret-scan.md`](docs/security/secret-scan.md)。CI secret-scan 保留为 push/PR 兜底，不是第一道防线。

### 多 provider：`models/models.yaml`

`models/models.yaml` 用 `providers:` 声明命名凭据组，每个 provider 给出 `baseUrlEnv` / `apiKeyEnv`，模型用 `provider: <provider-id>` 引用（zod 校验引用必须存在）。默认配置：

- `aliyun-token-plan`（`ALIYUN_TP_BASE_URL` / `ALIYUN_TP_API_KEY`）：阿里云百炼 Token Plan，OpenAI 兼容。`strong-a`（`deepseek-v4.1-flash-1214`，tier strong）与 `cheap-b`（`qwen3.8-flash`，tier cheap）是估计/执行/复盘的主力。
- `deepseek-direct`（`DEEPSEEK_BASE_URL` / `DEEPSEEK_API_KEY`）：DeepSeek 官方直连，`deepseek-flash-direct`（`deepseek-flash`，tier strong）保留作对比。
- 旧写法仍兼容：`provider: openai-compatible` + 模型条目自带 `baseUrlEnv` / `apiKeyEnv`（不写 provider 时默认 `LW_BASE_URL` / `LW_API_KEY`）。
- Anthropic 原生 provider：`provider: anthropic` 走官方 `@ai-sdk/anthropic`（Messages API）。只需 `apiKeyEnv`（缺省 `ANTHROPIC_API_KEY`），`baseUrlEnv` 可选（缺省官方 endpoint `https://api.anthropic.com/v1`，也可用 `ANTHROPIC_BASE_URL` 覆盖）。示例：

```yaml
providers:
  anthropic:
    apiKeyEnv: ANTHROPIC_API_KEY
    # baseUrlEnv: ANTHROPIC_BASE_URL   # 可选：代理/自定义 endpoint
models:
  - id: claude-sonnet
    provider: anthropic
    model: claude-sonnet-4-5
    costPerMTok: { in: 3.0, out: 15.0 }
    capabilities: { tools: true, structuredOutput: true, streaming: false }
```

```sh
export ANTHROPIC_API_KEY=sk-ant-...
likewater models list
```

`models.yaml` 中已注释的 `anthropic` provider / Claude 模型示例可直接取消注释启用；引用未在 `providers:` 中定义且非内置（`openai-compatible` / `anthropic` / `fake`）的 provider 会被 zod 校验报清晰错误。

每个模型还可配 `contextWindow`、`maxOutputTokens`、`costPerMTok{in,out}`、`capabilities{tools,structuredOutput}`、`latencyP95Ms`、`tier`、`notes`，以及：

- 上下文缓存定价（供 context 调度回本计算）：`cacheHitRatio`（d，缓存命中价/未命中价，默认 `1/50`）、`cacheWritePremium`（w，显式缓存写入溢价，默认 `0`）；示例见 `models/models.yaml` 中 `strong-a`（0.02/0）与 `cheap-b`（0.2/0）。
- 价格覆盖与反馈：`costOverride{in,out}`、`pricing: { override{in,out}, nightDiscount{start,end,factor,timezone?}, version }`、`pricingVersion`、`nightDiscount{start,end,factor,timezone?}`（详见下文“价格与延迟反馈”）。
- 模型调用可靠性：`retryMaxAttempts`、`timeoutMs`（显式覆盖）、`adaptiveTimeout`、`maxCallDurationMs`、`connectTimeoutMs`、`circuitBreakerFailureThreshold`、`circuitBreakerCooldownMs`。

查看模型与凭据状态：

```sh
likewater models list
```

输出每个模型的 id、tier、provider、服务商模型名、凭据是否齐全（`ready`/`missing`）、缺失的 env 名、`source` 凭据来源列（`flag/--config`、`project .likewater/.env`、`root .env`、`personal config`、`process env`，不打印 key；多个来源都用 `+` 连接）、`latencyP95Ms`、`observedP95Ms`（来自 trace 的观测样本数与 p95，样本不足时标注 `static fallback`）与 `pricing` 列（如 `2026-12 override night×0.5 $0.5/$1`，显示生效价格版本、来源 `override`/`base`、夜间折扣与最终单价）。`likewater models list [--pricing-override <file>]` 可指定临时 override 文件。缺凭据不会崩溃：路由与评测自动剔除不可用模型并向 stderr 打警告；只有全部模型都不可用时才报错。`LW_FAKE_MODEL=1` 演示模式不需要任何凭据。

### 模型调用可靠性（重试 / 超时 / 熔断）

`AiSdkAdapter` 对真实 HTTP 调用统一做可靠性包装，可在模型条目里按模型配置，也可用环境变量提供默认值：

| 配置项                           | 环境变量                                                       | 默认                             | 说明                                     |
| -------------------------------- | -------------------------------------------------------------- | -------------------------------- | ---------------------------------------- |
| `retryMaxAttempts`               | `LW_MODEL_RETRY_MAX_ATTEMPTS`                                  | `3`                              | 单次调用的最大尝试次数（含首次）         |
| `timeoutMs`                      | `LW_MODEL_TIMEOUT_MS`                                          | 未设置                           | 显式单次尝试超时；设置后关闭自适应缩放   |
| `adaptiveTimeout`                | `LW_MODEL_ADAPTIVE_TIMEOUT`                                    | 未显式设 `timeoutMs` 时为 `true` | 长上下文按估算 token 数放大单次尝试超时  |
| `maxCallDurationMs`              | `LW_MODEL_MAX_CALL_DURATION_MS`                                | `600000`                         | 单次模型调用所有尝试+退避的总时间预算    |
| —                                | `LW_MODEL_ADAPTIVE_TIMEOUT_MAX_MULTIPLIER`                     | `4`                              | 自适应超时相对基准的放大上限             |
| `connectTimeoutMs`               | `LW_MODEL_CONNECT_TIMEOUT_MS`                                  | 当前尝试超时                     | 等待响应头的连接超时（默认不再封顶 60s） |
| `circuitBreakerFailureThreshold` | `LW_CIRCUIT_BREAKER_FAILURE_THRESHOLD`                         | `3`                              | 连续失败多少次后熔断                     |
| `circuitBreakerCooldownMs`       | `LW_CIRCUIT_BREAKER_COOLDOWN_MS`                               | `30000`                          | 熔断打开后的冷却时间                     |
| —                                | `LW_MODEL_RETRY_BASE_DELAY_MS` / `LW_MODEL_RETRY_MAX_DELAY_MS` | `500` / `8000`                   | 指数退避（带抖动）的基础/最大延迟        |

错误行为：

- HTTP 错误被翻译为 `ModelHttpError`（保留 `statusCode`、`code`、`retryable`、`retryAfterMs`、`attempts`），消息可读：401 提示检查 API key、403 拒绝访问、404 检查模型名/base URL、429 限流（带 `Retry-After`）、5xx 可重试。
- 仅可重试错误（429、5xx、网络/超时等）按指数退避 + 抖动重试，并遵循 `Retry-After`；401/403/404 及参数/SDK 校验错误不重试。每次重试前触发 `onRetry` hook。
- **自适应超时（长上下文）**：未显式设置 `timeoutMs`/`LW_MODEL_TIMEOUT_MS` 时，单次尝试超时按请求估算输入 token（system + tools + messages，char/4）自适应放大：基准 60s，32k token 以内保持 60s，超过后按 `tokens / 32k` 线性放大并封顶 `4x`（约 85k token → ~160s）；显式 `timeoutMs`/`LW_MODEL_TIMEOUT_MS` 优先并关闭自适应（如需在显式基准上仍放大，设 `adaptiveTimeout: true` / `LW_MODEL_ADAPTIVE_TIMEOUT=1`）。`connectTimeoutMs` 默认跟随当前尝试超时（不再封顶 60s）。
- **超时重试有总预算**：每次超时后重试会把该次尝试超时放大 `1.5x`（封顶自适应上限），但单次模型调用所有尝试 + 退避受 `maxCallDurationMs`（默认 600s）约束：剩余预算不足时不再发起新尝试，直接抛出最后一次 `code: "timeout"` 的 `ModelHttpError`，避免在固定 60s 上无进展地重复完整超时。
- 单次尝试超过当前尝试超时会中止底层请求并抛出 `code: "timeout"` 的 `ModelHttpError`（消息含 `timed out after <timeoutMs>ms`）；调用方 `AbortSignal` 取消会立即中止且不计入熔断失败。
- **可观测性**：每次尝试结束都会触发 `onAttempt` hook，运行时/元流水线写入 `model.attempt` trace 事件（`attempt`、`timeoutMs`、`timeoutAdaptive`、`elapsedMs`、`contextTokens`、`outcome`、`code`、`statusCode`、`retryable`、`timeoutStage: total|connect`、`retryPlanned`、`nextTimeoutMs`、`stopReason: max-attempts|non-retryable|call-budget`、`error`）；`model.retry` 事件同样带 `code`、`timeoutMs`、`nextTimeoutMs`、`elapsedMs`、`contextTokens`；成功的 `model.called` 带 `timeoutMs`、`timeoutAdaptive`、`contextTokens`。可据此区分慢生成超时（`code=timeout`, `timeoutStage=total`）与 provider/网络错误。
- 非流式 `generateText`/`generateObject` 可能直到模型生成结束才收到响应头，因此 `connectTimeoutMs` 默认等于当前尝试超时（不再封顶 60s）。
- 熔断按 provider（`provider:baseUrlEnv`）共享：连续失败达到阈值后快速失败，错误 `code` 为 `circuit_open`，不发请求；冷却后进入半开态放行单个探测请求，成功则复位，失败则重新计时。

## 价格与延迟反馈

LikeWater 支持在不改代码的前提下修正模型价格（含分时夜间折扣），记录价格来源/版本，并用本地 trace 的观测延迟 p95 回填模型延迟用于路由、估计与展示。

### 价格覆盖与夜间折扣

有效单价解析优先级（高 → 低）：

1. **外部价格覆盖文件**（默认 `<root>/data/pricing-override.yaml`，可用 `likewater models list --pricing-override <file>` 或全局/相关命令传入 `--pricing-override <file>` 指定）；
2. `models.yaml` 中的 `pricing.override` 或简写 `costOverride`；
3. `models.yaml` 中的 `costPerMTok`。

在生效的基础价上再应用夜间折扣（`nightDiscount`），优先级为：外部覆盖条目 → 模型顶层 `nightDiscount` → `model.pricing.nightDiscount`。`factor` 同时乘输入/输出价（如 `0.5` = 半价）；时间窗 `start`/`end` 为 `HH:MM`（24 小时制，可跨午夜如 `22:00`–`08:00`，`start === end` 表示全天生效），按 `timezone`（IANA 名称，缺省 UTC）判断；边界为左闭右开 `[start, end)`。

`models.yaml` 示例：

```yaml
models:
  - id: strong-a
    # ... provider/model/costPerMTok ...
    pricingVersion: "2026-12" # 记录到 trace/报告，便于审计
    nightDiscount: { start: "22:00", end: "08:00", factor: 0.5, timezone: Asia/Shanghai }
    # 或等价的结构化写法：
    # pricing:
    #   override: { in: 0.25, out: 1.0 }
    #   nightDiscount: { start: "22:00", end: "08:00", factor: 0.5 }
    #   version: "2026-12"
```

外部覆盖文件 `<root>/data/pricing-override.yaml`（缺失时不生效；已 gitignore）：

```yaml
version: "override-2026-12" # 省略时用文件内容短哈希 sha256:<12位> 作为版本
updatedAt: "2026-12-21T00:00:00Z" # 可选
source: manual # 可选
models:
  strong-a:
    costPerMTok: { in: 0.25, out: 1.0 } # 也接受 costOverride / override / 扁平 { in, out }
    nightDiscount: { start: "22:00", end: "08:00", factor: 0.5, timezone: UTC }
    version: "override-strong-a-v2" # 可选，单模型版本标签
```

**价格来源/版本记录**：每次真实/假模型调用的 `model.called` 事件带 `pricing`（`{ source: "models.yaml" | "override-file", version, costPerMTok, baseCostPerMTok, overrideApplied, nightDiscountApplied, nightDiscountFactor }`，旧 trace 可缺省）；`report.pricing` 与 `data/reports.jsonl` 记录本次成本核算所用的生效价格元数据；`run.finished` 带 `pricingVersion`（本次运行最后一次模型调用的价格版本）。

相关命令：

```sh
# 查看生效价格（版本/来源/夜间折扣/最终单价）与延迟
likewater models list [--pricing-override <file>]

# 从 trace 回填观测延迟，并把当前 models.yaml 价格镜像为 data/pricing-override.yaml 快照
likewater models refresh [--pricing-version "2026-12"]
# 校验指定的覆盖文件并打印生效版本（不生成新文件）
likewater models refresh --pricing-override data/pricing-override.yaml
```

说明：不传 `--pricing-override` 时 `models refresh` 总是先刷新观测延迟，再从 `models.yaml` 生成默认路径 `data/pricing-override.yaml`，版本默认为 `manual-<ISO 时间>`（可用 `--pricing-version <label>` 指定；`--from-traces` 只刷新延迟，价格快照仍镜像 `models.yaml`）。传了 `--pricing-override <file>` 时只校验该文件并打印生效版本映射，不会写文件；文件不存在会报错。

### 观测延迟 p95 回填与使用

- 采样来源：本地 `traces/<date>/*.jsonl` 中每个 `model.called` 的 `latencyMs`（若有 trace 存在 `model` 信息但无 `model.called` 样本，则用 `run.finished.latencyMs` 兜底），按模型聚合样本数、平均与 p95，写入 `<root>/data/observed-latency.json`（`generatedAt`、`minSamples`、`models[modelId] = { samples, p95LatencyMs, meanLatencyMs, updatedAt, source: "traces" }`）。
- 使用门槛：`minSamples` 默认 **3**（`MIN_OBSERVED_LATENCY_SAMPLES`）。样本数 ≥ 门槛时，路由与估算使用观测 p95（估计器 reasons 会追加 `latency-source:observed(p95=...,n=...)`），`models list` 的 `latencyP95Ms` 后带 `*` 标记；不足门槛时回退到模型静态 `latencyP95Ms`（再缺省为 5000ms），`models list` 的 `observedP95Ms` 列会显示样本数与 `static fallback`。
- 刷新时机：每次非 dry-run 运行结束（`Pipeline` 在重算评分或延迟运行后都会调用 `refreshObservedLatency`）；`score recompute`、`likewater calibration refresh` 与 `likewater models refresh` 也会刷新并落盘 `data/observed-latency.json`。`calibration refresh` 只做延迟回填并打印各模型 `samples/p95/mean`（无 trace 样本时提示 `No model.called latency samples found in traces yet.`）。

## 快速开始

```sh
# 0) （可选）初始化每用户个人配置目录，凭据可跨项目复用
likewater config init

# 1) 初始化一个项目（生成 <dir>/.likewater/：context.yaml、config.yaml、
#    scoring/scoring.yaml、models/models.yaml、.env.example、harnesses/、tasks/hello/）
likewater init
# 或初始化指定目录；已有 .likewater/ 时需 --force 才会覆盖
likewater init ./myproj

# 2) 离线跑内置 hello 任务（FakeModel，无需 key）
LW_FAKE_MODEL=1 likewater run --task .likewater/tasks/hello/task.yaml

# 3) 用自然语言描述任务（自动生成临时任务目录，结束后清理，产物写入 session）
likewater run --text "写一个 hello world 脚本" [--kind code-fix] [--workspace dir]

# 4) 机器可读输出
likewater run --task <task.yaml> --json

# 5) 开关上下文压缩
likewater run --task <task.yaml> --context-mode on   # 默认 off

# 6) 显式指定模型 / harness
likewater run --task <task.yaml> --model strong-a --harness execute-medium@1
likewater run --task <task.yaml> --model fake:strong-a   # 仅本次走 FakeModel

# 仓库自带任务集演示
LW_FAKE_MODEL=1 likewater run --task tasksets/core-v0/cf-sum-range/task.yaml
```

常用 `run` 参数：`--task <task.yaml>`（与 `--text` 互斥）、`--text "<描述>"`、`--kind k`、`--workspace dir`、`--workspace-mode copy|in-place`（默认 `copy`；`in-place` 直接改 `--workspace`/当前 cwd，不复制到 `runs/<traceId>/workspace`）、`--resume <session.json>`、`--max-turns n`、`--model m`、`--harness h`、`--dry-run`（只估计+分派不执行）、`--no-report`、`--no-score`、`--allow-irreversible`、`--reporter auto|deterministic`、`--context-mode on|off`、`--isolation none|container`、`--command-timeout-ms n`（run_command 默认超时毫秒）、`--json`、`--bg`、`--root <dir>`。

默认流程：先 `cheap-b` + `estimate-tight@1` 估计，Router v0 分派执行模型与 harness；执行失败按 `escalationPolicy` 升级一次；复盘默认 `strong-a` + `report-medium@1`，失败自动回退确定性 Reporter。状态行打印到 stderr，stdout 可被脚本解析（`--json` 时 stdout 只有 JSON）。FakeModel 是脚本化、无网络、确定性的适配器：执行阶段读取任务目录下 `solution/` 作为参考解（仅用于演示/测试，真实模型不会读取 `solution/`）。

**FakeModel 端到端演示输出（节选）：**

```text
traceId: run-...
outcome: success
dispatch: strong-a × execute-medium@1
costUsd: 0.004184
turns: 3
预估 vs 实际: difficulty 2 → 3; turns 3 → 3; cost $... → $0.004184; ...
```

## 命令参考

| 命令                                                                                                                                                                                                                                                        | 说明                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `likewater run --task <task.yaml> [--model m] [--harness h] [--dry-run] [--no-report] [--no-score] [--allow-irreversible] [--json] [--reporter auto\|deterministic] [--context-mode on\|off] [--isolation none\|container] [--command-timeout-ms n] [--bg]` | 估计→分派→执行→校验→复盘；`--text "<描述>" [--kind k] [--workspace dir]` 走文本任务；`--resume <session.json> [--max-turns n]` 续跑会话；`--command-timeout-ms n` 覆盖 run_command 默认超时（默认 60s）                                                                   |
| `likewater estimate --task <task.yaml> [--json]`                                                                                                                                                                                                            | 只做任务估计，打印 difficulty/risk/verifiability/expectedTurns/cost/latency/confidence/ranges/reasons（无 modelConfig 时使用 kind 默认基线并在 reasons 标注 `model:unknown`）                                                                                             |
| `likewater score recompute [--from data/reports.jsonl]`                                                                                                                                                                                                     | 从报告聚合重算 `data/scores/models.json` 与 `data/calibration.json`                                                                                                                                                                                                       |
| `likewater score show [--task-class k]`                                                                                                                                                                                                                     | 查看模型评分表（static/measured/blended）                                                                                                                                                                                                                                 |
| `likewater calibration show [--kind k]`                                                                                                                                                                                                                     | 查看按任务 kind 的难度/成本/延迟校准误差                                                                                                                                                                                                                                  |
| `likewater calibration refresh`                                                                                                                                                                                                                             | 从本地 trace 回填观测延迟 p95 到 `data/observed-latency.json` 并打印各模型 samples/p95/mean                                                                                                                                                                               |
| `likewater stats [--since <7d\|24h\|ISO date>] [--by model\|kind\|day] [--json]`                                                                                                                                                                            | 本地 trace 统计：runs/成功失败中止/成功率、tokens、costUsd、latency 平均与 p95；`--by` 分组；`--json` 纯 JSON；无数据友好提示（不发起任何模型调用）                                                                                                                       |
| `likewater models list [--pricing-override <file>]`                                                                                                                                                                                                         | 列出模型及其凭据状态、缺失 env、凭据来源（source）、静态/观测延迟 p95 与生效价格（版本/来源/夜间折扣/单价）                                                                                                                                                               |
| `likewater models refresh [--from-traces] [--pricing-override <file>] [--pricing-version <label>]`                                                                                                                                                          | 刷新观测延迟并生成/校验 `data/pricing-override.yaml` 价格覆盖快照（`--pricing-override <file>` 时只校验该文件）                                                                                                                                                           |
| `likewater config init`                                                                                                                                                                                                                                     | 创建个人配置目录（`$XDG_CONFIG_HOME/likewater/` 或 `%APPDATA%\likewater\`）：`config.yaml` + `credentials.env`（0600），可重复运行                                                                                                                                        |
| `likewater harness list`                                                                                                                                                                                                                                    | 列出解析出的配置根与 harness 目录及库中条目（id、version、level、createdBy、target）；空目录给 `No harnesses found in ... (root=...)` 提示且不创建 `harnesses/`                                                                                                           |
| `likewater harness show <id[@version]>`                                                                                                                                                                                                                     | 查看编译后的 harness spec、slots 与允许的工具                                                                                                                                                                                                                             |
| `likewater harness tune <harnessId>`                                                                                                                                                                                                                        | 根据评分/校准提出并保存 harness 调优版本（需要凭据或 `LW_FAKE_MODEL=1`）                                                                                                                                                                                                  |
| `likewater tools list`                                                                                                                                                                                                                                      | 列出 `tools/` 下已定义的自定义工具                                                                                                                                                                                                                                        |
| `likewater sessions list`                                                                                                                                                                                                                                   | 列出持久化会话（`LW_HOME` 或 `~/.likewater/sessions/`）                                                                                                                                                                                                                   |
| `likewater sessions search <query> [--limit n] [--field f] [--since <date>] [--until <date>] [--outcome <o>] [--status s] [--model m] [--harness h] [--scope workspace\|all] [--project <name>] [--json]`                                                   | 本地只读全文搜索历史会话（默认 scope=workspace，仅同 workspace/同 project；`--scope all` 显式跨全部本地会话；`--json` 输出结构化命中）                                                                                                                                    |
| `likewater sessions index [--rebuild] [--stats] [--project <name>] [--json]`                                                                                                                                                                                | 构建/更新/重建本地会话搜索索引（`<LW_HOME>/cache/session-search/`）                                                                                                                                                                                                       |
| `likewater sessions show <id>`                                                                                                                                                                                                                              | 查看会话元数据 + 可读报告摘要                                                                                                                                                                                                                                             |
| `likewater sessions resume <id> [--max-turns n]`                                                                                                                                                                                                            | 续跑任意会话（含 `finished + outcome=success`，沿用会话 workspace/trace 并追加 turns；失败/中止同样可续）；需要从某轮分叉出新会话请在会话上使用 `likewater fork`                                                                                                          |
| `likewater show <id>`                                                                                                                                                                                                                                       | `sessions show <id>` 的别名                                                                                                                                                                                                                                               |
| `likewater ps`                                                                                                                                                                                                                                              | 列出后台/最近会话状态表                                                                                                                                                                                                                                                   |
| `likewater status <id>`                                                                                                                                                                                                                                     | 查看后台会话状态与结果（无后台数据时回退到会话元数据）                                                                                                                                                                                                                    |
| `likewater attach <id>`                                                                                                                                                                                                                                     | 跟踪后台会话日志直到结束，打印结果摘要（`LW_ATTACH_TIMEOUT_MS` 默认 120000）                                                                                                                                                                                              |
| `likewater stop <id>`                                                                                                                                                                                                                                       | 停止运行中的后台会话                                                                                                                                                                                                                                                      |
| `likewater fork <sessionId> [--at n] [--model m] [--harness h] [--text "<新任务>"] [--json]`                                                                                                                                                                | 从会话某轮分叉出新会话并继续执行                                                                                                                                                                                                                                          |
| `likewater btw <sessionId> "<question>" [--model m] [--json]`                                                                                                                                                                                               | 对已有会话提旁路问题（追加到 `btw.jsonl`，不污染 trace）                                                                                                                                                                                                                  |
| `likewater acp [--root dir]`                                                                                                                                                                                                                                | 作为 ACP（Agent Client Protocol）agent 运行在 stdio 上：newline-delimited JSON-RPC 2.0，支持 initialize / session/new / load / prompt / cancel / request_permission；在 session cwd 上 in-place 运行；`--root`/`LW_ROOT` 指定 LikeWater 配置根，数据写 `LW_HOME` 与配置根 |
| `likewater run --text "<任务>" --acp "<agent cmd>" [--acp-deny-permission] [--acp-timeout-ms n] [--workspace dir] [--json]`                                                                                                                                 | 作为 ACP **client** 把任务委派给外部 ACP agent：initialize / session/new / session/prompt，打印助手答案与工具摘要，写 trace + 报告 + `result.json`                                                                                                                        |
| `likewater delegate --acp "<agent cmd>" --text "<任务>" [...]`                                                                                                                                                                                              | `run --text ... --acp ...` 的等价子命令（省略 `--acp` 时读取 `LW_ACP_COMMAND`）                                                                                                                                                                                           |
| `likewater repl`（或无参数 `likewater`）                                                                                                                                                                                                                    | 进入交互式 REPL                                                                                                                                                                                                                                                           |
| `likewater eval run --matrix <yaml> --out <dir> [--max-usd n]`                                                                                                                                                                                              | 按矩阵（taskset × models × harnesses × repeats × contextModes）评测，输出 `report.json`/`report.md`；`--max-usd` 成本护栏会在达到/将超预算时停止并报告 source/costGuard                                                                                                   |
| `likewater replay --trace <jsonl>`                                                                                                                                                                                                                          | 回放 trace：摘要、总模型成本、outcome、observedDifficulty、attribution                                                                                                                                                                                                    |
| `likewater init [dir] [--force]`                                                                                                                                                                                                                            | 初始化 `.likewater/` 项目（含 hello 任务与最小配置）                                                                                                                                                                                                                      |

全局选项：`--root <dir>` 覆盖仓库根目录（优先级：`--root` > `LW_ROOT` > 最近包含 `.likewater/` 或 `models/models.yaml` 的祖先目录 > 当前目录；`acp` 子命令在未发现配置根时继续回退到安装包仓库 / 个人配置目录，见 ACP 章节）；`--config <file>` 指定显式 env 凭据文件（优先级：`--config` > `<root>/.likewater/.env` > `<root>/.env` > 个人配置 `credentials.env` > 进程环境变量）；`--help`；`-v, --version`。

**FakeModel 模式**：`LW_FAKE_MODEL=1` 对整条链路生效；`--model fake:<configured-id>`（或 `--model fake`）只对本次运行生效。

### Cassette 录制/回放

```sh
LW_CASSETTE=record LW_CASSETTE_FILE=tests/fixtures/cassettes/my-run.json \
  likewater run --task tasksets/core-v0/cf-sum-range/task.yaml
LW_CASSETTE=replay LW_CASSETTE_FILE=tests/fixtures/cassettes/my-run.json \
  LW_FAKE_MODEL=1 likewater estimate --task tasksets/core-v0/cf-sum-range/task.yaml
```

Cassette 按请求内容哈希保存 request/response JSON；回放不需要 key 和网络。

### 统计（stats）

```sh
likewater stats                      # 默认按 model 分组
likewater stats --by kind            # 或 --by day
likewater stats --since 7d           # 支持 24h/7d/30d 等相对时长或 ISO 日期
likewater stats --json               # 纯 JSON 输出到 stdout（无额外文本）
```

`stats` 只读取本地 `<root>/traces/*/*.jsonl`，绝不发起任何模型调用；无 trace 时输出 `No runs found.`。汇总包含总 runs、成功/失败/中止数与成功率、tokens 输入/输出总计、costUsd 总计、latency 平均与 p95，并按 `--by`（`model` 取 `dispatch.decided`/`model.called` 的 modelId，`kind` 取 `run.started`/`report.produced` 的 kind，`day` 取 trace 时间 `YYYY-MM-DD`）分组展示。

**估算回退说明（Issue #6）**：`ruleEstimate()` 在未提供 `modelConfig` 时不再返回 `expectedCostUsd: 0` / `expectedLatencyMs: 0`，而是使用 kind 基线 + 默认价格/延迟（`0.14/0.42 USD per MTok`、`6000ms`）计算非零估计，并在 `reasons` 中追加 `model:unknown (...)` 说明。提供 `modelConfig` 时行为与原公式一致。校准比率在预期成本/延迟为 0 或缺失时会被跳过（`costRatio`/`latencyRatio` 省略，summary 显示 `n/a`），不再产生误导性的 `$0`、`999`、`Infinity` 或 `NaN`。

**估算 schema 与回退说明（Issue #26）**：`TaskEstimate.ranges` 使用固定长度 2 的数组（`z.array(number).min(2).max(2)`），序列化为对象形式 `items` + `minItems`/`maxItems`，不再使用 zod tuple（`items: [...]` 会被 OpenAI-compatible provider 以 400 拒绝）。Estimator 模型调用失败时回退到规则基线（非零 `expectedCostUsd`/`expectedLatencyMs`），以 `source: "fallback"`、`confidence: 0.2` 标记估计质量；`source: "fallback"` 或预期值为 0 时不计算 `costRatio`/`latencyRatio`。

## 交互式 TUI（全屏工作台）

```sh
likewater                 # 无参数直接进入 TUI
likewater tui             # 等价写法
likewater repl            # 等价写法
likewater tui -c          # 继续最近的会话
likewater tui -s <id>     # 继续指定会话
likewater tui --model <id> --harness <id>   # 预选下一次运行的模型/harness
likewater tui --auto      # 自动批准全部（等同 --allow-irreversible / LW_TUI_AUTO_APPROVE=1，显示 AUTO 标记）
likewater tui --task-auto # 兼容旧参数（任务级 y/N 已移除）：映射为 --allow-irreversible（也可 LW_TUI_TASK_AUTO=1）
likewater tui --no-color  # 关闭 ANSI 颜色（也可 NO_COLOR=1 或 /theme off）
```

### 全屏布局（真实 TTY 默认）

在真实终端（stdin/stdout 均为 TTY，且未设置 `CI=1` / `LW_PLAIN=1`）下，`likewater` / `likewater tui` / `likewater repl` 通过 `@earendil-works/pi-tui` 打开 alternate-screen 全屏工作台：

- **Header**（固定顶部）：项目根目录、git 分支、当前选中的 model × harness（未选时为 `auto`，并显示上次运行使用的 `last model × harness`）、`AUTO` 标记。窄宽度下自动省略次要元数据。
- **Transcript**（独立滚动）：每个用户轮次包含 `you>` 消息、run card、流式助手答案、工具行、系统提示行与校验/结果。只跟随底部；向上滚动后停止跟随并在有新输出时显示 `↓ new output` 提示，回到底部恢复。`PageUp`/`PageDown`、`Alt+Up`/`Alt+Down`、`Ctrl+Home`/`Ctrl+End` 滚动。
- **Composer**（固定底部，多行）：支持光标编辑与 bracketed paste；`Enter` 发送，`Shift+Enter` / `Ctrl+J` 插入换行，粘贴的多行文本保持完整。输入 `/` 打开可过滤命令菜单，输入 `@` 打开工作区文件路径补全；`Tab` 接受补全，`Esc` 关闭菜单。
- **Footer**（始终可见）：`AUTO` / `AUTO(task)` 标记、活动状态（idle/running/queued）、成本/预算、turns、context %、tokens、耗时、session id、后台任务数。窄宽度下拆为两行或只保留主字段。
- **退出/恢复终端**：正常退出（`/quit`、空闲时 `Ctrl+C`）、错误和 `SIGINT`/`SIGTERM` 都会退出 alternate screen、恢复光标与 bracketed paste，并把最终对话/摘要回写到 scrollback。Resume（`-c` / `-s`）显示已存对话与最近 run card/状态。

### 转录与流式输出

- 助手文本在运行中通过 UI 事件通道增量流入（`assistant.delta`），不必等到 `run.finished`；只有模型能力声明 `streaming: true` 的适配器走流式路径（当前 `models/models.yaml` 中三个内置模型均已开启：OpenAI-compatible 路径通过 `streamText` 流式，FakeAdapter 在 streaming 能力下分块回调），非流式适配器仍只渲染一次最终答案（不会重复）。
- 工具行实时显示：名称、目标（路径/命令）、`[?] awaiting-approval` / `[run] running` / `[ok] success` / `[fail] failed` / `[deny] rejected`、耗时。`edit_file` / `write_file` 行显示 `+N -M` 摘要；`Ctrl+O` 展开/收起 diff 与输出摘录（默认折叠）。`run_command` 行显示命令、耗时、退出码与输出尾部（默认 3 行，`Ctrl+O` 展开到 40 行）。
- runtime 通知（`model.retry`、`budget.warning` / `budget.wrapup` / `budget.exceeded`、`context.compacted`、`escalated`）以紧凑 `· ...` 系统行显示，与助手文本区分。
- 默认不把完整报告或原始 JSON trace 倒入 transcript。

### Run card 与 `/report`

- 估计一产生即在用户消息下显示紧凑 run card：difficulty/risk、预估 turns/cost/latency、confidence；dispatch 后补充选择的 model × harness 与理由；完成后在同一卡片显示 actual vs estimate（turns/cost/latency 箭头对比）、outcome 与 verification pass/fail。
- `/report` 打开 overlay：verification 细节、attribution、recommendations、candidate routing、pricing、trace/session/report 链接；transcript 只保留紧凑 verdict 与 `open report: /report` 提示。无报告时提示先运行任务。

### 命令、菜单与快捷键

`/` 打开可过滤命令菜单（`/help` 也可查看），`/` 后输入参数可补全 `/model`、`/harness` 的候选值；`@` 补全工作区文件（忽略 `node_modules`/`.git`/`dist`/`runs`/`traces`）。`/`、`@` 菜单与 `/sessions`、`/model`、`/harness`、`/report`、`/help` overlay 都支持 ↑↓ 选择、输入过滤、`Tab`/`Enter` 接受、`Esc` 关闭。

- `/help` — 命令、快捷键与审批行为
- `/status` — 当前会话状态（id/outcome/turns/tokens/cost/context%）
- `/report` — 打开报告 overlay
- `/sessions` — 会话选择器（id、task、status、cost、时间），`Enter` 恢复选中会话
- `/model [id]` / `/harness [id]` — 选择**下一次运行**使用的模型/harness（无参数打开选择器；不影响正在运行的任务，也不改写已完成的 run card）
- `/queue [withdraw [n]|clear]` — 查看/撤回排队消息
- `/btw <问题>` — 旁路问题（需已有会话）
- `/bg <文本>` — 启动后台运行
- `/fork [turn] [--model x] [--harness h] [--text "..."]` — 分叉并运行（运行中不可用）
- `/auto [on|off]` — 切换自动批准（`AUTO` 标记）
- `/theme [on|off]` — 切换颜色
- `/quit`（或 `/exit`）— 退出

快捷键（全屏工作台）：

| 按键                                     | 行为                                             |
| ---------------------------------------- | ------------------------------------------------ |
| `Enter`                                  | 发送消息 / 接受菜单 / 在审批面板中 allow once    |
| `Shift+Enter`、`Ctrl+J`                  | 在 composer 中插入换行                           |
| `Tab`                                    | 接受 `/` 或 `@` 补全                             |
| `Esc`                                    | 关闭菜单/overlay；中止活动运行（保留可恢复会话） |
| `Ctrl+O`                                 | 展开/收起工具 diff 与输出                        |
| `Ctrl+X`                                 | 撤回最近一条排队消息                             |
| `PageUp`/`PageDown`、`Alt+Up`/`Alt+Down` | 滚动 transcript                                  |
| `Ctrl+Home`/`Ctrl+End`                   | 跳到 transcript 顶部/底部                        |
| `Ctrl+C`                                 | 中止活动运行；空闲时退出                         |
| `a` / `d`（审批面板中）                  | allow all remaining tools for this task / deny   |

### 队列、取消与恢复

- 运行中 composer 仍可编辑：`Enter` 将文本加入队列（显示 `queued N: ...`），完成后自动运行下一条；`Ctrl+X` 或 `/queue withdraw` 撤回。当前实现不做运行中 steering 注入。
- `Esc` 中止活动运行（通过现有 AbortSignal），trace/session 保持一致并可继续 `-s` / `-c` 恢复。
- `-c` / `-s` 恢复显示已存对话与最近 run card/状态。`likewater tui -c/-s`、`/btw`、`/bg`、`/fork` 与既有会话命令保持工作（fork/btw/bg 的专用面板不在本切片范围）。

### 审批流与兼容性

- **默认交互**：发送消息即任务意图，**不再有任务级 y/N 确认**。只有当模型调用敏感工具（`edit_file`、`write_file`、`run_command` 等非只读工具；`read_file`/`list_dir`/`glob`/`grep`/`context_query` 从不询问）时，在 composer 位置显示审批面板：工具名、目标路径/命令、cwd、diff/参数预览、操作提示 `[Enter] allow once · [a] allow all for this task · [d] deny`。选择后恢复 composer 与 transcript。
- **Allow all** 仅对当前任务有效，任务结束即重置，不会泄漏到后续任务或会话。拒绝不执行工具，trace 记录 `tool.rejected`（`reason: "user-denied"`），拒绝结果作为 tool 消息返回给模型，agent 循环继续。
- **自动批准与兼容参数**：
  - `--auto` / `--allow-irreversible` / `LW_TUI_AUTO_APPROVE=1`（或 `/auto on`）自动批准全部工具，并在 header/footer 显示 `AUTO` 标记；
  - `--task-auto` / `LW_TUI_TASK_AUTO=1` 保留为兼容参数（任务级确认已移除），映射为 `--allow-irreversible` 任务许可；
  - 管道/非 TTY 默认不弹任何确认（保持脚本/测试可用）；`LW_TUI_APPROVAL=1` 或 `--requireApproval` 仅用于在管道中强制启用**敏感工具**审批（用于测试拒绝/接受路径），仍无任务级 y/N。
- **边界**：普通 `likewater run --task/--text` 默认不传审批回调（不弹确认）；逐工具确认只在 TUI/REPL 中接线；`--allow-irreversible` 仍控制不可逆任务是否运行。

### 非 TTY / 管道纯文本回退

管道、非 TTY、CI（`CI=1`）、`LW_PLAIN=1` 或自定义流时自动走原有纯文本 REPL，无任何 ANSI 转义序列，提示符为 `likewater> `。`likewater run --text` / `--json` 与 trace/report 输出保持不变。每次普通输入执行任务后渲染：

- **对话视图**：`you> ...` 用户消息、`assistant> ...` 助手最终答案（`run --text`/`--json` 也带 `answer` 字段/`answer: ...` 行）；
- **工具时间线**：`✓ tool ok (Nms)` / `✗ tool failed: ...` / `✗ tool rejected: ...`，`edit_file`/`write_file` 生成简短 unified diff（+/- 行，最多 40 行），`run_command` 显示命令与输出摘要；
- **耗时摘要**：`summary: outcome ... · turns ... · cost $...`；
- **状态栏**：`[status | session <id> | outcome <outcome> | turns <n> | tokens <total> | cost $<usd> | context <pct>%]`（无会话时 `[status | no active session]`）。

### 流式能力配置说明

`models/models.yaml` 中每个模型的 `capabilities.streaming` 决定该模型是否走流式路径（默认内置 `strong-a`、`cheap-b`、`deepseek-flash-direct` 均为 `streaming: true`，对应 OpenAI-compatible 适配器已验证的 `streamText` 路径）。若某个 provider 路径未验证或不支持流式，将其设为 `streaming: false`，TUI 将显示等待并在完成时一次渲染最终答案。流式增量仅走 UI 事件通道，不写入 trace（`trace.jsonl` 形状不变、不产生逐 token 事件）。

## 会话：后台、fork 与 btw

会话持久化在 `LW_HOME`（默认 `~/.likewater`）下的 `sessions/<id>/`（含 `session.json`、`trace.jsonl`、`summary.md`、后台 `status.json`/`result.json`/`run.log` 等）。`sessions list/show/resume`、`show`、`fork`、`btw`、`ps`/`status`/`attach`/`stop` 均围绕这些会话工作。

### 后台运行（background）

在任意 `run` 后加 `--bg`，CLI 会剥离 `--bg` 后在子进程中以前台方式运行同一命令，立即打印 `started background session <id>`。之后用以下命令管理：

```sh
likewater run --task .likewater/tasks/hello/task.yaml --bg   # 启动后台会话
likewater ps                      # 查看所有后台/最近会话（id/status/pid/elapsed/task/turns/cost/outcome）
likewater status <id>             # 查看单个会话状态（含 pid、elapsed、traceId、log、resultFile）
likewater attach <id>             # 跟踪 run.log 直到结束并打印结果摘要
likewater stop <id>               # 停止运行中的后台会话
```

后台会话结束后会写出 `result.json` 并把状态更新为 `completed`/`failed`。

### 续跑（resume）与分叉（fork）的区别

`likewater sessions resume <id>` 在**同一会话**上续跑：沿用该会话的 `workspace`/trace，追加 turns 并更新 outcome（`finished + outcome=success` 的会话也允许续跑；失败/中止同样可续）。需要**新会话**、回退到某轮或替换任务/模型时用 `likewater fork`（见下节）。

会话状态说明：`status: running` 表示仍在执行；`status: finished` 表示已结束并带 `outcome`。达到 `maxTurns` 上限而暂停的会话会持久化为 `status: paused`、`pauseReason: max-turns`、`outcome: failed`（trace `run.finished`、report、metadata、`session.json` 保持一致），在 `sessions list/show` 和 `summary.md` 中显示为 `paused(max-turns)` 并提示可用 `likewater sessions resume <id>` 恢复；恢复成功后状态回到 `finished`。

`likewater fork <sessionId>` 读取该会话的 `session.json`（可带 `LW_FAKE_MODEL=1`/凭据），复制出新的会话目录与工作区快照，然后从指定轮次继续执行：

```sh
likewater fork <sessionId> --at 2 --model strong-a --harness execute-medium@1 \
  --text "在原基础上再补一个测试"
```

- `--at <turn>`：回退到第 n 轮的分叉点（越界会被 clamp 到可用轮数并提示）；缺省从会话末尾继续。
- `--text`：替换/给出新的任务描述；`--model`/`--harness`：在新会话中覆盖模型与 harness。
- 其余 `run` 选项（`--json`、`--dry-run`、`--no-report`、`--no-score`、`--reporter`、`--context-mode`、`--allow-irreversible`）会透传给新会话的执行。

### 旁路问答（btw）

`likewater btw <sessionId> "<question>"` 针对已有会话的 trace/报告回答一个旁路问题（默认用估计模型），回答追加到会话目录的 `btw.jsonl`，**不修改 trace、不消耗主会话预算**：

```sh
likewater btw <sessionId> "这次运行为什么在第 2 轮调用了 write_file？" [--model cheap-b] [--json]
```

## 本地会话搜索

LikeWater 会把每次运行持久化到 `LW_HOME/sessions/<id>/`（默认 `~/.likewater/sessions/`）。本地会话搜索在本机、只读、无网络的前提下，为这些会话建立 SQLite 全文索引（`<LW_HOME>/cache/session-search/index.sqlite`，目录权限 `0700`、文件权限 `0600`），支持 CLI 与 agent 工具两种入口；完整架构、字段权重与权限模型见 [`docs/session-search.md`](docs/session-search.md)。

```sh
# 构建/更新索引（一次性 CLI 会同步跑完增量索引再退出）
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

- **可搜索字段与权重**：`title`(4) > `prompt`(3) > `response`/`summary`(2) > `tool-call`(1.5) > `tool-result`(0.5)；`tool-result` 默认不索引，需显式 `indexToolResults: true`。
- **查询语义**：NFKC + 大小写不敏感；支持子串、版本号、路径、中文/CJK、双引号短语、多词 AND；`--field`/`--since`/`--until`/`--outcome`/`--status`/`--model`/`--harness` 过滤；`limit` + `hasMore`；返回 `snippet`/`highlights`/`marked`（`[[...]]`）。
- **scope 与安全**：默认 `scope: workspace`，仅命中「workspace 路径有交集」或「projectKey 相同」（显式 `project` 标签 / git 根 / 主 workspace 路径）的会话；`scope: all` **只在显式配置/CLI 开启时生效**（`--scope all`、`LW_SESSION_SEARCH_SCOPE=all`、`session-search.yaml`、`task.yaml`）。模型调用 `session_search`/`session_read` 时不能传 `scope`/`workspace`/`project`，当前会话始终被排除。
- **agent 工具**：`session_search` / `session_read` 是只读工具（`toolRequiresApproval` 为 false，无需审批）；`execute-opencode@3` 已开放它们，工具调用照常写入 `tool.called` trace。`session_read` 默认输出 metadata/summary/messages，tool 输出默认折叠，`include: trace` 可看精简事件。
- **配置文件**：仓库根提供示例 [`session-search.yaml`](session-search.yaml)（`sessionSearch` 段：`enabled`、`scope`、`indexToolResults`、`maxResults`、`maxLimit`、`snippetChars`、`queryWaitMs`、`maxMessageBytes`、`maxToolResultBytes`）。优先级：默认值 < `session-search.yaml` < 环境变量 < 任务/CLI 覆盖。
- **环境变量**：`LW_SESSION_SEARCH`、`LW_SESSION_SEARCH_SCOPE`、`LW_SESSION_SEARCH_INDEX_TOOL_RESULTS`、`LW_SESSION_SEARCH_MAX_RESULTS`、`LW_SESSION_SEARCH_MAX_LIMIT`、`LW_SESSION_SEARCH_SNIPPET_CHARS`、`LW_SESSION_SEARCH_QUERY_WAIT_MS`、`LW_SESSION_SEARCH_MAX_MESSAGE_BYTES`、`LW_SESSION_SEARCH_MAX_TOOL_RESULT_BYTES`。
- **读取上限与隐私**：单个会话文件读取上限为 16MB（`MAX_SESSION_FILE_BYTES`），字段文本按 `maxMessageBytes`/`maxToolResultBytes` 截断；只读会话目录顶层固定文件，跳过符号链接与 `workspace/` 快照，不影响真实 `~/.likewater` 之外的数据。
- **已知限制（Phase 2）**：1-2 字符短词（含 CJK 二字词）在候选阶段走文档扫描而非 FTS5 trigram；REPL `/sessions <query>` 与 TUI `/sessions` 内容搜索尚未实现（当前 `/sessions` 仍为列表/选择器）；后台索引未在 `queryWaitMs` 内完成时返回 `complete: false` 的部分结果并提示重试。

## ACP（Agent Client Protocol）

`likewater acp` 让 LikeWater 作为 ACP **agent** 运行，供编辑器（Zed、Neovim 等 ACP client）通过 stdio 驱动。无新依赖，协议为 JSON-RPC 2.0：stdout 只输出协议消息（newline-delimited JSON，每行一个 JSON-RPC 对象），日志只走 stderr；输入解析同时兼容 LSP 风格 `Content-Length: N\r\n\r\n<body>` 帧。

```sh
likewater acp [--root <dir>] [--config <env-file>]
# 离线演示（FakeModel）：
LW_FAKE_MODEL=1 likewater acp --root .
```

### In-place 工作区与配置根分离（Issue #17 第 1 部分）

ACP agent 通常被编辑器 / Orca 等 ACP client 以**任意目标仓库目录**作为 cwd 启动（`session/new { cwd }`）。LikeWater 将「LikeWater 配置根」与「目标工作区」分开：

- **In-place 工作区**：`session/new { cwd }` 的 `cwd` 只作为目标工作区；`session/prompt` 通过 `workspaceMode: "inPlace"` 直接在真实 `cwd` 上执行（不复制到 `runs/<traceId>/workspace`）。`write_file`/`edit_file`/`run_command`、`tool.rejected` 路径检查与 verifier（临时 staging 副本）都作用于真实 cwd；`runs/<traceId>/session.json` 与 trace 的 `run.started.workspaceDir` 指向该真实 cwd。运行记录 `runs/<traceId>/`（`session.json`、trace、report）仍创建在配置根下，但不在其中复制 `workspace/`。`session/load` / resume 继续使用该 session 记录的 workspace/cwd（已持久化的 `session.workspaceDir`）。
- **配置根解析**（模型 / harness / scoring / context / tools 只从配置根读取）：优先级 `--root <dir>` > `LW_ROOT` >「acp 进程 cwd 向上发现 LikeWater 根（`.likewater/`、`models/models.yaml`、`pnpm-workspace.yaml`）」> 安装包所在仓库 > 个人配置目录（`~/.config/likewater/`，若含 LikeWater 配置）> 进程 cwd。`session/new` 的 `cwd` 不用于查找配置，除非用户显式把它作为 `--root` 或 `LW_ROOT`。
- **数据位置**：会话/本地 `sessions/` 写到 `LW_HOME`（默认 `~/.likewater`）；trace/`runs/`/`data/` 写到 LikeWater 配置根（`<root>/runs`、`<root>/traces`、`<root>/data`）。目标仓库不会出现 `runs/`、`traces/`、`sessions/` 文件（除非用户 cwd 本身即配置根）。`persistSession` 对 in-place 运行不再复制 `workspace/` 快照，`session.json`/`metadata.json` 的 `workspaceDir` 直接指向真实 cwd。
- **限制**：in-place 模式直接修改真实目录，**不是隔离副本**（没有自动回滚/快照；`isolation: container` 仍可用于 `run_command`）。任务 verifier 为 command 时要求任务目录与目标 cwd 同级布局（`../verifiers`），在 `run --task` in-place 下需自行保证。`--workspace-mode in-place` 也适用于 `likewater run --text`（默认目标为 `--workspace` 或当前 cwd；默认仍为 `copy` 模式，与旧行为完全兼容）。

离线演示（非 LikeWater 目标目录 + LikeWater 配置根）：

```sh
# 在目标仓库中启动 ACP，--root 指向 LikeWater 配置根
cd /path/to/target-repo
LW_FAKE_MODEL=1 likewater acp --root /path/to/likewater-config-root
# 或使用 LW_ROOT：
cd /path/to/target-repo
LW_FAKE_MODEL=1 LW_ROOT=/path/to/likewater-config-root likewater acp
```

支持的方法：

| 方法                         | 说明                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize`                 | 回显 `protocolVersion`，返回 `agentCapabilities`（`loadSession: true`、`promptCapabilities.text: true`）与 `agentInfo`（`name: "likewater"`、`version`）                                                                                                                                                                                                                                             |
| `session/new`                | 参数含 `cwd`（目标工作区，in-place 执行）；分配 `acp-<时间戳>-<随机>` 形式的 session id，写入 `LW_HOME/sessions/<id>/metadata.json`，返回 `{ sessionId, configOptions }`（`configOptions` 为规范数组，见下方 Orca 兼容说明）                                                                                                                                                                         |
| `session/load`               | 读取已有 LikeWater 会话（兼容 `likewater sessions resume` 的 `session.json`）；后续 `session/prompt` 在该会话上续跑；不存在返回 JSON-RPC error（`-32002`）；返回 `{ sessionId, loadSession: true, configOptions, ... }`（`session/resume` 为别名）                                                                                                                                                   |
| `session/prompt`             | 参数 `{ sessionId, prompt:[{type:"text",text}] }`；在 session cwd 上 **in-place** 运行 LikeWater 任务（不复制 workspace），通过 `session/update` 通知流式发送 `agent_message_chunk`、`tool_call`（`toolCallId/title/kind/status/rawInput`）与 `tool_call_update`（`status` + `diff`/`text` 内容，`write_file`/`edit_file` 发 diff，`run_command` 发命令摘要）；完成返回 `{ stopReason: "end_turn" }` |
| `session/set_config_option`  | 接受 Orca 真实形态 `{ sessionId, configId, value, type? }`（兼容 `optionId`/`key`），按 `mode`/`model` 语义生效并返回 `{ configId, key, value, applied, configOptions }`；未知 `configId`/非法值返回 `-32602`；同时发送 `session/update` 的 `config_option_update`（`configOptions` 为规范数组）                                                                                                     |
| `session/set_mode`           | 参数 `{ sessionId, mode }`，接受 `default`/`ask`/`yolo`/`auto`/`plan`（及 `normal`/`bypass`/`read-only` 等别名），返回 `{ mode, modeOptionValue, applied, configOptions }`，与 `configOptions` 的 `mode.currentValue` 同步                                                                                                                                                                           |
| `session/set_model`          | 参数 `{ sessionId, modelId }`，校验 `models.yaml` 已配置模型（未知返回 `-32602`），返回 `{ modelId, applied, availableModels, configOptions }`，与 `configOptions` 的 `model.currentValue` 同步                                                                                                                                                                                                      |
| `session/cancel`             | 取消正在运行的 prompt（AbortController），prompt 返回 `{ stopReason: "cancelled" }` 并停止后续更新；无运行时安全 no-op                                                                                                                                                                                                                                                                               |
| `session/request_permission` | 对 irreversible 任务（`_meta.sideEffect: "irreversible"` 或 resume 会话的 task `sideEffect`）在运行前向 client 发 request（含 `toolCall`、`options: allow_once/reject_once/allow_always`），等待响应；拒绝返回 `stopReason: "refusal"` 并把会话 metadata 标记 `rejected`。reversible 任务不弹                                                                                                        |

#### Orca 1.4.308 兼容：`configOptions` 与临时 wrapper 接入

Orca 1.4.308 的 ACP client 在 `session/new` 之后就会校验 `configOptions`，并在 chat 启动时调用 `session/set_config_option`；返回 shape 不符合其 schema 会报 `AcpInvalidResponseError: Invalid ACP response: session/set_config_option`。LikeWater 现在的行为：

- `session/new` / `session/load` / `session/resume` 返回的 `configOptions` **始终是数组**（Orca schema：`{ id, name, description?, category?, type: "select", currentValue, options: [{ value, name, description? }] }`）。
  - `mode`（`category: "mode"`）：`options` 覆盖 Orca Kimi 槽位下发的 `default`（ask，普通权限）、`yolo`（auto，自动批准）、`auto`（full-access，自动批准）、`plan`（只读）以及 `ask`（逐工具询问）；默认 `currentValue: "default"`。
  - `model`（`category: "model"`）：仅当配置根 `models/models.yaml` 可读时返回，`options` 为配置的模型 id，`currentValue` 为当前有效默认模型（会话覆盖 > 首个 `tier: strong` > 第一个模型）。
- `session/set_config_option` 返回 `{ configOptions }`（完整更新后的数组，Orca 用同 id option 的 `currentValue` 确认写入），并广播 `config_option_update`；`session/set_mode` / `session/set_model` 共享同一状态。
- 权限模式映射：`yolo`/`auto`（及 `bypass`）= 自动批准工具与 irreversible 任务；`plan`/`read-only` = 只读拒绝可变工具；`default`/`ask` = 正常权限（`default` 仅 irreversible 前请求，`ask` 逐工具请求 `session/request_permission`）。

Orca 1.4.308 目前没有自定义 ACP agent 注册入口（`orca agent installed --json` 仅列出内置槽位），可用**临时 wrapper** 把内置 `kimi` agent 槽位指向 LikeWater：

1. 在 `PATH` 中较早的目录（例如 `~/.local/bin`）放一个名为 `kimi` 的可执行脚本，把参数转发给 `likewater acp --root <LikeWater 配置根>`，例如：

   ```sh
   #!/bin/sh
   exec likewater acp --root "$LIKEWATER_ROOT"
   ```

   （`LIKEWATER_ROOT` 指向你的 LikeWater 配置根目录，无需写死在脚本里；也可直接写配置根路径。）
2. 在 Orca 里用内置 Kimi 槽位创建 worktree / chat，Orca 会启动该 wrapper；LikeWater 以 Orca 传入的 `cwd` 作为目标工作区 in-place 运行，聊天里的答案、工具时间线与 diff 会正常渲染。

限制与注意：

- 这是依赖 Orca 内置槽位名称与权限模式值的临时方案，Orca 升级可能变更槽位/协议；`configOptions` 兼容层以上述 schema 为准。Orca 若在 `session/set_config_option` 中发送未知 `configId`，LikeWater 返回 `-32602`（不会崩溃）。
- wrapper 只转发到 `likewater acp --root <配置根>`，不需要把 LikeWater 配置放进目标仓库；凭据来自进程环境与配置根 `.env`/个人配置目录，运行产物写到 `LW_HOME` 与配置根，不污染目标 worktree。
- LikeWater 不会自动 `git commit` / `push`；仓库模式下修改直接落在 Orca worktree（无自动回滚/快照）。

会话结束后可在 `likewater sessions list/show` 中看到该 session（`session.json`、`trace.jsonl`、`summary.md`、`metadata.json`；ACP in-place 会话不再生成 `workspace/` 快照，`workspaceDir` 指向真实 cwd），也可用 `likewater sessions resume <id>` 继续（沿用该 session 的 workspace/cwd）。

编辑器配置示例（概念，字段因编辑器版本而异）：

```jsonc
// Zed settings.json（context_servers）
{
  "context_servers": {
    "likewater": {
      "command": { "path": "likewater", "args": ["acp", "--root", "/path/to/project"] }
    }
  }
}
```

```lua
-- Neovim（例如 codecompanion.nvim / acp 插件）
require("codecompanion").setup({
  adapters = {
    acp = {
      likewater = function()
        return require("codecompanion.adapters").extend("acp", {
          name = "likewater",
          commands = { default = { "likewater", "acp", "--root", "/path/to/project" } },
        })
      end,
    },
  },
})
```

### ACP client / delegate（Phase B）

`--acp` 让 LikeWater 反过来作为 ACP **client**，把任务委派给外部 ACP agent（任何实现 stdio newline-delimited JSON-RPC 2.0 ACP 的 agent）：

```sh
# 在 `likewater run` 上用 --acp 指定外部 agent 命令（可含参数，支持引号拆分）
likewater run --text "修复 hello.txt 的拼写" --acp "my-acp-agent --flag"

# 等价的 delegate 子命令；省略 --acp 时读取 LW_ACP_COMMAND
LW_ACP_COMMAND="my-acp-agent --flag" likewater delegate --text "修复 hello.txt 的拼写"

# 机器可读输出
likewater run --text "修复 hello.txt 的拼写" --acp "my-acp-agent" --json
```

流程与协议（与 Phase A 相同的 newline-delimited JSON-RPC 2.0 帧，复用 `JsonRpcFrameParser`）：

1. 启动外部 agent 子进程（stdio pipes；agent stderr 转发到 stderr 并带 `[acp-agent]` 前缀）；
2. 发 `initialize`（带 `clientInfo` 与 `clientCapabilities`），校验返回的 `protocolVersion === 1` 与 `agentCapabilities`；
3. 发 `session/new`（`cwd` 为当前目录或 `--workspace <dir>`，`mcpServers: []`）；
4. 发 `session/prompt`（`sessionId` + `prompt:[{type:"text",text:<任务>}]`），同时接收 `session/update` 通知：
   - `agent_message_chunk`：累计并打印助手答案；
   - `tool_call` / `tool_call_update`：打印工具类别/标题/状态和 diff 摘要（stderr 的 `[acp] tool ...` 行与 trace 里的 `tool.called` 事件）；
   - `plan`：打印步骤数摘要；未知 update 类型忽略（前向兼容）；
5. 外部 agent 发来的 `session/request_permission` 请求按策略自动应答，**不会死锁**：
   - 默认（allow）：优先选 `kind: "allow_once"`（其次 `allow_always`、`optionId` 含 allow/approve 的选项）；
   - `--acp-deny-permission`（deny）：优先选 `kind: "reject_once"`（其次 `reject_always`、`optionId` 含 reject/deny 的选项），决定记入 `permissions`；
6. 等待 `session/prompt` 响应（`stopReason`）：`end_turn` → outcome `success`，`cancelled` → `aborted`，其它（如 `refusal`）→ `failed`。

策略与限制：

- **权限**：只支持自动 allow / deny 两种策略（无逐次交互）；`--acp-deny-permission` 时所有权限请求都会被拒绝，结果记入 `permissions` 列表。
- **超时**：`--acp-timeout-ms <n>`（默认 120000ms）。超时会先向 agent 发 `session/cancel` 通知，再终止子进程并返回失败（outcome `failed`，`error` 含 `timed out`）。
- **取消**：Ctrl-C / SIGINT 时发 `session/cancel` 并等待响应（短暂宽限后终止子进程）；outcome `aborted`、`stopReason: "cancelled"`。再按一次 Ctrl-C 立即退出（130）。
- **失败处理**：命令不存在、agent 非零退出/意外退出、非法 JSON、JSON-RPC error、`initialize` 协议字段缺失均给出可读错误并以非 0 退出码结束。
- **结果映射**：一次委派写出标准 LikeWater trace（`traces/<date>/acp-*.jsonl`：`run.started`、每个工具的 `tool.called`、`report.produced`、`run.finished`，cost 为 0），可被 `likewater stats` / `replay` 直接读取；同时写 `runs/<traceId>/result.json`（`outcome/stopReason/answer/traceId/traceFile/report/toolCalls/permissions/externalAgent`）。
- `--json` 输出包含 `{ traceId, outcome, stopReason, answer, traceFile, resultFile, report, costUsd, latencyMs, turns, toolCalls, permissions, externalAgent }`；失败时额外带 `error` 且退出码非 0。人类输出为主答案 + `outcome:` / `stopReason:` / `trace:` / `result:` 等状态行。
- 与 Phase A 的区别：Phase A（`likewater acp`）中 LikeWater 是 **agent**（被编辑器驱动、执行自己的模型/工具循环）；Phase B（`run --acp` / `delegate`）中 LikeWater 是 **client**（驱动外部 agent，自己不调用模型，costUsd 为 0，只负责协议编排与结果归档）。两者互不影响，可同时使用。
- 限制：不实现双向文件系统/terminal client 能力（`clientCapabilities` 全部声明为 false），只处理 `session/update` 与 `session/request_permission`；不回写外部 agent 的 session；不创建 `sessions/` 快照（只写 trace 与 `runs/<id>/result.json`）。

## 交接合同（HandoffContract / HandoffReceipt，issue #34）

`packages/core/src/handoff.ts` 定义协议无关的交接语义合同（不接 ACP/A2A 网络、不触发路由、不自动执行）：

- `HandoffContractSchema` / `HandoffReceiptSchema`（zod，`schemaVersion: 1`）：direction（`escalate | delegate | offload`）、briefProfile（`strong-to-weak | weak-to-strong`）、源/目标引用、目标、原始约束、验收标准、workspace/artifacts/evidence/attemptedRoutes/openIssues、最小权限、预算、停止/升级条件、回滚策略、ownership（发起方为最终 verifier）与回执状态。
- `validateHandoffContractForDirection` + `renderHandoffBrief`：按 profile 校验并生成稳定 Markdown brief；强到弱必填目标/约束/验收/权限/停止与升级条件，弱到强必填任务/约束/workspace/diff/artifacts/测试或错误证据/attemptedRoutes/openIssues；过滤私有推理与猜测，超限 evidence 截断并标 `truncated: true`，敏感信息脱敏；缺必填字段返回显式 issues（`needs-input`）并拒绝生成空壳 brief。
- `writeHandoffFiles` / `readHandoffFiles`：在 `runs/<traceId>/handoff/<handoffId>/` 原子写入并校验 `contract.json`、`brief.md`、`receipt.json`。
- Trace 新增 `handoff.decided` / `handoff.sent` / `handoff.received` / `handoff.verified` / `handoff.failed`，`verification.result` 可带可选 `handoffId`；`summarizeHandoffTraceEvents` 可从 trace 还原交接生命周期。

## 交接决策（HandoffDecision / AgentTarget / AgentScore，issue #35）

决策层只回答「该不该交接、交给谁、为什么不重做」，不发起真实外部调用（ACP/A2A target 执行由 #36/#37 接入）。

- **配置**：根目录可选 `handoff.yaml`（仓库内示例默认 `enabled: false`）。缺失或未启用时 Router 行为与旧版完全一致（仍走 `routeTask`）。启用后 `Pipeline` 调用 `routeTaskWithHandoff`，在 `DispatchDecision` 上附加可选 `handoff` 块；`delegate` 仍为 `false`，旧 trace/session 可继续解析。
- **目标**：`AgentTargetDescriptor`（`internal | acp | a2a | human | restart`）描述能力、成本模型、权限、`trust` 与本地可用性要求（env/command，不 spawn/联网）。内部 `model × harness`、`restart`（强模型从头重做）与 `human` fallback 自动生成，ACP/A2A/human 可由 `handoff.yaml` 声明；非法配置（未知 kind、缺字段、重复 id、手工 internal/restart、未知 fallback）加载时报带 target id 的错误。
- **决策**：`HandoffDecision` 给出 `action`（`execute-local | handoff | restart-stronger | human`）、`direction`、`briefProfile`、`from/selected`、`triggers`、`reasons`、逐候选 `pSuccess/costEstUsd/transferCostUsd/latencyEstMs/composite/utility/passedQualityGate/eliminatedReason/scoreSource` 与 `fallback`。选择按硬约束（能力/可用性/权限/预算/不可逆门控/`maxHops`/`cooldownMs`/visited/禁 ping-pong/无验证不降级）→ 质量门槛（复用 `scoring.yaml` 的 `qualityFloor`/`qualityTolerance`）→ composite（执行 + 交接转移 + 验收；`restart` 仅计完整重做成本）→ 确定性 tie-break。交接代价高时 `restart-stronger` 会胜过 `handoff`；不可逆/人工请求走 `human`。
- **触发器**：`evaluateHandoffTriggers` 纯函数覆盖执行前（`preflight-capability-mismatch`、`preflight-context-limit`、`preflight-tools-missing`、`preflight-risk`、`preflight-budget`、`preflight-unavailable`）与执行中（`verification-failed`、`tool-failures`、`turns-near-limit`、`context-near-limit`、`cost-over-threshold`、`latency-over-threshold`、`scope-changed`、`agent-requested`、`human-requested`）；健康任务无触发，触发器只建议重新决策。
- **AgentScore**：`data/scores/agents.json`（`repoPaths().agentsScoresPath`）按 `(targetId, taskClass)` 查找；缺样本时用 `trust` 冷启动先验并标 `source: "cold-start"`，不把缺失当 0 分；#35 只定义 schema/加载/路由使用，回写由 #36/#37 完成。
- **Runtime 接口**：`RuntimeDeps` 新增可选 `handoffExecutor?: HandoffExecutor` 与 `evaluateHandoff?: HandoffEvaluator`（类型定义，本 issue 不执行）。不注入时 Runtime 行为不变。

## ACP 自动交接（issue #36）

`@likewater/agents` 承载 ACP client、JSON-RPC framing 与 `AcpAgentTarget`（`packages/cli/src/acp-client.ts` 与 `packages/cli/src/acp.ts` 保留兼容重导出，手动 `delegate --acp` 行为不变）。自动交接默认关闭，需在根目录 `handoff.yaml` 显式开启并声明一个 `kind: acp` 且带 `command` 的目标：

```yaml
handoff:
  enabled: true
  policy:
    maxHops: 2
    cooldownMs: 30000
  targets:
    - id: external-acp
      kind: acp
      command: "my-acp-agent --flag" # 支持引号/路径拆分（splitAcpCommand）
      cwd: "workspace" # 默认当前 run workspace；也支持显式目录
      envAllowlist: ["PATH", "HOME"] # 默认最小环境；API key/密钥类变量永不透传
      timeoutMs: 120000
      maxPromptChars: 12000 # 发送给外部 agent 的 prompt 上限
      capabilities: { tools: true, workspaceWrite: true, taskKinds: ["code-fix", "refactor"] }
      costModel: { unit: "time", perSecondUsd: 0.001 } # token 单位 => costUnknown=true
      permissions:
        approvalPolicy: "ask" # none | ask | human-required | deny
        tools: ["read_file", "edit_file", "write_file", "run_command"]
        allowIrreversible: false
```

执行流（父 trace 独立可解释，通过 `handoffId` 关联证据）：

1. Router 决策：`enabled: true` 时 `Pipeline` 调用 `routeTaskWithHandoff`。被选中的外部 ACP 目标在本地模型调用前进入交接（预检能力不匹配/显式 `--handoff-target`）；否则本地执行后 verifier 失败时由 `evaluateHandoff` 重新决策并进入交接。
2. 生成 #34 方向化 `HandoffContract` + brief，写到 `runs/<traceId>/handoff/<handoffId>/contract.json`、`brief.md`，记录 `handoff.decided` / `handoff.sent`。brief 去除私有推理、脱敏密钥；外部 prompt 受 `maxPromptChars` 限制，完整 brief 仍在磁盘（不假设外部进程可读）。
3. `AcpAgentTarget` 启动外部 ACP agent：`initialize`（校验 `protocolVersion === 1`、agent 能力满足任务的硬约束否则按 capability-mismatch 拒绝）→ `session/new { cwd, mcpServers: [] }` → `session/prompt`（brief）。采集 `agent_message_chunk` / `tool_call` / `tool_call_update` / `plan`（未知 update 忽略），写 `external-result.json` 证据。
4. 权限映射：合同权限 ∩ 目标权限（任一方不允许即拒绝，合同不能扩权）。`session/request_permission` 仅在工具/动作被允许且审批策略允许时选 `allow_once`；`ask`/`human-required` 需要审批回调（CLI/TUI 可注入），无审批通道保守拒绝；不可逆动作要求双方 `allowIrreversible`。决定（`toolCallId`/`allowed`/`optionId`/`reason`）写入 `permissionDecisions` 与 trace。
5. 回执与验收：写 `receipt.json` 并记录 `handoff.received`；随后在任务 workspace 运行任务自己的 verifier（staging 隔离）。`handoff.verified` 只在有 verifier 且通过时为成功；**外部 agent 的 `end_turn` 只是接收方自述，不等于验收通过**。无 verifier 标记 `unverified`，不自动当验证成功（保守失败/转人工）。verifier 失败记录 `handoff.failed`，按 `maxHops` / visited target / ping-pong 规则重决策到下一候选、restart-stronger 或 human；不会无限循环。
6. 超时/取消/失败：`session/cancel` + 短暂宽限后终止子进程；回执 `cancelled`/`failed`。执行前按策略拍 workspace checkpoint（默认 `workspace-snapshot`），失败自动恢复（`--handoff-rollback none` 可关闭），不丢弃工作区改动。
7. AgentScore 写回：`data/scores/agents.json` 按 `(targetId, taskClass)` 增量更新成功/返工/升级/首过/耗时/成本（`packages/meta/src/scoring.ts` 的 `recordAgentScore`）；`token` 成本模型或未返回成本的样本记 `costUnknown: true`，不伪造成 0，`data/scores/models.json` 不受影响。
8. 报告扩展：`ExecutionReport.handoff`（可选）汇总 attempts/targets/verifiedPassed/verifiedFailed/unverified/costUsd/costUnknown，旧报告格式仍可解析。

CLI：`likewater run --handoff-target <id>` 强制使用 `handoff.yaml` 中声明的 ACP 目标；`--no-handoff`（或 `LW_NO_HANDOFF=1`）关闭自动交接；`--handoff-rollback none|workspace-snapshot` 控制回滚策略。手动 `likewater delegate --acp ...` / `run --acp` 不走自动交接，输出与 `result.json` 形状不变。

已知限制：外部 ACP agent 的 token 费用无法精确获取（`unit: token` 记 `costUnknown`）；无 verifier 的任务不会被自动宣称成功；非 git/无快照策略的工作区无法回滚会显式标记 `rollback.restored=false`；不继承外部 MCP 配置（`mcpServers: []`）；不做 agent 自动发现；A2A 远程目标见下节（#37）。

## A2A 远程 AgentTarget（issue #37）

`@likewater/agents` 的 `A2AAgentTarget`（`packages/agents/src/a2a/`）以 **A2A v1.0 客户端**身份把交接交给远程、跨团队/跨组织的独立 agent；**不实现 A2A server**（LikeWater 作为远程 agent 接收任务另开 issue）。自动交接仍默认关闭，需在根目录 `handoff.yaml` 显式开启并声明 `kind: a2a` 目标：

```yaml
handoff:
  enabled: true
  targets:
    - id: remote-fixer
      kind: a2a
      label: "Remote fixer agent"
      agentCardUrl: "https://agent.example/.well-known/agent-card.json" # 或 base URL → /.well-known/agent-card.json
      auth:
        type: "bearer" # none | bearer | api-key（凭据只从 env 读取）
        tokenEnv: "A2A_TOKEN"
        # type: "api-key"
        # headerName: "X-API-Key"
        # apiKeyEnv: "A2A_API_KEY"
      timeoutMs: 300000
      pollIntervalMs: 1000
      stream: true
      cardCacheTtlMs: 300000
      maxArtifactBytes: 1048576
      allowedArtifactHosts: ["agent.example"] # 远程 artifact URL 下载白名单（空 = 不允许）
      capabilities:
        tools: true
        workspaceWrite: false
        taskKinds: ["research", "data-extract"]
      costModel:
        unit: "call"
        fixedUsd: 0.02
```

执行流：

1. **发现与接口选择**：`discoverAgentCard` 拉取并缓存 Agent Card（TTL 过期或 401 时刷新一次）；解析 v1.0 `supportedInterfaces`，只选 `protocolBinding === "JSONRPC"` 且 `protocolVersion` 兼容 1.0 的接口；请求带 `A2A-Version: 1.0`。卡片声明必需但 LikeWater 不支持的 extension、或所需安全方案不在 `none|bearer|api-key` 内 → target 不可用（明确原因，不降级尝试）。
2. **鉴权**：`bearer` → `Authorization: Bearer <token env>`；`api-key` → `<headerName ?? X-API-Key>: <key env>`。凭据只从 env 读取，不写 YAML/trace/日志/错误；错误、日志与回执脱敏 `Authorization`/Bearer/密钥值。缺失 env 时 target 不可用并给出缺哪个变量名。
3. **消息映射**：`buildHandoffMessage` 生成 `Message{ role: "ROLE_USER", messageId: "lw-handoff-<handoffId>", contextId, parts:[text(brief 摘要, 截断), data(mediaType: application/json, uri: "urn:likewater:handoff:v1")], extensions:[URI] }`；contract 内密钥/绝对路径脱敏、证据截断只留引用；不发送完整历史、私有推理/CoT、猜测、env/凭据；`historyLength: 0`。
4. **协议操作**：优先 `SendStreamingMessage`（SSE：`statusUpdate` / `artifactUpdate`）；Card 不支持 streaming 时 `SendMessage(returnImmediately)` + `GetTask` 退避轮询；非终态任务尝试 `SubscribeToTask`（不支持则回退轮询）。超时/abort 时用已创建的 `taskId` 调 `CancelTask` 并 `GetTask` 确认，不重发新 message 建新任务；仅对明确可重试错误有限重试并复用同一 `messageId`。
5. **状态映射**：`TASK_STATE_COMPLETED`→`completed`（仍须本地验收）；`FAILED`/`REJECTED`→`failed`；`CANCELED`→`cancelled`；`INPUT_REQUIRED`→`needs-input`（`nextAction: human`，不猜测回复）；`AUTH_REQUIRED`→`needs-auth`（不自动重试/不绕过）；`SUBMITTED`/`WORKING` 非终态。JSON-RPC 错误按 `reason`（`TASK_NOT_FOUND`、`UNSUPPORTED_OPERATION` 等）映射可读文本，区分 auth/http/protocol/rpc/timeout/cancelled。
6. **artifact 安全落地**：写入 `runs/<traceId>/handoff/<handoffId>/artifacts/`；拒绝 `..`/绝对路径/控制字符文件名，单文件 `maxArtifactBytes` + 总量 4× 上限；远程 URL 仅 https（localhost http 需 `allowInsecureLocalhost`）且在 `allowedArtifactHosts` 内；不执行不可信文件；`workspaceWrite: true` 时复制到 workspace 供本地 verifier 使用。
7. **回执/验收/评分**：状态消息回显 `urn:likewater:handoff:v1` 扩展则 `contractEcho: true`，否则按标准 Task/Artifact 降级映射并写 `contractEcho=false` 证据。远端 `COMPLETED` 仅作接收方自述；Runtime 复用 #36 验收（`handoff.verified`），无 verifier 标 `unverified`；结果按 `(targetId, taskClass)` 写 `data/scores/agents.json`（`unit: token` 记 `costUnknown` 而非 0，不污染 `models.json`）；失败后按 `maxHops`/cooldown/visited/预算回退 ACP/本地/restart/human。

支持矩阵：A2A **v1.0**，仅 **JSON-RPC** 绑定；安全：`none` / `bearer` / `api-key`。**未实现**（明确拒绝或不在本 issue 范围）：gRPC / HTTP+JSON 绑定、push notifications（Create/Get/List/DeleteTaskPushNotificationConfig 与 webhook）、OAuth 授权码/PKCE、mTLS、Agent Card JWS 签名验证、多租户、AP2/x402 支付、agent 市场/自动发现、多 agent 并行编排。`agentCardUrl` 仅允许 `http`/`https`，`http://` 仅允许 `localhost`/`127.0.0.1` 且需 `allowInsecureLocalhost: true`（测试/本地开发），拒绝 `file://` 等危险 scheme。

CLI：`likewater run --handoff-target <id>` 同时支持 `kind: acp` 与 `kind: a2a` 目标；`--no-handoff` 关闭自动交接；`--handoff-rollback none|workspace-snapshot` 控制回滚。测试用本地 mock（`packages/agents/test/a2a-mock-server.ts`，`node:http` 仅 127.0.0.1）覆盖发现/同步/流式/订阅/轮询/取消/错误/input|auth required/扩展往返/鉴权失败/artifact 安全，无真实外网依赖。

已知限制：未与官方 A2A SDK 做在线互操作 smoke（仅按 v1.0 规范 + 本地 mock 验证；可手动对官方示例 agent 跑一次）；TLS 证书校验使用 Node 默认行为（不提供跳过校验开关）；远程 agent 不共享本地 workspace，验收依赖 artifact 安全落地 + 本地 verifier，否则 `unverified`。

## context_tool

`context_tool` 是 Agent 侧的长对话上下文压缩与检索机制（`packages/core/src/context/`）。开启后，运行循环在每轮开始前检查上下文占用比例与剩余轮数：跨过 checkpoint（或在 `forceAt`/`hardAt` 阈值）时，把较早的完整 turn group 切块、去重、建簇并归档到 `<run>/context/`，同时把一段压缩后的 **Archived 蓝图** 注入回上下文窗口；模型需要早先细节时可调用 `context_query` 工具按 token 预算检索被压缩历史。注入的块带锚点并有 TTL（`injectTtlTurns`），过期后自动驱逐，原始消息与归档数据不受影响。

开启方式（默认 `off`，保持旧行为）：

```sh
likewater run --task <task.yaml> --context-mode on
LW_FAKE_MODEL=1 likewater run --task .likewater/tasks/hello/task.yaml --context-mode on
```

`likewater init` 生成的 `.likewater/context.yaml`（仓库根也可放 `context.yaml`；不存在时使用内置默认值，zod 严格校验，未知字段报错）：

```yaml
compressionRatio: 0.125 # 蓝图相对被压缩上下文的压缩比
checkpoints: [0.40, 0.60, 0.80]
forceAt: 0.80 # 达到 checkpoint 且比例 ≥ forceAt 时强制压缩
hardAt: 0.95 # 达到即无条件压缩
sigmoidA: 4 # 概率调度 sigmoid 参数（A/B/G/C）
sigmoidB: 2
sigmoidG: 2
sigmoidC: 0
largeGroupThreshold: 0.05 # 单个 turn group 占比超过即额外触发检查
keepRecentTurnGroups: 2 # 保留最近 N 组不压缩
cooldownTurns: 3
injectTtlTurns: 6 # 注入块存活轮数
dedupThreshold: 0.97
clusterJoinThreshold: 0.75
blueprintMaxTokens: 2000
queryTopK: 5
queryDefaultBudget: 1500
entityRegex: ["[A-Za-z_][A-Za-z0-9_]{2,}", "[\\w.]+\\.(?:ts|js|yaml|json)"]
```

单个任务可在其 `task.yaml` 中用可选 `context:` 块部分覆盖根配置（同样拒绝未知字段），例如 `context: { hardAt: 0.9, queryTopK: 3 }`。合并顺序为 内置默认值 → 根 `context.yaml` → `task.context`。

**压缩判定优先级**：`hardAt`（最高，`ratio >= hardAt` 无条件压缩）> **payback 回本护栏** > `forceAt`。`forceAt` 只在回本检查通过后才把决策提升为确定性压缩（`p = 1`，`reason: "forced"`）；若回本不满足，即使 `ratio >= forceAt`（但仍 `< hardAt`）也不会压缩（`probability: 0`，`action: "none"`）。`hardAt` 是唯一的强制例外。

**缓存定价与回本公式**：回本所需轮数 `paybackTurns(u, r, d) = r * (1 - d) / (d * (1 - u))`，其中 `d = cacheHitRatio` 是缓存命中价 / 未命中价（默认 `1/50 = 0.02`，此时退化为原有的 `49*r/(1-u)`）。各模型在 `models/models.yaml` 中可选配置：

- `cacheHitRatio`（d）：DeepSeek ~1/50（0.02）、OpenAI ~1/2（0.5）、Claude ~1/10（0.1）、Qwen 隐式缓存 ~1/5（0.2）；缺省按 1/50。
- `cacheWritePremium`（w）：显式缓存的写入溢价（相对未命中价，按缓存前缀计算），隐式缓存为 0；约定 5 分钟 TTL ~0.25、1 小时 TTL ~1.0。计入回本判断（等效增加 `w` 轮重建成本）。

sigmoid 概率中的收益项会按 `d` 相对基线 `1/50` 缩放：命中价越贵（d 越高），压缩越积极。调度器在 `context.checked` 事件中记录当前模型的 `cacheHitRatio` 与 `cacheWritePremium`。

**无 user 消息会话策略（Option B）**：若会话消息中不存在任何 `role: "user"` 消息（没有可靠的 turn-group 边界），不进行压缩，并在 `context.checked` 事件中记录 `reason: "no-user-turn-groups"`；已有 user 消息的正常会话行为不变。

trace 中会记录 5 种 context 事件：

- `context.checked` — 每轮检查的比例/阈值/概率与是否掷中，以及当前模型的 `cacheHitRatio`/`cacheWritePremium`（可选）和特殊 `reason`（如 `no-user-turn-groups`、`payback`）
- `context.compacted` — 压缩了哪些组、块数、压缩前后 token
- `context.queried` — `context_query` 检索问题、预算、命中数与分数
- `context.injected` — 注入的蓝图/查询结果锚点与 token
- `context.evicted` — TTL 到期驱逐的锚点

eval 矩阵可按模式对比：在 `matrix.yaml` 里设置 `contextModes: [off, on]`（缺省 `["off"]`），`report.md` / `report.json` / 控制台汇总都会带 `Context Mode` 列并分模式汇总。

## run_command 超时配置

`run_command` 默认超时为 **60s**（`DEFAULT_COMMAND_TIMEOUT_MS`），但可按需提高（例如执行 `pnpm install && pnpm build && pnpm -r test` 这类长命令，不再需要后台 `sleep` 规避）：

优先级（高 → 低）：

1. **per-call `timeoutMs`**：模型调用 `run_command` 时传 `{ cmd, timeoutMs }`（正整数毫秒，范围 `1..600000`；非法值会以 `tool.rejected` 拒绝）。
2. **CLI `--command-timeout-ms <n>`** 或 **环境变量 `LW_COMMAND_TIMEOUT_MS`**（`likewater run ... --command-timeout-ms 300000`；flag 覆盖 env）。
3. **任务级 `task.yaml` 的 `commandTimeoutMs`**（可选，正整数毫秒，≤ 600000）。
4. **harness 的 `commandTimeoutMs`**（可选，正整数毫秒，≤ 600000）。
5. 内置默认 `60000`。

行为：

- 超时后杀掉整个进程树（容器模式下另执行 `docker rm -f <containerName>`），结果 `ok=false`、`error: "timeout"`、`meta.timedOut=true`，输出明确包含 `[timed out after <实际使用的 timeoutMs>ms]`。
- `tool.called` 的 `args` 记录调用参数（含 per-call `timeoutMs`），`output` 记录超时提示。
- harness 模板/工具描述（system prompt 的 `{{tools}}` 插槽）会说明默认 60s 与可配置方式；`run_command` 的 JSON schema 含可选 `timeoutMs`（`integer`, `minimum: 1`, `maximum: 600000`）。
- 自定义工具仍使用各自 `tools/*.yaml` 中的 `timeoutMs`（默认 30000），不受此配置影响。

示例：

```yaml
# task.yaml
id: build-and-test
kind: code-fix
commandTimeoutMs: 300000
# ...
```

```sh
likewater run --task task.yaml --command-timeout-ms 300000
LW_COMMAND_TIMEOUT_MS=300000 likewater run --task task.yaml
```

## run_command 隔离（Docker 容器后端）

`run_command` 默认 **不隔离**（`isolation: none`）：仍在 workspace cwd 下以 `sh -c` 运行，清理环境变量，并用 quote-aware 的 shell 词法解析做 best-effort 路径守卫（`assertShellCommandAllowed`）：只检查实际路径参数/重定向目标，跟踪 `cd` 后的 cwd 并词法解析相对路径，拒绝真正逃出 workspace 的 `../`、`..\`、家目录（`~`/`$HOME`）以及工作区外的绝对路径（记 `tool.rejected`，错误信息包含被拒 token 与允许根）；`/tmp`、`$TMPDIR` 等临时目录允许，解析后仍在 workspace 内的相对路径（如 `packages/core` 下的 `--config ../../vitest.config.ts`）也允许；grep/awk/sed 正则参数、URL/API 路径、`-e` 内联代码和 heredoc 文本不当作文件路径。但 **shell 不是安全沙箱**。需要真正隔离时启用 Docker 容器后端：

### 配置与优先级

模式取值 `none | container`（默认 `none`）。优先级从高到低：

1. **CLI `--isolation <none|container>`**（`likewater run ... --isolation container`）
2. **环境变量 `LW_ISOLATION`**（`none|container`；Pipeline 读取，CLI 传入的 flag 覆盖它）
3. **任务级 `task.yaml` 的 `isolation`**：可写裸模式字符串，或部分配置对象

   ```yaml
   isolation: container          # 或
   isolation:
     mode: container
     image: node:22
     fallback: local
   ```
4. **根配置 `<root>/isolation.yaml`**（可选文件；缺失时用内置默认值，zod 严格校验拒绝未知字段）

   ```yaml
   mode: container      # none | container（默认 none）
   image: node:22       # 默认 node:22（需本地已存在或可拉取）
   network: none        # none（默认，禁用全部网络）| bridge | host
   memory: 1g           # 默认 1g
   cpus: 1              # 默认 1
   pidsLimit: 256       # 默认 256
   user: node           # 默认 node（非 root）；设为 "" 使用镜像默认用户
   probeTimeoutMs: 5000 # Docker 探测超时
   fallback: error      # error（默认，更安全）| local（回退本地执行并记录原因）
   ```
5. 内置默认值（`mode: none`, `image: node:22`, `network: none`, `memory: 1g`, `cpus: 1`, `pidsLimit: 256`, `user: node`, `fallback: error`）

各层按字段合并（高优先级层覆盖同名字段）；模式层（flag/env/task 字符串/root `mode`）最后统一校验。

### Docker 后端行为

启用 `container` 后，`run_command` 通过以下 argv 执行（等价）：

```sh
docker run --rm --name likewater-<pid>-<rand> \
  --network none \
  -v <workspace>:/workspace -w /workspace \
  --memory 1g --cpus 1 --pids-limit 256 \
  --cap-drop ALL --security-opt no-new-privileges --user node \
  -e HOME=/tmp -e LANG=C.UTF-8 \
  node:22 sh -c '<cmd>'
```

- **workspace 落盘**：宿主 workspace 绝对路径挂载到容器 `/workspace`（cwd）；容器内写入 `/workspace` 的文件直接落盘回宿主 workspace。
- **不泄漏宿主环境变量/密钥**：使用独立最小环境（仅 `-e HOME=/tmp -e LANG=C.UTF-8`），不传任何宿主 secrets；宿主 `.env`/凭据不可见。
- **网络默认禁用**：`--network none`；显式 `network: bridge|host` 才放开。
- **最小权限**：非 root（`--user node`）、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--pids-limit`、内存/CPU 上限。
- **超时/截断**：沿用 `run_command` 的可配置超时（默认 60s，可用 per-call `timeoutMs` / 任务 / harness / CLI / `LW_COMMAND_TIMEOUT_MS` 覆盖，见“run_command 超时配置”；8KB 输出截断、`stdout`/`stderr`/`exitCode` 语义不变）。容器超时后除杀掉 docker CLI 进程组外，还会执行 `docker rm -f <containerName>` 清理容器。
- **启动前探测**：先执行 `docker version --format '{{.Server.Version}}'` 再 `docker image inspect --format '{{.Id}}' <image>`；失败时不启动容器。
- **不可用时的行为**：
  - `fallback: error`（默认，更安全）：`run_command` 返回 `ok=false`，输出 `ERROR: container isolation unavailable: <原因>`，`meta.isolation="unavailable"`、`meta.isolationReason=<原因>`，trace 的 `tool.called` 记录 `isolation: "unavailable"`。
  - `fallback: local`：回退原有本地执行，输出首行 `[isolation fallback to local: <原因>]`，`meta.isolation="fallback"`、`meta.isolationReason=<原因>`，trace 的 `tool.called` 记录 `isolation: "fallback"`。
- **trace 记录**：`tool.called` 事件新增可选字段 `isolation: "none" | "container" | "fallback" | "unavailable"`（旧 trace 仍可解析）；工具结果的 `meta.isolation` 与之对应。
- **路径守卫**：`assertShellCommandAllowed` 在启动容器前仍先执行（quote-aware 解析，拒绝逃出工作区的相对路径、家目录和工作区外绝对路径，允许 `/tmp`/`$TMPDIR` 与工作区内相对路径）；容器挂载边界是第二层隔离。

### Docker 环境要求

- 已安装 Docker 且 daemon 可访问；当前用户需在 `docker` 组，或以 `sg docker -c 'likewater run ...'` 启动（`docker version` 必须成功）。
- 默认镜像 **`node:22`** 需事先在本地存在（镜像内有 node/bash/coreutils）。测试与默认配置不会主动从 docker.io 拉取新镜像；缺失时按上面的 fallback 行为处理。
- 无需 Docker 时保持默认 `isolation: none`，行为与之前完全一致。

### 真实 Docker 集成测试

`packages/core/test/isolation-docker.test.ts` 在检测到 Docker 与本地 `node:22` 镜像时**真实运行**（否则自动 skip；`LW_SKIP_DOCKER_TESTS=1` 可显式跳过；`LW_ISOLATION_TEST_IMAGE` 可换用其他已拉取镜像）：

```sh
pnpm build
pnpm exec vitest run packages/core/test/isolation-docker.test.ts
```

覆盖：容器内可见/写入 workspace 并落盘回宿主、非零退出码与 stdout/stderr 语义、`--network none` 下 `node fetch` 失败（`net-fail`, exit 42）、宿主机 workspace 外路径（临时目录外的 secret 文件）在容器内不可见、容器内 `/etc/passwd` 为容器自有、以非 root（uid 1000）运行、宿主 secret 环境变量不泄漏。

## 工具输出限制（grep / read_file）

为避免超大工具结果撑爆上下文/预算，`grep` 与 `read_file` 默认强制以下限制（`ToolRegistry` 可通过构造参数 `maxOutputChars`、`maxLineChars` 覆盖；`maxOutputChars` 也可用环境变量 `LW_MAX_TOOL_OUTPUT_CHARS` 设置）：

- **总输出上限**：默认 `64_000` 字符，超过即截断并追加明确提示（`[grep output truncated: original …, shown …, limit … chars]` / `[read_file output truncated: …]`）；`read_file` 只读取上限范围内的字节，不会把超大文件完整读入内存。
- **单行截断**：grep 匹配行与 read_file 单行默认最多 `1_000` 字符，超出以 `…[line truncated: N chars]` 标记，并在结果末尾汇总提示。
- **匹配数上限**：`grep` 仍限制最多 `100` 条匹配（`MAX_GREP_MATCHES`）。
- **超大文件跳过**：`grep` 跳过超过 `2MB`（`MAX_GREP_FILE_BYTES`）的文件，并在结果中以 `[skipped N file(s): path (size-limit, bytes)]` 单独报告，不返回其中内容。
- **结果元数据**：工具结果 `meta` 携带 `truncated`、`originalSize`、`shownSize`（以及 `lineTruncated` / `skippedFiles` 等可选字段）。
- **trace 记录**：`tool.called` 事件新增可选 `truncation` 对象（`truncated`、`originalSize`、`shownSize`、`lineTruncated`、`skippedFiles`），既有字段（`output`、`isolation` 等）保持不变，旧 trace 仍可解析。
- 普通小结果保持原样（不截断、`truncated: false`）。

## 自定义工具、harness 与评测

### 自定义工具 `tools/`

仓库根（或项目根）`tools/` 目录下可以放自定义工具定义（`.yaml` / `.yml` / `.json`）。每次 run 开始时 runtime 都会重新扫描该目录并注册工具（`loadCustomTools`，**改文件即生效，无需重新编译**）；harness 在 `tools.allow` 里直接写工具名即可引用，模型像内置工具一样调用。

示例（见 `tools/word_count.yaml`）：

```yaml
name: word_count # /^[a-z][a-z0-9_]{2,31}$/，勿与内置工具重名
description: Count the whitespace-separated words in a UTF-8 text file inside the workspace and print the number.
parameters: # 任意 JSON Schema，默认 {type: object, properties: {}}
  type: object
  properties:
    path: { type: string }
  required: [path]
  additionalProperties: false
command: >- # 在 workspace 下以 sh -c 运行（与 run_command 同一套安全执行器）
  python3 -c "import json,os; a=json.loads(os.environ['LW_TOOL_ARGS']); print(len(open(a['path'], encoding='utf-8').read().split()))"
timeoutMs: 30000 # 可选，默认 30000
maxOutputBytes: 4000 # 可选，默认 4000
```

- 参数通过环境变量 `LW_TOOL_ARGS`（`JSON.stringify(args)`）传入；工具内需自行读取。
- exit 0：stdout 作为结果（超过 `maxOutputBytes` 会截断并提示）；非 0：结果 `ok=false`，包含 stderr 与 exit code。
- 同名重复或非法定义会带文件名报错。
- harness 默认只接受内置工具名；自定义工具名由 Pipeline 加载 `tools/` 后作为 `extraToolNames` 传入 `HarnessLibrary` / `compileHarness`，因此 harness 里引用未定义的工具名仍会被拒绝。
- runtime 默认 `taskTools = [...ALL_TOOL_NAMES, ...customNames]`；若 `task.yaml` 显式写了 `tools:` 则以它为准（需包含自定义工具名才可用）。
- `likewater tools list` 可列出当前可用自定义工具。

### harness 列表与调优

`harnesses/` 下是手写模板（`estimate-tight@1`、`execute-loose@1`、`execute-medium@1`、`report-medium@1`、`execute-opencode@1`、`execute-pi@1`、`execute-freehand@1` 等）与 `index.json`；`execute-opencode@2` 为 100 轮长任务 harness（与 v1 相同的提示词和 7 工具集，`maxTurns: 100`）；`execute-opencode@3` 在 v2 提示词上增加会话证据优先指引，并开放只读工具 `session_search` / `session_read`（9 工具，`maxTurns: 100`；@1/@2 不变）。`likewater harness list` 列出库中条目，`likewater harness show <id[@version]>` 查看编译结果（slots + allowed tools）。`likewater harness tune <harnessId>` 基于当前评分与校准数据由模型提出调优建议并保存为新版本（不覆盖旧版本；`savedVersion` 为空表示无需改动）。

**配置根解析（harness list 等只读命令）**：优先级 `--root <dir>` > `LW_ROOT` > 从 cwd 向上发现含 `.likewater/`、`models/models.yaml` 或 `pnpm-workspace.yaml` 的祖先 > cwd。`likewater harness list` 会先打印解析出的 `root:` 与 `harnesses:` 目录；若解析结果就是 cwd 且没有 harnesses 配置，会提示 `No harnesses found in <dir> (root=<rootDir>)`（并建议从仓库根运行、`--root` 或 `LW_ROOT`），且**不会**在 list 时创建空的 `harnesses/` 目录（只有保存 harness 时才创建）。在仓库根（或 `--root`/`LW_ROOT` 指向仓库根）正常列出 9 个内置 harness。

### 任务集（tasksets）与编写约定

仓库内置两套任务集：`tasksets/core-v0/`（12 个零依赖小任务：code-fix / data-extract / refactor）与 `tasksets/extended-v1/`（5 个更大、更真实的任务：多文件重构、长上下文多文档提取、Python 脚本、跨文件 bug fix、CLI 查询解析器）。每个任务目录包含 `task.yaml`、`workspace/`（初始文件与可见测试）、`solution/`（参考解）和 `verifiers/`（隐藏测试/脚本）；verifier 支持 `command`、`json_schema`、`equals` 三种类型。

完整的任务编写规范、目录结构、三类 verifier 用法、本地验证隐藏测试的方法与无网络依赖约定见 [`docs/tasksets.md`](docs/tasksets.md)。例如离线跑一个 extended-v1 任务：

```sh
LW_FAKE_MODEL=1 likewater run --task tasksets/extended-v1/cf-settlement-fix/task.yaml
```

### eval 与 contextModes

`likewater eval run --matrix <matrix.yaml> --out <dir>` 按矩阵批量运行：`taskset`、`models`、`harnesses`、`repeats` 以及可选的 `contextModes: [off, on]`（缺省 `["off"]`）。结果写入 `out/report.json` 与 `out/report.md`，控制台打印汇总，按 Context Mode 分列。`matrix.yaml` 中的 `taskset` 可填 `core-v0` 或 `extended-v1`（任务编写与 verifier 约定见 [`docs/tasksets.md`](docs/tasksets.md)）。

```sh
LW_FAKE_MODEL=1 likewater eval run --matrix matrix.yaml --out results/fake-v0
```

#### Live smoke 与成本护栏（issue #11）

仓库根提供小矩阵 `matrix-smoke-live.yaml`（3 个任务 × `strong-a`/`cheap-b` × `execute-opencode@2`、`repeats: 1`、确定性 reporter）。**不设置 `LW_FAKE_MODEL=1` 时会调用真实模型并产生真实费用**，请先用 `likewater models list` 确认凭据，并用 `--max-usd` 限制总花费：

```sh
# 真实模型冒烟（会花钱；预算上限 $1）
likewater eval run --matrix matrix-smoke-live.yaml --out results/live-smoke --max-usd 1

# 离线检查同一矩阵（不花钱，报告 source=fake）
LW_FAKE_MODEL=1 likewater eval run --matrix matrix-smoke-live.yaml --out results/live-smoke-fake --max-usd 1
```

`--max-usd <n>`（非负数，非法值报 `Invalid --max-usd`）是矩阵级成本护栏：

- 每个 run 开始前，用任务规则估计（`ruleEstimate` 的 `expectedCostUsd`，按该 run 的模型定价）做检查：若 `spent >= n` 或 `spent + estimate > n`，则不再执行该 run 及其后续 run，标记为 budget exceeded/truncated 并记录 skippedRuns；每个 run 结束后累计实际 `costUsd`，一旦达到/超过上限就停止剩余 run。
- 报告 JSON（`report.json`）新增 `source: "fake" | "live"`（按实际运行模式，FakeModel 报告不会标为 live）与 `costGuard`：`maxUsd`、`spentUsd`、`budgetExceeded`、`truncated`、`skippedRuns`、`reason`（以及触发停止时的 `estimatedNextRunUsd`）。
- `report.md` 与控制台也会显示 `Source` 与成本护栏的停止原因、`maxUsd`、花费与跳过数量。
- 不传 `--max-usd` 时行为与旧版一致（`costGuard.maxUsd = null`，`budgetExceeded = false`）。
- 护栏基于预估 + 实际累计；单次 run 本身仍可能超出其预估，因此 `--max-usd` 不是模型侧的硬实时限额，真实跑请在预算内留余量。

## 架构与包结构

6 个包（pnpm workspace、TypeScript strict ESM、zod、vitest、Biome）：

```text
packages/
  core/      # 数据契约 zod、TraceWriter/readTrace、ToolRegistry、Verifier、Runtime 执行循环、context_tool、确定性报告回退
  models/    # ModelAdapter、FakeAdapter、AiSdkAdapter(ai + openai-compatible)、Cassette、models.yaml 加载/可用性
  harness/   # HarnessSpec schema、HarnessCompiler(zod+lint)、HarnessLibrary(版本递增/index.json)
  meta/      # Estimator、Router v0、Reporter(模型+确定性回退)、scoring/calibration、Pipeline 装配、harness tune
  eval/      # taskset 加载、矩阵执行器、report.md/json 渲染
  cli/       # likewater 命令入口、init、config、TUI/REPL、会话存储、后台任务、fork、btw、stats、ACP agent
harnesses/            # 手写 harness 模板 + index.json
models/models.yaml    # providers 凭据组 + 模型静态配置（仅 env 变量名，无 key）
scoring/scoring.yaml  # Router 阈值、routing.preferredProviders 与 meta 路由模型
tasksets/core-v0/     # 12 个任务：code-fix 5 / data-extract 4 / refactor 3
data/public-benchmarks/models.yaml  # 静态先验分
tools/                # 自定义工具定义（如 word_count.yaml）
data/ traces/ runs/ results/         # 运行产物（gitignore）
```

关键落点：

- 契约：`packages/core/src/schema.ts`；trace 读写：`packages/core/src/trace.ts`
- 工具与路径越界拒绝：`packages/core/src/tools.ts`；隔离：`packages/core/src/isolation.ts`；verifier：`packages/core/src/verifier.ts`
- Runtime（预算、升级、不可逆 human、逐工具审批、trace/落盘）：`packages/core/src/runtime.ts`
- 上下文压缩与调度：`packages/core/src/context/`
- 模型适配：`packages/models/src/{ai-sdk.ts,fake.ts,cassette.ts,config.ts,factory.ts}`；价格解析/覆盖/夜间折扣：`packages/models/src/pricing.ts`
- Harness 编译/库：`packages/harness/src/{compiler.ts,library.ts}`；模板在 `harnesses/`
- Estimator/Router/Reporter：`packages/meta/src/{estimator.ts,router.ts,reporter.ts}`；观测延迟回填：`packages/meta/src/latency.ts`
- 评分与校准：`packages/meta/src/scoring.ts`；静态分：`packages/meta/src/benchmarks.ts`
- 矩阵评测：`packages/eval/src/{taskset.ts,runner.ts}`
- CLI：`packages/cli/src/index.ts`；会话存储：`packages/cli/src/sessions.ts`；后台：`packages/cli/src/background.ts`；REPL：`packages/cli/src/repl.ts`；fork/btw：`packages/cli/src/{fork.ts,btw.ts}`；ACP：`packages/cli/src/acp.ts`（Phase A agent）与 `packages/cli/src/acp-client.ts`（Phase B client）

### 数据与产物

- trace：`traces/<YYYY-MM-DD>/<traceId>.jsonl`（JSONL 事件，含 5 种 context 事件）
- 运行工作区：`runs/<traceId>/workspace/`（默认 `copy` 模式）；`inPlace`/ACP 模式直接在真实 cwd 上运行，仅创建运行记录 `runs/<traceId>/`（`session.json`、trace、report、`verification.log`），不复制 workspace；隐藏测试只在模型结束后由 verifier 从 taskset 源目录读入临时目录执行并清理；staging 副本排除依赖/缓存目录（`node_modules`、`.venv`、`__pycache__`、`.pytest_cache`、`.vitest`、`coverage` 等，见 `STAGING_EXCLUDE_DIRS`），command verifier 完整输出写入 `runs/<traceId>/verification.log`，失败 detail 保留 head+tail 并优先提取错误行
- 会话：`<LW_HOME or ~/.likewater>/sessions/<id>/`（`session.json`、`trace.jsonl`、`summary.md`、`report.json`、`workspace/`、后台 `status.json`/`result.json`/`run.log`、`btw.jsonl`；ACP in-place 会话无 `workspace/` 快照，`workspaceDir` 指向真实 cwd）
- 复盘/估计对照：`data/reports.jsonl`、`data/estimates.jsonl`
- 评分/校准缓存：`data/scores/models.json`、`data/calibration.json`（均可从 reports.jsonl 重算）
- 价格与延迟反馈：`data/pricing-override.yaml`（价格覆盖/夜间折扣，可由 `models refresh` 生成）、`data/observed-latency.json`（从 trace 回填的观测延迟 p95，均 gitignore）
- 评测报告：`results/<name>/report.md`、`results/<name>/report.json`（含 `source: fake|live` 与 `costGuard`）

## 开发与测试

代码风格/静态检查使用 **Biome**（`biome.json`；`pnpm lint` = `biome check .`）。

```sh
pnpm build                       # 构建全部包
pnpm -r test                     # 全部单测 + FakeModel 集成 + cassette 回放 + e2e
pnpm exec biome check .          # lint + format 检查
pnpm typecheck                   # 全部包 + 根 tsconfig 类型检查
pnpm verify                      # build + test + typecheck + biome check 一条龙
```

当前共 **713** 个 vitest 测试通过（另有 5 个真实 Docker 容器隔离集成测试：无 Docker 权限或缺少本地 `node:22` 镜像时自动 skip，有 Docker 时运行通过），覆盖 schema/trace、compiler lint、library 版本不覆盖、多 provider 解析/引用校验/缺凭据降级、router 字典序/硬约束/tie-break、scoring/calibration、三种 verifier、工具路径越界/超时/截断、run_command 可配置超时（per-call timeoutMs、task/harness/CLI/env 默认、优先级与非法值拒绝）、run_command 隔离（none/container/fallback、Docker argv、探测、超时清理、trace isolation，真实 Docker 集成测试）、自定义工具加载、runtime 逐工具审批允许/拒绝、context_tool 压缩/检索/驱逐（cacheHitRatio/cacheWritePremium、payback 优先于 forceAt、无 user 消息 `no-user-turn-groups`）、价格覆盖/夜间折扣与价格来源版本记录、观测延迟 p95 回填与使用、FakeModel 成功/升级/预算/不可逆/估计回退、AiSdkAdapter（OpenAI-compatible 与 Anthropic）本地 mock 服务与 cassette 回放、模型自适应超时/超时重试总预算/attempt trace 字段、taskset 参考解（core-v0 与 extended-v1）、eval 矩阵与 `--max-usd` 成本护栏、CLI init/REPL/会话/后台/fork/btw/stats、ACP agent（stdio JSON-RPC、帧解析、session 生命周期/取消/权限、Orca 1.4.308 `configOptions` 严格 schema 与 `set_config_option`/`set_mode`/`set_model` 同步、模式映射 default/yolo/auto/plan/ask）、ACP client/delegate（外部 mock agent 的 answer/工具 diff/权限 allow/deny/超时/取消/协议错误）、个人配置 `config init`/凭据优先级/`--config` 与 `models list`、本地会话搜索（提取/查询/权限/索引生命周期、session_search/session_read 工具与 runtime 集成、CLI `sessions search`/`index`、execute-opencode@3 工具集）。

## 已知限制

见 [`docs/p1-report.md`](docs/p1-report.md) 的“已知限制”一节；要点：默认（`isolation: none`）下 `run_command` 只在工作区 cwd 运行并清理环境变量，会用 quote-aware 路径守卫尽力拒绝逃出工作区的相对路径、家目录和工作区外绝对路径（记 `tool.rejected`，允许 `/tmp`/`$TMPDIR` 与工作区内相对路径），但 **shell 不是安全沙箱**。启用 `isolation: container` 后命令在 Docker 容器内运行（workspace 挂载 `/workspace`、默认 `--network none`、非 root、cap-drop ALL、不传宿主环境变量），是真正的隔离边界；但它仍**不是完美沙箱**：容器内可读镜像自带的系统文件（如容器自己的 `/etc/passwd`）、workspace 内的一切文件仍然可见/可写（不要把 secrets 放进 workspace）、Docker daemon 本身是高权限服务、且为 opt-in（默认 `none` 保持兼容）。容器模式需要 Docker 与本地 `node:22` 镜像，缺失时默认报错或按 `fallback: local` 回退并记录原因。

其它尚未实现/边界：

- 小模型打分路由、harness 动态生成、Web UI 未做；run_command 隔离仅支持 Docker 容器后端（无 bwrap/namespace 后端）。
- TUI（全屏工作台与纯文本回退）已支持 runtime 逐工具审批（`onToolApproval`，仅 `edit_file`/`write_file`/`run_command` 等敏感工具；拒绝记 `tool.rejected` reason `user-denied` 并继续）；默认无任务级确认；普通 `run` 命令默认不传该回调，ACP 仍只在不可逆任务前确认。
- 价格/延迟反馈基于配置与本地 trace 估算：`pricing-override.yaml` 与 `nightDiscount` 需手工维护（`models refresh` 仅镜像 `models.yaml` 当前价格），观测延迟 p95 仅来自本地 trace、样本 ≥ 3 才覆盖静态值；`--max-usd` 护栏基于预估 + 实际累计，单次 run 仍可能超出预估。
- FakeModel 矩阵数据不是真实模型效果。
