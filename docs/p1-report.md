# LikeWater P1 报告（FakeModel 端到端记录）

> 日期：2026-12-15 · 分支：`Omar/likewater-p1`（从 `main` 起）
>
> **重要说明：本报告中的运行数据全部来自 FakeModel（脚本化离线模型），不是真实 LLM 数据，不能用于评价模型能力。** 真实模型路径已通过类型检查、AI SDK 适配器的本地 mock OpenAI-compatible 服务测试与 cassette 回放测试覆盖，但本环境没有 key，**没有调用任何付费 API**。

## 1. 完成范围

- **6 个包**：`packages/{core,models,harness,meta,eval,cli}`，pnpm workspace、TS strict ESM、zod、vitest、Biome。
- **数据契约**（`packages/core/src/schema.ts`）：`TaskSpec` / `VerifierSpec`(command/json_schema/equals) / `TaskEstimate` / `DispatchDecision` / `HarnessSpec` / `ExecutionReport` / **13 种 TraceEvent**；trace JSONL 读写、golden trace 单测。
- **模型**（`packages/models/src/`）：`ModelAdapter`、`FakeAdapter`（脚本化响应）、`AiSdkAdapter`（`ai` + `@ai-sdk/openai-compatible`，`models/models.yaml` + 环境变量，key 绝不入库）、`Cassette` 录制/回放。
- **Harness**：`HarnessCompiler`（zod + lint：槽位/工具白名单/maxTurns≤30/tight 必须有 steps/验收槽位或 outputSchema）、`HarnessLibrary`（`harnesses/<id>@<v>.yaml` 自动递增、拒绝覆盖、`index.json`）、7 个手写模板（原有 4 个 + opencode / pi / freehand 风格 3 个，见 `docs/harnesses.md`）。
- **Runtime**（`packages/core/src/runtime.ts`）：fixture 复制到 `runs/<traceId>/workspace`；工具 `read_file/write_file/edit_file/list_dir/glob/grep/run_command`（全部走同一套路径越界/符号链接逃逸守卫并记 `tool.rejected`；`run_command` 60s 超时、输出 8KB 截断、环境变量清洗、非零退出 ok=false）；三种 verifier；轮数/花费/耗时预算与 `budget.exceeded`；verifier 失败按 `escalationPolicy` 换更强模型重试一次（总轮数上限翻倍、只升一次）并记 `escalated`；`irreversible` 无 `--allow-irreversible` 直接 `outcome: human`；隐藏测试只在验证时临时拷入、验证后清理。
- **meta**（`packages/meta/src/`）：Estimator（模型估计 + 规则基线/失败默认回退 + 校准注入）、Router v0（硬约束过滤 → qualityFloor/qualityTolerance → `composite = cost_est + timeWeight×latency_est`，阈值在 `scoring/scoring.yaml`，记录全部候选明细）、Reporter（模型版 + 确定性回退 + `--reporter deterministic`）、`score recompute/show`（静态+实测+`w=n/(n+10)` 合成）、`calibration.json`。
- **eval + taskset `tasksets/core-v0`**：12 个任务（code-fix 5 / data-extract 4 / refactor 3），每个目录有 `task.yaml` + `workspace/` + `verifiers/hidden.test.js`（由 verifier 命令拷入并在结束时清理）+ `solution/`（仅 FakeModel 演示参考解）；全部客观 verifier、零依赖 node 脚本、不联网。矩阵执行器 `eval run --matrix` 输出 `report.md` / `report.json`。
- **CLI**：`estimate | run | score recompute|show | calibration show | harness list|show | eval run | replay`；支持 `LW_FAKE_MODEL=1` 与 `--model fake:<id>` 无 key 演示。
- **测试**：82 个 vitest 测试全绿（含新增工具/新 harness 测试）；`tsc --noEmit`（含 src+tests）通过；`biome check .` 通过（0 error / 0 warning）。
- **步骤 8 准备**：`matrix.yaml`、`.env.example`、`models/models.yaml`、`scoring/scoring.yaml`、`data/public-benchmarks/models.yaml`、`LW_CASSETTE=record|replay` 已就绪；本环境无 key，实际真模型 2×2 留待主人配置后运行。

## 2. 包结构与关键落点

