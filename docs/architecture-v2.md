# 架构 v2：模型感知、可估计、可复盘、可委派

> 状态：设计草案 · 2026-12-15
> 在 `docs/architecture.md`（原则）与 `docs/tech-plan.md`（TypeScript + Node 落地）之上，按五条要求细化：模型抽离与评分、任务估计与复盘、harness 动态生成/保存/加载、元层（评估/总结/选型）自身可路由、委派其他 agent（含 ACP）。

## 0. 一句话

**估计 → 分派 → 执行 → 复盘** 四步闭环。每一步都落到数据：估计产出 `TaskEstimate`，分派产出 `DispatchDecision`，执行产出 `Trace`，复盘产出 `ExecutionReport`。模型、harness、估计器、委派目标都有评分，评分一部分来自公开测评、一部分来自复盘回写。

```
Task
  │
  ├─▶ [Estimator]  (meta-routed: 便宜模型 + tight) ──▶ TaskEstimate
  │                                                       │
  ├─▶ [Router]  TaskEstimate + ModelScores + HarnessScores
  │        │ 选 (model × harness) 或 delegate
  │        ▼
  │   [HarnessLibrary] 命中 ── 没有/不够好 ──▶ [HarnessGenerator] → lint → 新版本入库
  │        ▼
  ├─▶ [Runtime]  执行 harness：模型调用 / 工具 / 校验 / 人工 gate / 升级 / 委派
  │        ▼
  │     Trace (JSONL) + Verifier 结果
  │
  ├─▶ [Reporter]  (meta-routed: 强模型) ──▶ ExecutionReport
  │        │  估计 vs 实际、失败归因、升级复盘
  │        ▼
  └─▶ [Knowledge]  回写：ModelScore / HarnessScore / EstimatorCalibration / AgentScore
```

## 1. 模型层：抽离与评分

### 1.1 抽离：`ModelAdapter`

模型只暴露最小能力接口，所有差异放进 `ModelProfile`：

```ts
interface ModelAdapter {
  id: string;                       // 'openai/gpt-5-mini'
  capabilities: {
    tools: boolean; structuredOutput: boolean; streaming: boolean;
    contextWindow: number; maxOutputTokens: number; modalities: string[];
  };
  call(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
  // ModelResponse: text / toolCalls / usage{tokens,costUsd} / latencyMs / finishReason
}
```

适配器实现：OpenAI-compatible / Anthropic（用 AI SDK）→ 把厂商响应归一成 `ModelResponse`。上层（router、harness、runtime）只认 `ModelAdapter`。

### 1.2 评分：`ModelScore`

**按任务类别分别打分**（不存在「通用最强模型」），分两路来源：

```ts
interface ModelScore {
  modelId: string;
  taskClass: string;                // 'code-fix' | 'data-extract' | 'planning' | 'route' | ...
  // 静态：公开测评，来源+日期+原始值，可追溯
  static: {
    source: string; fetchedAt: string; value: number; raw?: Record<string, number>;
  }[];
  // 实测：来自 ExecutionReport 聚合
  measured: {
    samples: number;
    successRate: number; firstPassRate: number;
    formatAdherence: number; toolAdherence: number;
    escalationRate: number; humanTakeoverRate: number;
    costPerSuccessUsd: number; p95LatencyMs: number;
    ci95: [number, number];        // 样本少时置信区间宽
  };
  // 合成：按任务类别可配权重，冷启动偏静态、样本足够后偏实测，带时间衰减
  blended: number;
  updatedAt: string;
}
```

- **公开数据**：`data/public-benchmarks/*.yaml`，手动或脚本导入（AA、LMArena、SWE-bench、Terminal-Bench、LiveCodeBench 等），归一化成 0–1 分维度，记录来源与抓取日期。
- **实测数据**：`Knowledge.recomputeScores()` 从 `data/reports.jsonl` 按 `(modelId, taskClass)` 聚合，近 N 天加权、置信区间；新模型样本为 0 时只用静态分（`blended` 标注 `source: 'static-only'`）。
- **权重**：`scoring.yaml` 里按任务类别配置，例如 `code-fix: { static: 0.3, measured: 0.7 }`。
- 不迷信榜单：静态分只是先验，复盘数据才是证据；两者都存原始记录以便审计。

