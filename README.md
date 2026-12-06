# dsh-negative-ledger

A negative-knowledge ledger for coding agents. It records only **disproven paths** — failed commands, missing files, rejected approaches, unavailable APIs — together with the evidence behind each conclusion and the conditions under which a retry becomes legitimate. When the evidence changes, the conclusion is invalidated automatically.

[中文](README.zh.md)

## What it is not

- **Not memory**: no positive knowledge, no semantic recall.
- **Not a cache**: it stores conclusions, not tool results.
- **Not a bug regression tracker**: it covers any tool call and file read, not just fix attempts.

## The core loop

1. A tool call fails (non-zero exit, `FS_NOT_FOUND`, …) → a **negative fact** is recorded with outcome witnesses (exit code, error code) and precondition witnesses (file state from DSH's `fs/observed`).
2. The next identical attempt matches the fact's **fingerprint** (normalized command + cwd, or file path).
3. While every precondition witness is unchanged, the attempt is **warned** (`warn` mode) or **denied** (`block` mode).
4. Any precondition change marks the fact **stale** — the reminder is withdrawn and the retry is allowed. A successful retry marks it **resolved**.

The differentiation: a DSH-native, evidence-bound persistent negative-memory gate — failure conclusions activate and revoke themselves with the environmental evidence, and stay transactionally consistent across concurrent agents.

## Quick start — one-command install

```sh
dsh plugin --profile <name> add @akslcw/dsh-negative-ledger
```

Installs the package and activates its bundle layer: the shipped `cordis.patch.yml` (declared by the `dsh.bundle` manifest) mounts the ledger policy with production defaults — sqlite backend, `warn` mode, `.ledger` directory, default TTLs. Verify without booting, then boot:

```sh
dsh --profile <name> --dump-config   # the "@akslcw/dsh-negative-ledger" layer and its negative-ledger row
dsh --profile <name>                 # boot
```

Remove: `dsh plugin --profile <name> remove @akslcw/dsh-negative-ledger`. A clean-environment end-to-end smoke (add → layer → headless warn + sqlite ledger → remove → profile still boots) is `powershell -File smoke/plugin-add-smoke.ps1`.

> **pnpm 11 note**: pnpm ≥11 turns "ignored build scripts" into a hard error and fails the `add` with `ERR_PNPM_IGNORED_BUILDS: better-sqlite3`. better-sqlite3 ships official prebuilds, so the ignored script is harmless — no compilation happens. In the profile directory run `pnpm config set --location project strict-dep-builds false`, then re-run the `add`. (Allowing the build instead would compile better-sqlite3 from source and require a C++ toolchain.)

In-checkout hacking (engine and CLI only, no DSH composition):

```sh
node src/cli.ts --dir .ledger stats
node demos/run-demos.ts      # S1 command dedup, S2 missing-file dedup, S3 evidence-change invalidation
node smoke/real-mount.ts     # real-mount smoke inside a deepseek-harness checkout
```

Requires Node `^22.19.0 || >=24.0.0` (aligned with the official DSH engines range).

## CLI

```
node src/cli.ts [--dir <path>] [--backend sqlite|jsonl] <list | show <id> | stale | stats [--details] [--facts]>
```

The backend flag wins; otherwise the directory is auto-detected (`ledger.db` → sqlite, `ledger.jsonl` → jsonl); with neither present the primary sqlite backend is used.

| Command | Output |
|---|---|
| `list` | Every fact: status, kind, id, claim |
| `show <id>` | One fact as pretty JSON |
| `stale` | Facts invalidated by evidence change |
| `stats` | Aggregate ledger value; default has no claims. `--details` adds per-kind/status aggregates; `--facts` adds fact ids and claims (explicit privacy opt-in) |

## See what your ledger saved

`stats` is cumulative and deliberately quiet; it never pushes a periodic message. Default output contains only aggregate counts — no command, path, endpoint, or claim. It is real output from a test fixture with three facts, two hit facts, one TTL-expired command, and a fail-open journal:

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

`hit facts` counts facts with at least one hit, not the number of hits. `repeated failures observed` includes suppressed advisories; `warnings emitted` counts attached advisories; `dispatches avoided` is the only proven-avoided count (it is not a token/cost estimate). `ttl-expired` means an active fact whose `after` deadline has passed, not a stored status. All counters are cumulative.

`stats --details` adds per-kind facts/status/hit/warning/avoided aggregates without claims. `stats --facts` is the explicit opt-in for fact ids and claims. An empty ledger prints one sentence, not a wall of zeros. Fail-open events are read from `<dir>/health.jsonl`; that journal contains only `{at, category}` — never an error message, path, or command — and its writes are best-effort (a read-only ledger directory loses the event rather than failing the host).

## Engine API

Two store backends sit behind one `LedgerStore` seam: the default transactional SQLite store (`SqliteLedgerStore`: WAL, revision-based optimistic concurrency, operation receipts, retry leases, JSONL import) and the legacy single-process JSONL store (`JsonlLedgerStore`).

- `getFact(scope, kind, fingerprint)` / `queryFacts(filter)` — current facts with revision and active-lease summaries.
- `commitAttemptDecision(request)` — the only decision entry: `deny` / `observe-warn` / `verify-retry` (allow and stale-allow both compete for a lease); revision conflicts re-read and re-decide.
- `recordFact(input, meta)` — records a disproven path; repeats append versions on the same id; idempotent by operation receipt and `(fact, toolCallId, operation_kind)`.
- `transitionFacts(batch, meta)` — batched, all-or-nothing state transitions (one FS observation can invalidate many facts).
- `settleLease(settlement)` — the lease holder's retry outcome: succeeded → resolved, failed → new evidence version, released → fact untouched.
- `summarize(scope?)` — three honest counters: `duplicateFailuresObserved`, `warningsEmitted`, `callsDenied`. No token estimates — trajectory replay/A-B diffing owns that number.

## DSH integration

Compatibility: tested with `@deepseek-ai/dsh-tools` `0.2.2-rc.5`. The package declares `>=0.1.1-rc.2 <0.3.0` as an optional peer range, so it documents the supported DSH event surface without installing a second DSH runtime.

The bundle layer shipped in the package is exactly:

```yaml
- id: negative-ledger
  name: '@akslcw/dsh-negative-ledger'
```

Override the row by `id` in a later layer (your profile's `cordis.patch.yml`) — a patch replaces the whole `config`, so restate every key you change:

```yaml
- id: negative-ledger
  name: '@akslcw/dsh-negative-ledger'
  config:
    backend: sqlite       # sqlite (default, transactional) | jsonl (legacy single-process)
    mode: block           # off | warn | block (default warn)
    enabled: true         # false = complete bypass; DSH_NEGATIVE_LEDGER_DISABLED wins
    failOpenTimeoutMs: 100
    dir: .ledger          # ledger directory (default .ledger)
    commandRetryAfterMs: 300000   # TTL on auto-recorded command facts
    apiRetryAfterMs: 60000         # TTL on api_unavailable facts (Retry-After overrides)
    commandTools: [bash, pwsh]   # recorded as command_failed
    readTools: [read]            # recorded as file_missing
    patchTools: [apply_patch]   # per-file facts when attributable; whole-patch fallback
    commandRecording:            # per-command shell policy; defaults built in
      defaultAction: record
      rules:
        - commandTokens: [grep]
          exitCodes: [1, 2]      # no match / search error: not a fact
          action: skip
        - commandTokens: [rg]
          exitCodes: [1, 2]
          action: skip
```

- The store connection and the background invalidation queue are owned by the plugin fiber: disposal drains the queue and closes the store (HMR-safe).

- `warn` (default): attaches `additionalContexts` on `tools/post-execute`; never blocks, never rewrites tool results.
- `block`: denies at `tools/pre-execute` before dispatch. Denied calls still flow through post-execute and are recognized by the plugin's own denial prefix, so one attempt is never double-counted.
- Auto-recorded command facts carry a short `after` TTL (`commandRetryAfterMs`, default 5 minutes): `block` mode releases them automatically instead of locking a command forever on transient failures. `never`/`manual` are reserved for facts an explicit, trusted author recorded.
- `commandRecording` classifies a failed shell command before recording: expected-non-zero results (`grep`/`rg` no-match, `diff` differences, test-runner setup failures, HTTP 4xx/5xx) create no fact, while genuine command/test failures still do. It changes only what enters the ledger; fingerprint, evidence, TTL, and lease semantics are unchanged. See [RETRY-CONTRACT.md](RETRY-CONTRACT.md).
- `apply_patch` failures are keyed per file operation (Add/Update/Delete/Move) when the patch text can be attributed safely, including a single-refusal first-operation commit failure (`FS_PERMISSION_DENIED`, `FS_NOT_FOUND`, and the other file-failure codes); multi-refusal preflight errors, `FS_SAME_TARGET`, and unparsable text fall back to the 0.2.0 whole-patch fact. A partial commit (`isError=false` with failed/unknown operations) is not success. See [RETRY-CONTRACT.md](RETRY-CONTRACT.md).
- `off`: disables recording and interception entirely.
- `fs/observed` events (`present` with version, or `absent`) map one-to-one onto `file-state` precondition witnesses; the emitting execution is correlated so a model-supplied path (scoped by the session cwd) and the backend's resolved `displayPath` witness the same fact; every observation change drives invalidation, so file hashing is never needed. Observations are emitted on reads (hit and miss) and on mutations (write/edit/apply_patch) alike; the host does not require a file to be observed before it is written (no read-before-write gate), so a `file_missing` fact is also released by the observation a first write itself emits.
- Successful tool results resolve the fact through settlement or a lease-free transition — the reminder is withdrawn after a working retry.
- The ledger is shared across agents (subagents do not repeat the parent's failures); counters are transactional columns (sqlite) or append-only hit lines (jsonl).

Security posture:

- Claims never embed raw command text; model-facing previews are control-character-sanitized and length-capped. Raw commands stay in the ledger FILE (they are the fingerprint) — the file is written 0600 inside a 0700 directory.
- The ledger renders facts as quoted data, never as instructions.
- Single-writer JSONL applies to the legacy backend only; the sqlite backend is multi-process (WAL).

## Fail-open and kill switch

The ledger is **fail-open**: its own failure must never take the host down.

- **Kill switch.** Set `DSH_NEGATIVE_LEDGER_DISABLED=1` (also `true`/`yes`/`on`, case-insensitive) or `enabled: false` in the plugin config. The plugin then mounts in complete bypass: it does not open the store, validate the rest of the config, register listeners, or touch the ledger directory. The environment variable wins; `mode: 'off'` is the older softer off (store still opens, no queries/recording).
- **Runtime failures.** Any store exception, `unavailable` decision, or timeout in `tools/pre-execute` becomes **allow**; in `tools/post-execute` it becomes **no additional contexts**, preserving the downstream result. `fs/observed` failures are swallowed and counted. The normal evidence deny and the block-mode `in-progress` deny are unchanged.
- **Bounds.** Pre/post negotiation has a hard `failOpenTimeoutMs` (default 100ms). After `failOpenAfterFailures` (default 3) consecutive fail-open events, a circuit opens for `failOpenCooldownMs` (default 30000ms); one probe after the cooldown closes it on success. This keeps a broken store from adding its timeout to every call.
- **Startup.** Invalid config or an unopenable/corrupt store is reported once to the console and the plugin mounts in bypass; the host starts normally. A SQLite constructor failure closes the handle it opened.
- **Visibility.** Runtime fail-open emits a one-time `console.warn` per category, keeps in-memory counters, and appends a category-only event to `<dir>/health.jsonl` (0600, best-effort; no error/path/command). `createLedgerPolicy(...).health()` remains the live in-process view; `stats` reads the journal.

Boundary with `repeat-tool-reminder`: that guard nudges on byte-identical consecutive repeats within one session; the ledger is persistent, evidence-bound, and auto-invalidating across sessions.

## Retry decisions and warning frequency

Without configured dependencies and a complete fresh pre-dispatch observation snapshot, command failures carry only outcomes and a cooldown. A repaired file then cannot unlock a command before TTL expiry in block mode. Messages now describe the recorded cooldown and distinguish missing preconditions from incomplete or matching current evidence. The conservative verdict for unknown evidence is unchanged.

`warningRepeatAfterMs` defaults to `60000`; `0` disables suppression for text-only evaluation. Repeated advisories are limited per policy instance, session, and fact. Changed failure evidence, interval expiry, or an allowed verification permits another warning. The in-memory cache holds at most 256 entries per session; sessions remain independent and denial reasons are always returned.

Warnings no longer carry cumulative totals; use CLI `stats`. Suppressed repeats still increment `duplicateFailuresObserved`, while only attached repeat advisories increment `warningsEmitted`. No online cost improvement is claimed. See the development [retry contract](RETRY-CONTRACT.md) for validation and the P2 boundary.

## Latency and overhead (measured)

The policy makes no model calls and no network requests; its online cost is local ledger work. `benchmark/latency` measures the in-process paths with `process.hrtime.bigint()` on a synthetic mixed ledger (1/3 `command_failed`, 1/3 `file_missing`, 1/3 per-file `apply_patch`). Each cell uses N=1000, 200 warmup iterations, two independent runs, a fresh ledger copy, and a separate warmup copy; percentiles are nearest-rank. `mode: off` is the control.

Machine: ASUS ROG Strix G614JV, Intel Core i7-13650HX (14C/20T), 15 GiB, Linux 7.3.6-11-omarchy, btrfs, Node 26.14.0, better-sqlite3 13.0.3, powersave governor. This is an in-process microbenchmark, not the model-in-the-loop protocol in [`benchmark/PROTOCOL.md`](benchmark/PROTOCOL.md).

p95 in milliseconds (run 1). The scale is unrelated seed facts; hit/repeat/invalidation cells add one target fact. `net @10k` is p95 at 10,000 facts minus the `mode: off` p95.

**SQLite**

| path | 0 | 100 | 1,000 | 10,000 | net @10k |
|---|---:|---:|---:|---:|---:|
| pre-execute miss | 0.094 | 0.066 | 0.194 | 0.158 | +0.157 |
| pre-execute hit (warn) | 0.100 | 0.132 | 0.226 | 0.185 | +0.184 |
| pre-execute hit (block) | 0.477 | 0.782 | 0.803 | 0.654 | +0.653 |
| post-execute `command_failed` | 1.731 | 1.634 | 2.046 | 1.469 | +1.467 |
| post-execute `file_missing` | 1.410 | 1.165 | 1.827 | 1.619 | +1.617 |
| post-execute `apply_patch` / file | 1.806 | 1.806 | 1.188 | 1.572 | +1.570 |
| `fs/observed` dispatch | 0.003 | 0.004 | 0.004 | 0.005 | +0.004 |
| `fs/observed` drained scan | 0.043 | 0.074 | 0.065 | 0.049 | +0.046 |

**JSONL**

| path | 0 | 100 | 1,000 | 10,000 | net @10k |
|---|---:|---:|---:|---:|---:|
| pre-execute miss | 0.038 | 0.029 | 0.022 | 0.037 | +0.035 |
| pre-execute hit (warn) | 0.065 | 0.053 | 0.034 | 0.059 | +0.057 |
| pre-execute hit (block) | 0.108 | 0.082 | 0.108 | 0.122 | +0.121 |
| post-execute `command_failed` | 0.255 | 0.100 | 0.265 | 0.236 | +0.235 |
| post-execute `file_missing` | 0.278 | 0.255 | 0.162 | 0.147 | +0.145 |
| post-execute `apply_patch` / file | 0.170 | 0.262 | 0.324 | 0.243 | +0.241 |
| `fs/observed` dispatch | 0.003 | 0.003 | 0.003 | 0.002 | +0.000 |
| `fs/observed` drained scan | 0.034 | 0.033 | 0.047 | 0.042 | +0.039 |

After the 0.5.0 query-shape fixes, point checks and post-execute recording are sub-2ms p95 at 10,000 facts (SQLite) and sub-0.3ms (JSONL); `fs/observed` drained invalidation is **0.049ms SQLite / 0.042ms JSONL**, down from 204ms / 80ms. Drained cost now follows the number of facts whose witness matches the observation, not the total ledger size. The apply wrapper fires `fs/observed` without awaiting it: the dispatch row is the synchronous cost, and the drained row is the background completion. SQLite post-execute tails remain visible (p99 8.6–10.1ms, max up to ~37ms); first-record keys (N=200) are 1.1–1.6ms SQLite and 0.07–0.11ms JSONL at 10,000 facts. See [RETRY-CONTRACT.md](RETRY-CONTRACT.md) for the full method, pre-fix numbers and caveats. Raw results are local under `benchmark/latency/results/`; [`benchmark/latency/run-matrix.sh`](benchmark/latency/run-matrix.sh) regenerates the matrix.

## Explicit command dependencies

Add trusted rules to the plugin `config` to permit verification after observed dependency changes:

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

Tool, full command text, and effective cwd must match exactly. Files are absolute DSH `displayPath` values; no globbing or shell dependency inference is performed. All dependencies need `fs/observed` observations before execution. A declaration is not an observation. Received observations older than `commandEvidenceMaxAgeMs` (default 60 seconds) are unknown; the policy falls back to TTL. No extra filesystem reads or hashing are performed.

Failure records use pre-dispatch evidence, never retroactively captured observations. A fresh changed dependency permits verification, while unrelated changes do not. Only successful execution resolves the fact. Another process or restarted policy needs its own observations. With no rules, existing command behavior is preserved.

## API availability failures

Failures caused by an external service being unavailable are recorded as `api_unavailable`, not `command_failed`. The distinction matters: a service outage is a temporary external condition, not evidence that the command, path, or approach is wrong.

v1 recognizes a failure only when the command line contains an explicit `http(s)://` URL; it keys the fact by normalized endpoint (`scheme://host[:port]/path`, query/userinfo/fragment stripped, global scope). Triggers: HTTP 408/429/5xx, transport failures (`curl` 7/28/52/55/56, `wget` 4, `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, connection-refused/reset and similar messages). HTTP 4xx other than 408/429, TLS certificate failures, `ENOTFOUND`/NXDOMAIN, malformed URLs, and commands without a URL remain `command_failed` or are skipped by the existing recording rules. `curl -f` 22 / `wget` 8 are routed to `api_unavailable` only when a 408/429/5xx status is exposed; otherwise their existing skip behavior is preserved.

The claim names the endpoint and says the service is temporarily unavailable; it never includes the query string or raw command. Retry uses `apiRetryAfterMs` (default 60s), overridden by a `Retry-After` header/date when the output exposes one (clamped 1s–1h). The fact has no precondition witness: it is cleared by a successful call to the same endpoint or by TTL expiry; `fs/observed` does not apply. Block mode says “wait for the service”, warn mode attaches a service-specific advisory. A single invocation records either `api_unavailable` or `command_failed`, never both. An existing API fact takes precedence during precheck; success resolves both the API and command facts. Explicit user `commandRecording` rules still win over the built-in classifier.

Live limitation: commands without an explicit URL (`gh api`, `aws`, custom SDK wrappers) are not classified as `api_unavailable` in v1; they remain ordinary command failures. HTTP 429/5xx hidden behind `curl -f` 22 / `wget` 8 without an exposed status also stays unrecorded.

## Multi-host adapters (1.0.0)

Beyond DeepSeek Harness (Tier 1 native push), `@akslcw/dsh-negative-ledger` ships a frozen host-agnostic adapter contract ([ADAPTER-CONTRACT.md](ADAPTER-CONTRACT.md)) and multi-entrypoint adapters sharing the same transactional SQLite ledger:

- **Adapter Contract v1** (`@akslcw/dsh-negative-ledger/adapter`): `createHostLedgerAdapter` covering pre-execute decisions, post-execute observations, file-state observation (`observePathWithStat`), session/agent identity stabilization, and capability tiers (Tier 1 / 2 / 3).
- **OpenCode** (`@akslcw/dsh-negative-ledger/opencode`, Tier 2): `createOpenCodePlugin` / `registerOpenCodeHooks` for OpenCode v2 (`ctx.tool.hook("execute.before" / "execute.after")` + `file.edited`), plus `createOpenCodeV1Hooks` for legacy 1.x hook maps.
- **Claude Code hooks** (`@akslcw/dsh-negative-ledger/claude-code`, Tier 2): stdin/stdout hook handler (`dsh-negative-ledger-claude-hook`) supporting `PreToolUse` (`permissionDecision: "deny"`), `PostToolUse`, and `PostToolUseFailure` (`additionalContext`), with `Write`/`Edit` auto-invalidation.
- **Antigravity hooks** (`@akslcw/dsh-negative-ledger/antigravity`, Tier 2): `hooks.json` stdin/stdout handler (`dsh-negative-ledger-antigravity-hook`) supporting `PreToolUse` (`decision: "deny"`) and `PostToolUse` with `write_file`/`edit_file` auto-invalidation.
- **MCP fallback** (`@akslcw/dsh-negative-ledger/mcp`, Tier 3 pull model): zero-dependency JSON-RPC 2.0 stdio server (`dsh-negative-ledger-mcp`) exposing `ledger_check`, `ledger_record_failure`, `ledger_record_success`, `ledger_observe_file`, and `ledger_stats`.

One-command setup for any host:

```sh
npx @akslcw/dsh-negative-ledger init --claude      # or --opencode / --antigravity / --mcp (add --global for user-wide config)
```

## Known limitations and deferred work

- **Single-writer JSONL (legacy)**: `backend: jsonl` keeps the v0 single-process store for migrations and debugging; concurrent multi-process writers are unsupported there. The default `backend: sqlite` is the transactional WAL store with unique indexes, idempotent operation receipts, and crash recovery.
- Command fingerprints use the calling agent's session cwd; a sandbox-policy workspace-root override is not visible to the plugin. Raw command text is preserved (no whitespace collapsing) so semantically different shell programs never collide, but equivalent re-spellings do.
- Shell recording is per-command: `commandRecording` ships defaults that skip expected-non-zero exits (`grep`/`rg` 1–2, `diff` 1–2, `find` 1, test-runner setup failures, curl/wget HTTP 4xx/5xx) while still recording genuine failures. Compound/wrapped commands fall back to `defaultAction` (record); see [RETRY-CONTRACT.md](RETRY-CONTRACT.md).
- Patch record granularity is conservative: a preflight error listing several refusals keeps the whole-patch fact because the host exposes only the first refusal's code. Per-file keys use the model's path spelling scoped by cwd, so `a.txt` and `./a.txt` remain distinct (as for reads), and symlinks are not resolved by the plugin.
- v0 matches exact fingerprints only; no semantic similarity.
- `approach_rejected` kind exists in the model but is not wired to tools yet; `api_unavailable` is wired only for URL-bearing command failures as described above.
- Token savings are deliberately not estimated here; the trajectory lab (#4) owns A/B and replay diffs.
- Future seams: failed_attempts in subagent contract results (#1), active/stale projection into task checkpoints (#3), repeat-failure rates in trajectory regression (#4), fail-closed promotion of high-risk paths (#2).