```text
packages/
  core/src/    schema.ts model.ts trace.ts tools.ts verifier.ts report.ts runtime.ts config.ts util.ts
  models/src/  config.ts fake.ts cassette.ts ai-sdk.ts factory.ts
  harness/src/ compiler.ts library.ts
  meta/src/    config.ts benchmarks.ts scoring.ts router.ts estimator.ts reporter.ts llm.ts pipeline.ts
  eval/src/    taskset.ts runner.ts
  cli/src/     index.ts
harnesses/               7 个模板 YAML + index.json（新增 execute-opencode@1 / execute-pi@1 / execute-freehand@1）
models/models.yaml       strong-a / mid-c / cheap-b（仅 env 变量名，示例模型名/价格）
scoring/scoring.yaml     qualityFloor=0.8 qualityTolerance=0.05 timeWeight=0.01 等
tasksets/core-v0/        12 任务（cf-* 5, de-* 4, rf-* 3）
matrix.yaml              2×2 矩阵配置（strong-a/cheap-b × execute-loose/execute-medium）
.env.example             真实模型环境变量模板
tests/fixtures/cassettes/sample.json  本地 mock 服务录制的 cassette 样例
```

## 3. FakeModel 端到端实际记录

命令：

```sh
LW_FAKE_MODEL=1 pnpm exec likewater run --task tasksets/core-v0/cf-sum-range/task.yaml
```

实际输出：

```text
traceId: run-20261215154527-391d21
trace: /home/omar/orca/workspaces/LikeWater/likewater-p1/traces/2026-12-15/run-20261215154527-391d21.jsonl
workspace: /home/omar/orca/workspaces/LikeWater/likewater-p1/runs/run-20261215154527-391d21/workspace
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
scores: /home/omar/orca/workspaces/LikeWater/likewater-p1/data/scores/models.json (/home/omar/orca/workspaces/LikeWater/likewater-p1/data/calibration.json)
```

`likewater replay --trace <trace>` 输出完整事件摘要（16 个事件，13 种事件类型都被 schema 校验）：

```text
Trace replay: /home/omar/orca/workspaces/LikeWater/likewater-p1/traces/2026-12-15/run-20261215154527-391d21.jsonl (16 events)
#0 run.started task=cf-sum-range sideEffect=reversible
#1 model.called model=cheap-b in=180 out=120 cost=0.0000588 latency=25ms finish=stop
#2 estimate.produced difficulty=3 risk=medium source=model
#3 dispatch.decided strong-a×execute-medium@1 utility=0.785
#4 harness.loaded execute-medium@1 (medium)
#5 turn.started turn=1 model=strong-a
#6 model.called model=strong-a in=300 out=100 cost=0.001375 latency=25ms finish=tool-calls
#7 tool.called list_dir({"path":"."}) ok=true 0ms
#8 turn.started turn=2 model=strong-a
#9 model.called model=strong-a in=300 out=100 cost=0.001375 latency=25ms finish=tool-calls
#10 tool.called write_file({"path":"sum.js","content":"function sumRange(a, b) {\n  let total = 0;\n  for (let i = a; i <= b; i++) {\n    total += …[truncated 63 chars]) ok=true 0ms
#11 turn.started turn=3 model=strong-a
#12 model.called model=strong-a in=300 out=100 cost=0.001375 latency=25ms finish=stop
#13 verification.result pass=true checks=command:ok
#14 report.produced outcome=success observedDifficulty=3
#15 run.finished outcome=success cost=0.004184 latency=931ms

total model cost: $0.004184
outcome: success latencyMs=931 turns=3
observedDifficulty: 3/5
attribution: -
```

Trace 文件行示例（节选 `verification.result` 与 `run.finished`）：

```json
{"traceId":"run-20261215154527-391d21","seq":13,"at":"...","type":"verification.result","pass":true,"checks":[{"type":"command","pass":true,"detail":"exit 0"}]}
{"traceId":"run-20261215154527-391d21","seq":15,"at":"...","type":"run.finished","outcome":"success","costUsd":0.004184,"latencyMs":931,"turns":3}
```

说明：FakeModel 估计阶段返回规则基线 JSON（`source: "model"`）；执行阶段脚本为 `list_dir` → 写参考解 → 交付；复盘默认在 FakeModel 下走确定性 Reporter（`--reporter deterministic` 同样路径）。模型版 Reporter 的成功/失败回退由 `packages/meta/test/pipeline.test.ts` 覆盖。

### `score show`（完整 eval 之后）

