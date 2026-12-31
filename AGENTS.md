# AGENTS.md

本文件约束所有参与 LikeWater 仓库的开发者与 AI Agent。开始工作前必须阅读；与相关设计文档冲突时，先修正本文件并同步文档。

## 1. 项目定位

LikeWater（若水）是模型感知型 Agent：按模型能力与任务情境匹配约束强度（harness）、路由与协作方式。当前实现 P1 闭环（估计 → 分派 → 执行 → 校验 → 复盘 → 评分/校准），并包含 CLI/TUI 会话、本地会话搜索、ACP、上下文压缩、成本/延迟反馈和 Docker 命令隔离等能力。

- 技术栈：TypeScript strict ESM、pnpm workspace、zod、vitest、Biome；Node >= 22.19。
- 详细架构、命令与配置见 `README.md` 和 `docs/`。
- 运行数据与配置：`runs/`、`traces/`、`results/`、`data/*`（除 `data/public-benchmarks/`）已被忽略；`.env` 与本地凭据绝不提交。

## 2. 核心原则

1. **设计/契约优先**：新功能或行为变更先同步 `docs/` 与 `README.md`（适用时），再实现；不要静默改变 CLI/配置/公开输出契约。
2. **一个变更内闭环**：实现、测试、文档和相关配置在同一次提交序列中完成。
3. **先估计再分派**：LikeWater 的任务应记录估算、实际 turns/tokens/费用/耗时与验收结果；规则估算可能严重低估，预算要给失败尝试和返工留余量。
4. **不改无关项目**：除非任务明确要求，不修改其他仓库、服务器运行数据或磁盘配置。
5. **默认安全**：`.env`、密钥、token、个人数据、运行产物不进 Git；任务 fixture 排除 `.env` 等秘密文件。

## 3. 常用命令

```bash
pnpm install
pnpm build
pnpm -r test
pnpm exec tsc --noEmit -p tsconfig.json
pnpm lint                 # biome check .
pnpm exec biome format --write .
pnpm verify               # build + tests + tsc + lint
```

新增功能必须带测试（成功与失败路径），提交前至少跑构建、测试和 biome；能跑 `pnpm verify` 时优先跑完整验证。

## 4. 目录概览

```text
packages/
  core/      # schema、trace、tools、verifier、runtime
  models/    # adapter、FakeAdapter、AiSdkAdapter、Cassette、models.yaml
  harness/   # HarnessSpec、compiler、library
  meta/      # estimator、router、reporter、scoring、calibration
  eval/      # taskset、matrix runner、report
  cli/       # likewater CLI / REPL / TUI / ACP
docs/        # 设计、方案、报告与脱敏后的 selfdev 汇总
harnesses/   # 执行模板
models/      # 模型配置（只保存 env 变量名，不保存 key）
tasksets/    # 评测任务
tests/       # 单测、集成、fixture/cassette
runs/ traces/ results/ data/  # 本地运行产物（忽略）
```

## 5. Git 与提交

- 主分支 `main`；使用 Conventional Commits（`feat:`、`fix:`、`docs:`、`test:`、`refactor:`、`chore:`）。
- 一个提交做一件事；文档、实现与测试尽量在同一提交序列闭合。
- 不提交 `node_modules/`、`dist/`、缓存、日志、数据库、`runs/`、`traces/`、`results/`、`data/*` 运行产物或任何密钥。
- 不提交 `docs/selfdev/` 下原始运行产物（见第 6 节）。

## 6. 文档、自开发归档与敏感信息规范

> 本节为强制规则；原始 session/trace 信息极难脱敏，一律不得进入 Git。

### 6.1 文档提交边界

- `docs/` 只提交设计、方案、报告、ADR/决策记录和人工整理的总结。
- **禁止提交原始运行产物**：对话/session、trace、完整工具输出、环境变量 dump、日志、数据库、备份和缓存。
- `docs/selfdev/` **只允许**保留人工整理、已脱敏的每日汇总 `YYYY-MM-DD.md`。
- 禁止提交 `docs/selfdev/` 下的子目录及任何原始任务归档文件，包括但不限于：
  - `session.json`、`trace.jsonl`、`task.yaml`、`result.json`
  - 其他 `*.json` / `*.jsonl` / `*.yaml` / `*.yml` / `*.log` 运行文件
- 原始运行记录只保存在本地忽略目录（如 `var/selfdev-archive/`）、`/tmp/opencode/` 或仓库外私有归档，不进入 Git。

### 6.2 禁止提交真实凭据

严禁提交或粘贴到文档/提交信息/截图中的内容：

- API key、GitHub PAT、Bearer token、登录密码、CSRF/session token、cookie、私钥、证书、SSH 密钥
- `.env` 或任何本地 secret 配置文件内容
- 带凭据的 URL、`Authorization` 请求头、带 token 的 curl 命令或日志
- 真实账号、邮箱、服务器登录信息、个人健康/运动数据

示例与 fixture 必须使用明显的占位符或合成假值，例如 `sk-example-...`、`<your-token>`、`Bearer <token>`、`<user>@<server>`。

### 6.3 禁止提交个人/内部敏感信息

