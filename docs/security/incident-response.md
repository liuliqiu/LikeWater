# API key / 凭据泄露应急 Runbook

本文件是 LikeWater 发现凭据（API key、A2A token、`.env` / `credentials.env` 内容）泄露后的权威处置手册，与公开安全政策 [`SECURITY.md`](../../SECURITY.md) 配合使用。SelfLoop 等下游项目可复用同一顺序与清单。

> **核心原则：先止血（在 provider 侧吊销/轮换），再查滥用，最后清理历史与副本。**
> 只删文件、删 commit、改写历史或压成新提交 **都不能** 让泄露的 key 失效；不要把“已删除 commit”当成已解决。

## 角色与记录约定

- **事件 owner（Incident Commander）**：`<owner-name>`（负责决定顺序、对外沟通、最终确认关闭；可由维护者轮值）。
- **执行人**：`<operator-name>`（在 provider 控制台执行吊销/轮换、扫描与清理）。
- **记录方式**：只记录 key 的**末四位或摘要/指纹**（例如 `末四位 7f3a` 或 `sha256:<12位>`），**绝不**在 issue、聊天、文档、提交信息或工单里复述完整 secret。
- **沟通纪律**：轮换完成前不要公开泄露细节、复现步骤或受影响范围；需要通知协作者时只给最小信息（哪个 env 名、何时轮换、需要做什么）。

时间线模板（脱敏后写入复盘）：

| 时间（UTC） | 事件 / 动作 | 执行人 | 证据（指纹/链接，不含 secret） |
| --- | --- | --- | --- |
| `<YYYY-MM-DDTHH:MMZ>` | 发现泄露（来源：<扫描/日志/外部报告>） | `<operator>` | `末四位 7f3a` |
| | 开始吊销/轮换 | | |
| | 旧 key 失效确认 | | |
| | 清理与扫描完成 | | |

## 1. 先止血：立即吊销 / 轮换

不要等清理完成，也不要先提交“删除敏感文件”的 commit。按顺序执行：

1. **API key（模型 provider）**：登录对应 provider 控制台，找到暴露的 key 并**吊销/删除**，再创建新 key；更新本地凭据来源。
   - 涉及环境变量名（`models.yaml` 只存变量名）：`ALIYUN_TP_API_KEY`、`DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`、`LW_API_KEY` 或自定义 `apiKeyEnv`。
   - 常见密钥位置：`.env`、`.likewater/.env`、`--config <file>`、个人配置 `$XDG_CONFIG_HOME/likewater/credentials.env`（Windows `%APPDATA%\likewater\credentials.env`）、CI secrets、shell profile/历史。
2. **A2A token / API key**：立即替换 `A2A_TOKEN`、`A2A_API_KEY`（或其他 `handoff.yaml` 中 `auth.tokenEnv` / `auth.apiKeyEnv` 引用的变量），并在远程 agent 侧吊销旧 token；确认没有无鉴权回退。
3. **本机/文件凭据**：如果泄露的是 `credentials.env`、`.env`、私钥、cookie 或带 token 的 URL，同样先吊销/轮换，并假设该凭据已被复制到其他位置——同步检查 shell 历史（`~/.bash_history`、`~/.zsh_history`）、trace/session、日志、备份与同步盘。
4. **不要先做**：不要先公开细节、不要先 push 清理提交、不要先在公开 issue 讨论；`git rm`/amend/force-push 都不是止血措施。

凭据文件权限与位置复核（示例，不含真实值）：

```sh
# 目录 0700、credentials.env 0600；如缺权限可重新运行 config init 校正
likewater config init
stat -c '%a %n' "${XDG_CONFIG_HOME:-$HOME/.config}/likewater" \
  "${XDG_CONFIG_HOME:-$HOME/.config}/likewater/credentials.env" 2>/dev/null || true
```

更新新 key（占位符示例）：

```sh
# 方式 A：直接更新个人凭据文件（保持 0600）
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
# 编辑 "${XDG_CONFIG_HOME}/likewater/credentials.env"，替换为新的测试/生产 key：
# ALIYUN_TP_API_KEY=sk-example-<new-key>
chmod 600 "${XDG_CONFIG_HOME}/likewater/credentials.env"

# 方式 B：显式 env 文件（--config），确保该文件不在仓库内且被 .gitignore/权限保护
# ALIYUN_TP_API_KEY=sk-example-<new-key>
chmod 600 ./secrets.env
likewater --config ./secrets.env models list
```

## 2. 查滥用：确认影响范围

在轮换的同时或之后立即检查（记录指纹与结论，不记录完整 secret）：

- **Provider 控制台**：用量、账单、调用记录、异常模型/时间/来源 IP、是否有新建 key 或权限变更。
- **本地 trace / 日志**：检查 `traces/`、`runs/`、`$LW_HOME/sessions/`（默认 `~/.likewater/sessions/`）、`results/` 与后台 `run.log` 是否有异常调用、401/403 激增、未知目标或带凭据的输出。
- **凭据文件是否仍在仓库/备份中**：确认 `.env`、`.likewater/.env`、`credentials.env`、`secrets.env` 是否被提交、复制到 CI Artifact、备份、同步盘或文档；用文件名与指纹搜索，不要把内容贴到任何地方。
- **痕迹扩大面**：shell 历史、`~/.netrc`、编辑历史、剪贴板/截图、issue/PR 评论、聊天记录。