```text
model       taskClass     static  measured                samples  w_meas  blended  source
cheap-b      code-fix        0.740  100.0% (first-pass 100.0%)       10    0.500    0.8700  blended
cheap-b      data-extract    0.870  100.0% (first-pass 100.0%)        8    0.444    0.9278  blended
cheap-b      refactor        0.720  100.0% (first-pass 100.0%)        6    0.375    0.8250  blended
mid-c        code-fix        0.820  -                              0    0.000    0.8200  static-only
mid-c        data-extract    0.850  -                              0    0.000    0.8500  static-only
mid-c        refactor        0.800  -                              0    0.000    0.8000  static-only
strong-a     code-fix        0.880  100.0% (first-pass 100.0%)       11    0.524    0.9429  blended
strong-a     data-extract    0.900  100.0% (first-pass 100.0%)        8    0.444    0.9444  blended
strong-a     refactor        0.860  100.0% (first-pass 100.0%)        6    0.375    0.9125  blended
```

### `calibration show`（完整 eval 之后）

```text
kind          samples  meanDifficultyError  meanCostRatio  meanLatencyRatio
code-fix            21                 0.000           0.920              0.029
data-extract        16                 0.000           1.325              0.016
refactor            12                 0.000           0.757              0.024
```

### `harness list`

```text
id                 version  level   createdBy  target
estimate-tight            1  tight    hand        -
execute-freehand          1  loose    hand        -
execute-loose             1  loose    hand        -
execute-medium            1  medium   hand        -
execute-opencode          1  medium   hand        -
execute-pi                1  loose    hand        -
report-medium             1  medium   hand        -
```

新增三个执行 harness 的设计、完整 `systemTemplate`、工具说明与 `matrix-harnesses.yaml` 用法见 [`docs/harnesses.md`](harnesses.md)。

## 4. FakeModel eval 2×2 矩阵结果

命令：

```sh
LW_FAKE_MODEL=1 pnpm exec likewater eval run --matrix matrix.yaml --out results/fake-v0
```

> 注意：矩阵使用 FakeModel + 参考解，因此成功率/首次通过率必然为 100%、成本只是按示例价格与固定 token 数（每调用 300/100 token）估算的合成值、延迟主要是本地 node verifier 进程耗时。**这些数字仅验证链路与统计口径，不是真实模型效果。**

### `results/fake-v0/report.md` 实际内容

