# P1 详细方案：估计 → 执行 → 复盘 → 评分（闭环）

> 状态：详细设计 · 2026-12-15
> 上游：`docs/architecture-v2.md`、`docs/tech-plan.md`。P1 的目标是把那条闭环用真实模型跑通并产出第一份数据；harness 动态生成、小模型打分路由、ACP 委派留给 P2/P3。

## 0. P1 验收标准（Definition of Done）

1. `likewater run --task tasksets/core-v0/<id>/task.yaml` 一条命令跑完：**估计 → 规则路由 → 载入 harness → 用真实模型执行 → verifier 校验 → 复盘 → 写 trace / report → 重算评分**。
2. 至少两家模型（一个强、一个便宜）可配；没有 key 时 `FakeModel` 也能完整跑通同一条链路（测试与演示用）。
3. `tasksets/core-v0` 固定任务集 ≥ 12 个任务、≥ 3 个任务类，全部**客观 verifier**（能跑出 pass/fail）。
4. 跑一遍 `likewater eval run` 的 2×2 矩阵（模型 × harness）产出 `report.md/json`：成功率、首次通过率、平均成本、P95、升级次数、估计误差。
5. `likewater score show` 能看到静态分 + 实测分 + 合成分的模型评分；`data/calibration.json` 有按任务类的估计偏差。
6. 全部单测、集成测试（FakeModel + 录制回放 cassette）通过；`ruff` 的 TS 等价（biome check）、`tsc --noEmit` 通过。

不在 P1：harness 自动生成（P2）、utility 优化/小模型打分路由（P2）、ACP 委派（P3）、人工交互 gate（P1 只做「不可逆任务默认拒绝」开关）、Web/UI、持久化队列。

## 1. 仓库落位（在 tech-plan 包结构上收窄为 6 个包）

```
LikeWater/
  package.json  pnpm-workspace.yaml  tsconfig.base.json  biome.json
  packages/
    core/      # 类型 + zod schema、trace 读写、store 路径、config、ToolRegistry、Verifier、Runtime 循环
    models/    # ModelAdapter、AiSdkAdapter（OpenAI-compatible / Anthropic）、FakeAdapter、Cassette
    harness/   # HarnessSpec schema、HarnessCompiler(lint)、HarnessLibrary(load/save/index)
    meta/      # Estimator、Reporter、Router v0（规则 utility）、scoring、calibration
    eval/      # taskset 加载、矩阵执行、报告渲染
    cli/       # likewater 命令
  tasksets/core-v0/…
  harnesses/          # 手写的模板 YAML（入库，版本化）
  models/models.yaml  # 模型静态配置（端点、价格、能力、上下文）
  scoring/scoring.yaml
  data/               # 运行产物（gitignore；含 scores、estimates、reports、calibration）
  traces/             # 运行产物（gitignore）
  runs/               # 任务工作区副本（gitignore）
```

## 2. 数据契约（zod schema，全部在 `core/schema`）

### 2.1 输入

```ts
interface TaskSpec {            // tasksets/<set>/<id>/task.yaml
  id: string; kind: string;     // 'code-fix' | 'data-extract' | 'refactor'
  input: string;                // 给模型的任务描述
  sideEffect: 'none' | 'reversible' | 'irreversible';
  tools?: string[];             // 允许的工具名（默认 read_file/write_file/list_dir/run_command）
  budget?: { maxUsd?: number; maxTurns?: number; maxLatencyMs?: number };
  workspace?: string;           // 相对任务目录的 fixture 目录
  verifiers: VerifierSpec[];
}
type VerifierSpec =
  | { type: 'command'; cmd: string; timeoutMs?: number }   // 在工作区执行，exit 0 = pass
  | { type: 'json_schema'; schema: string }                // 校验 final.json
  | { type: 'equals'; field: string; value: unknown };
```

### 2.2 估计与分派

