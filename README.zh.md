# dsh-negative-ledger

给编码 Agent 用的**失败知识账本**。它只记录**已被证伪的路径**——失败的命令、不存在的文件、被否定的方案、不可用的 API——连同每条结论背后的证据、以及何时可以重试。证据变化时，结论自动失效。

[English](README.md)

## 不是什么

- 不是 memory：不存正面知识、不做语义回忆。
- 不是 cache：存的是结论，不是工具结果。
- 不是 bug regression tracker：覆盖任意工具调用与文件读取，而非仅 bug 修复。

## 核心循环

1. 一次工具调用失败（非零退出码、`FS_NOT_FOUND` 等）→ 记录一条**负结论**：outcome 见证（退出码、错误码）+ precondition 见证（来自 DSH `fs/observed` 的文件状态）。
2. 下一次相同尝试按**指纹**命中（规范化命令 + cwd，或文件路径）。
3. 只要所有 precondition 见证未变，该尝试被**提醒**（`warn` 模式）或**阻止**（`block` 模式）。
4. 任一 precondition 变化 → 结论变 **stale**，提醒自动撤销、允许重试；重试成功 → **resolved**。

差异化：**DSH 原生、证据约束的持久负面记忆门禁**——失败结论随环境证据自动生效与吊销，并在并发代理之间保持事务一致。

## 快速开始：一条命令安装

```sh
dsh plugin --profile <name> add @akslcw/dsh-negative-ledger
```

安装并激活 bundle 层：随包发布的 `cordis.patch.yml`（由 `dsh.bundle` 清单声明）以生产默认值挂载账本策略——sqlite 后端、`warn` 模式、`.ledger` 目录、默认 TTL。先不启动、验证组合，再启动：

```sh
dsh --profile <name> --dump-config   # 可见 "@akslcw/dsh-negative-ledger" 层与 negative-ledger 行
dsh --profile <name>                 # 启动
```

卸载：`dsh plugin --profile <name> remove @akslcw/dsh-negative-ledger`。干净环境端到端 smoke（安装 → 层可见 → headless warn + sqlite 账本 → 卸载 → profile 仍可启动）：`powershell -File smoke/plugin-add-smoke.ps1`。

> **pnpm 11 注意**：pnpm ≥11 把「忽略构建脚本」升级为硬错误，`add` 会以 `ERR_PNPM_IGNORED_BUILDS: better-sqlite3` 失败。better-sqlite3 随包自带官方预编译产物，被忽略的脚本完全无害、不需要编译。在 profile 目录执行 `pnpm config set --location project strict-dep-builds false` 后重跑 `add` 即可。（若改为允许构建，则会从源码编译 better-sqlite3，需要 C++ 工具链。）

仅引擎 + CLI（checkout 内调试，不挂 DSH 组合）：

```sh
node src/cli.ts --dir .ledger stats
node demos/run-demos.ts      # S1 命令去重 / S2 缺失文件去重 / S3 证据失效，自带验收断言与节省报告
```

要求 Node `^22.19.0 || >=24.0.0`（与官方 DSH 的 engines 范围对齐）。

## CLI

```
node src/cli.ts [--dir <path>] [--backend sqlite|jsonl] <list | show <id> | stale | stats [--details] [--facts]>
```

显式 `--backend` 优先；否则按目录自动识别（`ledger.db` → sqlite、`ledger.jsonl` → jsonl）；两者皆无时使用主后端 sqlite。

| 命令 | 输出 |
|---|---|
| `list` | 全部事实：status、kind、id、claim |
| `show <id>` | 单条事实的格式化 JSON |
| `stale` | 因证据变化而失效的事实 |
| `stats` | 账本价值的聚合数字；默认不含 claim。`--details` 加按 kind/状态聚合；`--facts` 才输出 fact id 与 claim（显式隐私选择） |

## 看你的账本省了多少事

`stats` 是累计口径，且刻意安静：不主动推送周期消息。默认输出只有聚合数——不含命令、路径、endpoint 或 claim。下面是从测试夹具跑出的真实输出（3 条事实、2 条命中、1 条 TTL 过期、含 fail-open journal）：