```markdown
# LikeWater eval matrix report

- Generated: 2026-12-15T15:46:05.339Z
- Taskset: `core-v0`
- Models: `strong-a`, `cheap-b`
- Harnesses: `execute-loose@1`, `execute-medium@1`
- Repeats: 1
- Reporter: deterministic

> **NOTE: FakeModel offline data.** These numbers come from scripted FakeModel runs, not a real LLM. Use them to verify the pipeline, not to judge models.

## Summary

| Model | Harness | Runs | Success Rate | First-Pass Rate | Avg Turns | Avg Cost (USD) | Cost/Success (USD) | P95 Latency (ms) | Escalations | Mean Difficulty Error |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| strong-a | execute-loose@1 | 12 | 100.0% | 100.0% | 3 | $0.004184 | $0.004184 | 927 | 0 | 0 |
| strong-a | execute-medium@1 | 12 | 100.0% | 100.0% | 3 | $0.004184 | $0.004184 | 695 | 0 | 0 |
| cheap-b | execute-loose@1 | 12 | 100.0% | 100.0% | 3 | $0.000269 | $0.000269 | 711 | 0 | 0 |
| cheap-b | execute-medium@1 | 12 | 100.0% | 100.0% | 3 | $0.000269 | $0.000269 | 711 | 0 | 0 |

## Runs

| Task | Kind | Model | Harness | Outcome | Turns | Cost (USD) | Latency (ms) | Estimate/Actual Difficulty | Trace |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | --- | --- |
| cf-clamp | code-fix | strong-a | execute-loose@1 | success | 3 | $0.004184 | 927 | 3/3 | run-20261215154539-708e3f |
| cf-clamp | code-fix | strong-a | execute-medium@1 | success | 3 | $0.004184 | 695 | 3/3 | run-20261215154539-5ec164 |
| cf-clamp | code-fix | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 710 | 3/3 | run-20261215154540-b3b1bb |
| cf-clamp | code-fix | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 711 | 3/3 | run-20261215154541-128ea9 |
| cf-dedupe | code-fix | strong-a | execute-loose@1 | success | 3 | $0.004184 | 659 | 3/3 | run-20261215154542-a609d4 |
| cf-dedupe | code-fix | strong-a | execute-medium@1 | success | 3 | $0.004184 | 675 | 3/3 | run-20261215154542-3c2d97 |
| cf-dedupe | code-fix | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 684 | 3/3 | run-20261215154543-ff622a |
| cf-dedupe | code-fix | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 674 | 3/3 | run-20261215154544-9c8701 |
| cf-parse-query | code-fix | strong-a | execute-loose@1 | success | 3 | $0.004184 | 695 | 3/3 | run-20261215154544-f8cdc9 |
| cf-parse-query | code-fix | strong-a | execute-medium@1 | success | 3 | $0.004184 | 685 | 3/3 | run-20261215154545-78fe6c |
| cf-parse-query | code-fix | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 711 | 3/3 | run-20261215154546-4d4b4e |
| cf-parse-query | code-fix | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 670 | 3/3 | run-20261215154546-6cc17e |
| cf-slugify | code-fix | strong-a | execute-loose@1 | success | 3 | $0.004184 | 689 | 3/3 | run-20261215154547-2188c6 |
| cf-slugify | code-fix | strong-a | execute-medium@1 | success | 3 | $0.004184 | 685 | 3/3 | run-20261215154548-68b325 |
| cf-slugify | code-fix | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 660 | 3/3 | run-20261215154548-8c4bf6 |
| cf-slugify | code-fix | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 686 | 3/3 | run-20261215154549-671ba8 |
| cf-sum-range | code-fix | strong-a | execute-loose@1 | success | 3 | $0.004184 | 671 | 3/3 | run-20261215154550-8c1403 |
| cf-sum-range | code-fix | strong-a | execute-medium@1 | success | 3 | $0.004184 | 685 | 3/3 | run-20261215154550-06f50c |
| cf-sum-range | code-fix | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 686 | 3/3 | run-20261215154551-675a5b |
| cf-sum-range | code-fix | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 708 | 3/3 | run-20261215154552-bd7a64 |
| de-invoice | data-extract | strong-a | execute-loose@1 | success | 3 | $0.004184 | 259 | 2/2 | run-20261215154553-0227d4 |
| de-invoice | data-extract | strong-a | execute-medium@1 | success | 3 | $0.004184 | 260 | 2/2 | run-20261215154553-ddb26a |
| de-invoice | data-extract | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 258 | 2/2 | run-20261215154553-000d0f |
| de-invoice | data-extract | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 248 | 2/2 | run-20261215154553-193061 |
| de-json-normalize | data-extract | strong-a | execute-loose@1 | success | 3 | $0.004184 | 254 | 2/2 | run-20261215154554-7bdec1 |
| de-json-normalize | data-extract | strong-a | execute-medium@1 | success | 3 | $0.004184 | 248 | 2/2 | run-20261215154554-7e6363 |
| de-json-normalize | data-extract | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 272 | 2/2 | run-20261215154554-4fd14b |
| de-json-normalize | data-extract | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 260 | 2/2 | run-20261215154554-ba68f4 |
| de-log-summary | data-extract | strong-a | execute-loose@1 | success | 3 | $0.004184 | 258 | 2/2 | run-20261215154555-be7594 |
| de-log-summary | data-extract | strong-a | execute-medium@1 | success | 3 | $0.004184 | 237 | 2/2 | run-20261215154555-8fc2e8 |
| de-log-summary | data-extract | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 245 | 2/2 | run-20261215154555-2f3ab5 |
| de-log-summary | data-extract | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 254 | 2/2 | run-20261215154555-b326fb |
| de-meeting | data-extract | strong-a | execute-loose@1 | success | 3 | $0.004184 | 256 | 2/2 | run-20261215154556-99bc8e |
| de-meeting | data-extract | strong-a | execute-medium@1 | success | 3 | $0.004184 | 236 | 2/2 | run-20261215154556-9b717a |
| de-meeting | data-extract | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 264 | 2/2 | run-20261215154556-fc9874 |
| de-meeting | data-extract | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 274 | 2/2 | run-20261215154556-0ebc5d |
| rf-extract-helper | refactor | strong-a | execute-loose@1 | success | 3 | $0.004184 | 658 | 3/3 | run-20261215154557-50c6a7 |
| rf-extract-helper | refactor | strong-a | execute-medium@1 | success | 3 | $0.004184 | 675 | 3/3 | run-20261215154557-302aa1 |
| rf-extract-helper | refactor | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 695 | 3/3 | run-20261215154558-887bdc |
| rf-extract-helper | refactor | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 676 | 3/3 | run-20261215154559-327df2 |
| rf-rename-calc | refactor | strong-a | execute-loose@1 | success | 3 | $0.004184 | 696 | 3/3 | run-20261215154559-479419 |
| rf-rename-calc | refactor | strong-a | execute-medium@1 | success | 3 | $0.004184 | 661 | 3/3 | run-20261215154600-7b9365 |
| rf-rename-calc | refactor | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 657 | 3/3 | run-20261215154601-0f3c19 |
| rf-rename-calc | refactor | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 702 | 3/3 | run-20261215154601-da1682 |
| rf-split-validate | refactor | strong-a | execute-loose@1 | success | 3 | $0.004184 | 707 | 3/3 | run-20261215154602-d7a41a |
| rf-split-validate | refactor | strong-a | execute-medium@1 | success | 3 | $0.004184 | 685 | 3/3 | run-20261215154603-630eb6 |
| rf-split-validate | refactor | cheap-b | execute-loose@1 | success | 3 | $0.000269 | 674 | 3/3 | run-20261215154603-5f34f5 |
| rf-split-validate | refactor | cheap-b | execute-medium@1 | success | 3 | $0.000269 | 676 | 3/3 | run-20261215154604-c3db0f |
```

