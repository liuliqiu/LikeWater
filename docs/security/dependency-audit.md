# CI Action 固定与依赖漏洞审计

本文件说明 LikeWater 的 CI 供应链防线：第三方 GitHub Actions 的 SHA 固定与升级方式、Dependabot PR 的处理方式、生产依赖漏洞审计（`pnpm audit`）与临时例外的流程。安全政策见 [`SECURITY.md`](../../SECURITY.md)，密钥扫描见 [`secret-scan.md`](secret-scan.md)。

## 1. 第三方 Action 固定到完整 SHA

`.github/workflows/` 中所有第三方 action 必须固定到 **40 位完整 commit SHA**，并在行尾用注释保留版本（例如 `# v4.4.0`）。禁止使用可变的 `@vN` / `@vN.x` tag（tag 可被上游重新指向，等于信任上游随时改代码）。

当前固定的 action（2026-12-31 解析）：

| Action | 版本 | Commit SHA |
| --- | --- | --- |
| `actions/checkout` | `v4.4.0` | `11d5960a326750d5838078e36cf38b85af677262` |
| `gitleaks/gitleaks-action` | `v2.3.9` | `ff98106e4c7b2bc287b24eaf42907196329070c7` |
| `pnpm/action-setup` | `v4.4.0` | `fc06bc1257f339d1d5d8b3a19a8cae5388b55320` |
| `actions/setup-node` | `v4.4.0` | `49933ea5288caeca8642d1e84afbd3f7d6820020` |
| `actions/upload-artifact` | `v4.6.2` | `ea165f8d65b6e75b540449e92b4886f43607fa02` |

### 升级方式（升级走 PR，不在 main 直接改）

1. 先确认上游版本 tag 对应的**真实 commit**（不要手写/猜测 SHA）：

   ```sh
   # 方式 A：git ls-remote（推荐，需网络）
   git ls-remote https://github.com/actions/checkout.git 'refs/tags/v4.4.0' 'refs/tags/v4.4.0^{}'
   # 带 ^{} 的那一行（若存在）才是 tag 指向的 commit；只有一行时取该行。

   # 方式 B：gh api
   gh api repos/actions/checkout/git/ref/tags/v4.4.0 --jq .object
   # 若 .object.type == "tag"（annotated tag），再解析：
   gh api repos/actions/checkout/git/tags/<sha> --jq .object.sha
   ```

2. 把 workflow 里的 SHA 换成该 40 位 commit，同时更新行尾 `# vX.Y.Z` 注释。
3. 检查该版本的 release notes / diff（尤其权限、inputs、运行镜像变更）。
4. 通过 PR 评审并跑完 CI（`secret-scan`、`dependency-audit`、`pnpm verify`）后再合入。
5. 不要用 `@v4`、`@main` 或分支名；Dependabot 的 github-actions PR 会保持 SHA 形式。

### 权限最小化

- workflow 顶层保持 `permissions: contents: read`；安全扫描与依赖审计 job 不需要写权限。
- 不需要写凭据的 `actions/checkout` 必须加 `persist-credentials: false`（避免 `GITHUB_TOKEN` 留在 `.git/config` 被后续步骤/脚本读取）。
- 不要在 workflow 中加 `pull_request_target` 或把 secrets 暴露给 fork PR。

## 2. Dependabot 配置与 PR 处理

`.github/dependabot.yml` 覆盖：

- `github-actions`：每周一 03:00 UTC，`minor`/`patch` 合并为一个分组 PR，限额 5。
- `npm`：每周一 03:00 UTC，`minor`/`patch` 分组，`major` 单独分组；限额 5。

**不配置自动合并**（尤其大版本必须人工评审）。处理流程：

1. 看 PR 的版本跨度与 changelog；`major` PR 单独评审，不在本 issue 范围自动升级。
2. 等 CI 全绿：`pnpm verify`、`secret-scan`、`dependency-audit`；`pnpm-lock.yaml` 变更需一起提交。
3. `github-actions` 分组 PR：确认仍是 40 位 SHA + 行尾版本注释，确认没有新增不必要的权限或 `pull_request_target`。
4. 若 PR 引入新的 high/critical 漏洞或破坏测试：不要合并；在 PR 中记录原因，可关闭并等上游修复，或改为只升级安全版本。
5. 合并后本地 `pnpm install --frozen-lockfile && pnpm verify` 复核。

