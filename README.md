# LikeWater（若水）

> 上善若水，水善利万物而不争。——《道德经》第八章

**LikeWater / 若水** 是一个“模型感知型 Agent”项目：不把大模型当作可替换零件，而是按模型能力与任务情境，匹配不同的约束强度（harness）、路由与协作方式。

本仓库当前实现 **P1 闭环**（估计 → 分派 → 执行 → 校验 → 复盘 → 评分/校准），P2/P3（harness 动态生成、小模型打分路由、ACP 委派、Web/UI）尚未实现。详细规格见 [`docs/p1-plan.md`](docs/p1-plan.md)，P1 实际运行记录与已知限制见 [`docs/p1-report.md`](docs/p1-report.md)，全部 harness 说明与新增三种执行模板（opencode/pi/freehand）见 [`docs/harnesses.md`](docs/harnesses.md)。

## 快速开始

环境：Node v24、pnpm 12。

```sh
pnpm install
pnpm build
```

**不需要任何 API key 的 FakeModel 演示：**

```sh
LW_FAKE_MODEL=1 pnpm exec likewater run --task tasksets/core-v0/cf-sum-range/task.yaml
# 或者显式指定 fake 模型：
pnpm exec likewater run --task tasksets/core-v0/de-invoice/task.yaml --model fake:cheap-b
```

也可以在 `pnpm build` 后直接运行 `./node_modules/.bin/likewater ...`（`pnpm exec likewater` 会找到同一个 bin）。

端到端演示输出（FakeModel，离线、确定性）：

```text
traceId: run-20261215154527-391d21
trace: .../traces/2026-12-15/run-20261215154527-391d21.jsonl
workspace: .../runs/run-20261215154527-391d21/workspace
outcome: success
dispatch: strong-a × execute-medium@1
costUsd: 0.004184
turns: 3
latencyMs: 931
reporter: deterministic
observedDifficulty: 3/5
calibration: {"difficultyError":0,"costRatio":1.6603,"latencyRatio":0.0378}
attribution: -
recommendations: Keep the current model/harness pairing; no changes recommended.
scores: .../data/scores/models.json (.../data/calibration.json)
```

完整 trace 摘要、评分与 2×2 矩阵结果见 [`docs/p1-report.md`](docs/p1-report.md)。

## 命令

```sh
likewater estimate --task <task.yaml> [--json]
likewater run      --task <task.yaml> [--model m] [--harness h] [--dry-run]
                   [--no-report] [--no-score] [--allow-irreversible]
                   [--reporter auto|deterministic] [--context-mode on|off]
likewater score recompute [--from data/reports.jsonl]
likewater score show [--task-class k]
likewater calibration show [--kind k]
likewater models list
likewater harness list
likewater harness show <id[@version]>
likewater tools list
likewater eval run --matrix <yaml> --out <dir>
likewater replay --trace <jsonl>
```

通用选项：`--root <dir>` 覆盖仓库根目录（默认向上查找 `pnpm-workspace.yaml` 或读取 `LW_ROOT`）。

FakeModel 模式：`LW_FAKE_MODEL=1` 对整条链路生效；`--model fake:<configured-id>`（如 `fake:strong-a`、`fake:cheap-b`）只对本次运行生效。FakeModel 是**脚本化、无网络、确定性**的适配器；执行阶段读取任务目录下的 `solution/` 作为参考解（仅用于演示/测试，真实模型不会读取 `solution/`）。

常用示例：

```sh
pnpm exec likewater estimate --task tasksets/core-v0/de-invoice/task.yaml --json
LW_FAKE_MODEL=1 pnpm exec likewater eval run --matrix matrix.yaml --out results/fake-v0
pnpm exec likewater score show --task-class code-fix
pnpm exec likewater calibration show --kind code-fix
pnpm exec likewater models list
pnpm exec likewater harness show execute-medium@1
pnpm exec likewater replay --trace traces/2026-12-15/<traceId>.jsonl
```

## 真实模型配置（多 provider / 多组 base URL + key）

真实模型走 `ai` + `@ai-sdk/openai-compatible`（P1 仅实现 OpenAI-compatible 适配器；`models.yaml` 里 `provider: anthropic` 目前会被明确拒绝）。**key 与 base URL 只从环境变量读取，不进仓库**；`models.yaml` 只保存环境变量名。