只读排查模板（占位符；输出只保留末四位/指纹）：

```sh
# 1) 工作区与 Git 跟踪文件中是否出现疑似凭据文件名（不打印内容）
git ls-files | grep -Ei '(^|/)(\.env|credentials\.env|secrets\.env)$' || true

# 2) 仅查看被忽略但存在于本地的凭据文件（不打印内容）
find . -maxdepth 3 -name '.env' -o -name 'credentials.env' 2>/dev/null || true

# 3) 在本地 trace/session 中搜索疑似 key 前缀，但只输出文件名与指纹（示例前缀：sk-example-）
grep -RIl 'sk-example-' traces runs "${LW_HOME:-$HOME/.likewater}/sessions" 2>/dev/null || true

# 4) 记录指纹（示例；不要输出完整字符串）
# printf '%s' '<exposed-secret>' | shasum -a 256 | cut -c1-12
```

> 注意：`grep` 结果本身可能含敏感行，只保留文件名/计数；不要把完整输出粘到 issue。`printf` 示例中的 `<exposed-secret>` 只在你信任的本地终端使用，不要写入文件或历史。

## 3. 清范围：确认已轮换后再清理

**只有确认旧 key 已吊销/不可用、新 key 已生效后**，才开始清理副本与历史。

清理清单：

- **工作区**：删除本地 `.env`、`.likewater/.env`、`secrets.env` 等含旧 secret 的副本（如仍需要配置，用新值重建）；检查被忽略目录（`runs/`、`traces/`、`results/`、`data/`、`$LW_HOME`）中的敏感副本与旧 workspace 快照。
- **Git 历史、分支、tag**：不仅是当前 `HEAD`，还要检查其他分支、tag、stash、reflog 与已推送历史。需要改写历史时使用 `git filter-repo`（不要用已弃用的 `filter-branch`），并先在本地备份/协调。
- **CI 日志与 Artifact**：删除含旧 secret 的构建日志、测试日志、Artifact、缓存与上传的报告；轮换暴露的 CI secrets。
- **文档、issue/PR、自开发归档和生成摘要**：清理被写入的 key 痕迹；`docs/selfdev/` 只保留脱敏后的 `YYYY-MM-DD.md`，不得含原始 session/trace/日志。
- **备份与外部副本**：本地备份、云同步、磁盘镜像、聊天/工单附件；如无法清理，至少确保旧凭据已吊销。
- **通知协作者**：如果含 secret 的提交/分支/tag 已推送，需通知协作者停止使用旧凭据，并在窗口期后拉取改写后的历史（只给最小必要信息，公开前先完成轮换）。

命令模板（占位符，按需调整；先读后跑）：

```sh
# 检查所有 ref 中是否仍含旧 secret 指纹（先确认替换后的新值不在仓库内）
git grep -I -n '<fingerprint-or-last4>' $(git rev-list --all) -- 2>/dev/null | head || true

# 使用 git-filter-repo 清理单个文件/字符串（示例占位符；会改写历史，需先备份并 force-push）
# git filter-repo --path <path/to/secret-file> --invert-paths
# git filter-repo --replace-text <(printf '%s==>REMOVED\n' '<exposed-secret>')

# 清理后强制推送（仅在与协作者协调后）：
# git push --force-with-lease origin <branch>
# git push --force --tags origin
```

> `git filter-repo` 需要本地安装；本仓库不新增依赖、不联网。清理历史前先确认旧 key 已在 provider 侧失效。

## 4. 恢复与验证

清理完成后逐项验证并记录（证据只写指纹/结果，不写 secret）：

- [ ] **旧 key 不可用**：用旧 key 向 provider 发一个最小请求应返回 401/403（或 provider 控制台显示已吊销）；不要用真实业务任务验证。
- [ ] **新 key 可用**：更新凭据后运行只读检查，例如 `likewater --config <file> models list`（或 `likewater models list`）确认目标模型 `ready` 且 `source` 指向预期来源。
- [ ] **A2A 目标**：新 `A2A_TOKEN` / `A2A_API_KEY` 可用，旧 token 在远程侧失效；无鉴权回退被拒。
- [ ] **重启相关进程**：重启仍持有旧环境变量的 shell、后台会话（`likewater ps`）、TUI/ACP 进程、CI runner 或长期运行的服务；仅改文件不会更新已启动进程的环境。
- [ ] **重新生成或删除旧敏感副本**：必要时删除/重建旧 trace、session、workspace 快照、后台 `run.log`、`$LW_HOME` 下会话索引缓存；确认 `docs/selfdev/` 与 `results/` 不含敏感内容。
- [ ] **Secret scan 通过**：本地 `gitleaks` / `.githooks/pre-commit`（见 [`secret-scan.md`](secret-scan.md)）与 CI secret-scan 无真实命中（合成 fixture 只做精确例外，不按目录放行，也不关闭扫描）。

