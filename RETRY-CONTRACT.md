# Retry decision contract — P0/P1/P2

This change separates the reason for a decision from the decision itself.
P2 adds explicitly configured command/file evidence; it does not infer shell dependencies or change the verdict table.

## Current behavior

| Historical fact / current observation | Verdict before mode is applied | Meaning |
|---|---|---|
| No current unresolved fact | allow | No ledger restriction |
| At least one recorded precondition positively differs | stale-allow | Old evidence no longer restricts this verification; success is not guaranteed |
| No confirmed change, `after` deadline not reached | block | Recorded cooldown is active, including commands with no dependency evidence |
| No confirmed change, `after` deadline reached | allow | Verification may proceed; no proof of environmental repair is implied |
| No confirmed change, no retry condition | warn | Prior failure remains advisory in the engine |
| No confirmed change, `manual` / `never` | block | Explicit retry restriction remains applicable |
| No confirmed change, `anyOf` | allow if any alternative allows; otherwise block | Existing retry-condition semantics |

`off` bypasses recording and decisions. `warn` never denies dispatch; it may
attach an advisory after execution. `block` denies both `warn` and `block`
verdicts. Allowed retries compete for the existing verification lease in
SQLite; the JSONL backend retains its single-process degraded behavior.

Missing current evidence is **unknown**, not proof that conditions match.
P0/P1 retains the conservative existing decision in this case and labels the
incomplete evidence honestly. An outcome (exit code / error text) proves only
that a failure happened; it is not a precondition.

Without configured dependencies (or a complete fresh pre-dispatch snapshot),
automatically captured command facts contain only an outcome and a cooldown
(default 5 minutes). Every newly recorded failure renews that cooldown. The
characterization test in `tests/retry-contract.test.ts` retains this fallback
behavior: a repaired command remains denied until TTL expiry without evidence.
Only successful execution resolves a fact.

## Explicit command dependencies (P2)

Configure `commandDependencies` as a list of rules with `tool`, `commandLine`,
`cwd`, and `files`. The first three fields match the actual tool name, exact
command text, and effective cwd. Matching performs no shell parsing, whitespace
rewriting, globbing, or semantic inference. Duplicate rule keys are rejected.
Each nonempty `files` list names absolute DSH `displayPath` values. Supply paths
as reported by the filesystem service; aliases and symlinks are not resolved.
Configuration is trusted input and is copied during policy initialization.
POSIX, Windows drive, and UNC absolute paths are supported.

The policy consumes existing `fs/observed` events; it performs no extra disk
reads or hashing. A declaration alone is not evidence: the filesystem service
must have observed every declared file before dispatch. `commandEvidenceMaxAgeMs`
(default 60000, positive integer) bounds the age of those locally received
observations. This is a freshness bound, not an atomic snapshot of the filesystem
and command execution. Changes not observed by the harness remain unknown.

Observation is not enforcement: the host emits `fs/observed` for reads and
mutations alike and does not reject a write or edit of a file that was never
observed (no `FS_NOT_OBSERVED` gate is in force by default). A `file_missing`
fact therefore ends when any later observation reports the file present —
including the observation a first write itself emits, with no preceding read.

At pre-execution the policy freezes a complete, fresh set of dependency states.
On failure it records that snapshot alongside the outcome and TTL. A missing,
expired, or absent pre-execution snapshot falls back to outcome + TTL; it never
fills evidence from observations received only after command execution began.
An observed `absent` state is valid evidence, distinct from no observation.
Execution identity is required to correlate the pre/post callbacks. Anonymous
calls use their execution object identity; a replacement object safely loses
the dependency snapshot rather than borrowing another invocation's evidence.
Supplied tool call IDs must remain globally unique as required by the existing
SQLite operation-idempotency contract. Session-scoped snapshot storage provides
additional isolation, but does not redefine the store's operation identity.
Each session snapshot bucket is bounded to 256 pending entries; overflow drops
old snapshots and safely falls back to TTL for those calls.

