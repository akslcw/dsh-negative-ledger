# negative-ledger

给编码 Agent 用的**证据约束负知识门禁（Negative-Knowledge Gate）**。它只记录**已被证伪的路径**——失败的命令、不存在的文件、不可用的补丁、暂时不可用的外部 API——连同结论背后的证据以及何时允许重试。环境证据一旦变化，结论自动失效。

[English](README.md) · npm 包名：`@akslcw/dsh-negative-ledger`

---

## 为什么需要它（以及它不是什么）

编码 Agent（尤其是上下文干净的**子代理**，以及触发 **compact 压缩**后继续运行的 Agent）经常重复执行刚失败过的命令、反复读取不存在的文件或撞击限流接口。静态黑名单会在文件修复后把 Agent 锁死，向量记忆又缺乏确定性拦截能力。

- **不是 memory**：不存正面知识，不做语义回忆。
- **不是 cache**：存的是“某条路径已证伪”的结论与见证，而不是工具输出缓存。
- **不是静态黑名单**：每条结论都绑定前提见证（`fs/observed` 或 `stat`）与短重试 TTL；文件一变，拦截自动撤销。

## 核心循环

1. **记账**：工具调用失败（`command_failed`、`file_missing`、`api_unavailable` 或逐文件 `apply_patch`）→ 记录 **outcome 见证**（退出码 / 错误码）+ **precondition 见证**（文件状态）+ 重试冷却 TTL。
2. **命中**：下一次相同尝试按确定性**指纹**命中（命令 + cwd、文件路径 + cwd 或规范化 HTTP 端点）。
3. **门禁**：只要前提见证未变，该尝试在 `warn` 模式下被**提醒**，或在 `block` 模式下**派发前直接拒绝**。并发子代理重试通过 SQLite 事务性 **retry lease** 协调，同一时刻只放行 1 个代理做验证。
4. **自动失效与消解**：任一前提变化 → 结论自动变 **stale** 放行重试；重试成功 → **resolved**。

---

## 10 秒快速上手

要求 Node `^22.19.0 || >=24.0.0`。

### Claude Code / OpenCode / Antigravity / MCP

```sh
npx @akslcw/dsh-negative-ledger init --claude       # 写入 PreToolUse / PostToolUse / PostToolUseFailure
npx @akslcw/dsh-negative-ledger init --opencode     # 生成 .opencode/plugins/negative-ledger.ts (v2 & v1)
npx @akslcw/dsh-negative-ledger init --antigravity  # 写入 .agents/hooks.json (PreToolUse + PostToolUse)
npx @akslcw/dsh-negative-ledger init --mcp          # 写入 .mcp.json (Tier 3 stdio MCP 服务)
```

加上 `--global` 可写入用户级全局配置（`~/.claude/settings.json`、`~/.config/opencode/plugins/`、`~/.gemini/config/hooks.json`），支持 `--mode block|warn` 与 `--dir <path>`。

### DeepSeek Harness (DSH)

```sh
dsh plugin --profile <name> add @akslcw/dsh-negative-ledger
dsh --profile <name> --dump-config   # 验证 "negative-ledger" 层已挂载
dsh --profile <name>
```

> **pnpm 11 注意**：若 `dsh plugin add` 报 `ERR_PNPM_IGNORED_BUILDS: better-sqlite3`，在 profile 目录执行 `pnpm config set --location project strict-dep-builds false` 后重跑即可（`better-sqlite3` 自带预编译产物，无需本机编译）。

---

## 多宿主支持矩阵

所有宿主共享同一份事务性 SQLite WAL 账本（`LedgerStore v3`）与 [Adapter 契约 v1](docs/ADAPTER-CONTRACT.md)。