## 2. 任务层：估计与复盘

### 2.1 `Task` 与 `TaskEstimate`

```ts
interface Task {
  id: string; input: string; kind: string;
  sideEffect: 'none' | 'reversible' | 'irreversible';
  tools?: string[]; budget?: Budget;
  verifiers?: VerifierSpec[];
  workspace?: string;                // 可执行任务的工作目录 fixture
}

interface TaskEstimate {
  difficulty: 1 | 2 | 3 | 4 | 5;
  risk: 'low' | 'medium' | 'high';
  verifiability: 'objective' | 'weak' | 'none';
  expectedTurns: number;
  neededCapabilities: ('code' | 'tools' | 'long-context' | 'planning' | 'domain')[];
  expectedCostUsd: number; expectedLatencyMs: number;
  confidence: number;                // 0–1
  reasons: string[];
  estimator: { modelId: string; harnessId: string; staticOnly: boolean };
}
```

**Estimator 自身是一个被路由的任务**（见 §4）：默认用便宜模型 + tight harness（结构化输出 + zod 校验 + 缺字段就重试/升级）；它是整个系统里唯一拿不到任务内容以外信息的环节，故意不看模型候选（避免「为了用某模型而估计」）。

### 2.2 `ExecutionReport`（复盘）

```ts
interface ExecutionReport {
  traceId: string; taskId: string;
  outcome: 'success' | 'failed' | 'escalated-success' | 'human' | 'aborted';
  estimate: TaskEstimate;
  actual: {
    observedDifficulty: number;      // 复盘模型根据过程打的分
    turns: number; toolCalls: number; toolFailures: number;
    verificationsPassed: number; verificationsFailed: number;
    escalations: number; costUsd: number; latencyMs: number;
  };
  calibration: {                     // 估计 vs 实际
    difficultyError: number; costRatio: number; latencyRatio: number;
    missedCapabilities: string[];
    estimateOverconfident: boolean;
  };
  attribution: string[];             // 失败/返工归因（模型能力、harness 不适配、估计偏差…）
  recommendations: string[];         // 给下游用：下次该换什么模型/harness
}
```

**比较与回写**：
- `estimate vs actual` → 写 `data/estimates.jsonl` 的对照，按 `kind` 维护估计校准表（例如「code-fix 的 difficulty 系统性低估 0.6」）；
- `outcome` 与 `attribution` → 回写模型分、harness 分、委派目标分（`Knowledge.update`）；
- 估计器升级：校准偏差超过阈值时，estimator 的 harness 模板加一条「历史同类任务平均实际难度 X，你的估计偏低」的注入上下文（不训练模型，纯检索增强）。

Reporter 也是被路由的任务：默认强模型 + medium harness；输入是 trace 摘要（事件流 + verifier 结果），不是原始全量上下文。

## 3. Harness 层：动态生成、保存、加载

### 3.1 Harness 是**数据**不是代码

```ts
interface HarnessSpec {
  id: string; version: number;
  level: 'loose' | 'medium' | 'tight';
  target: { models?: string[]; traits?: string[]; taskKinds?: string[] };
  systemTemplate: string;            // 支持 {{slot}} 槽位
  steps?: HarnessStep[];             // tight/medium：结构化步骤
  checkpoints?: Checkpoint[];        // 运行中自检/外部校验
  tools: { allow: string[]; permissions: Record<string, 'read' | 'write' | 'dry-run'> };
  outputSchema?: string;             // zod schema 名
  maxTurns: number;
  escalationPolicy: { onVerificationFail?: 'stronger-model' | 'tighter-harness' | 'human'; onTurnLimit?: ... };
  createdBy: 'hand' | 'generated'; basedOn?: string; notes?: string;
}
```

`HarnessSpec` 经 `HarnessCompiler`（zod 校验 + lint：只能用白名单工具、必须有验收标准或 verifier、步数/轮数上限、槽位合法）编译成可执行 `Harness`。

### 3.2 保存与加载：`HarnessLibrary`