A fresh observation differing from a recorded dependency permits verification
before TTL expiry. Unrelated changes do not. Expired current evidence is treated
as unknown and leaves the TTL in force. Returning to the original state can
make the prior restriction applicable again: the verdict uses current evidence,
not only the stored active/stale label. File-read behavior is unchanged.

SQLite verification still competes for a lease across policy instances. Success
resolves the fact, failure records a new attempt's evidence and cooldown, and
cancellation releases the lease without claiming success. Evidence caches are
local to each policy instance; after restart or in another process, fresh
observations must arrive again to support early retry. The ledger is shared;
the in-memory observation cache is not.

## Per-command recording policy

A non-zero shell exit does not always disprove a path. `commandRecording`
classifies a failed shell command before `recordFact`; it does not change the
fingerprint, evidence, TTL, lease, or verdict semantics. A skipped failure
creates no fact, so no warning, denial, or duplicate counter follows.

Matching key: `(tool, command head, exit code, optional literal stderr
substring)`. The command head is lexical: leading `NAME=value` assignments are
skipped, a path prefix is stripped, and the remaining leading tokens are
matched exactly (case-sensitive) as a prefix; trailing arguments are ignored.
No shell evaluation, globbing, pipe parsing, or semantic inference is performed.
Rules run in order and the first match wins. User rules run before the built-in
defaults; `replaceDefaults: true` removes the defaults. `defaultAction`
(default `record`) applies when no rule matches. `skipWhenStderr` is a literal
case-insensitive substring match and requires `action: record`.

| Class | Default | Condition | Reason |
|---|---|---|---|
| generic shell | record | a non-zero numeric exit not matched by another rule (typically `1–125`) | the command ran and failed |
| shell `126` / `127` | skip | — | not executable / command not found are invocation errors, not disproven paths |
| shell signal / abort / null exit | skip | `signal != null`, `aborted`, `exitCode == null` | not a normal command failure (unchanged) |
| shell sandbox denial / runner failure | skip | `value.sandbox.denied` / `runnerFailed` | policy rejection or runner fault, not a disproven path |
| `grep` / `rg` | skip | exit `1`, `2` | 1 = no match; 2 = search/usage error |
| `diff` | skip | exit `1`, `2` | 1 = files differ; 2 = I/O or usage error |
| `find` | skip | exit `1` | partial path errors; results may still be valid |
| `pytest` | conditional | `1` record; `2/3/4/5` skip | 1 = red tests; 2–5 = interrupt/internal/usage/no tests |
| `go test` | conditional | `1` record unless stderr shows a build failure; `2` skip | red test and build failure share exit 1 |
| `cargo test` | conditional | `101` record unless stderr shows a compile error | red test and compile error share exit 101 |
| `npm`/`pnpm`/`yarn` `test` | conditional | `1` record unless stderr shows a setup failure | script/runner failure and red test share exit 1 |
| `jest` / `vitest` | conditional | `1` record unless stderr shows a setup failure | red test and config failure share exit 1 |
| `curl` | conditional | URL-bearing transport failures (`7/28/52/55/56`) become `api_unavailable`; `6/35` and no-URL commands keep the old record/skip behavior; `1/3/22` skip, except `-f` 22 with an exposed 408/429/5xx becomes `api_unavailable` | a service outage is separated from a disproven command; 4xx remains an application response |
| `wget` | conditional | `4` becomes `api_unavailable`; `8` skip unless an exposed 408/429/5xx becomes `api_unavailable`; other non-zero record | same boundary; status must be exposed in stderr |
| `read` | record only `FS_NOT_FOUND` | unchanged | other filesystem errors are not “file absent” |
| `apply_patch` | conditional | attributable per-file failures record per-file; `FS_SAME_TARGET` / multi-refusal / unparsable text fall back to the whole patch | per-file gating; see below |
| untracked tools | skip | — | only command/read/patch tool families are tracked |