`models/models.yaml` 用 `providers:` 声明命名凭据组，每个 provider 给出 `baseUrlEnv` / `apiKeyEnv`，模型用 `provider: <provider-id>` 引用。默认配置：

- `aliyun-token-plan`（`ALIYUN_TP_BASE_URL` / `ALIYUN_TP_API_KEY`）：阿里云百炼 Token Plan 个人版，OpenAI 兼容，一个 base URL + 一个 `sk-sp-` 开头的 key。`strong-a` 用 `deepseek-v4.1-flash-1214`，`cheap-b` 用 `qwen3.8-flash`；两者是估计/执行/复盘的主力。
- `deepseek-direct`（`DEEPSEEK_BASE_URL` / `DEEPSEEK_API_KEY`）：DeepSeek 官方直连，`deepseek-flash-direct`（`deepseek-flash`，tier strong）保留作对比。
- 旧写法仍兼容：`provider: openai-compatible` + 模型条目自带 `baseUrlEnv` / `apiKeyEnv`（不写 provider 时默认 `LW_BASE_URL` / `LW_API_KEY`）。zod 会校验 `provider` 引用必须存在。

1. 复制 `.env.example` 为 `.env`（已 gitignore），按需填入：

   ```sh
   # 阿里云百炼 Token Plan（个人版，OpenAI 兼容）；key 以 sk-sp- 开头
   ALIYUN_TP_BASE_URL=https://your-aliyun-token-plan-endpoint/v1
   ALIYUN_TP_API_KEY=...
   # DeepSeek 官方直连（对比模型 deepseek-flash-direct）
   DEEPSEEK_BASE_URL=https://api.deepseek.com/v1
   DEEPSEEK_API_KEY=...
   ```

   只配阿里云一组时，`deepseek-flash-direct` 会因缺 `DEEPSEEK_*` 被标为不可用并自动剔除，不影响主力模型运行。`.env.example` 也保留了 fake/cassette 说明。

2. 查看模型与凭据状态：

   ```sh
   pnpm exec likewater models list
   ```

   输出每个模型的 id、tier、provider、服务商模型名、凭据是否齐全，以及缺失的 env 名（不打印 key）。`models/models.yaml` 中每个模型还可配 `contextWindow`、`maxOutputTokens`、`costPerMTok{in,out}`、`capabilities{tools,structuredOutput}`、`latencyP95Ms`、`tier`、`notes`。价格用于成本估算与 cost_est：`strong-a` 用阿里云 Token Plan 忙时国际站价（夜间 22:00–08:00 5 折），`cheap-b` 用 ¥1/¥3 折算美元，`deepseek-flash-direct` 沿用原 `deepseek-flash` 价格；请按实际账单调整。

3. 不需要 `LW_FAKE_MODEL`，直接运行：

   ```sh
   pnpm exec likewater estimate --task tasksets/core-v0/cf-sum-range/task.yaml
   pnpm exec likewater run --task tasksets/core-v0/cf-sum-range/task.yaml
   pnpm exec likewater eval run --matrix matrix.yaml --out results/live-<date>
   ```

**缺凭据降级**：配置解析不会因缺 env 崩溃。`models list` 会标出每个模型缺哪个 env；路由与评测时自动剔除不可用模型并向 stderr 打警告；只有全部模型都不可用时才报错，错误信息列出缺失的 env 名。`scoring/scoring.yaml` 的 `routing.preferredProviders: [aliyun-token-plan]` 只作为同质量候选的 tie-break，不改变质量门槛结论。`LW_FAKE_MODEL=1` 演示模式和 cassette replay 不需要任何凭据，不受缺失 env 影响。

`likewater run` 默认先调 `cheap-b` + `estimate-tight@1` 做估计，Router v0 分派执行模型与 harness；执行失败按 harness 的 `escalationPolicy` 升级到更强模型一次；复盘默认 `strong-a` + `report-medium@1`，失败自动回退确定性 Reporter；`--reporter deterministic` 可强制确定性复盘。若配置的估计/复盘模型不可用，会警告并回退到其它可用模型。估计/复盘结构化输出失败会重试一次并最终回退，不会打断链路。

