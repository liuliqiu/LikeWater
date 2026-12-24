# 任务集（tasksets）编写规范与 verifier 约定

LikeWater 的离线任务集位于 `tasksets/<taskset-name>/`，每个任务一个目录。仓库内置：

- `core-v0`：12 个零依赖小任务（code-fix 5 / data-extract 4 / refactor 3），用于快速闭环测试与基准对比。
- `extended-v1`：5 个更大、更接近真实工程的任务（多文件重构、长上下文文档提取、Python 脚本、跨文件 bug fix、CLI 解析器），无外部网络安装依赖。

## 目录结构

```
tasksets/<taskset>/<task-id>/
├── task.yaml            # 任务规格（TaskSpec，见 packages/core/src/schema.ts）
├── workspace/           # 模型看到的初始工作区（含可见测试 / 数据 / 源码）
├── solution/            # 参考解：按相对 workspace 的路径覆盖文件；FakeModel 会照此写入
└── verifiers/           # 隐藏测试/脚本：运行时不会出现在 runs/<traceId>/ 下
    └── hidden.test.js   # 或 hidden_test.py 等
```

`task.yaml` 字段约定：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 任务唯一 id（整个 taskset 内唯一，建议与目录名一致）。 |
| `kind` | 是 | 任务类别，影响估算器基线；常用 `code-fix` / `refactor` / `data-extract`。 |
| `difficulty` | 建议 | 1–5 的真实难度标注，用于校准；不影响模型可见内容。 |
| `input` | 是 | 给模型的自然语言任务描述与验收要求。 |
| `sideEffect` | 是 | `none` / `reversible` / `irreversible`；`irreversible` 需显式许可。 |
| `tools` | 否 | 可用工具列表；缺省为全部内置工具。通常包含 `read_file`/`write_file`/`edit_file`/`list_dir`/`glob`/`grep`/`run_command`。 |
| `budget` | 否 | `maxUsd` / `maxTurns` / `maxLatencyMs`。 |
| `workspace` | 否 | 工作区相对任务目录的路径，默认 `workspace`。 |
| `commandTimeoutMs` | 否 | `run_command` 默认超时（正整数毫秒，默认 60000，上限 600000）；优先级：per-call `timeoutMs` > CLI `--command-timeout-ms`/`LW_COMMAND_TIMEOUT_MS` > task > harness > 60s。 |
| `verifiers` | 是 | 验收器列表（见下），**全部通过**才算成功。 |

## workspace / solution / verifiers 约定

