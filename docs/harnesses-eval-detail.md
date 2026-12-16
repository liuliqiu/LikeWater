# 三种执行 harness 评测报告（时间 / Token / 费用明细）

> 模型：`strong-a`（deepseek-flash，DeepSeek 官方）· 任务集：`core-v0`（12 任务）· repeats 1 · reporter deterministic · 日期 2026-12-16。
> 汇总结论见 `docs/harnesses-eval.md`；本文件给逐条明细与资源消耗。

## 1. 汇总（修正 de-log-summary fixture 并并入重跑后）

| harness | 成功 | 输入 Token | 输出 Token | 总 Token | 费用 | 平均每任务 | 总耗时（运行） | 平均耗时 | 平均轮数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `execute-opencode@1` | 11/12 | 114,951 | 7,260 | 122,211 | $0.1941 | $0.0162 | 45.9s | 3.8s | 5.33 |
| `execute-pi@1` | 12/12 | 83,087 | 6,896 | 89,983 | $0.1509 | $0.0126 | 44.7s | 3.7s | 5.25 |
| `execute-freehand@1` | 12/12 | 100,872 | 6,810 | 107,682 | $0.1724 | $0.0144 | 42.9s | 3.6s | 5.42 |
| **合计** | **35/36** | **298,910** | **20,966** | **319,876** | **$0.5174** | — | **133.5s** | — | — |

- 费用按 `models.yaml` 里 strong-a 的标价折算（当时 ¥示例价 $1.25/$10 每百万 token）；换成实际计费会有出入，看相对值即可。
- 上表是「修正后」数字：初次矩阵 36 次正式跑了 12 个任务 × 3 harness，花 $0.781（其中 de-log-summary 三次失败因任务缺 server.log，白花 $0.33）；补 fixture 后单独重跑 de-log-summary × 3（$0.0649），上表用重跑结果替换了那三行。
- 墙钟时间：初次矩阵约 7 分钟（36 次顺序执行），重跑 3 次约 1 分钟。

## 2. 观察

- **token 结构**：输入占 93%（298,910 vs 20,966），因为 harness prompt + 工具 schema + 多轮历史都在输入里；想省成本，压缩 system prompt 和早停比换模型更直接。
- **三个 harness 的平均轮数差不多（5.25–5.42）**，都没碰轮数上限（maxTurns 10/12/16），说明 12 个任务的规模对 strong-a 偏小，harness 差异还没被拉出来。
- **opencode 唯一失败 de-meeting**：模型把 `Project Atlas` 写成 `Atlas`，属输出细节错误，不是 harness 问题；pi 和 freehand 全过。
- **估计器偏差**：三个 harness 的 difficultyError 都在 ~1 档（估计比实际低），说明下一轮应该把校准表注入估计 prompt。
- de-log-summary 修复后三个 harness 都一次通过（opencode 6 轮 / pi 5 轮 / freehand 5 轮）。

## 3. 逐条明细（36 次）

