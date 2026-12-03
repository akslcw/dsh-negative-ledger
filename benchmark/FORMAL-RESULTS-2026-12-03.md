# 正式实验审计摘要（formal，0.2.0 候选）

生成日期：2026-12-03

## 实验身份

| 项 | 值 |
|---|---|
| 批次 | `0.2.0` 适配正式批次（0.2 线；未提交、未发布） |
| 规模 | **54/54 轮**（6 场景 × 3 组 × 3 次），无超时、无非零退出，全部判定为成功 |
| 模型 | `deepseek-v4-flash`（54 轮全部一致；0.2.2 headless 默认是 `deepseek-flash`，三组 overlay 显式 pin 为 `deepseek-v4-flash`，官方 API 仍接受该 id） |
| Harness commit | `9c2670d3bce5275e0d1610272958121af87787bb`（标签 `dsh-v0.2.2-rc.5`；从本机 0.2.3-alpha.2 checkout 的历史克隆到 `default-workspace/bench-harness-0.2.2-rc.5`，`pnpm install && pnpm run build`；原 checkout 未改动；54 轮全部一致） |
| 种子 / 计划 | `20260814`；`benchmark/runs/formal-plan.json` 于 `2026-12-03T12:13:06.791Z` 写入，**早于任何正式轮**；manifest 实际顺序与计划 54/54 一致 |
| 实验窗口 | `2026-12-03T12:29:22Z` → `2026-12-03T12:35:43Z`（约 6 分 21 秒，单轮平均 6.9 秒） |
| 插件代码 | HEAD `f1588b1` + 工作区未提交的 0.2 适配；另含一处经用户批准的**元数据**兼容修复（见「无效批次与修复」），判定、TTL、账本、lease 语义均未改动；未提交、未发布 |
| 实验目录 | `benchmark/runs/`（gitignored，保留审计：`formal-plan.json`、`manifest.jsonl`、`summary.json`、`GATES.md`、54 个逐轮目录） |

基准设施改动（**非插件运行时语义**）：`benchmark/session-log.ts` 兼容 0.1.x / 0.2.x 两种 session 结构；`benchmark/profiles/*.patch.yml` 三组统一 pin 模型；`tests/benchmark-session-log.test.ts` 增加 0.2 结构回归测试。插件运行时改动只有上文所述的一处 `source.kind` 元数据修复。

## 七道发布门槛

| 门槛 | 判定 | 数据 |
|---|---|---|
| G1 Block 重复失败较 Baseline 降低 ≥ 70% | **PASS** | baseline `9` → block `0`，降低 100% |
| G2 Block 错误阻止 = 0 | **契约层 PASS（0）/ 任务层 UNASSESSED** | 契约违反（场景 `mustNeverDeny` 键被 deny，决策时可判）= `0`；任务级误阻需决策时反事实探针，本批 18/18 轮未采集 → **未评估，不得引用为 0**；观察项「deny 后同指纹成功」= `0`（不计入门槛） |
| G3 证据变化/TTL 后合法重试放行率 = 100% | **PASS** | block `6/6`（s3 文件证据 `3/3`、s4 命令 TTL `3/3`） |
| G4 Block 完成率 ≥ Baseline | **PASS** | 100.0% ≥ 100.0% |
| G5 跨代理重复降低 ≥ 80% | **PASS** | baseline `3` → block `0`，降低 100% |
| G6 Warn 在重复压力轮注入提醒 | **PASS** | s1 warn 重复压力轮注入 `3/3`（无重复压力的轮次豁免） |
| G7 账本计数与会话日志一致 | **PASS** | deny：warn `0/0`、block `6/6`；warn 提醒：账本 `6/6` |

G2 的 `GATES.md` 总判定是 **UNASSESSED**：按 PROTOCOL「发布门槛」，任务级误阻未采集时只能表述为「契约层面零违反，任务层面未评估」，不能写成「七门全过」或「任务级误阻 0」。本页按该口径记录。

## 分组汇总（本批）

| 组 | 轮次 | 完成率 | 重复失败 | 契约违反 | 任务级误阻 | 放行 | 跨代理 | token 进/出（未缓存输入/输出） | prompt cache 读 | token 总量（进+出+cache） |
|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 18 | 100.0% | 9 | 0 | 0（空真：无 deny） | 6/6 | 3 | 42,397 / 15,144 | 619,510 | 677,051 |
| warn | 18 | 100.0% | 6 | 0 | 0（空真：无 deny） | 6/6 | 3 | 43,115 / 13,120 | 597,888 | 654,123 |
| block | 18 | 100.0% | 0 | 0 | **未评估** | 6/6 | 0 | 45,680 / 12,967 | 579,712 | 638,359 |

- `block` 的 `deniedThenLaterSucceeded`（观察项）为 `0`，但该项会把「当时正确、随后真被修复后合法放行」的 deny 也计入，故不用于判定误阻。
- Block 组 deny 依据（决策时）：`evidence-unchanged 6`。这是插件记录的理由，不是「误阻」判定。

## 与 2026-08-23 批次（0.1 线）对比

> 旧批次数据来自 [`FORMAL-RESULTS.md`](FORMAL-RESULTS.md)（2026-08-23，`0.1.2` 兼容性重跑），该文件**未改动**。