## 5. 真实模型路径（已覆盖但未真调）

- `AiSdkAdapter` 通过本地 mock OpenAI-compatible HTTP 服务测试（`packages/models/test/ai-sdk.test.ts`）：文本响应、usage/token/成本换算、工具调用、`generateObject` + zod。
- `tests/fixtures/cassettes/sample.json` 由本地 mock 服务 + `AiSdkAdapter` + `Cassette(record)` 生成；`packages/models/test/fake-cassette.test.ts` 用 `Cassette(replay)` 在不联网、无 key 的情况下回放并校验请求哈希匹配。
- 缺失 `LW_BASE_URL` / `LW_API_KEY` 时 `AiSdkAdapter` 明确报错（测试覆盖），不会静默使用假 key。
- 真实模型配置：主人提供 base URL、key、一个强模型名和一个便宜模型名：
  1. `.env` 填 `LW_BASE_URL`、`LW_API_KEY`；
  2. `models/models.yaml` 把 `strong-a.model` / `cheap-b.model` 改成实际模型名（`mid-c` 可选或删除），按实际价格修改 `costPerMTok` 与 `latencyP95Ms`；
  3. 不设 `LW_FAKE_MODEL`，先 `pnpm exec likewater estimate --task ...` 冒烟，再 `pnpm exec likewater run --task ...`，最后 `pnpm exec likewater eval run --matrix matrix.yaml --out results/live-<date>`。
- 需要真实模型验证的剩余项：真实供应商的 tool calling 与 `generateObject` 兼容性（不同 OpenAI-compatible 端点对 `response_format`/tools 支持不同）、真实成本/延迟数据、真实模型成功率与校准偏差、真实 2×2 矩阵报告。

## 6. 测试结果

```text
pnpm -r test:
  packages/core     Test Files 3 passed, Tests 22 passed
  packages/harness  Test Files 2 passed, Tests 16 passed
  packages/models   Test Files 2 passed, Tests 13 passed
  packages/meta     Test Files 3 passed, Tests 23 passed
  packages/eval     Test Files 1 passed, Tests  4 passed
  packages/cli      Test Files 1 passed, Tests  4 passed
  合计 82 tests passed
pnpm exec tsc --noEmit -p tsconfig.json   # 通过
pnpm exec biome check .                   # 通过（0 error / 0 warning）
```

覆盖：schema、golden trace、三种 verifier、工具越界/符号链接/超时/截断、compiler lint（非法槽位/工具/maxTurns/tight steps）、library 版本递增不覆盖、router 硬约束与字典序门槛/容差/composite、scoring 合成与 n/(n+10)、calibration 聚合、Estimator 校准注入与重试回退、Reporter 模型版与确定性回退、FakeModel 集成（成功/失败升级 `escalated-success`/预算超限 `aborted`/不可逆 `human`/估计回退）、cassette 录制回放、AiSdkAdapter 本地 mock、12 题参考解全过、eval 3 任务子集矩阵、CLI e2e（run/estimate/score/calibration/harness/replay/eval/dry-run）。

## 7. 已知限制与未完成