```text
negative-ledger — .ledger (jsonl)
facts: 3 (active 3, stale 0, resolved 0, superseded 0; ttl-expired 1)
  command_failed 1 · file_missing 1 · api_unavailable 1
hit facts: 2
  repeated failures observed: 1
  warnings emitted: 1
  dispatches avoided: 1
fail-open: 3 recorded (pre 1, timeout 1, circuit 1; last 2026-12-06T03:32:19.152Z)
ledger: 1.6 KiB · oldest 1s · last update 1s
health journal: 179 B
```

`hit facts` 是“有任意命中的事实数”，不是命中次数。`repeated failures observed` 包含 warning 被抑制的重复；`warnings emitted` 是实际附加的提醒；`dispatches avoided` 是唯一“已证明避免的派发”，不是 token/成本估算。`ttl-expired` 是 active 且 `after` 已过的派生计数，不是 store status。所有计数都是累计值。

`stats --details` 增加按 kind 的事实/状态/命中/警告/避免派发聚合，仍不含 claim；`stats --facts` 才显式输出 fact id 与 claim。空账本只显示一句人话，不铺 0。fail-open 事件从 `<dir>/health.jsonl` 读取；该 journal 只含 `{at, category}`，绝不含错误消息、路径或命令，写入是 best-effort（只读目录会丢失事件，但不会让宿主失败）。

## 引擎 API

两个存储后端共用同一 `LedgerStore` seam：默认的事务性 SQLite 存储（`SqliteLedgerStore`：WAL、revision 乐观并发、操作收据、retry lease、JSONL 导入）与旧版单进程 JSONL 存储（`JsonlLedgerStore`）。

- `getFact(scope, kind, fingerprint)` / `queryFacts(filter)` — 当前事实（含 revision 与活跃 lease 摘要）。
- `commitAttemptDecision(request)` — 唯一裁决入口：`deny` / `observe-warn` / `verify-retry`（allow 与 stale-allow 都竞争 lease）；revision 冲突重读重算。
- `recordFact(input, meta)` — 记录被证伪的路径；重复追加同一 id 的版本；按操作收据与 `(fact, toolCallId, operation_kind)` 幂等。
- `transitionFacts(batch, meta)` — 批量全或无的状态转换（一次 FS observation 可失效多个 fact）。
- `settleLease(settlement)` — 持有者的重试结果：成功 → resolved，失败 → 新证据版本，取消 → 事实不动。
- `summarize(scope?)` — 三个诚实指标：`duplicateFailuresObserved` / `warningsEmitted` / `callsDenied`。不做 token 估算——那归轨迹实验室（#4）的 A/B 与回放 diff。

## DSH 接入

兼容性：已在 `@deepseek-ai/dsh-tools` `0.2.2-rc.5` 上验证。包中以可选 peer 声明 `>=0.1.1-rc.2 <0.3.0`，既标明支持的 DSH 事件接口范围，也不会额外安装第二份 DSH 运行时。

随包发布的 bundle 层即：

```yaml
- id: negative-ledger
  name: '@akslcw/dsh-negative-ledger'
```

在更后层的 patch（你的 profile 的 `cordis.patch.yml`）中按 `id` 覆盖该行——patch 会整体替换 `config`，改哪个键就重写全部：

```yaml
- id: negative-ledger
  name: '@akslcw/dsh-negative-ledger'
  config:
    backend: sqlite       # sqlite（默认，事务性）| jsonl（旧版单进程）
    mode: block           # off | warn | block（默认 warn）
    enabled: true         # false = 完全旁路；DSH_NEGATIVE_LEDGER_DISABLED 优先
    failOpenTimeoutMs: 100
    dir: .ledger          # 账本目录（默认 .ledger）
    commandRetryAfterMs: 300000   # 自动记录的命令事实的重试 TTL
    apiRetryAfterMs: 60000         # api_unavailable 事实的 TTL（Retry-After 可覆盖）
    commandTools: [bash, pwsh]   # 记录为 command_failed
    readTools: [read]            # 记录为 file_missing
    patchTools: [apply_patch]   # 可归属时逐文件记录；否则整包回退
    commandRecording:            # 按命令细分 shell 记录；内置默认表
      defaultAction: record
      rules:
        - commandTokens: [grep]
          exitCodes: [1, 2]      # 无匹配 / 搜索错误：不记
          action: skip
        - commandTokens: [rg]
          exitCodes: [1, 2]
          action: skip
```

