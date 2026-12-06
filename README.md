# negative-ledger

An **evidence-bound negative-knowledge gate** for coding agents. It records **disproven paths** — failed commands, missing files, unworkable patches, unavailable APIs — along with the evidence behind each conclusion and when a retry is legitimate. When the evidence changes, the conclusion automatically invalidates.

[中文文档](README.zh.md) · npm package: `@akslcw/dsh-negative-ledger`

---

## Why it exists (and what it is not)

Coding agents — especially **subagents** starting with a fresh context or agents resuming after **compaction** — repeatedly re-run failing commands, re-read missing files, and hit rate-limited endpoints. Static blocklists lock agents out even after the file is fixed; vector memories lack deterministic gating.

- **Not a memory store**: stores no positive knowledge and performs no semantic recall.
- **Not a result cache**: stores disproven conclusions and their witnesses, not tool outputs.
- **Not a static blocklist**: every conclusion is bound to precondition witnesses (`fs/observed` or `stat`) and short retry TTLs; changing the file automatically releases the block.

## Core loop

1. **Record**: A tool call fails (`command_failed`, `file_missing`, `api_unavailable`, or per-file `apply_patch`) → stores an **outcome witness** (exit code / error code) + **precondition witnesses** (file state) + retry TTL.
2. **Match**: The next matching attempt hits by deterministic **fingerprint** (command + cwd, file path + cwd, or normalized HTTP endpoint).
3. **Gate**: While precondition witnesses are unchanged, the attempt is **advised** (`warn` mode) or **denied pre-dispatch** (`block` mode). Concurrent retries coordinate via transactional SQLite **retry leases** so only one agent probes at a time.
4. **Auto-invalidate & Resolve**: Any precondition change marks the fact **stale** and lifts interception; a successful retry marks it **resolved**.

---

## 10-Second Quick Start

Requires Node `^22.19.0 || >=24.0.0`.

### Claude Code / OpenCode / Antigravity / MCP

```sh
npx @akslcw/dsh-negative-ledger init --claude       # hooks.PreToolUse / PostToolUse / PostToolUseFailure
npx @akslcw/dsh-negative-ledger init --opencode     # .opencode/plugins/negative-ledger.ts (v2 & v1)
npx @akslcw/dsh-negative-ledger init --antigravity  # .agents/hooks.json (PreToolUse + PostToolUse)
npx @akslcw/dsh-negative-ledger init --mcp          # .mcp.json (Tier 3 stdio MCP server)
```

Add `--global` to write to user-wide config (`~/.claude/settings.json`, `~/.config/opencode/plugins/`, `~/.gemini/config/hooks.json`), and `--mode block|warn` or `--dir <path>` to customize.

### DeepSeek Harness (DSH)

```sh
dsh plugin --profile <name> add @akslcw/dsh-negative-ledger
dsh --profile <name> --dump-config   # verify "negative-ledger" layer
dsh --profile <name>
```

> **pnpm 11 note**: if `dsh plugin add` fails with `ERR_PNPM_IGNORED_BUILDS: better-sqlite3`, run `pnpm config set --location project strict-dep-builds false` in the profile directory and retry (`better-sqlite3` ships official prebuilds).

---

## Host Support Matrix

All adapters share the same transactional SQLite WAL ledger (`LedgerStore v3`) and [Adapter Contract v1](docs/ADAPTER-CONTRACT.md).

| Host | Tier | Entrypoint | Pre-Execute Deny | Post-Execute Push | File Invalidation |
|---|---|---|---|---|---|
| **DeepSeek Harness (DSH)** | Tier 1 | `.` (`apply`) | `tools/pre-execute` | `additionalContexts` | Native `fs/observed` (zero extra stat) |
| **OpenCode** (v2 & v1) | Tier 2 | `./opencode` | `execute.before` throw | Result/error augmentation | `file.edited` + `stat` |
| **Claude Code** | Tier 2 | `./claude-code` | `PreToolUse` `deny` | `additionalContext` | `Write`/`Edit` + `stat` |
| **Antigravity** | Tier 2 | `./antigravity` | `PreToolUse` `deny` | `PostToolUse` | `write_file`/`edit_file` + `stat` |
| **Any MCP Client** | Tier 3 | `./mcp` | Pull (`ledger_check`) | Pull (`ledger_record_*`) | Pull (`ledger_observe_file`) + TTL |

---

## CLI & Stats

```sh
npx @akslcw/dsh-negative-ledger [--dir <path>] [--backend sqlite|jsonl] <list | show <id> | stale | stats [--details] [--facts] | init ...>
```

`stats` reports cumulative, privacy-preserving aggregates (never exposes raw commands, paths, or endpoints by default; `--facts` opts in):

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

## Key Capabilities

- **Four fact families**: `command_failed` (shell + per-file `apply_patch`), `file_missing` (`FS_NOT_FOUND` / `ENOENT`), `api_unavailable` (HTTP 408/429/5xx & transport failures with `Retry-After` support), and `approach_rejected` (model-level).
- **Noise filtering (`commandRecording`)**: built-in rules skip expected non-zero exits (`grep`/`rg` 1–2, `diff` 1–2, `find` 1, test-runner setup errors, `curl`/`wget` 4xx/5xx) so benign exits never pollute the ledger.
- **Explicit command dependencies (`commandDependencies`)**: declare files a command depends on so fresh `fs/observed` changes release retries early before TTL expiry.
- **Fail-open circuit breaker & kill switch**: `failOpenTimeoutMs` (100ms), circuit breaker (3 failures → 30s cooldown), and `DSH_NEGATIVE_LEDGER_DISABLED=1` / `enabled: false` ensure the ledger can never stall or break the host.
- **Sub-2ms latency**: p95 at 10,000 facts is **< 2ms** on SQLite (`fs/observed` drained invalidation **0.049ms**).

---

## Documentation & Development

- [docs/DESIGN.md](docs/DESIGN.md) — Core data model, witness semantics, and verdict table
- [docs/DESIGN-SQLITE.md](docs/DESIGN-SQLITE.md) — Transactional SQLite WAL store, optimistic revisions, operation receipts, and retry leases
- [docs/RETRY-CONTRACT.md](docs/RETRY-CONTRACT.md) — Retry gating, `commandRecording`, `apply_patch` per-file attribution, notification dedup, and latency methodology
- [docs/ADAPTER-CONTRACT.md](docs/ADAPTER-CONTRACT.md) — Frozen 5-surface multi-host adapter contract and capability tiers

```sh
npm run typecheck
npm run build
npm test                        # 348 unit & integration tests
node smoke/opencode-smoke.ts    # cross-host OpenCode + Claude Code + MCP smoke
node demos/run-demos.ts         # standalone S1/S2/S3 walkthrough
```

## License

[MIT](LICENSE)
