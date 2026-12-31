# 本地密钥扫描与提交前防线（gitleaks）

本文件说明 LikeWater 的提交前密钥扫描、合成 fixture 白名单流程与失败处理。安全政策见 [`SECURITY.md`](../../SECURITY.md)，凭据泄露后的应急处置见 [`incident-response.md`](incident-response.md)。

> **push 之后的 CI secret-scan 不是第一道防线。** 密钥一旦进入提交/历史，就需要吊销轮换并清理历史；本地 pre-commit 钩子在 commit 之前拦截，CI 只作为兜底。

## 1. 安装（每个 clone 一次，不需要账号/网络）

前提：本机 `gitleaks` 在 `PATH` 上（`gitleaks version` 可执行；不在 `PATH` 时可用 `GITLEAKS_BIN=/path/to/gitleaks` 指定）。命令示例：

```sh
git config core.hooksPath .githooks
chmod +x .githooks/pre-commit scripts/secret-scan.mjs
```

- `.githooks/pre-commit` 调用 `node scripts/secret-scan.mjs staged`，使用仓库内 `.gitleaks.toml` 扫描 staged diff，并执行 `docs/selfdev/` 路径策略；不联网、不需要 pip、不需要安装 `pre-commit`。
- 如果没有安装/找不到 `gitleaks`，钩子会 **失败关闭**（阻止提交并提示安装），避免在未扫描的情况下提交。
- `.pre-commit-config.yaml` 仅作为可选兼容（使用 pre-commit.com 的开发者可以 `pre-commit install`），本地钩子不依赖它。
- 取消本地钩子：`git config --unset core.hooksPath`（不推荐；仍可手工运行下面的命令）。

## 2. 执行

```sh
# 扫描 staged diff（pre-commit 钩子执行的同一命令）
node scripts/secret-scan.mjs staged
pnpm secret-scan:staged

# 扫描当前树（使用 .gitleaks.toml，密钥输出已 redact）
node scripts/secret-scan.mjs tree
pnpm secret-scan

# 扫描完整 git 历史（使用 .gitleaks.toml，密钥输出已 redact）
node scripts/secret-scan.mjs history
pnpm secret-scan:history

# 等价的手工 gitleaks 命令（注意始终加 --redact）
gitleaks git --pre-commit --staged --config .gitleaks.toml --redact --no-banner .
gitleaks dir . --config .gitleaks.toml --redact --no-banner
gitleaks git . --config .gitleaks.toml --redact --no-banner
```

`scripts/secret-scan.mjs` 把 gitleaks 报告写到临时文件并只输出**脱敏摘要**（文件、行号、规则名），不回显完整密钥。

## 3. `docs/selfdev/` 与原始运行产物路径策略

提交前钩子同时运行路径策略（与 `git add -f` 无关，进入 staged 索引就会被拒）：

- `docs/selfdev/` 只允许直接位于该目录下的 `YYYY-MM-DD.md`（或 `YYYY-MM-DD-<简短后缀>.md` 的脱敏每日汇总）。
- 任意位置的 `session.json`、`trace.jsonl`、`result.json` 一律拒绝。
- `task.yaml` 只允许位于 `tasksets/`（任务集 fixture）；其他位置的 `task.yaml` 一律拒绝。

不依赖钩子手工检查：

```sh
git ls-files docs/selfdev
node scripts/secret-scan.mjs check-paths docs/selfdev/2026-12-30/session.json
```

## 4. 白名单（只允许明确合成的 fixture）

`.gitleaks.toml` 不再按目录（`tests/.*`、`packages/.*/test/.*`、`examples/.*`、`samples/.*`）放行；仓库内任何目录出现未登记的密钥都会被扫描发现。白名单的优先级从窄到宽：