- **workspace/**：任务初始状态的完整快照。可包含多文件、子目录、可见测试（如 `test/*.test.js`、`tests/test_*.py`）与输入数据。初始状态应当**无法通过验收**（可见测试失败，或 data-extract 任务缺少 `final.json`），这样任务才有区分度。
- **solution/**：参考解。目录结构与 workspace 相同，**只放需要新增/修改的文件**，按相对路径覆盖到 workspace 上即得到通过验收的终态。FakeModel 的离线演示/测试会把 `solution/` 下的文件逐一 `write_file` 到工作区；因此 solution 里不要放依赖本机绝对路径或不可复现的产物（Python 任务若需生成 `out/audit.json`，可把确定性产物一并放在 `solution/` 中）。
- **verifiers/**：隐藏测试/脚本。runtime 会在模型停止后，把 workspace 与 verifiers 复制到临时目录再执行 verifier（工作区里的 verifier 命令通常写 `../verifiers/hidden.test.js` 来引用），模型执行期间拿不到这些文件。verifier 生成的临时文件（如 `.hidden.test.js`）应在命令结束时清理。
  - 临时 staging 复制会排除依赖/缓存目录（`STAGING_EXCLUDE_DIRS`：`node_modules`、`.venv`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`__pycache__`、`.vitest`、`coverage`、`.cache` 等），避免 pnpm store 重建等假失败；源码、`package-lock.json`/`pnpm-lock.yaml` 与 `dist` 等构建产物仍会保留。
  - command verifier 失败时 detail 会保留 head + tail，并优先提取中间的实际错误行（`FAIL`/`Error`/`AssertionError` 等），带省略标记；完整 stdout/stderr 写入运行目录的 `verification.log`，`verification.result` 的 check 通过 `logPath` 引用，report 通过 `verificationLogs` 引用。

## 三种 verifier

`packages/core/src/verifier.ts` 支持三种类型，按顺序全部执行：

1. **`command`**：在工作区 `cwd` 下用 `sh -c` 运行命令，退出码 0 视为通过。
   ```yaml
   - type: command
     cmd: |
       cp ../verifiers/hidden.test.js .hidden.test.js && node --test test/foo.test.js .hidden.test.js; code=$?; rm -f .hidden.test.js; exit $code
     timeoutMs: 60000
   ```
   适合跑隐藏测试、端到端 CLI 校验、Python 脚本校验等。注意 `run_command` 使用清洗过的环境（仅保留 `PATH`/`HOME`/`LANG` 等），不要依赖外部网络或用户私有环境变量。`run_command` 默认超时 60s，可在 `task.yaml` 设 `commandTimeoutMs`（或调用时传 `timeoutMs`，见 README“run_command 超时配置”）以允许更长的构建/测试命令；超时会杀掉进程并返回 `[timed out after <timeoutMs>ms]`。
2. **`json_schema`**：读取工作区根目录的 `final.json`，按内联 JSON Schema（或 schema 文件路径）校验。只支持常用子集：`type`、`properties`、`required`、`additionalProperties`、`items`、`enum`、`const`、`minLength`/`maxLength`、`pattern`、`minimum`/`maximum`、`minItems`/`maxItems`。
   ```yaml
   - type: json_schema
     schema: |
       {"type": "object", "properties": {"total": {"type": "number"}}, "required": ["total"], "additionalProperties": false}
   ```
3. **`equals`**：读取 `final.json`，按点分路径（如 `customer.name`、`items.0.id`）取出字段与期望值做深度相等比较。
   ```yaml
   - type: equals
     field: total
     value: 174.65
   ```

`json_schema` / `equals` 都要求数据提取任务把结果写入工作区根目录的 **`final.json`**（不是 `workspace/final.json`）。

## 本地验证隐藏测试

对单个任务手动复现 verifier 流程（等价于 runtime 的临时目录 staging）：

```sh
TMP=$(mktemp -d)
cp -r tasksets/extended-v1/cf-settlement-fix/workspace "$TMP/workspace"
cp -r tasksets/extended-v1/cf-settlement-fix/verifiers "$TMP/verifiers"
# 1) 初始状态应失败
(cd "$TMP/workspace" && sh -c '<task.yaml 里的 command verifier>') || echo "initial fails as expected"
# 2) 覆盖参考解后应通过
cp -r tasksets/extended-v1/cf-settlement-fix/solution/. "$TMP/workspace/"
(cd "$TMP/workspace" && sh -c '<task.yaml 里的 command verifier>')
rm -rf "$TMP"
```

也可以用 FakeModel 跑完整流水线（不读真实模型，直接应用 `solution/` 并运行所有 verifier）：

```sh
LW_FAKE_MODEL=1 likewater run --task tasksets/extended-v1/rf-pricing-extract/task.yaml
```

测试套件中的 `packages/eval/test/extended-v1.test.ts` 会自动检查：
- taskset 可被发现/加载，`task.yaml` 能通过 `TaskSpecSchema` 解析；
- 每个任务初始 workspace 的 verifier 失败、覆盖 `solution/` 后全部通过；
- 5 个参考解在 FakeModel 下均为 `success`。

## 避免网络与外部依赖

- 只使用本机已有工具：`node`（>=22，内置 `node:test`）、`python3`（标准库）、`git` 等；不要使用 `npm install` / `pip install` / 远程下载。
- 任务工作区内的 JS 项目放一个 `package.json`（`"type": "commonjs"`），依赖仅限 Node 内置模块与 workspace 内相对路径。
- 数据提取任务的输入文档（文本/JSON/Markdown）需随 `workspace/` 提交，不要依赖运行时生成或网络抓取。
- 题面与注释中避免引用外部服务、真实凭据或当前日期。
- 注意 `.gitignore`：`*.log` 被忽略但 `!tasksets/**/*.log` 放行；新增数据文件若匹配忽略规则，检查 `git status` 确认会被跟踪。