| 宿主 | 分级 | 入口 | 派发前拦截 | 执行后通知 | 文件状态失效 |
|---|---|---|---|---|---|
| **DeepSeek Harness (DSH)** | Tier 1 | `.`（`apply`） | `tools/pre-execute` | `additionalContexts` | 原生 `fs/observed`（零额外 stat） |
| **OpenCode**（v2 & v1） | Tier 2 | `./opencode` | `execute.before` 抛错 | 回写结果/错误文本 | `file.edited` + `stat` |
| **Claude Code** | Tier 2 | `./claude-code` | `PreToolUse` `deny` | `additionalContext` | `Write`/`Edit` + `stat` |
| **Antigravity** | Tier 2 | `./antigravity` | `PreToolUse` `deny` | `PostToolUse` | `write_file`/`edit_file` + `stat` |
| **任意 MCP 客户端** | Tier 3 | `./mcp` | Pull（`ledger_check`） | Pull（`ledger_record_*`） | Pull（`ledger_observe_file`）+ TTL |

---

## CLI 与统计

```sh
npx @akslcw/dsh-negative-ledger [--dir <path>] [--backend sqlite|jsonl] <list | show <id> | stale | stats [--details] [--facts] | init ...>
```

`stats` 输出隐私安全的累计聚合指标（默认绝不泄露命令、路径或端点；加 `--facts` 才显式输出明细）：

```text
negative-ledger — .ledger (sqlite)
facts: 3 (active 2, stale 0, resolved 1, superseded 0; ttl-expired 0)
  command_failed 1 · file_missing 1 · api_unavailable 1
hit facts: 2
  repeated failures observed: 1
  warnings emitted: 1
  dispatches avoided: 3
fail-open: 0 recorded (health journal absent)
ledger: 24.0 KiB · oldest 12m · last update 45s
```

---

## 核心特性

- **四类负结论**：`command_failed`（shell 命令 + 逐文件 `apply_patch`）、`file_missing`（`FS_NOT_FOUND` / `ENOENT`）、`api_unavailable`（HTTP 408/429/5xx 与传输失败，支持 `Retry-After` 覆盖 TTL）、`approach_rejected`（数据模型预留）。
- **噪声过滤（`commandRecording`）**：内置规则自动跳过预期内的非零退出（`grep`/`rg` 1–2、`diff` 1–2、`find` 1、测试运行器启动错误、`curl`/`wget` 4xx/5xx），不污染账本。
- **显式命令依赖（`commandDependencies`）**：声明命令依赖的文件后，前提变化可提前解锁重试，无需死等 TTL。
- **Fail-open 熔断与总开关**：`failOpenTimeoutMs`（100ms）、熔断器（连续 3 次失败冷却 30s）以及 `DSH_NEGATIVE_LEDGER_DISABLED=1` / `enabled: false`，账本自身故障绝不拖垮宿主。
- **亚 2ms 延迟**：10,000 条事实时 SQLite 点查与记账 p95 **< 2ms**，`fs/observed` 后台失效 **0.049ms**。

---

## 文档与开发

- [docs/DESIGN.md](docs/DESIGN.md) — 核心数据模型、见证语义与裁决表
- [docs/DESIGN-SQLITE.md](docs/DESIGN-SQLITE.md) — 事务性 SQLite WAL 存储、乐观并发 revision、幂等操作收据与 retry lease
- [docs/RETRY-CONTRACT.md](docs/RETRY-CONTRACT.md) — 重试判定、`commandRecording`、`apply_patch` 逐文件归属、提醒去重与延迟基准方法
- [docs/ADAPTER-CONTRACT.md](docs/ADAPTER-CONTRACT.md) — 冻结的五面宿主无关 Adapter 契约与分级模型

```sh
npm run typecheck
npm run build
npm test                        # 348 条单测与集成测试
node smoke/opencode-smoke.ts    # OpenCode + Claude Code + MCP 跨宿主 smoke
node demos/run-demos.ts         # 独立 S1/S2/S3 演示
```

## 开源协议

[MIT](LICENSE)