- 落盘 `harnesses/<id>@<version>.yaml` + `index.json`（记录每个 harness 的适用对象与实测 `HarnessScore`：成功率、相对无 harness 的提升、平均额外开销）。**永不覆盖旧版本**，新版本递增。
- 加载：按 `(modelId 或 traits, taskKind, level)` 检索候选；命中按 `HarnessScore` 排序。
- 淘汰/晋升：连续 N 次不如基线则降级；被证明有效的标 `stable`。

### 3.3 动态生成：`HarnessGenerator`

触发条件：没有命中；命中的 harness 在该模型×任务类上成功率低于阈值/连续失败；人工要求。
输入：模型画像（能力、工具遵循、上下文、偏好，来自评分）+ `TaskEstimate` + 历史失败归因。
输出：一个新的 `HarnessSpec` 草案 → `HarnessCompiler` 校验 → **小样本冒烟**（在 1–3 个 probe 任务上跑，失败不直接淘汰但标 `experimental`）→ 入库。
安全：生成器不能发明新工具（只能从注册表选）；不能绕过 verifier 或人工 gate；改动有 diff 可审。

## 4. 路由与元路由：评估/总结/选型也用不同模型

### 4.1 分派：`Router`

输入 `TaskEstimate` + `ModelScore`（按 taskClass）+ `HarnessScore` + `AgentScore`（委派目标）+ 预算/风险约束。

选型按**字典序**，第一优先是完成率，第二才是成本与时间（细节见 `docs/p1-plan.md` §7）：

1. **硬约束过滤**：`irreversible` 强制 human gate 或强模型 + 紧 harness；超预算剔除。
2. **质量门槛**：估算 `P_success(model, harness) ≈ blended_score(model, taskClass) · harness_fit(model, taskKind, level) · estimate_adjust()`；保留 `P_success ≥ qualityFloor` 且 `≥ max(P_success) − qualityTolerance` 的候选。无人达标就取 `P_success` 最高者并设升级目标；**绝不为了省钱选明显更可能失败的**。
3. **成本 + 时间**：只在质量达标的候选里最小化 `composite = cost_est + timeWeight · latency_est`（`timeWeight` 可配）。

`dispatch.decided` 记录每个候选的三个量、是否过门槛、淘汰理由与最终 `reasons[]`。预算不足属于第 1 步过滤并在 trace 标注。输出 `DispatchDecision`（同 `RouteDecision`，多 `delegate?` 字段）。升级策略写在 `escalationPolicy` 里，由 runtime 执行，并写 `escalated` 事件。

### 4.2 元路由（meta-routing）

系统内部有多个「角色」调用：`estimator`、`reporter`、`harness-generator`、`router`（小模型打分兜底）、`evaluator`。每个角色都有自己的 `(候选模型 × harness × 预算)` 配置，**走同一个 Router**：

```yaml
meta:
  estimator:  { candidates: [small-a, small-b], harness: estimate-tight, budgetUsd: 0.002 }
  reporter:   { candidates: [strong-a, strong-b], harness: report-medium, budgetUsd: 0.02 }
  harvester:  { candidates: [mid-a], harness: json-extract-tight }
  harness-gen:{ candidates: [strong-a], harness: harness-author-medium }
```

元调用**不再递归估计**（防止无限套娃）：只做一次路由，有固定预算上限；它们的成本也进 trace，可单独统计。「评估、总结、选型也能换模型」就体现在这里——改 `meta.*.candidates` 或让 Router 按 `meta` 角色的实测分自动挑。

## 5. 委派层：其他 agent（含 ACP）

### 5.1 适配器：`AgentTarget`

```ts
interface AgentTarget {
  id: string; kind: 'acp' | 'subagent' | 'cli' | 'http';
  capabilities: { tools: boolean; workspaceWrite: boolean; contextWindow?: number; modalities: string[] };
  costModel: { unit: 'token' | 'call' | 'time'; estimate(est: TaskEstimate): number };
  invoke(brief: DelegationBrief, signal?: AbortSignal): Promise<AgentResult>;
}
```

**ACP 适配器**：实现 Agent Client Protocol 客户端（JSON-RPC over stdio：`initialize` → `newSession` → `prompt` 轮次，消费 `session/update` 事件流拿到消息/工具调用/计划更新；支持 `cancel`）。可接任何 ACP agent（opencode、claude-code、codex、gemini 等）。每个会话在独立工作区里跑，权限按 harness 的工具白名单下发。