- 存储连接与后台失效队列由插件 fiber 持有：卸载时先 drain 队列再关闭存储（HMR 安全）。

- `warn`（默认）：在 `tools/post-execute` 注入 `additionalContexts`；绝不阻止、绝不改写工具结果。
- `block`：在 `tools/pre-execute` 派发前 deny。被 deny 的调用仍会流经 post-execute，插件以自己的 deny 前缀识别并跳过，同一次尝试绝不双计。
- 自动记录的命令事实带短 `after` TTL（`commandRetryAfterMs`，默认 5 分钟）：block 模式到期自动放行，不会因瞬时故障永久锁死命令。`never`/`manual` 只留给显式、可信来源记录的事实。
- `commandRecording` 在记录前对失败的 shell 命令分类：预期内的非零结果（`grep`/`rg` 无匹配、`diff` 有差异、测试运行器启动失败、HTTP 4xx/5xx）不生成事实，真正的命令/测试失败仍然记录。只改变"什么进账本"；指纹、证据、TTL、lease 语义不变。详见 [RETRY-CONTRACT.md](RETRY-CONTRACT.md)。
- `apply_patch` 的失败在可安全归属时按文件操作（Add/Update/Delete/Move）逐条记录，包括首操作提交失败被宿主包装成单 refusal 的形态（`FS_PERMISSION_DENIED`、`FS_NOT_FOUND` 及其它文件失败码）；多 refusal 预检、`FS_SAME_TARGET`、解析失败回退到 0.2.0 整包事实。`isError=false` 但 operation 为 failed/unknown 的部分提交不算成功。详见 [RETRY-CONTRACT.md](RETRY-CONTRACT.md)。
- `off`：完全关闭记录与拦截。
- `fs/observed` 事件（`present`+version 或 `absent`）与 `file-state` 前提见证一一映射；通过 actor 关联发出观察的 exec，模型传入路径（按 session cwd 作用域化）与解析后的 displayPath 双键见证同一事实；每次观察变化即驱动失效，全程无需自己哈希文件。观察在读（命中与未命中）与写类操作（write/edit/apply_patch）时都会发出；宿主不要求文件先被观察才能写（没有先读后写的门），因此 `file_missing` 事实也会被首次写入自身发出的观察所释放。
- 成功结果经结算或无 lease 转换达成 resolved——重试成功后提醒撤销。
- 账本跨代理共享（子代理不重复父代理的失败）；计数在 sqlite 后端为事务列，在 jsonl 后端为追加式 hit 行。

安全姿态：

- claim 绝不包含原始命令文本；模型可见的预览经控制字符清理并限长。原始命令保留在账本文件里（它就是指纹）——文件以 0600 写入、目录 0700。
- 账本内容以引用的数据渲染，绝不当作指令注入。
- 单写者 JSONL 仅限旧版后端；sqlite 后端为多进程（WAL）。

## 故障放行与总开关

账本自身出错时**一律放行**：绝不拖垮宿主。

- **总开关。** 设置 `DSH_NEGATIVE_LEDGER_DISABLED=1`（也接受 `true`/`yes`/`on`，大小写不敏感），或在插件 config 里设 `enabled: false`。插件会完全旁路：不打开 store、不校验其余 config、不注册 listener、不触碰账本目录。环境变量优先；`mode: 'off'` 是较早的软关闭（仍打开 store，但不查不记）。
- **运行期故障。** `tools/pre-execute` 中任何 store 异常、`unavailable` 判定或超时都变成**放行**；`tools/post-execute` 中变成**不附加 contexts**，下游结果原样保留；`fs/observed` 的失败被吞掉并计数。正常证据 deny 与 block 模式的 `in-progress` deny 不变。
- **上限。** pre/post 协商有硬上限 `failOpenTimeoutMs`（默认 100ms）。连续 `failOpenAfterFailures`（默认 3）次 fail-open 后熔断 `failOpenCooldownMs`（默认 30000ms）；冷却后放一次探针，成功即恢复。坏 store 不会给每次调用都叠加超时。
- **启动期。** config 非法或 store 打不开/损坏时，向 console 报错一次并以旁路模式挂载，宿主正常启动；SQLite 构造失败会关闭已打开的句柄。
- **可观测性。** 运行期每类 fail-open 只 `console.warn` 一次，累加内存计数，并向 `<dir>/health.jsonl` 追加一条仅含类别的 best-effort 事件（0600；不含错误/路径/命令）。`createLedgerPolicy(...).health()` 仍是进程内实时视图；`stats` 读取该 journal。