```yaml
commandRecording:
  defaultAction: record
  rules:
    - commandTokens: [grep]
      exitCodes: [1, 2]
      action: skip
    - commandTokens: [npm, test]
      exitCodes: [1]
      action: record
      skipWhenStderr: [missing script, failed to load config]
```

Built-in defaults cover `grep`/`rg`/`diff`/`find`, the common test runners and
package-manager test scripts, `curl`, and `wget`; the full table lives in
`DEFAULT_COMMAND_RECORDING_RULES` in `src/plugin.ts`. `skipWhenStderr` defaults
are deliberately minimal and literal (`build failed`, `could not compile`,
`error[e`, `missing script`, `no test specified`, `failed to load config`,
`cannot find config`, `no test files found`, `no tests found`).

Known limit: compound or wrapped commands (`cd x && grep`, `sudo grep`,
`bash -c 'grep ...'`) present a first head outside the table and therefore fall
back to `defaultAction` (record by default). This change does not parse shell
structure; add an explicit rule for a wrapper when that matters.

A harness timeout that leaves `exitCode` null remains unrecorded (unchanged);
an OS `timeout` command's numeric `124` is an ordinary non-zero exit under the
generic shell rule. DSH-native `grep`/`glob` tools are not `commandTools` and are
not touched by this policy; it applies to shell invocations (`bash`/`pwsh`).

## apply_patch per-file recording

The patch text is parsed conservatively by file header only (`*** Add File:`,
`*** Update File:`, `*** Move to:`, `*** Delete File:`); hunk contents are never
interpreted. A text the parser cannot classify unambiguously falls back to the
0.2.0 whole-patch fact instead of inventing an operation.

**Per-file fact.** Kind `command_failed`; scope is the session cwd; fingerprint
is `{kind, tool, commandLine: 'patch <operation> <path>', patchOperation,
patchPath, destination?}` (no hunk content, no error code). `commandLine` is a
synthetic model-facing preview, not the patch text. Claim is
`patch <operation> failed: <path> (<code>)`, or
`patch move failed: <source> -> <destination> (<code>)`. Evidence is the outcome
error code plus any fresh `file-state` witnesses the policy already holds for
those paths; the retry condition is the usual `after` TTL.

**Single-refusal failures.** The host aggregates all refusals but keeps only
the first code, and it wraps a first-operation commit failure in the same
preflight-shaped error. A single-refusal message whose code is in the
file-failure set (`FS_PATCH_MISMATCH`, `FS_ALREADY_EXISTS`,
`FS_PERMISSION_DENIED`, `FS_NOT_FOUND`, `FS_NOT_TEXT`, `FS_TOO_LARGE`,
`FS_NOT_REGULAR_FILE`) is attributed to that operation, regardless of whether
the host produced it during preflight or at the first commit operation.
`FS_SAME_TARGET`, multi-refusal messages, an operation-index mismatch, and
unparsable text fall back to the whole patch. `FS_NOT_OBSERVED`,
`FS_STALE_VERSION`, `FS_SANDBOX_DENIED`, `FS_ABORTED`, and `FS_IO_ERROR`
remain unrecorded (read state, sandbox, cancellation, or uncertainty — not a
disproven file effect).

**Commit results.** A patch can return `isError=false` with
`operations[].status = failed/unknown/skipped`. A partial commit is **not**
success. Completed operations resolve that operation's fact; `failed`
operations with a file-failure code record a per-file fact; `unknown` and
`skipped` release leases and record nothing. The exact-text legacy fact resolves
only when every operation completed. Commit-phase file codes are
`FS_PATCH_MISMATCH`, `FS_ALREADY_EXISTS`, `FS_PERMISSION_DENIED`,
`FS_NOT_FOUND`, `FS_NOT_TEXT`, `FS_TOO_LARGE`, `FS_NOT_REGULAR_FILE`;
`FS_NOT_OBSERVED`, `FS_STALE_VERSION`, `FS_SANDBOX_DENIED`, `FS_ABORTED`, and
`FS_IO_ERROR` remain unrecorded. The same file-failure set covers a
single-refusal error of either phase: a preflight refusal and a first-operation
commit wrapper are indistinguishable on the plugin side, and both name one
operation. A multi-refusal error still uses the whole-patch fallback because
only the first code is available.