```ts
interface TaskEstimate {
  difficulty: 1|2|3|4|5; risk: 'low'|'medium'|'high';
  verifiability: 'objective'|'weak'|'none';
  expectedTurns: number; neededCapabilities: string[];
  expectedCostUsd: number; expectedLatencyMs: number;
  confidence: number; reasons: string[];
}
interface DispatchDecision {
  modelId: string; harnessId: string; delegate: false;
  utility: number; reasons: string[];
  fallback?: { modelId?: string; reason: string };   // 升级目标
}
```

### 2.3 Harness

```ts
interface HarnessSpec {
  id: string; version: number; level: 'loose'|'medium'|'tight';
  target?: { models?: string[]; taskKinds?: string[] };
  systemTemplate: string;                 // {{input}} {{tools}} {{workspace}} {{acceptance}} 槽位
  steps?: { id: string; instruction: string; outputSchema?: string }[];
  checkpoints?: { afterStep?: string; kind: 'self-check'|'run-verifier' }[];
  tools: { allow: string[] };
  outputSchema?: string; maxTurns: number;
  escalationPolicy?: { onVerificationFail?: 'stronger-model'|'none' };
  createdBy: 'hand'|'generated';
}
```

### 2.4 Trace 事件（JSONL，每行 `{traceId, seq, at, type, ...}`）

`run.started` · `estimate.produced` · `dispatch.decided` · `harness.loaded` · `turn.started` · `model.called`（modelId, tokens, costUsd, latencyMs, finishReason） · `tool.called`（name, args 摘要, ok, latencyMs） · `tool.rejected`（原因） · `verification.result`（pass, checks） · `escalated`（from→to, reason） · `budget.exceeded` · `report.produced` · `run.finished`（outcome, costUsd, latencyMs）。

### 2.5 复盘

```ts
interface ExecutionReport {
  traceId: string; taskId: string; modelId: string; harnessId: string;
  outcome: 'success'|'failed'|'escalated-success'|'human'|'aborted';
  estimate: TaskEstimate;
  actual: { turns: number; toolCalls: number; toolFailures: number; verificationsPassed: number;
            verificationsFailed: number; escalations: number; costUsd: number; latencyMs: number };
  observedDifficulty: number;     // 1–5，由规则（轮数/失败/升级/成本）算，Reporter 可修正
  calibration: { difficultyError: number; costRatio: number; latencyRatio: number };
  attribution: string[]; recommendations: string[];
}
```

## 3. 模型适配（models 包）

- `ModelAdapter`：`{ id, capabilities, call(req): Promise<ModelResponse> }`。
- `AiSdkAdapter`：`ai` + `@ai-sdk/openai-compatible`（P1 主用，覆盖 OpenAI/DeepSeek/阿里云 Token Plan 等 OpenAI 兼容端点）；`@ai-sdk/anthropic` 可选。`models.yaml` 的 `providers` 声明命名凭据组（`baseUrlEnv, apiKeyEnv`），每项模型用 `provider` 引用，或沿用旧写法 `provider: openai-compatible` + 模型自带 `baseUrlEnv/apiKeyEnv`。模型另声明 `id, model, contextWindow, costPerMTok{in,out}, capabilities{tools,structuredOutput}` 等；key 只从环境变量读，不进库。缺 env 的模型标记不可用并在路由前剔除。
- `FakeAdapter`：脚本化响应（按轮次返回预设文本/工具调用），确定性、无网络。
- `Cassette`：录制真实调用的 request/response 到 `tests/fixtures/cassettes/*.json`，测试里回放（环境变量 `LW_CASSETTE=replay`）。
- 结构化输出（估计/复盘）：`generateObject` + zod；解析失败重试 1 次（附错误），仍失败 → 走确定性回退（见 §6）。

## 4. Harness（harness 包）

`HarnessCompiler`：zod 校验 → lint（槽位合法、工具在注册表白名单内、maxTurns ≤ 30、有验收标准或 verifier、tight 档必须有 steps）→ 编译成 `CompiledHarness`。
`HarnessLibrary`：目录 `harnesses/`，文件名 `<id>@<version>.yaml`；`index.json` 记（id, version, level, target, createdBy）；`load(id)` 取最新版或指定 `id@v`；`save` 时版本号自动递增、**拒绝覆盖**。