| task | kind | harness | outcome | turns | tokens in | tokens out | cost | latency |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| cf-clamp | code-fix | execute-opencode@1 | success | 5 | 9183 | 463 | $0.0144 | 4897ms |
| cf-clamp | code-fix | execute-pi@1 | success | 4 | 5359 | 434 | $0.0092 | 3734ms |
| cf-clamp | code-fix | execute-freehand@1 | success | 4 | 6470 | 413 | $0.0103 | 3714ms |
| cf-dedupe | code-fix | execute-opencode@1 | success | 5 | 8997 | 441 | $0.0137 | 4592ms |
| cf-dedupe | code-fix | execute-pi@1 | success | 5 | 6873 | 427 | $0.0110 | 4386ms |
| cf-dedupe | code-fix | execute-freehand@1 | success | 5 | 8171 | 425 | $0.0125 | 4274ms |
| cf-parse-query | code-fix | execute-opencode@1 | success | 5 | 9682 | 676 | $0.0168 | 5073ms |
| cf-parse-query | code-fix | execute-pi@1 | success | 5 | 7516 | 628 | $0.0136 | 4705ms |
| cf-parse-query | code-fix | execute-freehand@1 | success | 5 | 9174 | 844 | $0.0178 | 5027ms |
| cf-slugify | code-fix | execute-opencode@1 | success | 5 | 9260 | 533 | $0.0152 | 3703ms |
| cf-slugify | code-fix | execute-pi@1 | success | 4 | 5328 | 407 | $0.0091 | 2946ms |
| cf-slugify | code-fix | execute-freehand@1 | success | 5 | 8777 | 677 | $0.0160 | 4129ms |
| cf-sum-range | code-fix | execute-opencode@1 | success | 5 | 9550 | 710 | $0.0172 | 3796ms |
| cf-sum-range | code-fix | execute-pi@1 | success | 5 | 7061 | 448 | $0.0115 | 3581ms |
| cf-sum-range | code-fix | execute-freehand@1 | success | 5 | 8696 | 603 | $0.0151 | 3574ms |
| de-invoice | data-extract | execute-opencode@1 | success | 4 | 7503 | 471 | $0.0124 | 2504ms |
| de-invoice | data-extract | execute-pi@1 | success | 4 | 5777 | 465 | $0.0103 | 3176ms |
| de-invoice | data-extract | execute-freehand@1 | success | 4 | 6697 | 434 | $0.0111 | 2662ms |
| de-json-normalize | data-extract | execute-opencode@1 | success | 5 | 9492 | 582 | $0.0160 | 2750ms |
| de-json-normalize | data-extract | execute-pi@1 | success | 4 | 5377 | 410 | $0.0092 | 2453ms |
| de-json-normalize | data-extract | execute-freehand@1 | success | 5 | 8773 | 574 | $0.0151 | 2968ms |
| de-log-summary | data-extract | execute-opencode@1 | success | 10 | 12325 | 883 | $0.0219 | 4776ms |
| de-log-summary | data-extract | execute-pi@1 | success | 12 | 10184 | 1632 | $0.0267 | 6593ms |
| de-log-summary | data-extract | execute-freehand@1 | success | 12 | 9135 | 689 | $0.0162 | 3891ms |
| de-meeting | data-extract | execute-opencode@1 | failed | 5 | 9906 | 607 | $0.0168 | 3212ms |
| de-meeting | data-extract | execute-pi@1 | success | 5 | 7403 | 508 | $0.0127 | 3492ms |
| de-meeting | data-extract | execute-freehand@1 | success | 5 | 8680 | 543 | $0.0147 | 2869ms |
| rf-extract-helper | refactor | execute-opencode@1 | success | 5 | 9642 | 571 | $0.0158 | 3502ms |
| rf-extract-helper | refactor | execute-pi@1 | success | 5 | 7225 | 454 | $0.0116 | 2916ms |
| rf-extract-helper | refactor | execute-freehand@1 | success | 5 | 8721 | 494 | $0.0139 | 3101ms |
| rf-rename-calc | refactor | execute-opencode@1 | success | 5 | 9237 | 565 | $0.0155 | 3239ms |
| rf-rename-calc | refactor | execute-pi@1 | success | 5 | 7006 | 471 | $0.0118 | 3679ms |
| rf-rename-calc | refactor | execute-freehand@1 | success | 5 | 8325 | 467 | $0.0135 | 2820ms |
| rf-split-validate | refactor | execute-opencode@1 | success | 5 | 10174 | 758 | $0.0183 | 3846ms |
| rf-split-validate | refactor | execute-pi@1 | success | 5 | 7978 | 612 | $0.0142 | 3078ms |
| rf-split-validate | refactor | execute-freehand@1 | success | 5 | 9253 | 647 | $0.0161 | 3869ms |

## 4. 局限

- 每格 1 次（repeats 1），成本差异（pi $0.1509 vs freehand $0.1724）在噪声范围内，不能当稳定结论。
- 只有 strong-a 一个模型，且是 DeepSeek 官方端点；还没跑 cheap-b、loose/medium、以及 Aliyun Token Plan 下的 qwen3.8-flash / deepseek-v4.1-flash-1214。
- 任务规模偏小（平均 5 轮），harness 之间的差异被压缩。