### Cassette 录制/回放

```sh
LW_CASSETTE=record LW_CASSETTE_FILE=tests/fixtures/cassettes/my-run.json \
  pnpm exec likewater run --task tasksets/core-v0/cf-sum-range/task.yaml
LW_CASSETTE=replay LW_CASSETTE_FILE=tests/fixtures/cassettes/my-run.json \
  LW_FAKE_MODEL=1 pnpm exec likewater estimate --task tasksets/core-v0/cf-sum-range/task.yaml
```

Cassette 按请求内容哈希保存 request/response JSON；回放不需要 key 和网络。仓库里的 `tests/fixtures/cassettes/sample.json` 是通过本地 mock OpenAI-compatible 服务录制的一次 `AiSdkAdapter` 交互样例。

## context_tool

`context_tool` 是 Agent 侧的长对话上下文压缩与检索机制（`packages/core/src/context/`）。开启后，运行循环在每轮开始前检查上下文占用比例与剩余轮数：跨过 checkpoint（或在 `forceAt`/`hardAt` 阈值）时，把较早的完整 turn group 切块、去重、建簇并归档到 `<run>/context/`，同时把一段压缩后的 **Archived 蓝图** 注入回上下文窗口；模型需要早先细节时可调用 `context_query` 工具按 token 预算检索被压缩历史。注入的块带锚点并有 TTL（`injectTtlTurns`），过期后自动驱逐，原始消息与归档数据不受影响。

开启方式（默认 `off`，保持旧行为）：

```sh
likewater run --task tasksets/core-v0/cf-sum-range/task.yaml --context-mode on
LW_FAKE_MODEL=1 pnpm exec likewater run --task tasksets/core-v0/cf-sum-range/task.yaml --context-mode on
```

eval 矩阵可按模式对比：在 `matrix.yaml` 里设置 `contextModes: [off, on]`（缺省 `["off"]`），`report.md` / `report.json` / 控制台汇总都会带 `Context Mode` 列并分模式汇总。

配置位于仓库根 `context.yaml`（不存在时使用内置默认值，zod 严格校验，未知字段报错）：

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

trace 中会记录 5 种 context 事件：`context.checked`（每轮检查的比例/阈值/概率与是否掷中）、`context.compacted`（压缩了哪些组、块数、压缩前后 token）、`context.queried`（`context_query` 检索问题、预算、命中数与分数）、`context.injected`（注入的蓝图/查询结果锚点与 token）、`context.evicted`（TTL 到期驱逐的锚点）。

## 自定义工具

仓库根 `tools/` 目录下可以放自定义工具定义（`.yaml` / `.yml` / `.json`）。每次 run 开始时 runtime 都会重新扫描该目录并注册工具（`loadCustomTools`，**改文件即生效，无需重新编译**）；harness 在 `tools.allow` 里直接写工具名即可引用，模型像内置工具一样调用（`getDefinitions` / `execute` 自然包含它们）。

定义格式（示例见 `tools/word_count.yaml`）：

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
- harness 默认只接受内置 7 个工具名；自定义工具名由 Pipeline 加载 `tools/` 后作为 `extraToolNames` 传入 `HarnessLibrary` / `compileHarness(spec, { extraToolNames })`，因此 harness 里引用一个未定义的工具名仍会被拒绝。
- runtime 默认 `taskTools = [...ALL_TOOL_NAMES, ...customNames]`；若 `task.yaml` 显式写了 `tools:` 则以它为准（需包含自定义工具名才可用）。
- `likewater tools list` 可列出当前可用自定义工具。

## 架构与包结构

6 个包（pnpm workspace、TypeScript strict ESM、zod、vitest、Biome）：

