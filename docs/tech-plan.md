# 技术方案（TypeScript + Node）

> 状态：草案 · 2026-12-15
> 对应 `docs/vision.md` 与 `docs/architecture.md`；本文件回答「怎么落地」。

## 1. 范围：先做什么、不做什么

**先做**一个可本地运行的内核：**任务 → 路由决策 → 模型 × harness → 执行校验 → 升级/回滚 → 可回放记录**，加一套固定任务集的评测器，用数据回答「分层是否比单一最强模型更好」。

**先不做**：Web 服务/UI、多租户、持久化队列、内置完整的 agent 框架。第一阶段是一个库 + 一个 CLI，全在单进程里跑。

## 2. 技术选型

| 层面 | 选择 | 理由 |
| --- | --- | --- |
| 运行时 | Node.js ≥ 22 LTS（开发机 24），纯 ESM | 原生 `fetch`、`node:test` 可用；ESM 与 TS 对齐 |
| 语言 | TypeScript 5.x，`strict` + `noUncheckedIndexedAccess` | 路由决策、追踪事件都是结构化数据，类型是刚需 |
| 包管理 | pnpm workspace（monorepo） | 内核/路由/harness/评测/CLI 分治，共享类型 |
| 校验 | zod | 路由决策、配置、工具入参、评测记录对外来数据一律 zod 校验 |
| Lint/Format | Biome（一工具搞定）或 eslint+prettier | 少两套配置，默认规则够用 |
| 测试 | Vitest | 快、TS 原生、mock 方便 |
| CLI | commander | 简单稳定，`likewater route/run/eval/replay` |
| 模型接入 | Vercel AI SDK（`ai` + 各 `@ai-sdk/*`）做 provider 适配 | 不重复写每家 SDK；模型画像、路由、追踪仍由自己掌握 |
| 追踪/回放 | 本地 JSONL 事件流（一行一事件，带 traceId + 序号） | 可 `tail`、可回放、可聚合，零基础设施 |
| 可选存储 | better-sqlite3（仅评测/查询用） | 任务少时 JSONL 足够，SQLite 是后置选项 |
| 假模型 | 录制回放（cassette）+ 脚本化 FakeProvider | 测试与评测可重复，不靠真模型 |

不引入：LangChain / 重型 agent 框架（它们把 harness 与工具绑死，恰好是我们要自由控制的部分）。

## 3. 仓库结构

```
LikeWater/
  packages/
    core/        # 类型、执行循环、升级规则、工具注册表、校验接口
    router/      # 规则特征 + 小模型打分兜底 → RouteDecision
    harness/     # loose / medium / tight 三档 harness 实现
    providers/   # ModelProvider 接口、AI SDK 适配、Fake/录制回放
    eval/        # 任务集加载、矩阵实验、指标聚合、报告
    cli/         # likewater 命令
  tasksets/      # 固定评测任务集（yaml + fixture 工作区 + verifier）
  docs/
```

## 4. 核心数据结构

```ts
type SideEffect = 'none' | 'reversible' | 'irreversible';

interface Task {
  id: string;
  input: string;
  kind: string;                 // 如 'code-fix' | 'data-extract' | 'route-only'
  sideEffect: SideEffect;
  budget?: { maxUsd?: number; maxTurns?: number; maxLatencyMs?: number };
  verifiers?: VerifierSpec[];   // 客观校验（跑测试、schema、精确匹配）
}

interface ModelProfile {
  id: string;                   // 'openai/gpt-5' | 'anthropic/claude-...'
  contextWindow: number;
  costPerMTok: { in: number; out: number };
  measured?: Record<string, {     // 按任务类别的本场景实测
    successRate: number; formatAdherence: number; toolAdherence: number;
    p95LatencyMs: number; costPerTask: number; samples: number;
  }>;
}

type HarnessLevel = 'loose' | 'medium' | 'tight';

interface HarnessSpec {
  id: string; level: HarnessLevel;
  maxTurns: number;
  tools: string[];              // 白名单
  steps?: string[];             // tight 档的固定步骤
  checkpoints?: string[];       // medium/tight 的检查点
  systemTemplateId?: string;
}

interface RouteDecision {
  modelId: string;
  harnessId: string;
  delegate: boolean;
  difficulty: 1 | 2 | 3 | 4 | 5;
  risk: 'low' | 'medium' | 'high';
  confidence: number;           // 0–1
  reasons: string[];            // 可回放的关键依据
}
```

追踪事件（JSONL 的一行）：

```ts
type TraceEvent =
  | { type: 'route.decided'; decision: RouteDecision }
  | { type: 'model.called'; modelId: string; inputTokens: number; outputTokens: number; costUsd: number; latencyMs: number }
  | { type: 'tool.called'; name: string; args: unknown; ok: boolean; dryRun?: boolean }
  | { type: 'verification.failed'; check: string; detail: string }
  | { type: 'escalated'; from: string; to: string; reason: string }
  | { type: 'human.gate'; question: string; answer: 'approve' | 'deny' }
  | { type: 'finished'; ok: boolean; result?: string };
// 每条都带 { traceId, seq, at }
```