- 真实服务器 IP、SSH 用户名/目标、内网地址、生产 URL
- 个人绝对路径（例如 `/home/<user>/...`）；统一使用 `~/...` 或相对路径
- 个人文件名、账号、私人数据等
- 文档示例统一使用占位符：`<server>`、`<user>`、`~/code/<repo>`、`example.com`
- 截图、图片、附件提交前确认不含个人信息、token、内部页面或 EXIF 定位信息

### 6.4 自开发/夜间任务归档规范

夜间任务在仓库内只允许沉淀以下信息：

- issue 编号、标题和范围摘要
- commit hash 与变更摘要
- 独立验收结论、测试数量、验证命令/结果摘要
- 花费、耗时、返工次数、遗留缺口
- 必要的脱敏后结论说明

禁止把完整 `session.json`、`trace.jsonl`、`task.yaml`、`result.json`、工具调用原始输出或环境变量输出复制进 `docs/selfdev/` 或任何 Git 跟踪文件。

### 6.5 提交前检查

> **push 之后的 CI 不是第一道防线。** 本地 pre-commit 钩子负责在 commit 之前拦截密钥与原始运行产物；CI secret-scan 只作兜底。

0. 每个 clone 安装一次本地钩子（不需账号/网络，需要 `gitleaks` 在 `PATH`，否则可用 `GITLEAKS_BIN` 指定）：

   ```sh
   git config core.hooksPath .githooks
   chmod +x .githooks/pre-commit scripts/secret-scan.mjs
   ```
1. `git status --ignored`：确认没有将 `docs/selfdev/*/`、`runs/`、`traces/`、`results/`、`var/`、`.env`、token、日志、缓存加入索引。
2. `git diff --cached`：逐项检查是否含密钥、个人路径、服务器 IP、内部地址或原始日志。
3. 运行 secret scan（钩子会在 commit 时自动运行；也可手工执行）：

   ```sh
   node scripts/secret-scan.mjs staged   # 或 pnpm secret-scan:staged
   node scripts/secret-scan.mjs tree     # 或 pnpm secret-scan
   node scripts/secret-scan.mjs history  # 或 pnpm secret-scan:history
   # 等价手工命令（务必 --redact）
   gitleaks git --pre-commit --staged --config .gitleaks.toml --redact --no-banner .
   ```

   不得有真实命中。**如何安全地加一个合成 fixture 例外**（细则见 [`docs/security/secret-scan.md`](docs/security/secret-scan.md)）：
   - 首选改成明显占位符（`sk-example-...`、`replace-with-...`、`<your-token>`）；
   - 必须保留密钥形状用于测试时，只在**同一行**加 `// gitleaks:allow`（或 `# gitleaks:allow`）并注释说明是合成值；
   - 不可改动的 fixture 数据（如 cassette hash）才在 `.gitleaks.toml` 登记**该值本身**的精确 regex，或在 `.gitleaksignore` 加审核过的完整指纹；
   - **禁止**恢复整目录白名单（`tests/.*`、`packages/.*/test/.*`、`examples/.*`、`samples/.*`）或 `sk-.*` 类宽泛豁免；加完例外后重新跑 tree/history/staged 扫描，并确认同目录新增未登记 `sk-...` 仍会被发现。
4. `git ls-files docs/selfdev` 应只列出 `YYYY-MM-DD.md`；`docs/selfdev/<day>/session.json`、`trace.jsonl`、`task.yaml`、`result.json` 等原始产物即使 `git add -f` 也会被钩子拒绝，应放在仓库外或本地忽略目录。`task.yaml` 只允许出现在 `tasksets/`。
5. 确认没有把测试日志、备份、数据库、依赖目录等带入提交。
6. 阅读公开安全政策 [`SECURITY.md`](SECURITY.md)（支持版本、私下报告渠道、不要提交真实 key/个人数据、配置与信任边界）；提交前确认没有引导把漏洞细节或真实 key 发到公开 issue。
7. 发现任何凭据泄露（API key、A2A token、`.env`/`credentials.env`、trace/session 等）时，按 [`docs/security/incident-response.md`](docs/security/incident-response.md) 处理：**先在 provider 侧吊销/轮换**，再查滥用，最后清理范围；不要先删文件或提交。

## 7. 完成定义（DoD）

- [ ] 对应文档/README 已更新且与实现一致。
- [ ] 测试覆盖成功与失败路径。
- [ ] 构建、测试、类型检查、biome 通过（或明确记录无法运行的既有原因）。
- [ ] 无运行数据、原始 session/trace、密钥、个人敏感信息进入提交。
- [ ] `docs/selfdev/` 仅含脱敏后的 `YYYY-MM-DD.md` 汇总。
- [ ] secret scan 通过。

## 8. 明确禁止

- 未设计就新增或修改公开契约（CLI/API/配置/输出格式）。
- 提交 `.env`、密钥、token、个人数据、原始运行产物或完整工具输出。
- 在日志/文档中打印环境变量全量、密钥、令牌。
- 为了让测试通过而关闭类型检查/lint、删除断言或跳过失败测试（除非记录原因并开 issue）。
- 直接操作无关仓库、服务器运行数据或磁盘配置。