### 5.2 委派也是任务

- **估计**：`Estimator` 对子任务给出估计（含「委派 vs 自己做」的成本/延迟/可靠性对比）；
- **分派**：`Router` 把 `AgentTarget` 当候选（有自己的 `AgentScore`：同类子任务成功率、返工率、耗时、信任等级），决定 delegate 还是自己做；
- **brief 编译**：`DelegationBrief` = 目标 + 上下文 + 约束 + 验收标准（verifiers 一并下发，对方做完我们仍用自己的 verifier 复核）；
- **结果**：`AgentResult` 回来后走同样的校验与 `ExecutionReport`（复盘里记录委派值不值、哪类子任务适合委派），回写 `AgentScore`。
- 原则：委派出去的工作**不能只剩对方一句话**——结果要过我们自己的校验；失败可回退到自己执行（升级路径之一）。

### 5.3 交接合同（HandoffContract，issue #34）

协议无关的语义合同，先定义「交接什么、交给谁、允许做什么、如何验收、失败怎么回滚」，后续再由 ACP/A2A 映射信封与传输。

- **`HandoffContract`**（`packages/core/src/handoff.ts`，`schemaVersion: 1`）：`direction`（`escalate | delegate | offload`）、`briefProfile`（`strong-to-weak | weak-to-strong`）、源/目标 `HandoffTargetRef`、objective、原始约束、验收标准（可复用 `verifierSpecs`）、`state`（workspace/diff 引用、artifacts、evidence、一行结果的 attemptedRoutes、openIssues）、最小权限 `permissions`、`budget`、`stopConditions` / `escalateConditions`、`rollback`、`ownership`（发起方默认且始终是最终 verifier，不能仅凭对方 `claimedResult` 宣称成功）。
- **`HandoffReceipt`**：接收方回执（`status`、stopReason、artifacts/evidence、`claimedResult`、成本未知时用 `costUnknown` 而不是伪造 0、`nextAction`）。
- **方向化 brief**：`validateHandoffContractForDirection` + `renderHandoffBrief` 纯函数。强到弱必填目标/约束/验收/权限（工具、写范围、审批策略）/停止与升级条件；弱到强必填原始任务与约束、workspace/diff/artifact 引用、测试/错误证据、attemptedRoutes、openIssues，并过滤私有推理与猜测。超限 evidence 截断并标 `truncated: true`，保留引用；写入前清洗密钥/凭据。缺关键字段返回显式 issue / `needs-input`，不生成空壳 brief。
- **落盘**：`writeHandoffFiles` / `readHandoffFiles` 在 `runs/<traceId>/handoff/<handoffId>/` 下原子写入并校验 `contract.json`、`brief.md`、`receipt.json`；回放不依赖外部 agent 或网络。
- **Trace 事件**：`handoff.decided`、`handoff.sent`、`handoff.received`、`handoff.verified`、`handoff.failed`（均可选向后兼容），`verification.result` 可携带可选 `handoffId` 关联；`summarizeHandoffTraceEvents` 可从 trace 还原「为什么交接、交了什么、验收是否通过」。
- **非目标**：本层不触发路由、不自动执行交接、不接网络协议（分别由 #2/#3/#4 负责）。

### 5.4 交接决策（HandoffDecision / AgentTarget / AgentScore，issue #35）

决策层：回答「该不该交接、交给谁、为什么不重做」，不发起真实外部调用（ACP/A2A 执行由 #36/#37 接入）。