## 5. 一次任务的执行流程

```
Task
 └─▶ router.decide(task, profiles)           // 规则特征优先，不确定才调小模型打分
       └─▶ pick harness(profile, difficulty, risk)
             └─▶ loop:
                   1. 组装上下文（system 模板 + 任务 + 历史 + 工具 schema）
                   2. 调模型（providers.call）
                   3. 解析工具调用 → 权限检查（白名单 / 沙箱路径 / dry-run）→ 执行
                   4. verifier 校验（测试 / schema / 规则）
                   5. 通过 → finished；失败/低置信/超时/预算超限 →
                       同一 harness 换更强模型，或换更紧 harness，或转人工 gate
             └─▶ 全程写 TraceEvent
```

**硬约束做在执行层，不指望模型自觉**：工具白名单、写操作先 dry-run 预览 diff、幂等（同输入同目标不重复生效）、不可逆动作一律过人工 gate、日志可追溯。

## 6. 路由（router 包）

1. **规则特征**（零成本）：任务 kind、输入长度、需要的工具数、sideEffect、历史失败率、预算上限。
2. **小模型打分兜底**：规则置信度不足时调一个便宜模型，输出 `{ difficulty, risk, confidence }`，zod 校验。
3. **不确定就升级**：`confidence < 阈值` 或硬触发器（工具失败≥N、校验失败、超时、上下文接近上限）→ 升一档（换更强模型或更紧 harness），并写 `escalated` 事件。
4. 每条 `RouteDecision.reasons` 记录依据，便于按 trace 回放调阈值。

## 7. 三档 harness

| 档 | 给什么 | 适用 |
| --- | --- | --- |
| loose | system 简述目标 + 工具 + 验收标准；模型自主规划；无固定步骤 | 实测强模型、低风险、可验证 |
| medium | 关键节点拆解、结构化输出 schema、2–3 个检查点 | 中等模型 / 中等难度 |
| tight | 固定步骤流水线 + 每步模板 + 逐步校验；LLM 只做局部（抽取/改写/判断） | 弱模型 / 高风险 / 强格式要求 |

每档 harness 是纯函数：`(ctx, model) => AsyncIterable<Step>`，共用 `core` 的循环、工具、校验与追踪——保证评测与线上跑的是同一套内核。

## 8. 评测（eval 包）

- **任务集** `tasksets/<name>/task.yaml`：prompt、fixture 工作区（复制到临时目录执行）、verifier（`npm test` / schema / 精确匹配）、sideEffect、成本上限。
- **实验矩阵**：`model × harness × router(rule|small-model|none)`，每格 N 次。
- **指标**：成功率、人工接管率、单成功任务成本、P95 延迟、可恢复率（失败后升级成功占比）、平均升级次数。
- **输出**：`eval-report.md` + `eval-report.json`；同任务集同版本可复跑。
- **确定性**：FakeProvider（脚本响应）测内核；cassette 录制回放测真实模型行为；真实模型评测固定 temperature 并记录版本快照。

## 9. CLI 形态

```bash
likewater route --task tasksets/demo/fix-test/task.yaml        # 只看路由决策
likewater run   --task tasksets/demo/fix-test/task.yaml        # 跑一次，打印 trace 摘要
likewater eval  --taskset tasksets/core-v0 --matrix matrix.yaml --out eval-report.md
likewater replay --trace traces/2026-12-15/xxx.jsonl           # 回放一条 trace
```

## 10. 里程碑

| 阶段 | 内容 | 产出 |
| --- | --- | --- |
| M0 | monorepo 骨架、类型与 zod schema、trace JSONL、FakeProvider、CLI 骨架、3 个示例任务定义 | 不接真模型也能跑通循环与追踪 |
| M1 | 接 1–2 家 provider、loose harness、一个真实 verifier（跑测试） | 第一个真实任务可端到端 |
| M2 | medium/tight harness、升级规则、规则版 router、评测矩阵 | 第一份 A/B 报告：强模型 solo vs 分层 |
| M3 | 小模型打分路由、子 agent 委派接口（隔离上下文与工具） | 路由与委派的收益可度量 |
| M4 | 人工 gate、回滚、在线灰度指标导出 | 可按风险分级上线 |

## 11. 关键取舍与风险

- **先用规则路由，不先上小模型**：路由成本要远低于执行，规则先跑出基线再决定哪里值得加模型。
- **自己拿住 harness 与追踪，不交给框架**：这是项目的核心资产；provider 适配可以用 AI SDK。
- **评测与运行时同一内核**：避免「评测一套、线上另一套」的数字失真。
- **模型画像文件化**：`profiles/*.yaml`，榜单只做初筛，数值以本任务集实测为准，可随版本更新。
- **风险**：模型价格/能力变化快（用可更新 profile 应对）；非确定性（用 Fake + 录制回放 + 多次采样应对）；范围膨胀（M0–M2 只碰代码类可客观验证的任务）。