P1 手写 4 个模板（全部 `createdBy: hand`）：

| id | 档位 | 用途 | 要点 |
| --- | --- | --- | --- |
| `estimate-tight@1` | tight | 任务估计 | 无工具、单轮、强约束 JSON（TaskEstimate zod） |
| `execute-loose@1` | loose | 强模型执行 | 只给目标、工具、验收标准；自主规划；`maxTurns 12` |
| `execute-medium@1` | medium | 中等模型执行 | 先输出 3 步计划 → 执行 → 自检 → 交付；每 4 轮一个 checkpoint；`maxTurns 8` |
| `report-medium@1` | medium | 复盘 | 输入 trace 摘要，输出 ExecutionReport JSON |

## 5. Runtime（core 包）

1. **准备**：复制 `workspace` fixture 到 `runs/<traceId>/workspace/`；创建 trace writer。
2. **估计**：调 Estimator（meta 配置，默认 `estimate-tight` + 便宜模型），失败可用代码回退的默认估计（标注 `source: 'fallback'`）。
3. **分派**：Router v0（§7）给出 `modelId × harnessId` + 升级目标。
4. **执行循环**（最多 `maxTurns`）：
   - 拼上下文：system（harness 模板渲染）+ 任务 input + 历史消息 + 工具 schema；
   - 调模型 → 文本 或 工具调用；
   - 工具执行：`read_file/write_file/list_dir`（路径必须落在 `runs/<traceId>/workspace` 内，越界拒绝并记 `tool.rejected`）；`run_command`（cwd=workspace，超时 60s，输出截断 8KB，非零退出 ok=false；尽力拒绝 `../`、`..\` 和工作区外的绝对路径读并记 `tool.rejected`，但 shell 不是安全沙箱）；
   - 模型给最终文本 → 跑 verifier：模型执行阶段 `runs/<traceId>/` 下只有 `workspace/`，隐藏测试只在此刻从 tasksets 源目录读出到 `fs.mkdtemp` 随机临时目录（workspace + verifiers 副本）执行，结束立即清理；`json_schema/equals` 校验 `final.json`；
   - 预算检查（cost > maxUsd、turns 超限、总耗时）→ `budget.exceeded` → aborted。
5. **升级**：verifier 失败且 `escalationPolicy.onVerificationFail = 'stronger-model'` 且有 fallback → 换模型重跑一轮（**总轮数上限翻倍且只升一次**），记 `escalated`。
6. **不可逆**：`sideEffect: irreversible` 且没有 `--allow-irreversible` → 直接 `outcome: human` 结束（不做交互 gate）。
7. **复盘**：Reporter（`report-medium` + 强模型）读 trace 摘要输出 report；失败或 `--reporter deterministic` 时用代码生成（§6）。
8. **落盘**：trace JSONL、`data/estimates.jsonl`（对照行）、`data/reports.jsonl`；`Knowledge.recompute()`（可选 `--no-score` 跳过）。

## 6. 确定性回退（保证链路不断）

- Estimator 失败 → 默认估计 `{difficulty:3, risk: task.risk, expectedTurns:6, confidence:0.2, reasons:['fallback']}`。
- Reporter 失败 → 用规则计算 `ExecutionReport`：`observedDifficulty` 由规则合成（成功=估计难度、失败/升级 +1、轮数>预计 1.5 倍 +1），`attribution` 按失败阶段标记（`verification-failed` / `tool-failures>0` / `turns-exhausted` / `budget-exceeded`）。
- 估计算法本身用规则先跑（按 kind 的平均值冷启动），模型估计是增强。

## 7. Router v0（规则、可解释）：先保完成率，再选便宜、快的

选型是**字典序三段式**，不拿成功率换便宜：

对每个候选 `(model, harness)` 先算三个量：

```
P_success   = model.blendedScore(taskClass) × harnessLevelFit(harness.level, estimate.difficulty)
              harnessLevelFit: loose↔难度≤2 且模型强；medium↔难度 3；tight↔难度≥4 或 verifiability=weak