与 `repeat-tool-reminder` 的边界：它是对会话内连续字节级重复的临时提醒；本账本是跨会话、绑定证据、自动失效的持久知识。

## 重试判定与提醒频率

未配置命令依赖，或缺少完整、新鲜的执行前观察时，命令失败只记录失败结果与冷却时间；此时即使文件已修复，也要等 TTL 到期才能在 block 模式下重试。提示会明确说明依据和冷却到期时间，不再把缺少证据称为“证据未变”。文件事实的当前证据缺失仍沿用保守裁决，但提示明确标为不完整。

`warningRepeatAfterMs` 默认 `60000`：同一策略实例、会话和事实的重复提醒在该间隔内去重；设为 `0` 可关闭去重，单独评估提示文案。失败证据改变、间隔到期或合法验证重试会允许再次提醒。去重仅保存在内存，每个会话最多 256 条；其他会话独立提醒，block 拒绝原因始终返回。

提醒不再附带累计统计；使用 CLI `stats` 查看。被去重的重复失败仍计入 `duplicateFailuresObserved`，只有实际附加的重复提醒增加 `warningsEmitted`。这一变化尚未进行在线成本实验，不能据此宣称节省 token。开发验收与 P2 边界见 [重试契约](RETRY-CONTRACT.md)。

## 延迟与开销（实测）

插件不调用模型、不访问网络；在线开销是本账本的本地工作。`benchmark/latency` 用 `process.hrtime.bigint()` 在合成混合账本（1/3 `command_failed`、1/3 `file_missing`、1/3 逐文件 `apply_patch`）上测进程内路径。每个 cell 使用 N=1000、200 次 warmup、两轮独立运行、独立账本副本和独立 warmup 副本；百分位为 nearest-rank。`mode: off` 为对照。

机器：ASUS ROG Strix G614JV，Intel Core i7-13650HX（14C/20T），15 GiB，Linux 7.3.6-11-omarchy，btrfs，Node 26.14.0，better-sqlite3 13.0.3，powersave governor。这是进程内微基准，不是 [`benchmark/PROTOCOL.md`](benchmark/PROTOCOL.md) 的模型在环正式实验。

p95，毫秒（run 1）。规模列为无关种子事实数；命中/重复/失效 cell 额外带 1 条目标事实。`net @10k` 为 10,000 事实时 p95 减去 `mode: off` p95。

**SQLite**

| 路径 | 0 | 100 | 1,000 | 10,000 | net @10k |
|---|---:|---:|---:|---:|---:|
| pre-execute 未命中 | 0.094 | 0.066 | 0.194 | 0.158 | +0.157 |
| pre-execute 命中（warn） | 0.100 | 0.132 | 0.226 | 0.185 | +0.184 |
| pre-execute 命中（block） | 0.477 | 0.782 | 0.803 | 0.654 | +0.653 |
| post-execute `command_failed` | 1.731 | 1.634 | 2.046 | 1.469 | +1.467 |
| post-execute `file_missing` | 1.410 | 1.165 | 1.827 | 1.619 | +1.617 |
| post-execute `apply_patch` / 文件 | 1.806 | 1.806 | 1.188 | 1.572 | +1.570 |
| `fs/observed` dispatch | 0.003 | 0.004 | 0.004 | 0.005 | +0.004 |
| `fs/observed` drained 扫描 | 0.043 | 0.074 | 0.065 | 0.049 | +0.046 |

**JSONL**

| 路径 | 0 | 100 | 1,000 | 10,000 | net @10k |
|---|---:|---:|---:|---:|---:|
| pre-execute 未命中 | 0.038 | 0.029 | 0.022 | 0.037 | +0.035 |
| pre-execute 命中（warn） | 0.065 | 0.053 | 0.034 | 0.059 | +0.057 |
| pre-execute 命中（block） | 0.108 | 0.082 | 0.108 | 0.122 | +0.121 |
| post-execute `command_failed` | 0.255 | 0.100 | 0.265 | 0.236 | +0.235 |
| post-execute `file_missing` | 0.278 | 0.255 | 0.162 | 0.147 | +0.145 |
| post-execute `apply_patch` / 文件 | 0.170 | 0.262 | 0.324 | 0.243 | +0.241 |
| `fs/observed` dispatch | 0.003 | 0.003 | 0.003 | 0.002 | +0.000 |
| `fs/observed` drained 扫描 | 0.034 | 0.033 | 0.047 | 0.042 | +0.039 |