- **类型/校验（core）**：`packages/core/src/handoff-decision.ts` 导出 `AgentTargetDescriptorSchema`（`internal | acp | a2a | human | restart`、capabilities、costModel、permissions、`trust`、可用性 `requirements`）、`HandoffTrigger`（15 个稳定 code）、`HandoffDecision`（`action: execute-local | handoff | restart-stronger | human`、`direction`、`briefProfile`、`from/selected`、`triggers`、`reasons`、`candidates`、`fallback`、`policyVersion`）、`HandoffCandidateEvaluation`、`AgentScoreEntry`/`AgentScoresFile`。`DispatchDecisionSchema` 新增可选 `handoff` 块，`delegate` 仍为 `literal(false)`，旧 trace/session 完全兼容。
- **配置**：根目录可选 `handoff.yaml`（缺失时默认 `enabled: false`，路由行为不变）。`loadHandoffConfig(rootDir)` / `parseHandoffConfig` 拒绝未知 kind、缺必填字段、重复 id、手工声明 internal/restart、未知 `fallbackTargetId`；错误带 target id。质量门槛/容差复用 `scoring/scoring.yaml` 的 `router.qualityFloor`/`qualityTolerance`；交接特有约束放在 `handoff.policy`（`maxHops`、`cooldownMs`、`restartCandidate`、`allowDowngradeWithoutVerification`、`irreversibleRequires`、`maxTransferBudgetRatio`、`verificationCostRatio`、transfer 成本率、`triggers`）。
- **目标注册（meta）**：`buildTargetRegistry` 生成内部 `model × harness` 目标、`restart`（强模型从头重做）目标与默认 `human` fallback，并与配置声明的 ACP/A2A/human 目标合并；`checkTargetAvailability` 只做本地 env/command 检查（不 spawn、不联网）。
- **选择算法**：`routeTaskWithHandoff` 按字典序执行：硬约束（能力/可用性/权限/预算/不可逆门控/`maxHops`/`cooldownMs`/已访问/禁 ping-pong/无验证不降级）→ 质量门槛（floor + tolerance，human 仅作 fallback 或强制 gate，绝不为省钱选低成功率目标）→ composite（执行 + 交接/上下文转移 + 验收；`restart` 只计完整重做成本）→ 确定性 tie-break（composite、P_success、utility、targetId）。每个候选记录 `eliminatedReason` 与 `scoreSource`。
- **触发器**：纯函数 `evaluateHandoffTriggers` 覆盖执行前（能力/上下文/工具/预算/风险/不可用）与执行中（verifier 失败、连续工具失败、轮数/上下文接近上限、成本/延迟超阈值、范围变化、agent/human 请求）；健康任务返回空列表。触发器只建议重新决策，候选选择仍走 Router/硬约束。
- **AgentScore**：`data/scores/agents.json`（`repoPaths().agentsScoresPath`），按 `(targetId, taskClass)` 查找；无实测样本时用 descriptor `trust` 冷启动先验并标记 `source: "cold-start"`，缺失分数不会被当成 0。回写由 #36/#37 实现。
- **Runtime 接口（仅类型）**：`RuntimeDeps` 增加可选 `handoffExecutor?: HandoffExecutor` 与 `evaluateHandoff?: HandoffEvaluator`（接收 `HandoffContract` / `HandoffDecision`，返回 `HandoffReceipt` / `HandoffDecision`）。未注入时行为与旧版一致；#35 只用 test double 验证接口。
- **Pipeline 接入**：`Pipeline` 在 `handoff.yaml` 启用时用 `routeTaskWithHandoff`（附 `loadAgentScores` 与初始 history），未启用/无文件时仍调用原 `routeTask`。


### 5.5 ACP 自动交接（issue #36）