cost_est    = 模型价格 × 预计轮数 × 预计上下文 + harness 额外开销(固定 0 in v0)
latency_est = 模型 p95 延迟 × 预计轮数 + 工具/verifier 预计耗时
```

1. **硬约束过滤**：`irreversible` 只能强模型 + medium/tight；超预算的剔除；不支持所需工具/结构化输出的剔除。
2. **质量门槛（第一优先）**：
   - 保留 `P_success ≥ qualityFloor`（默认 0.8）的候选；
   - 若达标的超过一个，再只保留 `P_success ≥ max(P_success) − qualityTolerance`（默认 0.05）的候选——不为省钱去选明显更可能失败的；
   - 没有人达标 → 取 `P_success` 最高的那个，并把升级目标设为更强模型（`fallback`）。
3. **成本 + 时间（只在质量达标的候选里比）**：取 `composite = cost_est + timeWeight × latency_est` 最小者；`timeWeight` 默认 0.01 美元/秒（1 分钟 ≈ $0.6，可配）；composite 并列时先按 preferred provider 做 tie-break（见下），再取 `P_success` 高者。
   - **Preferred provider tie-break**：`scoring/scoring.yaml` 的 `routing.preferredProviders`（当前 `[aliyun-token-plan]`）只在已通过质量门槛、且 `composite` 并列的候选之间优先选择（同质量候选里的并列打破规则），**不改变质量门槛/容差结论**，也不会让低于质量门槛的候选胜出。
   - 缺凭据的模型在进入 Router 之前就被剔除并打警告，不参与硬约束/质量门槛/成本比较；全部模型都不可用时才报错并列出缺失的 env。

- 三个阈值放 `scoring/scoring.yaml`（`qualityFloor` / `qualityTolerance` / `timeWeight`），可调；`routing.preferredProviders` 只作 tie-break。
- `dispatch.decided` 里记录每个候选的 `P_success / cost_est / latency_est / composite`、是否过门槛、被淘汰的理由，以及最终 `reasons[]`。
- 升级目标：`fallback` = 若存在另一更强模型则选之。

## 8. 评分与校准（meta/scoring）

**静态分**：`data/public-benchmarks/models.yaml`：每个模型按任务类给 0–1 归一化分 + 来源 + 日期 + 原始数值。P1 手填 2–4 个模型即可（来源：AA 指数、LMArena、SWE-bench 等公开数值）。

**实测分**：`recompute()` 读 `data/reports.jsonl`，按 `(modelId, taskClass)` 聚合：
`successRate · firstPassRate · toolFailureRate · escalationRate · costPerSuccessUsd · p95LatencyMs · samples`。

**合成**：`blended = w_meas × measured + (1 − w_meas) × static`，`w_meas = n / (n + 10)`（n=实测样本数），无实测时 `static-only`。

**校准**：`calibration.json` 按 `kind` 统计 `mean(difficultyError)`、`mean(costRatio)`、样本数；Estimator prompt 注入最近校准（如「历史上 code-fix 的实际难度比你估计平均高 0.6」）。

**CLI**：`likewater score recompute [--from data/reports.jsonl]`、`likewater score show [--task-class code-fix]`、`likewater calibration show`。

## 9. 任务集 `tasksets/core-v0`（12 个，3 类）

| 类 | 数量 | 例子 | 客观 verifier |
| --- | --- | --- | --- |
| `code-fix` | 5 | 给有小 bug 的单文件 JS 项目 + 一条失败测试 | `node --test`（隐藏用例也在） |
| `data-extract` | 4 | 给一段文本/JSON，抽出结构化字段写 `final.json` | `json_schema` + 精确值 |
| `refactor` | 3 | 按要求重命名/拆分函数，保持行为 | `node --test` + 导出符号检查 |

每个任务目录：`task.yaml` + `workspace/`（含任务文件与可见测试；**隐藏测试**放 `verifiers/`，由 verifier 命令拷入后再跑，避免模型改测试）。难度标注（1–5）写进任务元数据，供校准对比用。

## 10. 评测矩阵

```
matrix.yaml:
  taskset: core-v0
  models: [strong-a, cheap-b]
  harnesses: [execute-loose@1, execute-medium@1]
  repeats: 1            # 非确定性强的模型设 2
  reporter: deterministic