0.5.0 的查询形状修复后，10,000 事实时点查与记账的 p95 在 SQLite 上低于 2ms、JSONL 上低于 0.3ms；`fs/observed` drained 失效为 **SQLite 0.049ms / JSONL 0.042ms**，此前为 204ms / 80ms。drained 成本现在取决于“见证路径与本次观察匹配的事实数”，而非账本总规模。apply 对 `fs/observed` 是 fire-and-forget：dispatch 行是同步成本，drained 行是后台完成成本。SQLite 记账长尾仍可见（p99 8.6–10.1ms，max 约 37ms）；first-record（N=200）在 10,000 事实时为 SQLite 1.1–1.6ms、JSONL 0.07–0.11ms。完整方法、修前数字与 caveat 见 [RETRY-CONTRACT.md](RETRY-CONTRACT.md)。原始结果本地保存在 `benchmark/latency/results/`；[`benchmark/latency/run-matrix.sh`](benchmark/latency/run-matrix.sh) 可复跑。

## 显式命令依赖

可在插件 `config` 中加入以下配置，让已观察的依赖变化允许提前验证重试：

```yaml
commandEvidenceMaxAgeMs: 60000
commandDependencies:
  - tool: bash
    commandLine: npm test
    cwd: /workspace/my-project
    files:
      - /workspace/my-project/package.json
      - /workspace/my-project/test.config.js
```

`tool`、完整命令文本和有效 `cwd` 必须精确匹配；`files` 使用 DSH 的绝对 `displayPath`，不支持 glob 或自动解析 shell。必须在命令执行前收到全部依赖的 `fs/observed`；声明文件不等于已经观察。观察接收超过 `commandEvidenceMaxAgeMs`（默认 60 秒）视为未知，继续使用 TTL。插件不增加文件读取或哈希。

失败记录保存执行前的观察快照；执行中或执行后才观察到的状态不会回填到这次快照。相关依赖新观察发生变化时允许验证，无关文件变化不影响；允许验证不代表成功，只有成功执行才标为 resolved。其他进程和重启后的实例需要重新接收观察。未配置时保持原行为。

## API 不可用

外部服务不可用导致的失败记为 `api_unavailable`，不再套用 `command_failed`。区别很重要：服务故障是临时外部条件，不是命令、路径或方案被证伪。

v1 只处理命令行里含明确 `http(s)://` URL 的失败；事实按规范化端点键控（`scheme://host[:port]/path`，去掉 query/userinfo/fragment，全局 scope）。触发：HTTP 408/429/5xx、传输失败（`curl` 7/28/52/55/56、`wget` 4、`ECONNREFUSED`、`ECONNRESET`、`ETIMEDOUT`、`EAI_AGAIN`、connection refused/reset 等）。408/429 以外的 HTTP 4xx、TLS 证书错误、`ENOTFOUND`/NXDOMAIN、URL 语法错误、无 URL 的命令仍是 `command_failed` 或按原规则 skip。`curl -f` 22 / `wget` 8 只有在输出暴露 408/429/5xx 时才改道 API；否则保持原 skip。

claim 只点名端点和“服务暂时不可用”，不含 query 或原始命令。重试 TTL 用 `apiRetryAfterMs`（默认 60s）；输出里有 `Retry-After` 头/日期时覆盖它（clamp 1s–1h）。API 事实没有 precondition：同 endpoint 成功一次或 TTL 到期即释放，不接 `fs/observed`。block 文案是“等服务恢复”，warn 是服务专用 advisory。一次调用只会记 `api_unavailable` 或 `command_failed`，绝不双记。预检时 API 事实优先；成功时同时消解 API 与 command 两边的既有事实。显式用户 `commandRecording` 规则仍优先于内置 classifier。