1. **没有真实模型数据**：本环境没有 API key，未调用真实 API；`models/models.yaml` 的模型名和价格是示例，`data/public-benchmarks/models.yaml` 的静态分是 P1 手填示例值（已标注 illustrative），真实运行前需替换/校准。
2. **P1 只做 OpenAI-compatible 适配器**：`@ai-sdk/anthropic` 未接入；`provider: anthropic` 会明确报错。`ai` v7 的 `generateObject` 有 deprecation warning（功能测试通过），后续可迁移 `generateText + Output`。
3. **`run_command` 不是 OS 级沙箱**：只在 `runs/<traceId>/workspace` 作为 cwd 运行、清理环境变量（不暴露 API key）、60s 超时、8KB 输出截断；并尽力拒绝命令中的路径穿越（`../`、`..\`、单独的 `..` 路径段）和明显指向工作区外的绝对路径读（记 `tool.rejected`）。但 shell 通过变量、编码、脚本等仍可能绕过，**真正的隔离靠「工作区内没有秘密」**：API key 不进 workspace，隐藏测试在模型执行阶段不存在于 `runs/<traceId>/`，只在模型结束后的 verifier 阶段从 tasksets 源目录读出到 `fs.mkdtemp` 随机临时目录（workspace 副本 + verifiers 副本）运行并立即删除；真实模型场景仍建议后续加容器/namespace 隔离。文件工具 `read_file/write_file/list_dir` 有严格的相对路径与 symlink 越界拒绝并记 `tool.rejected`。
4. **FakeModel 的 `solution/` 是演示参考解**：只用于离线演示/测试，真实模型与 verifier 不使用；不要把 FakeModel 通过率当作任务难度或模型能力证据。
5. **Router v0 语义（P2-2 起补充 utility）**：选型仍按字典序（硬约束 → qualityFloor/qualityTolerance → `composite = cost_est + timeWeight×latency_est` 最小），`DispatchDecision.candidates` 记录每个候选的 `costEstUsd/latencyEstMs/utility/passedQualityGate/eliminatedReason`，其中 `utility = pSuccess − utilityCostWeight×costEstUsd − utilityLatencyWeight×(latencyEstMs/1000)`（默认 2 与 0.005，可在 `scoring/scoring.yaml` 调整）；`DispatchDecision.utility` 现在存选中候选的 rule utility（越大越好），utility 只用于通过质量门槛候选的平手/记录排序，不会救回低于质量门槛的候选。`qualityTolerance` 只在至少一个候选达到 qualityFloor 且达标候选多于一个时裁剪；无人达标时选最高 `P_success` 并设置更强模型 fallback（若已是最强模型则无更强 fallback）。`irreversible` 硬约束按模型 `tier: strong`（或未标 tier 时静态分≥0.85）+ medium/tight harness 过滤。
6. **评分合成口径**：`measured` 的标量用于合成的只有 `successRate`（`firstPassRate/toolFailureRate/escalationRate/costPerSuccessUsd/p95LatencyMs/samples` 都落盘可查）；`modelId === "unassigned"` 或 `outcome === "human"` 的报告不进入模型分/校准；`costPerSuccessUsd = 总成本 / 成功次数`；`p95LatencyMs` 用 nearest-rank；calibration 里的 `difficultyError = observedDifficulty - estimate.difficulty`（正数表示估计偏低）。
7. **确定性 Reporter 的规则**：`observedDifficulty` 以估计难度为底，失败/升级 +1、实际轮数 > 1.5×预计轮数 +1，clamp 1–5；`model.called` 的 `actual.costUsd` 统计到 Reporter 之前的估计+执行成本，`run.finished.costUsd` 包含 Reporter（若有）调用成本。
8. **FakeModel 模式下 Reporter 默认确定性**：无 key 演示时默认 `--reporter deterministic` 路径（模型版由测试覆盖）；`--reporter auto` 在 Fake 模式下会尝试模型（脚本为空）后回退确定性。真实模型下默认 auto。
9. **预算/不可逆**：不可逆任务只有命令行开关 `--allow-irreversible`，没有交互式人工 gate（P1 明确不做）；预算超限在每轮开始/模型调用后检查并 aborted，按轮数预算耗尽记 `budget.exceeded`。
10. **未做 P2/P3**：没有 harness 生成、没有小模型打分/utility 优化路由、没有 ACP/委派/AgentScore、没有 Web/UI、没有持久化队列、没有 streaming、没有多 provider 真实重试/退避策略、没有真实多轮重复评测（`repeats` 支持但默认 1）。
11. **任务集范围**：12 个零依赖 JS/JSON 任务只覆盖 code-fix/data-extract/refactor 三类，不涉及网络/安装依赖/大型仓库；隐藏测试由 verifier 命令以 `../verifiers/hidden.test.js` 引用，运行时只在隔离的随机临时目录中临时拷贝执行，验证结束即清理。