```sh
# 本地 secret scan（命令名称/版本因本地安装而异；示例）
gitleaks git . --config .gitleaks.toml --redact --no-banner
# 或扫描工作区（无 git 历史时）：
gitleaks dir . --config .gitleaks.toml --redact --no-banner

# 凭据状态（不打印 key）
likewater models list

# 旧 key 失效的最小检查（占位符；期望 401/403，不记录响应中的敏感信息）
# curl -sS -o /dev/null -w '%{http_code}\n' \
#   -H "Authorization: Bearer sk-example-<old-key>" \
#   "https://<provider-endpoint>/v1/models"
```

- [ ] **写复盘**：记录发现方式、暴露窗口、影响（用量/账单）、执行顺序、清理范围、验证结果、仍缺的自动化与后续动作；只写脱敏信息与关键指纹。

关闭事件的最低条件：旧凭据已吊销且新凭据可用；滥用检查无未解释的异常（或已记录并跟进）；范围清理与 secret scan 通过；复盘完成并指定后续 owner（`<owner-name>`）。

## 5. 纸面演练（测试 key，合成数据）

> 目的：验证流程顺序与清单完整性，不涉及真实凭据、真实 provider、联网或真实服务地址。以下 key/token 均为合成占位符。

**演练场景**：假设某次本地测试误将 `ALIYUN_TP_API_KEY=sk-example-<synthetic-...-7f3a>` 写入仓库根 `.env`，并被一个临时分支推送到远端；同时 `A2A_TOKEN=replace-with-remote-agent-token` 被粘贴到某次测试日志。发现来源为本地 secret scan 报告（合成命中）。演练日期：`<YYYY-MM-DD>`；owner：`<owner-name>`。

| 阶段 | 演练动作（纸面） | 预期结果 | 实际记录（合成） |
| --- | --- | --- | --- |
| 0. 发现 | 收到 secret scan 合成告警；只记录 `ALIYUN_TP_API_KEY` 末四位 `7f3a`、`A2A_TOKEN` 指纹 `sha256:demo-a2a` | 不公开细节、不贴完整值 | 告警含指纹，无完整 secret |
| 1. 先止血 | 在 provider 控制台吊销 `sk-example-...-7f3a`，创建新 key；在远程 agent 侧吊销旧 `A2A_TOKEN` 并替换新值；更新本地 `credentials.env`（0600） | 轮换先于任何 git 清理；旧 key 立即失效 | 旧 key 状态=已吊销；新 key 写入 `credentials.env` |
| 2. 查滥用 | 检查 provider 用量/账单/调用记录；只读 grep 本地 `traces/`、`runs/`、`$LW_HOME/sessions/`；检查 `.env` 是否在 `git ls-files` 与备份中 | 发现异常调用则记录时间窗与指纹；不输出完整行 | 用量仅合成测试 1 次；无异常调用；`.env` 出现在临时分支 |
| 3. 清范围 | 确认旧 key 失效后删除工作区 `.env`；用 `git filter-repo` 从本地历史移除该文件；检查分支/tag/CI 日志/Artifact/`docs/selfdev/`/备份；通知协作者 | 轮换确认后才清理；已推送历史通知到位 | 历史改写完成；CI 日志删除；协作者已通知 |
| 4. 恢复验证 | 旧 key 最小请求返回 401；`likewater models list` 显示新来源 `ready`；重启后台会话/进程；`gitleaks git . --config .gitleaks.toml` 通过；写复盘 | 旧 key 不可用、新 key 可用、扫描通过、复盘完成 | 旧 key 401；新 key `ready`；扫描 0 真实命中；复盘已归档 |

演练结论：流程顺序正确（轮换 → 查滥用 → 清理 → 验证），但下列步骤目前仍依赖人工判断/手工命令，缺少自动化（后续可开 issue，不在本次文档变更范围）：

- **泄露检测到告警**：本地 commit 阶段已可通过 `.githooks/pre-commit`（`scripts/secret-scan.mjs`，见 [`secret-scan.md`](secret-scan.md)）阻止带密钥的提交；但需每个 clone 手工执行 `git config core.hooksPath .githooks`，未安装钩子或使用 `--no-verify` 时仍依赖 push/PR 的 CI gitleaks secret-scan 兜底。
- **provider 侧吊销/轮换**：无统一 API/控制台自动化，需人工逐个 provider（模型 provider 与 A2A 远端）操作。
- **滥用排查**：没有自动汇总 provider 用量/账单与本地 trace/session 异常调用的脚本；`grep` 仅按已知前缀，未统一“只输出指纹/文件名”的安全搜索工具。
- **清理范围**：Git 历史改写（`git filter-repo`）与分支/tag/CI Artifact 清理需人工协调与强制推送；无自动生成“受影响 ref/副本”清单的检查。
- **凭据与进程恢复**：无自动检测“哪些后台会话/进程仍持有旧环境变量”并重启的机制；`credentials.env` 权限仅靠 `config init` 校正，无持续监控。
- **验证闭环**：旧 key 失效验证与 secret scan 依赖人工执行命令；没有事件复盘模板生成器或关闭条件 checklist 的自动校验。