**Precheck and leases.** Every operation plus the legacy exact-text fact is
queried. In `block` mode any matching `warn`/`block` verdict denies the whole
patch (a patch cannot be partially applied); the denial names the blocking
file(s) and counts one dispatch denial on the first blocking fact. In `warn`
mode the patch proceeds and the failed operation's advisory is emitted after
execution. Each `allow`/`stale-allow` fact competes for its own lease; a
completed operation settles its lease successfully, a failed one settles it with
the new per-file fact, and skipped/unknown operations release it.

**Coexistence.** New attributable failures write per-file facts. Existing
whole-patch facts are still read and still resolve on an exact-text full
success; an attributable per-file failure never rewrites them and is not
dual-written. A fallback whole-patch failure of the same text still updates the
legacy key, exactly as 0.2.0 did. Whole-patch writes exist only for the fallback
cases above.

**Paths.** `patchPath` is the model's spelling with control characters removed
and `\` normalized to `/`, scoped by cwd; `.`/`..` and symlinks are not
lexically resolved. This matches the existing `file_missing` key shape, so a
read of `a.txt` can meet a patch of `a.txt`; `a.txt` and `./a.txt` remain
distinct, as they already are for reads. Evidence witnesses use the host's
resolved `displayPath` when the commit value or single-refusal line provides
one. The key shape is
shared with `file_missing`, but a patch fact stays a `command_failed` fact
keyed by operation, so it does not merge with a read's `file_missing` fact;
only the spelling/scope convention is common.

**Move.** A move failure is one fact carrying both source and destination; the
precheck key requires both. `FS_SAME_TARGET` is a whole-operation semantic and
falls back to the whole patch.

## Latency and query shape (0.5.0)

`benchmark/latency` is an in-process microbenchmark, separate from the formal
model-in-the-loop protocol in `benchmark/PROTOCOL.md`. It never calls a model
and changes no plugin behavior. The synthetic ledger mixes `command_failed`,
`file_missing`, and per-file `apply_patch` facts 1:1:1; hit/repeat/invalidation
cells add one target fact. Each cell uses N=1000, 200 warmup iterations, two
independent runs, a fresh ledger copy, a separate warmup copy, and nearest-rank
p50/p95/p99/max. `mode: off` is the control. Machine: ASUS ROG Strix G614JV,
i7-13650HX (14C/20T), 15 GiB, Linux 7.3.6-11-omarchy, btrfs, Node 26.14.0,
better-sqlite3 13.0.3, powersave governor. Run 1 is shown; all raw cells and
samples are in the local (gitignored) `benchmark/latency/results/`.

Measured paths:

- `pre-execute miss`, `pre-execute hit (warn)`, `pre-execute hit (block)`.
- `post-execute` steady-state repeat for `command_failed`, `file_missing`, and
  per-file `apply_patch`.
- `fs/observed dispatch` (synchronous cache update + enqueue) and
  `fs/observed drained` (await the invalidation pass).
- First-record diagnostics (N=200) and direct store reads/writes.

### 10,000-fact distribution

| path | SQLite p50 / p95 / p99 / max | JSONL p50 / p95 / p99 / max |
|---|---|---|
| pre-execute miss | 0.059 / 0.158 / 0.293 / 0.623 | 0.008 / 0.037 / 0.155 / 0.224 |
| pre-execute hit (warn) | 0.067 / 0.185 / 0.326 / 0.497 | 0.020 / 0.059 / 0.246 / 0.373 |
| pre-execute hit (block) | 0.272 / 0.654 / 1.359 / 16.510 | 0.047 / 0.122 / 0.421 / 0.699 |
| post-execute `command_failed` | 0.560 / 1.469 / 10.075 / 16.588 | 0.085 / 0.236 / 0.553 / 0.949 |
| post-execute `file_missing` | 0.568 / 1.619 / 8.573 / 37.457 | 0.055 / 0.147 / 0.516 / 0.683 |
| post-execute `apply_patch` / file | 0.633 / 1.572 / 9.140 / 29.805 | 0.057 / 0.243 / 0.389 / 1.002 |
| `fs/observed` dispatch | 0.001 / 0.005 / 0.025 / 0.130 | 0.001 / 0.002 / 0.018 / 0.027 |
| `fs/observed` drained | 0.012 / 0.049 / 0.200 / 0.467 | 0.017 / 0.042 / 0.204 / 0.317 |

The full p95 matrix and net-of-control numbers are in the top-level READMEs.

### Before and after

The 0.5.0 release fixed three defects found by the measurement:

| metric | before | after |
|---|---:|---:|
| SQLite 10k `fs/observed` drained p95 | 203.997ms (10x100 chunks) | **0.049ms** (single process) |
| SQLite 10k `fs/observed` dispatch p95 | 0.015ms | **0.005ms** |
| JSONL 10k `fs/observed` drained p95 | 80.402ms | **0.042ms** |
| JSONL 10k `fs/observed` dispatch p95 | 0.016ms | **0.002ms** |
| JSONL 10k `store-record` p95 | 17.210ms | **0.035ms** |
| JSONL 10k first-record command/file/patch p95 | 11.262 / 11.521 / 17.703ms | **0.112 / 0.096 / 0.068ms** |
| SQLite `queryFacts` RSS growth, 10k facts / 200 queries | ~7.8GB (0.4GB -> 7.8GB) | **70.7MB** (limit 100MB) |
| SQLite 10k invalidation execution | 10 chunks | **1 process, N=1000** |

The pre-fix SQLite 10k cell could not complete in one process; its 203.997ms p95
is the merged 10x100 distribution. The post-fix cell is a single process with
the same N=1000 workload. No samples were dropped in either case.

### What was fixed

1. **SQLite `queryFacts()` native memory.** `#storeFact()` prepared a lease
   query once per fact, so a 10k-fact query created 10k statements; 200 queries
   grew RSS to 7.8GB and SIGKILLed the benchmark. Fact queries now join
   `retry_leases` once and the fact reader only consumes columns from the row.
   The RSS probe is `benchmark/latency/memory-check.ts` (run it with
   `--expose-gc`); 400 queries plateau at ~73MB.