- **包抽离**：新增 `@likewater/agents`（`packages/agents`）承载 ACP JSON-RPC framing、`AcpClient`、`splitAcpCommand`、`runAcpDelegate` 与 `AcpAgentTarget`；`packages/cli/src/acp-client.ts` / `acp.ts` 保留兼容重导出，ACP server 协议行为不变。依赖方向：`core` ← `agents` ← `meta`/`cli`，无 `meta → cli` 循环依赖。
- **AcpAgentTarget**：实现 #35 `HandoffExecutor`。`initialize` 校验 `protocolVersion === 1` 与 agent 能力（不满足按 capability-mismatch 拒绝，不硬发任务）；`session/new` 使用任务 workspace 的 `cwd`（`cwd: "workspace"` 或显式目录），`mcpServers: []`；`session/prompt` 发送 #34 方向化 brief（私有推理剔除、密钥脱敏、`maxPromptChars` 限制，完整 brief 存 `runs/<traceId>/handoff/<handoffId>/brief.md`）；采集 `agent_message_chunk` / `tool_call(_update)`（保留 id/title/kind/status/diff/输出摘要）/`plan`，未知 update 忽略；写 `external-result.json` 证据。`session/cancel` + 宽限后终止子进程；`end_turn` 仅表示接收方自述，Runtime 仍运行任务 verifier。
- **Runtime 闭环**（`packages/core/src/handoff-runtime.ts` + `runtime.ts`）：Router 决策进入交接时先记录 `handoff.decided`，生成/落盘 contract+brief，记录 `handoff.sent`，调用注入的 `handoffExecutor`；构造 `HandoffReceipt` 记录 `handoff.received`（含 `costUsd`/`costUnknown`/`latencyMs`/`permissionDecisions`）。有 verifier 时复用 staging 隔离在任务 workspace 验收，记录 `verification.result`（带 `handoffId`）与 `handoff.verified`；无 verifier 标记 `unverified` 不宣称验证成功。失败/超时/取消记录 `handoff.failed`，在 `maxHops`/visited/cooldown/预算内通过 `evaluateHandoff` 回退下一候选、`restart-stronger` 或 `human`，不形成 ping-pong。失败时按 checkpoint 恢复 workspace 并记录 `rollback`。
- **权限**：合同权限 ∩ 目标权限（不扩权）；无审批通道且策略非 `none` 保守拒绝；不可逆动作需双方允许或人工回调；决策写入 trace/receipt。
- **AgentScore**：`recordAgentScore` 按 `(targetId, taskClass)` 写 `data/scores/agents.json`（成功/返工/升级/首过/耗时/成本；未知成本样本不写 0 且不计入成本统计），不触碰 `models.json`。
- **兼容**：`handoff.yaml` 未启用或未声明带 `command` 的 ACP 目标时不注入 executor/evaluator，现有运行与测试不变；手动 `delegate --acp` / `run --acp` 保持原有输出与 `result.json`。
- **限制与 #37 复用**：`AcpAgentTarget` 与 `handoff-runtime.ts`（contract 构建、权限交集、验收、回滚、AgentScore 样本）可直接复用于 A2A target；外部 token 费用未知时保留 `costUnknown`。

### 5.6 A2A v1.0 远程 AgentTarget 客户端（issue #37）

`@likewater/agents` 新增 `packages/agents/src/a2a/`（`card.ts`、`client.ts`、`auth.ts`、`mapping.ts`、`artifact.ts`、`types.ts`、`index.ts`），实现 #35 的 `HandoffExecutor`，让 Router 把任务交接给远程 A2A agent。**只做客户端**（不做 A2A server）。