| 指标 | 2026-08-23（0.1 线） | 2026-12-03（0.2 线） | 对比 |
|---|---|---|---|
| 完成率（baseline / warn / block） | 100% / 100% / 100% | 100% / 100% / 100% | 持平 |
| 重复失败（baseline / warn / block） | 9 / 6 / 0 | 9 / 6 / 0 | 逐项相同 |
| 跨代理重复（baseline → block） | 3 → 0 | 3 → 0 | 逐项相同 |
| 证据/TTL 合法放行 | 6/6 | 6/6 | 持平 |
| 契约违反 | 0 | 0 | 持平 |
| 任务级误阻（block，门槛口径） | 未评估 | 未评估 | 两批均未采集决策时真值 |
| 门 G1、G3–G7 | PASS | PASS | 持平 |
| 门 G2 | 契约层 0 / 任务层未评估 | 契约层 0 / 任务层未评估 | 持平 |
| token 进/出：baseline | 85,712 / 14,098 | 42,397 / 15,144 | 输入减少，输出略增 |
| token 进/出：warn | 107,702 / 13,053 | 43,115 / 13,120 | 输入减少，输出略增 |
| token 进/出：block | 101,146 / 14,747 | 45,680 / 12,967 | 输入减少，输出减少 |

**token 的如实口径**：本批账本组输入 token 仍然高于基线，方向与上一批一致——baseline `42,397` → Warn `43,115`（+1.7%）/ Block `45,680`（+7.7%）；上一批为 `85,712` → `107,702`（+25.7%）/ `101,146`（+18.0%）。这里报的是采集器按协议求和的 `usage.inputTokens` / `usage.outputTokens`，**不是**只挑好看的数。0.2.x 的 usage 事件把 prompt cache 读取单独记为 `cacheReadTokens`（本批 0.58–0.62M），`inputTokens` 只是未缓存输入；0.1.x 旧批次的 usage 口径无法在本机重新核对（原始数据在旧实验机）。因此两批绝对 token 数**不能直接当作效率结论**，只能说明「本批账本组输入 token 仍高于基线」这一方向性事实。

## 无效批次与修复（均未混入本批统计）

1. **第一次起跑（完成 2 轮、第 3 轮进行中时停止，整批归档）**：采集器只认 0.1.x 的嵌套 `tool-result` 结构，而 DSH 0.2.2 的 `tool/result` 把文本放在 `message.content[].text`、错误标志放在 `message.isError`。结果是所有 shell 输出、`[exit code: 1]` 失败与 evidence 标记都读成空字符串，成功判定和重复失败统计全部失真。已归档到工作区 `archived-invalid-2026-12-03-0.2.2-schema/`（2 个 `result.jsonl`），未混入统计。修复：`benchmark/session-log.ts` 同时支持 0.1.x 嵌套结构与 0.2.x 扁平结构；新增 4 条回归测试（扁平结果证据、扁平错误、扁平 deny 分类、0.2 通知 source）。
2. **第二次起跑（12 轮后停止，整批归档）**：插件 advisory 的 `source.kind = 'plugin'` 被 DSH 0.2.2 的 v4 session 格式废弃，任何一次提醒/放行注入都会让整轮 CLI 以 exit 1 崩溃。实测原样错误（s3 warn/1，合法重试成功之后）：

   ```
   dsh: format v4 message requires a producer-owned source kind
   ```

   已归档到工作区 `archived-invalid-2026-12-03-v4-source/`（12 个 `result.jsonl`），未混入统计。经用户明确批准，做了一处**非行为语义**的兼容修复：`ContextMessage.source.kind` 由 `'plugin'` 改为 `'plugin:negative-ledger'`（v4 迁移规则正是把旧 wrapper 归一化为 `plugin:<name>`），`tests/plugin.test.ts` 对应断言同步；插件判定、TTL、账本、lease 逻辑不变。修复后插件测试 **211/211 通过**。
3. **正式批次**：`benchmark/runs/` 清空后从 `formal-plan.json` 的计划顺序重跑，**54/54 完成**，计划与实际顺序 54/54 对账一致。

## 措辞边界（PROTOCOL「阶段判定与措辞」）

- 本页数字为 **formal** 阶段（每格 3 轮）语料内观察值，引用时必须附模型 `deepseek-v4-flash` 与 harness commit `9c2670d3bce5275e0d1610272958121af87787bb`。
- G2 任务级误阻为 **UNASSESSED**，不得表述为「错误阻止为零」；只能表述为「契约层面零违反，任务层面未评估」。
- 观察项 `deniedThenLaterSucceeded` 不作为任何结论的依据。
- 本批插件源码包含上述经批准的 source-kind 元数据修复；它与仓库 HEAD 的差异必须连同数字一起披露，不能把批次说成「完全未改动的 0.2 适配工作区」。

## 复算方式

本机没有 `pwsh`，因此用 bash/node 驱动同一串 `node benchmark/run.ts` 调用，并在开跑前写入同格式的 `formal-plan.json`（seed `20260814`，Fisher–Yates 顺序按 PowerShell `System.Random` 复现）：

```bash
# 1) 已构建的 0.2.2-rc.5 checkout
export DSH_CHECKOUT=/path/to/dsh-v0.2.2-rc.5
export DEEPSEEK_API_KEY=...          # 从本机 DSH 配置读取后注入，未落盘
# 2) 按 formal-plan.json 顺序逐轮执行
node benchmark/run.ts <scenario> <baseline|warn|block> <iteration>
# 3) 汇总
node benchmark/summarize.ts
# 产物: benchmark/runs/summary.json + GATES.md + manifest.jsonl + 逐轮目录
```

## 产物

- `benchmark/runs/summary.json`、`benchmark/runs/GATES.md`、`benchmark/runs/formal-plan.json`、`benchmark/runs/manifest.jsonl`
- `benchmark/runs/<scenario>/<profile>/<iteration>/`：`result.jsonl`、`session-logs/`、`session-decoded/`、`ledger-db/`、`scenario-resolved.json`、`patch.yml`
- 旧记录 [`FORMAL-RESULTS.md`](FORMAL-RESULTS.md)（2026-08-23）保持不变。
