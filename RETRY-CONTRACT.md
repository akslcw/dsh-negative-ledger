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
| `curl` | conditional | `1`, `3`, `22` skip; other non-zero record | transport failures are real; HTTP 4xx/5xx (`-f` exit 22) is an application response |
| `wget` | conditional | `8` skip; other non-zero record | 8 is a server error response; network failures record |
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

No new online A/B run is claimed here. Historical formal results describe the
old version and must not be reused as results for this candidate. For P3,
compare baseline, old policy, text-only (`warningRepeatAfterMs: 0`), and text +
suppression under fixed tasks/model/environment and randomized order. Report
completion, legal retries, wrong blocks, tokens, latency, and loops after denial
separately; fewer warnings alone do not establish lower total task cost.

P3 should first assess whether explicit dependencies improve legal retry behavior
without introducing wrong blocks. Resource metrics are diagnostic; token savings
are not a product release requirement.