## 3. 生产依赖漏洞审计

### 本地运行

```sh
# 直接审计（high/critical 时 pnpm 返回非零）
pnpm audit --prod --audit-level high

# 推荐：生成可读 Markdown 报告、应用限时例外、high/critical 失败
node scripts/dep-audit.mjs --out dependency-audit-report.md --audit-level high
# 等价 npm script
pnpm audit:prod
```

`scripts/dep-audit.mjs` 行为：

- 运行 `pnpm audit --prod --json`（只审计 production/optional 依赖），解析 advisory。
- 生成可读 Markdown 报告（严重级别、包名、GHSA、标题、受影响版本、修复版本、处理状态）；`--out` 写入文件，CI 作为 artifact 上传（保留 30 天）。
- **severity >= `--audit-level`（默认 `high`，即 high/critical）时退出码非 0**；low/moderate 不阻塞但会列出供分诊。
- 审计 JSON 无法获取/解析或 metadata 报告有漏洞但缺少详情时也失败（fail closed）。
- 例外文件损坏/缺 reason/缺到期日/日期格式错误时失败并列出原因。

### CI / 定时任务

`.github/workflows/dependency-audit.yml` 在 `push`（main）、`pull_request`、每周一 03:15 UTC 的 `schedule` 以及 `workflow_dispatch` 运行：

1. checkout（`persist-credentials: false`），安装 pnpm 与 Node 22，`pnpm install --frozen-lockfile`。
2. `node scripts/dep-audit.mjs --out dependency-audit-report.md --audit-level high`。
3. `if: always()` 上传 `dependency-audit-report.md` artifact，即使审计失败也能读取报告。

workflow 顶层 `permissions: contents: read`，不需要写权限。定时任务失败时在 Actions 页面打开对应 run，下载 `dependency-audit-report` 分诊。

## 4. 依赖漏洞分诊与临时例外

分诊顺序：

1. **确认影响**：`pnpm why <package>` 看它是否在 production 依赖链、是否真正可达；只出现在 devDependencies 的漏洞不会触发 `--prod` 审计，但仍建议在常规升级中处理。
2. **优先修复**：
   - 补丁/小版本：`pnpm update <package>` 或在 `pnpm-workspace.yaml` 用 `overrides` 锁到已修复版本，更新 `pnpm-lock.yaml`，跑 `pnpm verify`。
   - 无修复版本：评估替换依赖或移除功能；高/严重漏洞不得长期保留。
3. **临时例外（仅限无法立即修复的情况）**：在 `.github/dependency-audit-exceptions.json` 添加**精确条目**：

   ```json
   {
     "exceptions": [
       {
         "id": "GHSA-xxxx-xxxx-xxxx",
         "package": "example-pkg",
         "severity": "high",
         "reason": "仅用于构建期；上游修复 PR 已合并，等待发布（跟踪 issue #NN）",
         "expires": "2027-01-31"
       }
     ]
   }
   ```

   规则：
   - 必须写明 `id`（GHSA）、非空 `reason`、`expires`（`YYYY-MM-DD`）；可选 `package`/`severity` 进一步收窄匹配。
   - **不得全局静默**（不能忽略所有 high、不能只写 `*`）；例外只能按 GHSA 精确匹配。
   - 过期后自动失效：该 advisory 重新计入失败，报告会列在 `Expired exceptions (not applied)`。未匹配任何 advisory 的例外列在 `Unused exceptions`，应清理。
   - 到期前必须修复或续期并重新评审（续期需更新 reason/日期并在 PR 说明）。
   - 禁止用 `--ignore-registry-errors`、`--ignore-unfixable` 或删掉审计步骤来“通过”。

## 5. 验收自查

```sh
# 1) workflow 中没有可变 @vN，第三方 action 都是 40 位 SHA
grep -rnE 'uses:\s+[^#]+@[0-9a-f]{40}\b' .github/workflows
grep -rnE 'uses:\s+[^#]+@v[0-9]' .github/workflows && echo "FOUND MUTABLE TAG" || echo "no mutable tags"

# 2) 审计可运行且报告可读（high/critical 失败）
pnpm audit:prod

# 3) 项目验证
pnpm verify
```