- **支持矩阵**：A2A v1.0；仅 **JSONRPC** 绑定（gRPC / HTTP+JSON 不实现，若 Agent Card 无兼容接口则 target 不可用）；安全：`none` / `bearer` / `api-key`（凭据仅从 env 读取，不落 YAML/trace/日志/错误，日志与收据脱敏 `Authorization`/Bearer/密钥值）；**未实现**：OAuth/PKCE、mTLS、Agent Card JWS 签名、多租户、push notifications（不使用 Create/Get/List/DeleteTaskPushNotificationConfig，用流式/订阅/轮询替代）。Agent Card 声明必需但 LikeWater 不支持的 extension 或安全方案 → 明确拒绝，不降级。
- **配置**（`handoff.yaml`，`kind: a2a`）：`agentCardUrl`（完整 URL 或 base URL → `/.well-known/agent-card.json`；仅 http/https，`http://` 仅允许 `127.0.0.1`/`localhost` 且需 `allowInsecureLocalhost: true`）、`auth`、`timeoutMs`、`pollIntervalMs`、`stream`、`cardCacheTtlMs`、`maxArtifactBytes`、`allowedArtifactHosts`、`materializeArtifacts`、`capabilities`、`costModel`。配置加载时校验 `agentCardUrl` 必填与 scheme；缺失 auth env 或非法 URL 使 target 不可用并给出原因（`checkTargetAvailability`），不阻塞其他 target。
- **发现与接口选择**：`discoverAgentCard` 拉取并缓存 Card（TTL，可强制刷新；401/403 刷新一次后报鉴权错误），解析 v1.0 `supportedInterfaces`，只选 `protocolBinding === "JSONRPC"` 且 `protocolVersion` 与 1.0 兼容的接口；请求带 `A2A-Version: 1.0` 头。使用 v1.0 形状：`ROLE_USER`/`ROLE_AGENT`、统一 `Part`（text/data/url/raw）、`TASK_STATE_*` 枚举（不使用 v0.3 旧字段）。
- **协议操作**（`A2AClient`，JSON-RPC 方法 `SendMessage` / `SendStreamingMessage` / `GetTask` / `CancelTask` / `SubscribeToTask`）：优先 `SendStreamingMessage`（SSE，解析 `statusUpdate`/`artifactUpdate`）；Card 不支持 streaming 时 `SendMessage(returnImmediately)` + `GetTask` 退避轮询；任务非终态时先 `SubscribeToTask`（不支持则回退轮询）。超时/调用方 abort 时用已创建的 `taskId` 尝试 `CancelTask` 并 `GetTask` 确认终态，**不重复发新 message 建任务**；仅对明确可重试错误（UNAVAILABLE/429/502/503/网络）有限重试且复用同一 `messageId`。
- **状态映射**：`TASK_STATE_COMPLETED` → `completed`（仍须本地验收）；`FAILED`/`REJECTED` → `failed`；`CANCELED` → `cancelled`；`INPUT_REQUIRED` → `needs-input`（`nextAction: human`，不自动猜测回复）；`AUTH_REQUIRED` → `needs-auth`（不自动重试/不绕过）；`SUBMITTED`/`WORKING` 非终态。错误按 JSON-RPC/google.rpc `reason` 映射可读文本（如 `TASK_NOT_FOUND`、`UNSUPPORTED_OPERATION`），区分 `auth` / `http` / `protocol` / `rpc` / `timeout` / `cancelled`。
- **HandoffContract ↔ A2A**：`buildHandoffMessage` 生成 `messageId: lw-handoff-<handoffId>`、`contextId`、文本 part（方向化 brief 摘要，`maxPromptChars`/上限截断）与 data part（`mediaType: application/json`，版本化扩展 URI **`urn:likewater:handoff:v1`**，含脱敏/去绝对路径/截断证据的 contract 与 refs）。不发送完整历史、私有推理/CoT、猜测、密钥/env、未脱敏绝对路径；`historyLength: 0`。回收 `Task`/`Message` 后若状态消息回显扩展 `urn:likewater:handoff:v1` 则 `contractEcho: true`；未回显则按标准 Task/Artifact 降级映射并记录 `contractEcho=false` 证据。
- **artifact 安全落地**：仅写入 `runs/<traceId>/handoff/<handoffId>/artifacts/`；拒绝 `..`/绝对路径/控制字符文件名，单文件 `maxArtifactBytes` 与总量（4×）上限；远程 URL 仅 http/https 且主机需在 `allowedArtifactHosts`；不自动执行不可信文件；`workspaceWrite` 为真时按安全文件名复制到 workspace 供本地 verifier 使用。
- **验收与 AgentScore**：`TASK_STATE_COMPLETED` 只是接收方自述；Runtime 复用 #36 的 staging 隔离验收，有 verifier 且证据落地则运行并记录 `handoff.verified`；无 verifier 标 `unverified`（不自动成功、不宣称验证通过）。失败/超时/取消/needs-input/needs-auth 计入 AgentScore（`(targetId, taskClass)`），cost 按 `costModel`（`token` 单位记录 `costUnknown` 而非 0），写入 `data/scores/agents.json`，不触碰 `models.json`。与 #35 `maxHops`/cooldown/visitedTargets/预算/回滚一致，A2A 失败后可按策略回退本地/ACP/restart/human。
- **Pipeline 接线**：`Pipeline` 的 `--handoff-target` 接受 `acp`/`a2a`；`handoffExecutor` 按目标 kind 分派 `AcpAgentTarget` / `A2AAgentTarget`；`handoffRuntimeOptions` 同时识别 `kind: a2a` 目标。
- **测试**：`packages/agents/test/a2a-mock-server.ts`（Node `node:http` 本地 mock，仅 127.0.0.1）覆盖 Agent Card、JSON-RPC 五个方法、SSE、可注入 401/不支持版本/缺 extension/INPUT_REQUIRED/AUTH_REQUIRED/超时/取消/artifact 安全；`a2a-target.test.ts` 与 `packages/meta/test/a2a-handoff.test.ts` 覆盖发现/缓存/接口选择、鉴权脱敏、同步/异步/流式/订阅/轮询、状态映射、扩展往返、artifact 安全、验收与 AgentScore 写回。无真实外网依赖。
- **已知限制**：不支持 gRPC/HTTP+JSON、push notifications、OAuth/PKCE、mTLS、Agent Card 签名、多租户；不做 agent 市场/自动发现、不做支付协议（AP2/x402）、不做多 agent 并行编排；未与官方 A2A SDK 做在线互操作（仅按 v1.0 规范 + 本地 mock 验证，互操作 smoke 可后续手动执行）；TLS 证书校验使用 Node 默认（不提供跳过校验选项）。