```

`likewater eval run --matrix matrix.yaml --out results/<ts>/` 输出：
- `report.md`：每个 (model×harness) 的成功率、首次通过率、平均轮数、平均成本、P95、升级次数；
- `report.json`：明细（每条 task×model×harness 的 outcome、cost、turns、traceId）；
- 控制台打印表格。

## 11. CLI 命令（P1）

```
likewater estimate --task <task.yaml> [--json]
likewater run      --task <task.yaml> [--model m] [--harness h] [--dry-run] [--no-report] [--allow-irreversible] [--reporter auto|deterministic]
likewater score recompute|show [--task-class k]
likewater calibration show [--kind k]
likewater harness list|show <id>
likewater eval run --matrix <yaml> --out <dir>
likewater replay --trace <jsonl>
```

## 12. 测试策略

- **单测**：schema 解析、harness lint（非法槽位/工具被拒）、library 版本递增不覆盖、router 约束、评分合成与样本数、calibration 聚合、verifier 三种类型。
- **集成（FakeModel）**：任务成功路径 → trace 事件齐全 → report → scores 更新；verifier 失败 → 升级 → escalated-success；预算超限 → aborted；不可逆无开关 → human。
- **回放**：录制一次真实模型交互作 cassette，测试里回放保证真实适配路径不漂移（不联网）。
- **e2e**：`likewater run` 跑一个 FakeModel 任务退出码 0；`eval run` 对 3 任务小子集生成 report。

## 13. 任务拆解与顺序（预计 ~4–5 个工作日，1 个 worker）

| 步骤 | 内容 | 产出 |
| --- | --- | --- |
| 1. 骨架 | pnpm workspace、tsconfig、biome、vitest、config 加载、目录约定（`data/ traces/ runs/` gitignore） | 空包能 build/test |
| 2. 契约 | core/schema 全部 zod 类型、trace writer/reader | 契约单测 + 一个 golden trace |
| 3. harness | spec/compiler/library + 4 个模板 YAML | library 单测 |
| 4. models | ModelAdapter、FakeAdapter、AiSdkAdapter、Cassette | Fake 集成测试；真模型手工验证一次 |
| 5. runtime | workspace、工具、循环、verifier、升级、预算 | FakeModel 端到端集成测试 |
| 6. meta | Estimator、Router v0、Reporter（模型+确定性回退）、scoring、calibration | 单测 + FakeModel 闭环 |
| 7. eval | taskset core-v0（12 任务）、矩阵执行、report 渲染 | `eval run` 产出 report.md |
| 8. 验收 | 用真实模型跑 2×2 矩阵（或先用 1 模型跑通再扩），写 `docs/p1-report.md`（首份数据） | 验收报告 |

## 14. 风险与先约定

- **模型 key / 可用性**：需要主人提供至少一个 OpenAI-compatible 端点 + key（环境变量）；P1 默认用便宜模型跑估计/复盘，强模型只跑执行，控制花费（建议预算上限 $1–2 跑完全部评测）。
- **工具沙箱**：`run_command` 以 `runs/<traceId>/workspace` 为 cwd、60s 超时、无交互，并尽力拒绝路径穿越/工作区外绝对路径（非安全沙箱，真正隔离依赖工作区内没有秘密）；任务不依赖 `npm install`（零依赖 node 脚本），避免网络与不确定。
- **结构化输出差异**：解析失败 1 次修复重试 + 确定性回退，不让整条链路失败。
- **非确定性**：评测固定 temperature 0（若厂商支持）；`firstPassRate / repeats` 记录；cassette 只用于测试不用于评分。
- **成本归因**：每次 `model.called` 记 tokens 与估计成本；矩阵报告按「单次运行」与「单成功任务」两种口径给。
- **P2 钩子**：`HarnessLibrary` 版本化 + `HarnessScore` 表 + `createdBy` 字段已为动态生成留位；`reports.jsonl` 已带 `attribution` 与 `recommendations` 给后续 harness 生成用。
