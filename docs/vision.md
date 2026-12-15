# 愿景与原则

## 命名

- **英文**：LikeWater
- **中文**：若水
- **出处**：《道德经》第八章，“上善若水，水善利万物，而不争，處眾人之所惡，故幾於道。”
- **意象**：水因势就形、利物而不争。映射到 agent 设计——不强行用一套固定流程套所有模型与任务，而是随能力与情境调整。

> 参考译文（D. C. Lau）：“Highest good is like water. Because water excels in benefiting the myriad creatures without contending with them and settles where none would like to be, it comes close to the way.”
> 参考译文（Legge）：“The highest excellence is like (that of) water... benefiting all things, and in its occupying... the low place which all men dislike. Hence (its way) is near to (that of) the Tao.”

## 问题

当前多数 agent 把大模型当作**可替换部件**（换个 API 就行），忽略了模型能力的真实差异：

- 前沿强模型具备更强的规划、工具调用与自我纠错能力，给予**过多束缚**会限制探索、抬高成本与延迟（如 FreeHand 所示的方向：更少的脚手架、更大的自主空间）。
- 中小/弱模型缺少上述能力，给予**过少束缚**则容易跑偏、漏步骤、幻觉。
- 多数用户默认“总用最强模型”，省心但并非总是最优（成本/延迟/可维护性需权衡）。

## 核心观点

1. **模型是决策支持器，有限场景下才是决策者。** 低风险、规则清晰、可验证、可回滚的动作可自动拍板；高风险/不可逆/涉责任的决策必须由人或硬规则门控。
2. **能力决定 harness 的松紧。** 模型能力不是榜单分数，而是本场景下的端到端成功率、工具/格式遵循、约束遵守、长上下文稳定性、可检测失败率、成本与延迟。
3. **分层与委派优于单一巨模型。** 按任务路由“模型 × harness”，并可委派子 agent 协作；用可观测的指标证明收益，而非凭感觉。

## 原则

- **按能力配约束**：强模型给目标+工具+验收标准；弱模型给分步流程+模板+检查点。
- **默认可升级**：低成本先跑，置信度低/校验失败/风险升高时升级到更强模型或更强流程。
- **硬约束不可省**：最小权限、工具白名单/沙箱、写操作校验（dry-run/差异预览）、敏感动作确认、日志审计、幂等与回滚。
- **证据优于宣称**：选型与路由基于本场景评测与现场核实，不迷信榜单与厂商宣传。
- **可观测、可回放**：记录路由决策与中间产物，才能度量、归因与改进。