v1 限制：无 URL 的命令（`gh api`、`aws`、自定义 SDK 包装）不记为 API 不可用，仍是普通命令失败；`curl -f` 22 / `wget` 8 没有暴露状态码时也不记。

## 多宿主适配（1.0.0）

除 DeepSeek Harness（Tier 1 原生 push）外，`@akslcw/dsh-negative-ledger` 通过冻结的宿主无关契约（[ADAPTER-CONTRACT.md](ADAPTER-CONTRACT.md)）以单包多入口方式提供多宿主适配，并共享同一份事务性 SQLite 账本：

- **Adapter 契约 v1**（`@akslcw/dsh-negative-ledger/adapter`）：`createHostLedgerAdapter`，覆盖 pre-execute 决策、post-execute 观察、文件状态观察（含 `observePathWithStat`）、session/agent 身份稳定化与 Tier 1/2/3 降级分级。
- **OpenCode**（`@akslcw/dsh-negative-ledger/opencode`，Tier 2）：`createOpenCodePlugin` / `registerOpenCodeHooks` 适配 OpenCode v2（`ctx.tool.hook("execute.before" / "execute.after")` + `file.edited`），同时提供 `createOpenCodeV1Hooks` 兼容 1.x。
- **Claude Code hooks**（`@akslcw/dsh-negative-ledger/claude-code`，Tier 2）：`dsh-negative-ledger-claude-hook` stdin/stdout 钩子入口，支持 `PreToolUse`（`permissionDecision: "deny"`）、`PostToolUse` 与 `PostToolUseFailure`（`additionalContext`）及 `Write`/`Edit` 写后自动失效。
- **Antigravity hooks**（`@akslcw/dsh-negative-ledger/antigravity`，Tier 2）：`dsh-negative-ledger-antigravity-hook` `hooks.json` 钩子入口，支持 `PreToolUse`（`decision: "deny"`）与 `PostToolUse` 及 `write_file`/`edit_file` 写后自动失效。
- **MCP 兜底**（`@akslcw/dsh-negative-ledger/mcp`，Tier 3 pull 模型）：零依赖 JSON-RPC 2.0 stdio 服务（`dsh-negative-ledger-mcp`），暴露 `ledger_check`、`ledger_record_failure`、`ledger_record_success`、`ledger_observe_file` 与 `ledger_stats`。

一条命令接入任意宿主：

```sh
npx @akslcw/dsh-negative-ledger init --claude      # 或 --opencode / --antigravity / --mcp（加 --global 写入全局配置）
```

## 已知限制与后续

- **单写者 JSONL（旧版）**：`backend: jsonl` 保留 v0 单进程存储，供迁移与调试；该后端不支持多进程并发写。默认的 `backend: sqlite` 是事务性 WAL 存储，带唯一索引、幂等操作收据与崩溃恢复。
- 命令指纹使用调用 agent 的 session cwd；沙箱策略覆盖的 workspace root 对插件不可见。原始命令文本完整保留（不压缩空白），语义不同的 shell 程序不会碰撞，但等价改写的命令会各算一条。
- shell 记录按命令细分：`commandRecording` 内置默认表跳过预期内非零退出（`grep`/`rg` 1–2、`diff` 1–2、`find` 1、测试运行器启动失败、curl/wget HTTP 4xx/5xx），真正的失败仍记录；复合/包装命令回落到 `defaultAction`（默认 record）。详见 [RETRY-CONTRACT.md](RETRY-CONTRACT.md)。
- patch 的记录粒度是保守的：预检错误列出多个 refusal 时，宿主只给第一个 code，因此保留整包事实；逐文件键使用模型路径拼写 + cwd 作用域，所以 `a.txt` 与 `./a.txt` 仍算不同（与 read 一致），插件不做 symlink 解析。
- v0 只做指纹精确匹配，无语义相似检索。
- `approach_rejected` 仍只在数据模型中；`api_unavailable` 已按上文接线到含 URL 的命令失败。
- 有意不做 token 估算；轨迹实验室（#4）拥有 A/B 与回放 diff。
- 后续接缝：子代理契约结果携带 failed_attempts（#1）、active/stale 负结论投影进任务检查点（#3）、轨迹回归统计重复失败率（#4）、高风险失败路径提升为 fail-closed 规则（#2）。