1. **首选：改用明显占位符**，例如 `sk-example-...`、`replace-with-...`、`<your-token>`；不需要改扫描配置。
2. **行内 allow**：仅对已审核的合成测试字符串，在**同一行**末尾加 `// gitleaks:allow`（或 `# gitleaks:allow`），并写清注释说明它是合成值；示例见 `packages/core/test/handoff.test.ts` 的 redaction 断言。注意 `gitleaks:allow` 只作用于当前行，不会放行文件其他行或整个目录。
3. **精确 regex（合成值本身）**：在 `.gitleaks.toml` 的 `regexes` 中只登记那个确切的合成值/hash（例如 cassette fixture 的请求哈希），不要写 `sk-.*` 之类宽泛模式，也不要加 `paths` 目录豁免。
4. **历史指纹（`.gitleaksignore`）**：只用于无法改写的既有历史提交命中，写完整指纹 `<commit>:<path>:<rule>:<line>` 并加审核注释；`.gitleaksignore` 不会放行当前树的新增内容（新增密钥仍需上面的行内 allow 或精确值登记）。

安全地新增一个合成 fixture 例外的步骤：

1. 确认该值确实是**合成的、不是真实/曾经真实使用的凭据**（必要时按 `incident-response.md` 先处理真实泄露；不要为了绕过扫描把真实 key 提交进去）。
2. 优先改成占位符；确需保留密钥形状用于测试时，在同一行加 `gitleaks:allow` 并写明注释。
3. 若是不可改动的 fixture 数据（例如 cassette hash），在 `.gitleaks.toml` 增加**该值本身**的精确 regex，并注明 fixture 路径与原因。
4. 运行 `gitleaks dir . --config .gitleaks.toml --redact --no-banner`、`gitleaks git . --config .gitleaks.toml --redact --no-banner` 与 `node scripts/secret-scan.mjs staged` 验证：现有合成假值不误报，同目录新增未登记 `sk-...` 仍会被发现。
5. 在提交说明里写明"合成 fixture 例外"及原因，便于评审；不要放开整个目录。

## 5. 失败处理

- **钩子报 `potential leak(s) found`**，输出类似：
  ```text
  secret scan failed (staged): 1 potential leak(s) found (values redacted):
    - path/to/file.ts:12 rule=generic-api-key
  ```
  - 如果是真实凭据：不要 commit/push；先按 [`incident-response.md`](incident-response.md) 在 provider 侧吊销/轮换，再移除它并检查是否已进入其他提交/副本。仅删除文件或改写历史不能替代轮换。
  - 如果是合成 fixture：按第 4 节收窄处理（占位符 / 同行 `gitleaks:allow` / 精确值登记）。
  - 然后重新 `git add` 并 `git commit`；也可先 `git rm --cached <path>` 取消 staged。
- **钩子报 `path policy failed`**：说明 staged 索引里有 `docs/selfdev/` 原始产物或散落的 `session.json`/`trace.jsonl`/`task.yaml`/`result.json`；用 `git rm --cached -- <path>` 移出索引，把原始归档放在仓库外或本地忽略目录（如 `var/selfdev-archive/`、`/tmp/opencode/`）。
- **`gitleaks command not found`**：安装 gitleaks（>= 8.x）到 `PATH`，或 `export GITLEAKS_BIN=/path/to/gitleaks` 后重试。
- **`gitleaks git` 在完整历史有命中**：先区分真实凭据与合成 fixture；真实凭据按 runbook 轮换并清理；合成历史命中按第 4 节加入审核后的 `.gitleaksignore` 指纹，不要加目录级白名单。
- 紧急且明确不需要本地钩子时（例如仅本地临时分支）：仅在确认 staged 内容安全后使用 `git commit --no-verify`；该提交仍会在 push/PR 时被 CI `secret-scan` 检查。

## 6. CI 兜底

`.github/workflows/secret-scan.yml` 保留 `push`（main）与 `pull_request` 的 gitleaks-action，并继续使用 `.gitleaks.toml`。CI 只扫描已推送/PR 内容，是兜底而不是第一道防线；请所有人安装本地钩子。

CI 中的 action 固定到 40 位 commit SHA 并带行尾版本注释，checkout 使用 `persist-credentials: false`，顶层权限保持 `contents: read`。SHA 升级流程、Dependabot PR 处理与依赖漏洞审计见 [`dependency-audit.md`](dependency-audit.md)。
