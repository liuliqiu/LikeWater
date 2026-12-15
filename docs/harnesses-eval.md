# 三种执行 harness 对比评测（2026-12-16）

> 模型：`strong-a`（deepseek-flash）· 任务集：`core-v0`（12 任务：code-fix 5 / data-extract 4 / refactor 3）· 每个 harness 12 次、repeats 1 · reporter deterministic · 原始报告 `results/harnesses-20261216-074609/`。

## 结论

| harness | 成功率 | 平均成本 | 单成功任务成本 | 平均轮数 | 失败 |
| --- | ---: | ---: | ---: | ---: | --- |
| `execute-opencode@1` | 11/12（91.7%） | $0.0162 | $0.0176 | 5.00 | de-meeting（模型把 `Project Atlas` 写成 `Atlas`） |
| `execute-pi@1` | 12/12（100%） | $0.0126 | $0.0126 | 4.67 | — |
| `execute-freehand@1` | 12/12（100%） | $0.0144 | $0.0144 | 4.83 | — |

- 三个 harness 都能用真实模型跑通；pi 风格（极简 prompt + 4 工具）最便宜、全过；freehand 次之、也全过；opencode 风格（长约定 prompt + 7 工具）同样稳定，唯一失败是模型输出细节错误（`Atlas` vs `Project Atlas`），不是 harness 的问题。
- 估计器系统性偏乐观：三者的 `Mean Difficulty Error` 在 1.0–1.17（估计难度比实际低约 1 档）→ 校准表可注入这条偏差。
- 本轮共花费约 **$0.85**（含 de-log-summary fixture 缺失导致的三次失败重跑 $0.33）。

## 评测过程中发现并修掉的任务集 bug

- `de-log-summary` 缺少 `workspace/server.log`（fixture 没放进仓库）→ 第一次矩阵里三个 harness 都因此失败（turns 耗尽 / 预算中止）。补了 `server.log`（7 行：INFO 3 / WARN 2 / ERROR 2，ERROR 同一消息两行）并让 `.gitignore` 放行 `tasksets/**/*.log`。
- 4 个 data-extract 任务的指令写「write workspace/final.json」，但 verifier 期望工作区根目录的 `final.json` → 统一改成 `final.json`。
- 修正后单独重跑了 `de-log-summary`：三个 harness 全部 success（opencode 6 轮 $0.0219、pi 5 轮 $0.0267、freehand 5 轮 $0.0162）。上表是并入重跑结果后的数字。

## 局限

- 每格只有 1 次（repeats 1），差异（尤其 pi vs freehand 的 $0.0126 vs $0.0144）在噪声范围内，不能当稳定结论；要比较需要 repeats ≥ 3。
- 只有 strong-a 一个模型；cheap-b、loose/medium 都没跑对比。
- 任务数量 12 个，偏少；de-meeting 的 `Atlas` 失败说明 verifier 的 exact-equals 对合理简写不宽容（保留为真实信号，但也可以改成更宽容的校验）。