2. **Full-table invalidation scan.** Every `fs/observed` called
   `queryFacts()` and scanned the whole ledger. SQLite migration v2 adds the
   `fact_preconditions(fact_id, witness_key)` index; JSONL keeps an in-memory
   witness-key index. `observeFs` now asks only for facts whose precondition
   witness key intersects the current observations. The index is maintained on
   record/update, failed lease settlement, JSONL import, and backfilled on
   upgrade. Witness keys do not include scope, so the candidate query spans
   scopes exactly as the old full scan did.

3. **JSONL `#deriveSuperseded()` full scan.** Every new fact scanned all
   facts. The engine now indexes ids by fingerprint key and derives supersession
   only for the new fact's key; load rebuilds the same index. The result is
   checked against a full-scan reference in tests.

### Semantics

No verdict, evidence, TTL, lease, or supersede rule changed. Candidate selection
is a superset filter; the existing `mismatchedWitnessKinds` hash comparison still
decides staleness. Differential tests run the candidate path against a store
wrapper that forces the old full scan, on both backends, with mixed kinds,
paths and scopes; the stale sets and the resulting statuses are identical.
Index-maintenance tests cover evidence updates, failed lease settlement, v0
import, and v1 -> v2 migration backfill. The 317-test suite has no failures.

### Repeat differences and caveats