## 6. 数据与知识库

| 数据 | 位置 | 谁写 |
| --- | --- | --- |
| 公开测评原始值 | `data/public-benchmarks/<source>.yaml` | 导入脚本/人工 |
| 模型分 | `data/scores/models.json`（可重算） | `Knowledge.recomputeScores` |
| harness 库 | `harnesses/<id>@<v>.yaml` + `index.json` | 人工/生成器 |
| harness 分 | `data/scores/harnesses.json` | 复盘聚合 |
| 委派目标分 | `data/scores/agents.json` | 复盘聚合 |
| 估计 / 复盘 | `data/estimates.jsonl`、`data/reports.jsonl` | Runtime/Reporter |
| 执行追踪 | `traces/<date>/<traceId>.jsonl` | Runtime |
| 校准表 | `data/calibration.json`（按 kind） | `recompute` |
| 任务集 | `tasksets/<name>/` | 人工 |

所有聚合都从原始 JSONL 可重算，聚合结果只是缓存。

## 7. TS/Node 包结构（在 tech-plan 基础上）

```
packages/
  core/        # 类型 + zod schema、Runtime 循环、Trace、Verifier、工具注册表
  models/      # ModelAdapter、AI SDK 适配、public-benchmarks 导入
  scoring/     # ModelScore/AgentScore/HarnessScore 聚合、校准表
  estimator/   # Estimator（meta-routed）
  harness/     # HarnessSpec schema、Compiler、Library、Generator
  router/      # Router、DispatchDecision、utility 打分
  agents/      # AgentTarget + AcpAgentAdapter + subagent
  reporter/    # Reporter（meta-routed）→ ExecutionReport
  eval/        # tasksets、矩阵实验、报告
  store/       # JSONL/SQLite 读写、知识库
  cli/         # likewater estimate|route|run|report|score|harness|eval|replay
```

## 8. 关键取舍

1. **harness 是数据**：才能动态生成、diff、版本化、入库、评测；代码只负责编译与执行。
2. **评分按任务类别**：没有通用最强模型；静态分只作先验，实测分要有样本量与置信区间。
3. **元路由只做一层**：估计/复盘/选型本身可换模型，但不递归估计，防止成本与复杂度爆炸。
4. **复盘是核心资产**：没有 `estimate vs actual` 和归因，评分与 harness 就没有进化信号。
5. **委派 = 一类执行目标**：不另起一套流程，复用估计/校验/复盘，才能知道什么时候该委派。
6. **先确定性、后智能**：路由 utility、harness 检索、评分合成先用可解释规则 + 表格；小模型打分与 harness 生成是 M2 之后的事。

## 9. 分阶段

| 阶段 | 内容 |
| --- | --- |
| P0 | 类型/schema、Trace、FakeModel、HarnessSpec/Compiler/Library（手写 3 个模板）、JSONL store、CLI 骨架 |
| P1 | 真实模型适配 + Estimator（tight 模板）+ Runtime 执行 + Verifier + Reporter + 评分重算（静态+实测） |
| P2 | Router（utility 规则）+ 元路由配置 + 评测矩阵 A/B；HarnessGenerator + 冒烟 + 版本入库 |
| P3 | ACP 适配器 + 委派作为任务 + AgentScore |
| P4 | 估计校准闭环（注入历史偏差）、harness 自动升降级、在线指标导出 |