```text
packages/
  core/      # 数据契约 zod、TraceWriter/readTrace、ToolRegistry、Verifier、Runtime 执行循环、确定性报告回退
  models/    # ModelAdapter、FakeAdapter、AiSdkAdapter(ai + openai-compatible)、Cassette、models.yaml 加载
  harness/   # HarnessSpec schema 复用、HarnessCompiler(zod+lint)、HarnessLibrary(版本递增/index.json)
  meta/      # Estimator、Router v0、Reporter(模型+确定性回退)、scoring/calibration、Pipeline 装配
  eval/      # taskset 加载、矩阵执行器、report.md/json 渲染
  cli/       # likewater 命令入口
harnesses/            # 7 个手写模板 estimate-tight@1 / execute-loose@1 / execute-medium@1 / report-medium@1 / execute-opencode@1 / execute-pi@1 / execute-freehand@1 + index.json
models/models.yaml    # providers 凭据组 + 模型静态配置（仅 env 变量名，无 key）
scoring/scoring.yaml  # Router 阈值、routing.preferredProviders 与 meta 路由模型
tasksets/core-v0/     # 12 个任务：code-fix 5 / data-extract 4 / refactor 3
data/public-benchmarks/models.yaml  # 静态先验分（P1 手填示例值）
data/ traces/ runs/ results/         # 运行产物（gitignore；保留 data/public-benchmarks）
tests/fixtures/cassettes/sample.json
```

关键落点：

- 契约：`packages/core/src/schema.ts`，trace 读写：`packages/core/src/trace.ts`
- 工具与路径越界拒绝：`packages/core/src/tools.ts`；三种 verifier：`packages/core/src/verifier.ts`
- Runtime（预算、升级、不可逆 human、trace/落盘）：`packages/core/src/runtime.ts`
- 模型适配：`packages/models/src/{ai-sdk.ts,fake.ts,cassette.ts,config.ts,factory.ts}`
- Harness 编译/库：`packages/harness/src/{compiler.ts,library.ts}`；模板在 `harnesses/`
- Estimator/Router/Reporter：`packages/meta/src/{estimator.ts,router.ts,reporter.ts}`
- 评分与校准：`packages/meta/src/scoring.ts`；静态分：`packages/meta/src/benchmarks.ts`
- 矩阵评测：`packages/eval/src/{taskset.ts,runner.ts}`
- CLI：`packages/cli/src/index.ts`

### 数据与产物

- trace：`traces/<YYYY-MM-DD>/<traceId>.jsonl`（13 种事件 JSONL）
- 运行工作区：`runs/<traceId>/` 下只有 `workspace/`（及非任务文件）；隐藏测试不在模型执行阶段出现，只在模型结束后的 verifier 执行时从 `tasksets/<set>/<task>/verifiers/` 源目录读出，临时写入 `fs.mkdtemp` 创建的随机目录（workspace 副本 + verifiers 副本）运行，结束后立即删除
- 复盘/估计对照：`data/reports.jsonl`、`data/estimates.jsonl`
- 评分/校准缓存：`data/scores/models.json`、`data/calibration.json`（均可从 reports.jsonl 重算）
- 评测报告：`results/<name>/report.md`、`report.json`

## 测试与检查

代码风格/静态检查使用 **Biome**（`biome.json`；`pnpm lint` = `biome check .`）。

```sh
pnpm build
pnpm -r test                     # 全部单测 + FakeModel 集成 + cassette 回放 + e2e
pnpm exec tsc --noEmit -p tsconfig.json
pnpm lint
```

当前共 96 个 vitest 测试（core 22、harness 16、models 18、meta 29、eval 4、cli 7），覆盖 schema/trace、compiler lint、library 版本不覆盖、多 provider 解析/引用校验/缺凭据降级、router 字典序/硬约束/preferred provider tie-break、scoring/calibration、三种 verifier、工具路径越界/超时/截断、FakeModel 成功/升级/预算/不可逆/估计回退、AiSdkAdapter 本地 mock 服务与 cassette 回放、taskset 12 题参考解、eval 矩阵小集、CLI e2e 与 `models list`。

## 已知限制

见 [`docs/p1-report.md`](docs/p1-report.md) 的“已知限制”一节；要点：P1 未真调付费 API（真实模型路径用类型检查 + 本地 mock OpenAI-compatible 服务 + cassette 回放覆盖）；`run_command` 只在工作区 cwd 运行并清理环境变量，会尽力拒绝 `../`、`..\` 和指向工作区外的绝对路径（记 `tool.rejected`），但 **shell 不是安全沙箱**，绕过方式仍存在，真正隔离靠「工作区内没有秘密（key/隐藏测试等不放进模型可达路径）」以及后续容器/namespace 隔离；未做 P2/P3；FakeModel 矩阵数据不是真实模型效果。