Run 2 matched run 1 for the fixed paths: SQLite 10k drained 0.049 -> 0.055ms,
JSONL 0.042 -> 0.038ms; dispatch 0.005 -> 0.004ms and 0.002 -> 0.002ms. Point
checks and post-execute recording stayed in the same range; sub-millisecond
cells vary with powersave/GC, and SQLite post-execute p99/max still show
fsync/GC tails (p99 8.6-10.1ms, max up to ~37ms at 10k).

- `dispatch` is the synchronous `fs/observed` cost; the apply wrapper does not
  await it. `drained` is the background invalidation completion and is not on
  the tool-call critical path, but it still consumes event-loop/DB work.
- Drained cost now scales with the number of facts matching the observed
  witness, not total ledger size. A pathological ledger with many facts sharing
  one witness path would still grow with that candidate set.
- First-record is N=200, one-time per new key, and not part of the p95 matrix.
- The benchmark uses a synthetic mixed ledger and `mode: off`/no-op controls,
  not a complete DSH host tool invocation; the net numbers are plugin overhead,
  not whole-tool latency. No token-savings claim is made.
- The benchmark is machine-specific (btrfs, powersave); rerun with
  `benchmark/latency/run-matrix.sh` on the target machine.

## api_unavailable facts

`api_unavailable` is a service-level fact, not a disproven path. It is keyed by
normalized endpoint and has no precondition witness. v1 recognizes only tracked
command tools whose command line contains an explicit `http(s)://` URL; no URL
means no API fact.

| signal | classification |
|---|---|
| HTTP 408, 429, 500–599 in stderr (`HTTP/...`, `status code ...`, `error: NNN`, reason phrase) | `api_unavailable` |
| `curl` 7/28/52/55/56, `wget` 4, `ECONNREFUSED`/`ECONNRESET`/`ETIMEDOUT`/`EAI_AGAIN`, connection refused/reset, network unreachable, temporary DNS failure, socket hang up | `api_unavailable` |
| `curl -f` 22 / `wget` 8 with no exposed 408/429/5xx | skip (existing behavior) |
| HTTP 4xx other than 408/429, TLS certificate failure, `ENOTFOUND`/NXDOMAIN, malformed URL | `command_failed` or skip per existing rules |
| cancelled / sandbox-rejected | skip |
| no explicit URL | `command_failed`/skip per existing rules |

Endpoint normalization: first URL, `scheme://host[:port]/path`, lowercased
host, default port removed, userinfo/query/fragment stripped, trailing slashes
trimmed, scope empty (shared across sessions). The claim is
`service temporarily unavailable: <endpoint> (<reason>)`; it never includes the
query string or raw command. A `curl -f` 22 / `wget` 8 without a readable status
cannot be distinguished from an ordinary 4xx and stays skipped.

Retry uses `apiRetryAfterMs` (default 60s); a `Retry-After` header/date in stderr
overrides it (clamped 1s–1h). There is no `fs/observed` channel: the fact is
resolved by a successful call to the same endpoint, or becomes `allow` at TTL.
Block-mode text is “service cooldown, not a verdict on the command/approach”;
warn mode attaches `api_unavailable repeat` with the same distinction. API facts
never hold a lease.

Precheck checks the API fact first. A block/warn API fact takes precedence over
the command fact; an allow/stale or absent API fact lets the command fact decide.
Success resolves both existing facts (API by endpoint, command by command).
A single invocation records exactly one kind: the API classifier runs after
explicit user `commandRecording` rules and before built-in rules, so a user
`skip` wins and API failures are not double-written as `command_failed`.

The 317-test suite covers each trigger, endpoint normalization/query stripping,
`Retry-After`, no-double recording, block/warn precheck, success resolution of
one and both facts, API precedence, TTL retry, user-rule precedence, JSONL and
SQLite endpoint storage without a synthetic cwd, CLI listing, and old ledgers
without API facts. The benchmark is not rerun: s1–s6 contain no API-unavailable
scenario; the benchmark notice classifier already accepts the
`api_unavailable repeat` summary and existing statistics are unchanged.

## Stats visibility

`stats` is CLI-only; there is no host status channel or periodic push. It is
cumulative and uses the existing store definitions, never a display-only
reinterpretation:

| field | definition |
|---|---|
| `facts` / status | Current facts by `active`, `stale`, `resolved`, `superseded` |
| `ttl-expired` | Active facts whose `retryCondition.after` is in the past; a derived label, not a stored status |
| kind distribution | Current facts by `command_failed`, `file_missing`, `approach_rejected`, `api_unavailable` |
| `hit facts` | Facts with any savings > 0 (not a count of hits) |
| repeated failures observed | Store `duplicateFailuresObserved`, including suppressed advisories |
| warnings emitted | Store `warningsEmitted`, only attached advisories |
| dispatches avoided | Store `callsDenied`, the only proven-avoided execution count (no token/cost estimate) |
| `fail-open` | Events from `health.jsonl` by category; “not recorded” if the journal is absent |
| ledger / health bytes | SQLite db+wal+shm or JSONL file; health journal separately |
| oldest / last update | `min(createdAt)` / `max(updatedAt)` |

Default output is aggregate-only: no command, path, endpoint, or claim.
`stats --details` adds per-kind facts/status/hit/warning/avoided aggregates;
`stats --facts` is the explicit opt-in for fact ids and claims. An empty ledger
prints one sentence. The sample in the READMEs is from a test fixture, with its
counts visible in the output. No normal pre/post/`fs/observed` path gains a
stats read or write; the journal is touched only on startup failure/fail-open/
circuit-open.

## Fail-open and kill switch

The contract is fail-open: a ledger failure may lose a warning or a denial, but
it may not fail, deny, or hang a host tool call. This is a deliberate change
from the old block-mode `unavailable` posture, which denied fail-closed.

### Kill switch

`DSH_NEGATIVE_LEDGER_DISABLED=1` (also `true`/`yes`/`on`, case-insensitive) or
`enabled: false` mounts a no-op policy before the store is constructed. No
store is opened, no other config key is validated, no listener is registered,
and the ledger directory is not created. The environment variable wins over the
config; `mode: 'off'` remains the older softer off (store opens, but no query or
recording) for compatibility.

### Failure classes

| failure | pre-execute | post-execute | fs/observed | visibility |
|---|---|---|---|---|
| invalid config | not mounted; host proceeds | — | — | `console.error` once; bypass policy `disabledBy: config-error` |
| store cannot open/migrate | not mounted; host proceeds | — | — | `console.error` once; `disabledBy: startup`; SQLite handle closed |
| store query/commit throws | allow | downstream result unchanged | swallowed | counter + one-time `console.warn` |
| `unavailable` decision | allow | no contexts | — | `failOpen.unavailable` |
| lease `in-progress` | block-mode deny (normal path) | advisory | — | not counted as fail-open |
| negotiation timeout | allow | downstream result unchanged | — | `failOpen.timeout` |
| queue/candidate error | — | — | swallowed | `failOpen.observe` |
| 3 consecutive runtime failures | circuit bypass for 30s | circuit bypass | circuit bypass | `degraded`, `circuitOpenUntil` |

Pre/post negotiation has a hard `failOpenTimeoutMs` (default 100ms), which
supersedes `storeBusyDeadlineMs` for a host call. A circuit opens after
`failOpenAfterFailures` (default 3) consecutive runtime fail-open events and
closes after `failOpenCooldownMs` (default 30000ms) plus one successful probe.
Startup failures bypass permanently until restart.

Normal evidence deny, warn-mode advisories, `in-progress` block deny, recording,
TTL, and lease semantics are unchanged. The timeout only bounds the wait; it
does not cancel a late store write, so a late lease is left to its TTL or to
post-execute settlement.

### Health and tests

`createLedgerPolicy(...).health()` returns in-memory state:
`enabled`, `disabledBy`, `degraded`, `consecutiveFailures`, `circuitOpenUntil`,
per-category `failOpen` counts (`pre`, `post`, `observe`, `timeout`,
`unavailable`, `startup`), and `lastError` with a sanitized message. Runtime
fail-open and startup failures additionally append a best-effort event
`{v:1, at, category}` to `<dir>/health.jsonl` (0600; category only — no error,
path, command, or endpoint). `stats` reads that journal; a missing journal is
reported as “not recorded”, never as zero. Runtime warnings are one per
category, not per call.

The 317-test suite includes fault injection for a corrupt SQLite file, a
read-only store directory, a query exception, a lease-conflict exception,
`unavailable` vs `in-progress`, a hung pre-execute released by the timeout, a
failing `fs/observed` pass, circuit open/probe recovery, invalid config,
`enabled:false`/env kill switch with no store rows, host post-execute preserving
the downstream result, and host pre-execute allowing when the policy itself
throws. `tests/m4-acceptance.test.ts` now asserts block-mode fail-open on
`unavailable` instead of the old fail-closed deny. Typecheck, build, demo,
pack-test, and the 37-assertion real-DSH smoke pass.

## Notification policy

- Messages distinguish absent preconditions, incomplete current evidence,
  positively matching preconditions, and the recorded retry condition.
- Incomplete evidence names which recorded `file-state` witness is stale
  (observed here but aged out) versus never observed in this context, and only
  for those does it suggest re-reading the file as a way to confirm a change;
  non-file witnesses keep the generic wording. The release path is described as
  a cooldown only for an `after` condition — otherwise it is a retry
  restriction that clearance or a confirmed change ends.
- Cumulative totals remain in `stats`; they are no longer appended to warnings.
- `warningRepeatAfterMs` defaults to 60000. Set it to `0` to disable suppression
  and evaluate text changes independently.
- Repeated advisories are limited per policy instance, session object, and fact.
  A changed failure evidence payload or elapsed notification interval permits
  another warning. Revisions and sliding command TTLs do not reset the interval.
- Successful execution and allowed verification reset the current session's
  suppression entry. Other sessions receive their own warnings. Callers without
  a session/agent object share a policy-local bucket.
- Each bucket keeps at most 256 entries. Eviction, plugin reload, or replacing
  session object identities can cause an extra advisory. Suppression is neither
  persisted nor shared across processes. Denial reasons are never suppressed.
- `duplicateFailuresObserved` still counts observed repeats when the warning is
  suppressed. `warningsEmitted` counts attached repeat advisories; `callsDenied`
  continues to count actual dispatch denials. `factsHit` includes silently
  observed duplicates. SQLite receipts/events retain transactional counting;
  JSONL retains its existing lack of operation idempotency.

## Validation and next gate

Run `npm run typecheck`, `npm test`, `npm run demo`, and `npm run build`.
The new contract cases run against both stores, use controlled time, and cover
unknown/matching/changed evidence, unrelated changes, notification intervals,
changed errors, session separation, successful retries, and result integrity.
Storage tests cover suppressed counts, persistence, reconciliation and import.

For the 0.5.0 latency release, the gate additionally ran `npm run demo`,
`npm run pack-test`, the real-DSH smoke (37 assertions), the RSS probe, and the
full single-process latency matrix twice. The suite is 317/317 with typecheck,
build, and smoke passing. Raw latency results are local and gitignored; the
reproducible command is `benchmark/latency/run-matrix.sh`.

No new online A/B run is claimed here. Historical formal results describe the
old version and must not be reused as results for this candidate. For P3,
compare baseline, old policy, text-only (`warningRepeatAfterMs: 0`), and text +
suppression under fixed tasks/model/environment and randomized order. Report
completion, legal retries, wrong blocks, tokens, latency, and loops after denial
separately; fewer warnings alone do not establish lower total task cost.

P3 should first assess whether explicit dependencies improve legal retry behavior
without introducing wrong blocks. Resource metrics are diagnostic; token savings
are not a product release requirement.
