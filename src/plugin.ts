/**
 * DSH wiring layer: an asynchronous policy over the LedgerStore v3 seam plus
 * a structural `apply()` that a real DSH composition mounts.
 *
 * Verified DSH surfaces (unchanged from v0):
 * - `tools/pre-execute` decisions are `allow`/`deny`/`ask` — no context
 *   channel — so `block` mode denies there and advisory contexts attach on
 *   `tools/post-execute`.
 * - Non-zero bash/pwsh exits arrive as successful results with
 *   `value.exitCode`; missing-file reads fail with `FS_NOT_FOUND`.
 * - `apply_patch` failures arrive two ways: a preflight/syntax error result,
 *   or an `isError=false` commit value whose `operations[]` can carry failed
 *   or unknown statuses (a partial commit is NOT success). The policy parses
 *   only file headers and records per-file `command_failed` facts for
 *   attributable failures; multi-refusal, `FS_SAME_TARGET`, and unparsable
 *   text fall back to the 0.2.0 whole-patch fact.
 * - `fs/observed` fires on reads and mutations alike; the host does not
 *   gate writes on prior observation (no `FS_NOT_OBSERVED` rejections by
 *   default), so a `file_missing` fact can be invalidated by a write that
 *   no read preceded.
 *
 * M3 semantics:
 * - `commitAttemptDecision` is the only decision entry; `allow` and
 *   `stale-allow` both map to `verify-retry` and compete for a lease.
 * - `block`: `in-progress` denies; `warn`: the call still runs and its
 *   result is observed, but only the lease holder settles.
 * - A non-holder can never `markResolved`/`recordFact` a leased fact — the
 *   store rejects it and the policy treats the rejection as observation.
 * - Revision conflicts re-read and re-decide (bounded); `unavailable` means
 *   warn-mode and block-mode both proceed (fail-open); normal evidence deny is
 *   unchanged.
 *
 * P2 command dependencies (declared, never inferred):
 * - A `commandDependencies` rule matches an invocation only when the tool, the
 *   command line verbatim, and the effective cwd all match exactly. Its `files`
 *   are absolute DSH displayPaths; the plugin issues no extra filesystem reads
 *   and never derives shell dependencies from the command text.
 * - `preExecute` freezes the newest FRESH observation of every declared file
 *   (present version or absent) for that call. If any declared file is unknown
 *   or older than `commandEvidenceMaxAgeMs`, the whole snapshot is dropped and
 *   the failure keeps its outcome + TTL evidence only.
 * - `postExecute` never backfills from observations taken after dispatch, and
 *   a call that never passed pre-execution records no command precondition.
 * - A call is identified by its session object plus its tool call id. Real
 *   harnesses issue globally unique ids, so this is belt and braces; the store
 *   additionally treats a repeated id as an idempotent replay, which is why a
 *   reused id never rewrites the earlier fact. Without a session object a call
 *   is identified by its execution object, so two concurrent anonymous
 *   invocations of one command cannot swap evidence — and a harness that
 *   passes a different object to post-execute degrades to outcome + TTL.
 *   Leases and advisory notes key on the same identity.
 * - Command queries compare against fresh observations only; an expired one is
 *   unknown, which keeps the TTL verdict instead of allowing an early retry.
 *   The fingerprint is untouched — dependencies live in the evidence.
 *
 * @module dsh-negative-ledger/plugin
 */

import { randomUUID } from 'node:crypto'
import { join, posix, win32 } from 'node:path'
import { mismatchedWitnessKinds, retryVerdict, witnessKey } from './pure.ts'
import { appendHealthEvent, healthJournalPath } from './health-journal.ts'
import { parsePatchOperations } from './patch-plan.ts'
import type { PatchOperationPlan } from './patch-plan.ts'
import { JsonlLedgerStore } from './store-jsonl.ts'
import { SqliteLedgerStore } from './store-sqlite.ts'
import type { AttemptDecisionResult, FactInput, LedgerStore, OperationMeta, SettleResult, StoreFact } from './store.ts'
import type { Evidence, FactKind, NegativeFact, PreconditionEvidence, QueryVerdict } from './types.ts'

/** Structural slice of a DSH `ToolExecution` (verified against dsh-tools). */
export interface ExecLike {
  readonly name: string
  readonly arguments: unknown
  readonly callId?: string
  /** The calling agent; its session header carries the default cwd the bash tool derives workdir from. */
  readonly agent?: { readonly session?: { readonly header?: { readonly cwd?: string } } }
}

/** Structural slice of a DSH `ToolExecutionResult` (verified against dsh-tools). */
export interface ResultLike {
  readonly isError: boolean
  readonly value?: unknown
  readonly error?: { readonly message?: string; readonly info?: { readonly code?: string } }
}

/** Structural slice of a DSH `FsTarget` / `FsObservation` (verified against dsh-fs). */
export interface FsTargetLike {
  readonly displayPath: string
}

export type FsObservationLike =
  | { readonly kind: 'present'; readonly version: string }
  | { readonly kind: 'absent' }

/** Model-facing context message (a DSH `UserMessage`). */
export interface ContextMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: Array<{ readonly type: 'text'; readonly text: string }>
  readonly source: {
    // DSH 0.2's v4 session format retires the bare `plugin` wrapper and
    // requires a producer-owned kind; the legacy form migrates to
    // `plugin:<name>`, so new advisories must carry that directly.
    readonly kind: 'plugin:negative-ledger'
    readonly plugin: 'negative-ledger'
    readonly form: 'notice'
    readonly summary: string
  }
}

export type PreExecuteOutcome = { kind: 'allow' } | { kind: 'deny'; reason: string }

/**
 * Declared file dependencies of one exact command invocation. The rule is a
 * config-time statement of fact (the operator knows the command reads these
 * files); the plugin does not infer anything from the command text.
 */
export interface CommandDependency {
  /** Tool that runs the command, matched exactly (e.g. `bash`). */
  tool: string
  /** The command line as the model wrote it; matched verbatim, no trimming. */
  commandLine: string
  /** Effective cwd of the invocation (`workdir` argument or the session cwd). */
  cwd: string
  /**
   * Absolute DSH displayPaths whose observed state the outcome depends on.
   * Each must have a fresh `fs/observed` entry when the command starts, and
   * only that exact displayPath is ever used as evidence — never a relative
   * path alias from another project.
   */
  files: string[]
}

/**
 * One shell-command recording rule. Rules classify a failed command BEFORE it
 * becomes a fact; they never change the fingerprint, evidence, TTL, lease, or
 * verdict semantics.
 *
 * Matching is lexical, not semantic: the command head is taken after skipping
 * leading `NAME=value` assignments and stripping a path prefix, then the
 * leading tokens are compared exactly (case-sensitive) as a prefix. No shell
 * evaluation, globbing, pipe parsing, or natural-language inference happens.
 */
export interface CommandRecordingRule {
  /** Command tools this rule applies to (e.g. `['bash']`); omitted = every command tool. */
  tools?: readonly string[]
  /**
   * Leading command tokens to match. Omitted matches every command. Tokens are
   * exact; trailing arguments are ignored (`['npm','test']` matches
   * `npm test -- --watch`).
   */
  commandTokens?: readonly string[]
  /** Non-zero exit codes this rule applies to; omitted = every non-zero exit. */
  exitCodes?: readonly number[]
  /** Whether a matching failure is recorded or skipped. */
  action: 'record' | 'skip'
  /**
   * Literal, case-insensitive stderr substrings that turn this `record` rule
   * into a skip (for example a test runner failing to load its own config
   * before running any test). Only valid with `action: 'record'`.
   */
  skipWhenStderr?: readonly string[]
}

/** Per-command recording policy for shell tools; built-in defaults cover common tools. */
export interface CommandRecordingPolicy {
  /** Action for a command no rule matches. Default `record` (0.2.0 baseline). */
  defaultAction?: 'record' | 'skip'
  /** Rules evaluated in order, before the built-in defaults; first match wins. */
  rules?: CommandRecordingRule[]
  /** Replace the built-in defaults instead of appending them. Default `false`. */
  replaceDefaults?: boolean
}

export interface LedgerPolicyConfig {
  /** Enforcement mode. `off` disables interception and recording; default `warn`. */
  mode?: 'off' | 'warn' | 'block'
  /** Tracked tools whose failed runs are recorded as `command_failed`. Default `['bash', 'pwsh']`. */
  commandTools?: string[]
  /** Tracked tools whose `FS_NOT_FOUND` failures are recorded as `file_missing`. Default `['read']`. */
  readTools?: string[]
  /**
   * How failed shell commands are classified before recording. Built-in
   * defaults skip expected-non-zero exits (`grep`/`rg` no-match, `diff`
   * differences, test-runner setup failures, HTTP 4xx/5xx) while still
   * recording genuine command/test failures. See RETRY-CONTRACT.md.
   */
  commandRecording?: CommandRecordingPolicy
  /**
   * Tracked patch tools. Their patch text is parsed conservatively by file
   * header; each attributable failure becomes a per-file `command_failed` fact
   * keyed by operation + path. Multi-refusal / `FS_SAME_TARGET` / unparsable
   * text falls back to the 0.2.0 whole-patch fact. Default `['apply_patch']`.
   */
  patchTools?: string[]
  /**
   * Retry TTL applied to auto-recorded command facts (default 300000 ms).
   * After it elapses the `after` condition yields `allow`, so `block` mode
   * cannot lock a command forever on transient failures.
   */
  commandRetryAfterMs?: number
  /**
   * Retry TTL for auto-recorded `api_unavailable` facts (default 60000 ms).
   * A parsed `Retry-After` signal overrides it for that fact (clamped 1s–1h).
   */
  apiRetryAfterMs?: number
  /** Repeat warning interval per session/fact (default 60000 ms); 0 disables suppression. */
  warningRepeatAfterMs?: number
  /**
   * Declared file dependencies per exact command invocation. Absent means no
   * command ever carries precondition evidence (outcome + TTL only).
   */
  commandDependencies?: CommandDependency[]
  /**
   * Freshness window for `fs/observed` entries used as command evidence
   * (default 60000 ms). An older observation is treated as unknown: the fact
   * keeps its TTL verdict rather than being confirmed or withdrawn by stale
   * information.
   */
  commandEvidenceMaxAgeMs?: number
  /** Verification lease TTL (default 60000 ms). */
  leaseTtlMs?: number
  /** Total budget for busy/conflict retries on decisions (default 2000 ms). */
  storeBusyDeadlineMs?: number
  /**
   * Hard kill switch. `false` mounts the plugin in complete bypass: no store is
   * opened, no config beyond this flag is validated, and no listeners are
   * registered. Default `true`; `DSH_NEGATIVE_LEDGER_DISABLED` wins over this.
   */
  enabled?: boolean
  /** Hard upper bound for a host pre/post negotiation (default 100 ms). */
  failOpenTimeoutMs?: number
  /** Consecutive fail-open events before the circuit opens (default 3). */
  failOpenAfterFailures?: number
  /** Circuit-open cooldown in ms (default 30000). */
  failOpenCooldownMs?: number
}

export type FailOpenCategory = 'pre' | 'post' | 'observe' | 'timeout' | 'unavailable' | 'startup'

/** In-memory fail-open/degradation state; never persisted (the store may be broken). */
export interface FailOpenHealth {
  enabled: boolean
  disabledBy?: 'env' | 'config' | 'startup' | 'config-error'
  degraded: boolean
  consecutiveFailures: number
  circuitOpenUntil?: string
  failOpen: {
    pre: number
    post: number
    observe: number
    timeout: number
    unavailable: number
    startup: number
  }
  lastError?: { at: string; category: FailOpenCategory; message: string }
}

type PolicyCore = Omit<PolicyCallbacks, 'health'>

export interface LedgerPolicyOptions {
  /** Best-effort fail-open journal path (the plugin mount uses `<dir>/health.jsonl`). */
  healthJournalPath?: string
}

export interface PolicyCallbacks {
  /** Feed one `fs/observed` event in; drives precondition witnessing and invalidation. */
  observeFs(target: FsTargetLike, observation: FsObservationLike, actor?: unknown): Promise<void>
  /** Consult the ledger before dispatch; deny in `block` mode only. */
  preExecute(exec: ExecLike): Promise<PreExecuteOutcome | undefined>
  /** Record failures, resolve successes, settle leases, and attach contexts after dispatch. */
  postExecute(exec: ExecLike, result: ResultLike): Promise<ContextMessage[]>
  /** Await every queued background operation (invalidation passes); safe to call on shutdown. */
  drain(): Promise<void>
  /** Snapshot of in-memory fail-open/degradation state for operators and tests. */
  health(): FailOpenHealth
}

/** Strip control characters that could break message structure or hide content. */
function sanitize(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ')
}

/** Stable patch path key: control characters stripped, separators unified. */
function patchPathKey(path: string): string {
  return sanitize(path).replaceAll('\\', '/')
}

type PatchRefusalKind = 'add' | 'update' | 'delete' | 'move'

/**
 * Read the single-refusal operation from a host refusal message.
 * Multi-refusal messages carry only the FIRST failure's code, so attributing
 * every file would guess; the caller falls back to the whole patch instead.
 */
function parseSinglePatchRefusal(message: string): { index: number; kind: PatchRefusalKind; path: string } | undefined {
  const lines = message.split(/\r?\n/).filter(line => /^- operation \d+ \(/.test(line))
  if (lines.length !== 1) return undefined
  const match = PATCH_REFUSAL_LINE.exec(lines[0]!)
  if (match === null) return undefined
  return { index: Number(match[1]) - 1, kind: match[2] as PatchRefusalKind, path: match[3]! }
}

function argsOf(exec: ExecLike): Record<string, unknown> | null {
  if (exec.arguments === null || typeof exec.arguments !== 'object') return null
  return exec.arguments as Record<string, unknown>
}

function nowIso(): string {
  return new Date().toISOString()
}

/**
 * Match key of one declared rule: tool, effective cwd, command line verbatim.
 * JSON encoding rather than a separator join, so no field content (a NUL or an
 * embedded quote in a command line) can forge a key that matches another rule.
 */
function dependencyKey(tool: string, cwd: string, commandLine: string): string {
  return JSON.stringify([tool, cwd, commandLine])
}

/**
 * Absolute-path test for DSH displayPaths. The platform modules do the work:
 * `win32.isAbsolute` covers drive-letter AND UNC (`\\server\share`) forms,
 * which a hand-rolled prefix check silently drops on the Windows benchmark
 * host, while `posix.isAbsolute` covers the POSIX forms.
 */
function isAbsoluteDisplayPath(path: string): boolean {
  return posix.isAbsolute(path) || win32.isAbsolute(path)
}

/**
 * Validate and deep-clone the declared rules into a lookup index. Cloning is
 * what keeps a caller from mutating the policy's matching rules after mount;
 * duplicate match keys are rejected rather than silently merged, because a
 * merged rule would widen a command's evidence without anyone deciding to.
 */
function parseCommandDependencies(raw: CommandDependency[] | undefined): Map<string, readonly string[]> {
  const index = new Map<string, readonly string[]>()
  if (raw === undefined) return index
  if (!Array.isArray(raw)) throw new Error('negative-ledger: invalid commandDependencies — expected an array of rules')
  for (const rule of raw as unknown[]) {
    if (rule === null || typeof rule !== 'object') {
      throw new Error('negative-ledger: invalid commandDependencies rule — expected an object')
    }
    const { tool, commandLine, cwd, files } = rule as Partial<CommandDependency>
    if (typeof tool !== 'string' || tool === '') {
      throw new Error('negative-ledger: invalid commandDependencies rule — tool must be a non-empty string')
    }
    if (typeof commandLine !== 'string' || commandLine === '') {
      throw new Error(`negative-ledger: invalid commandDependencies rule for ${tool} — commandLine must be a non-empty string`)
    }
    if (typeof cwd !== 'string' || cwd === '') {
      throw new Error(`negative-ledger: invalid commandDependencies rule for ${tool} — cwd must be a non-empty string`)
    }
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error(`negative-ledger: invalid commandDependencies rule for ${tool} — files must be a non-empty array`)
    }
    const cloned: string[] = []
    for (const file of files as unknown[]) {
      if (typeof file !== 'string' || file === '') {
        throw new Error(`negative-ledger: invalid commandDependencies rule for ${tool} — every file must be a non-empty string`)
      }
      if (!isAbsoluteDisplayPath(file)) {
        throw new Error(`negative-ledger: commandDependencies files must be absolute displayPaths: ${file}`)
      }
      cloned.push(file)
    }
    const key = dependencyKey(tool, cwd, commandLine)
    if (index.has(key)) {
      throw new Error(`negative-ledger: duplicate commandDependencies rule for ${tool} in ${cwd}`)
    }
    index.set(key, Object.freeze(cloned))
  }
  return index
}

/** One pending attempt resolved to the store's scope + scope-free fingerprint form. */
interface Attempt {
  kind: FactKind
  scope: string
  fingerprintJson: string
  preconditionNow: PreconditionEvidence[]
}

/**
 * Declared dependencies of one command, frozen before dispatch. The identity
 * fields are re-checked when the snapshot is consumed so a shared anonymous
 * call key can never attach one invocation's evidence to another's.
 */
interface DependencySnapshot {
  tool: string
  commandLine: string
  cwd: string
  witnesses: PreconditionEvidence[]
}

/** Lease bookkeeping keyed by the executing tool call. */
interface LeaseGrant {
  leaseId: string
  factId: string
  owner: string
  /**
   * The lease was granted on changed evidence (a stale-allow verdict, or an
   * already-stale fact), so settling it successfully emits the withdrawal note.
   */
  staleAtGrant: boolean
}

/** Routed error codes that prove an `apply_patch` call failed as a patch (0.2.0 whole-patch fallback). */
const PATCH_ERROR_CODES: ReadonlySet<string> = new Set(['FS_PATCH_MISMATCH', 'FS_SAME_TARGET', 'FS_ALREADY_EXISTS'])

/**
 * Per-file codes: commit-phase per-operation failures, and a single-refusal
 * error (the host wraps a first-operation commit failure in the same
 * preflight-shaped error, so the two are indistinguishable and both name one
 * operation).
 */
const PATCH_FILE_ERROR_CODES: ReadonlySet<string> = new Set([
  'FS_PATCH_MISMATCH',
  'FS_ALREADY_EXISTS',
  'FS_PERMISSION_DENIED',
  'FS_NOT_FOUND',
  'FS_NOT_TEXT',
  'FS_TOO_LARGE',
  'FS_NOT_REGULAR_FILE',
])

/** Whole-patch fallback codes: the 0.2.0 three plus every attributable file code. */
const PATCH_FALLBACK_FILE_CODES: ReadonlySet<string> = new Set([
  ...PATCH_ERROR_CODES,
  ...PATCH_FILE_ERROR_CODES,
])

/** Host refusal line: `- operation 1 (update /abs/a, patch line 2): ...`. */
const PATCH_REFUSAL_LINE = /^- operation (\d+) \((add|update|delete|move) (.+), patch line \d+\): /

/** Literal stderr markers of a test runner that failed to start, not a red test. */
const TEST_RUNNER_SETUP_SIGNATURES: readonly string[] = [
  'failed to load config',
  'failed to load the config',
  'cannot find config',
  'no test files found',
  'no tests found',
  'missing script',
  'no test specified',
]
/** Jest/vitest setup markers (no package-script wording). */
const JEST_VITEST_SETUP_SIGNATURES: readonly string[] = [
  'failed to load config',
  'failed to load the config',
  'cannot find config',
  'no test files found',
  'no tests found',
]
/** `go test` build/setup failures are reported with exit 1, like a red test. */
const GO_TEST_BUILD_SIGNATURES: readonly string[] = [
  'build failed',
  '[build failed]',
  'build constraints exclude all go files',
  'no go files',
]
/** `cargo test` returns 101 for both a red test and a compile error. */
const CARGO_TEST_BUILD_SIGNATURES: readonly string[] = ['could not compile', 'error[e']

/**
 * Built-in shell recording table. Centralized data, not scattered `if`
 * branches; `commandRecording.rules` is evaluated before this list and
 * `replaceDefaults: true` removes it.
 */
export const DEFAULT_COMMAND_RECORDING_RULES: readonly CommandRecordingRule[] = [
  // Invocation errors: the command never ran with its own failure semantics.
  { exitCodes: [126, 127], action: 'skip' },
  // Search/compare tools whose non-zero exits are normal results.
  { commandTokens: ['grep'], exitCodes: [1, 2], action: 'skip' },
  { commandTokens: ['rg'], exitCodes: [1, 2], action: 'skip' },
  { commandTokens: ['diff'], exitCodes: [1, 2], action: 'skip' },
  { commandTokens: ['find'], exitCodes: [1], action: 'skip' },
  // Test runners: record a red test, skip runner/setup failures.
  { commandTokens: ['pytest'], exitCodes: [2, 3, 4, 5], action: 'skip' },
  { commandTokens: ['python', '-m', 'pytest'], exitCodes: [2, 3, 4, 5], action: 'skip' },
  { commandTokens: ['python3', '-m', 'pytest'], exitCodes: [2, 3, 4, 5], action: 'skip' },
  { commandTokens: ['pytest'], exitCodes: [1], action: 'record' },
  { commandTokens: ['go', 'test'], exitCodes: [2], action: 'skip' },
  { commandTokens: ['go', 'test'], exitCodes: [1], action: 'record', skipWhenStderr: GO_TEST_BUILD_SIGNATURES },
  { commandTokens: ['cargo', 'test'], exitCodes: [101], action: 'record', skipWhenStderr: CARGO_TEST_BUILD_SIGNATURES },
  { commandTokens: ['npm', 'test'], exitCodes: [1], action: 'record', skipWhenStderr: TEST_RUNNER_SETUP_SIGNATURES },
  { commandTokens: ['npm', 'run', 'test'], exitCodes: [1], action: 'record', skipWhenStderr: TEST_RUNNER_SETUP_SIGNATURES },
  { commandTokens: ['pnpm', 'test'], exitCodes: [1], action: 'record', skipWhenStderr: TEST_RUNNER_SETUP_SIGNATURES },
  { commandTokens: ['pnpm', 'run', 'test'], exitCodes: [1], action: 'record', skipWhenStderr: TEST_RUNNER_SETUP_SIGNATURES },
  { commandTokens: ['yarn', 'test'], exitCodes: [1], action: 'record', skipWhenStderr: TEST_RUNNER_SETUP_SIGNATURES },
  { commandTokens: ['yarn', 'run', 'test'], exitCodes: [1], action: 'record', skipWhenStderr: TEST_RUNNER_SETUP_SIGNATURES },
  { commandTokens: ['jest'], exitCodes: [1], action: 'record', skipWhenStderr: JEST_VITEST_SETUP_SIGNATURES },
  { commandTokens: ['vitest'], exitCodes: [1], action: 'record', skipWhenStderr: JEST_VITEST_SETUP_SIGNATURES },
  // Network: transport failures are real; HTTP 4xx/5xx (curl -f exit 22) is
  // an application response and is skipped by default. Opt in via a rule.
  { commandTokens: ['curl'], exitCodes: [22], action: 'skip' },
  { commandTokens: ['curl'], exitCodes: [1, 3], action: 'skip' },
  { commandTokens: ['curl'], action: 'record' },
  { commandTokens: ['wget'], exitCodes: [8], action: 'skip' },
  { commandTokens: ['wget'], action: 'record' },
]

interface ResolvedCommandRecording {
  defaultAction: 'record' | 'skip'
  rules: readonly CommandRecordingRule[]
  /** Rules authored by the operator; they take precedence over the API classifier. */
  userRules: readonly CommandRecordingRule[]
  /** Built-in rules; evaluated only after the API classifier. */
  builtinRules: readonly CommandRecordingRule[]
}

/** A service-level failure extracted from one failed command invocation. */
interface ApiFailure {
  endpoint: string
  reason: string
  exitCode: number
  retryAfterMs?: number
}

/** Known HTTP-client exit codes that mean the service was unreachable or broke mid-response. */
const API_TRANSPORT_EXITS: Readonly<Record<string, ReadonlySet<number>>> = {
  curl: new Set([7, 28, 52, 55, 56]),
  wget: new Set([4]),
}

const API_TRANSPORT_PATTERNS: readonly RegExp[] = [
  /\bECONNREFUSED\b/i,
  /\bECONNRESET\b/i,
  /\bETIMEDOUT\b/i,
  /\bEAI_AGAIN\b/i,
  /\bconnection refused\b/i,
  /\bconnection reset\b/i,
  /\bnetwork is unreachable\b/i,
  /\bno route to host\b/i,
  /\btemporary failure in name resolution\b/i,
  /\bsocket hang up\b/i,
  /\bconnection timed out\b/i,
]

const HTTP_STATUS_REASONS: Readonly<Record<number, string>> = {
  408: 'Request Timeout',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported',
  506: 'Variant Also Negotiates',
  507: 'Insufficient Storage',
  508: 'Loop Detected',
  510: 'Not Extended',
  511: 'Network Authentication Required',
}

/** Extract an explicit HTTP status; never guess from a bare number. */
function httpStatusFrom(stderr: string): number | undefined {
  const direct = /\bHTTP\/\d(?:\.\d)?\s+(\d{3})\b/i.exec(stderr)
  if (direct !== null) return Number(direct[1])
  const labelled = /\bstatus(?:\s+code)?\s*[:=]\s*(\d{3})\b/i.exec(stderr)
  if (labelled !== null) return Number(labelled[1])
  const curl = /\berror:\s*(\d{3})\b/i.exec(stderr)
  if (curl !== null) return Number(curl[1])
  const phrase = /\b(408|429|5\d{2})\s+(?:Request Timeout|Too Many Requests|Internal Server Error|Not Implemented|Bad Gateway|Service Unavailable|Gateway Timeout|HTTP Version Not Supported|Variant Also Negotiates|Insufficient Storage|Loop Detected|Not Extended|Network Authentication Required)\b/i.exec(stderr)
  if (phrase !== null) return Number(phrase[1])
  return undefined
}

/** Parse a Retry-After header/phrase if the command exposed one; clamp to 1s–1h. */
function retryAfterFrom(stderr: string): number | undefined {
  const clamp = (ms: number): number => Math.min(3_600_000, Math.max(1_000, Math.round(ms)))
  const numeric = /\bretry-after\s*:\s*(\d+)\b/i.exec(stderr)
  if (numeric !== null) return clamp(Number(numeric[1]) * 1000)
  const phrase = /\bretry after\s+(\d+)\s*(?:seconds?|secs?|s)\b/i.exec(stderr)
  if (phrase !== null) return clamp(Number(phrase[1]) * 1000)
  const date = /\bretry-after\s*:\s*([^\r\n]+)/i.exec(stderr)
  if (date !== null) {
    const at = Date.parse(date[1]!.trim())
    if (!Number.isNaN(at)) return clamp(at - Date.now())
  }
  return undefined
}

/** Normalize the first http(s) URL in a command to origin + path (no query/userinfo/fragment). */
function apiEndpointFromCommand(command: string): string | undefined {
  const match = /https?:\/\/[^\s"'`<>]+/i.exec(command)
  if (match === null) return undefined
  const raw = match[0].replace(/[),.;\]}]+$/, '')
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.hostname === '') return undefined
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')
    return `${url.origin}${path}`
  } catch {
    return undefined
  }
}

/** Classify a failed command as a service-level outage; undefined means "not an API outage". */
function classifyApiFailure(
  command: string,
  exitCode: number,
  stderr: string,
): ApiFailure | undefined {
  const endpoint = apiEndpointFromCommand(command)
  if (endpoint === undefined) return undefined
  const status = httpStatusFrom(stderr)
  const apiStatus = status !== undefined && (status === 408 || status === 429 || (status >= 500 && status <= 599))
  const head = commandHeadTokens(command)[0] ?? ''
  const transport = API_TRANSPORT_EXITS[head]?.has(exitCode) === true
    || API_TRANSPORT_PATTERNS.some(pattern => pattern.test(stderr))
  // curl -f 22 / wget 8 are ordinary HTTP response errors unless an explicit
  // API status was exposed. Preserve the existing skip behavior.
  if (!apiStatus && (head === 'curl' && exitCode === 22 || head === 'wget' && exitCode === 8)) {
    return undefined
  }
  if (!apiStatus && !transport) return undefined
  const reason = apiStatus && status !== undefined
    ? `HTTP ${status}${HTTP_STATUS_REASONS[status] === undefined ? '' : ` ${HTTP_STATUS_REASONS[status]}`}`
    : transport
      ? `${head === '' ? 'network' : head} exit ${exitCode} (network failure)`
      : 'service unavailable'
  const retryAfterMs = retryAfterFrom(stderr)
  return {
    endpoint,
    reason,
    exitCode,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

/** Lexical command head: skip leading env assignments and a path prefix, keep up to 8 tokens. */
function commandHeadTokens(command: string): string[] {
  const words: string[] = []
  let index = 0
  while (index < command.length && words.length < 8) {
    while (index < command.length && /\s/.test(command[index]!)) index += 1
    if (index >= command.length || ';&|()<>'.includes(command[index]!)) break
    let word = ''
    let quoted = false
    while (index < command.length) {
      const char = command[index]!
      if (/\s/.test(char) || ';&|()<>'.includes(char)) break
      if (char === '"' || char === "'") {
        const quote = char
        quoted = true
        index += 1
        while (index < command.length && command[index] !== quote) {
          if (quote === '"' && command[index] === '\\' && index + 1 < command.length) {
            word += command[index + 1]!
            index += 2
            continue
          }
          word += command[index]!
          index += 1
        }
        if (index < command.length) index += 1
        continue
      }
      if (char === '\\' && index + 1 < command.length) {
        word += command[index + 1]!
        index += 2
        continue
      }
      word += char
      index += 1
    }
    if (word === '' && !quoted) break
    words.push(word)
  }
  let start = 0
  while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]!)) start += 1
  const head = words.slice(start)
  if (head.length === 0) return []
  const first = head[0]!
  head[0] = (first.split(/[\\/]/).pop() ?? first).replace(/\.(exe|cmd|bat|ps1)$/i, '')
  return head
}

function commandTokensMatch(tokens: readonly string[], prefix: readonly string[] | undefined): boolean {
  if (prefix === undefined) return true
  if (tokens.length < prefix.length) return false
  return prefix.every((token, index) => tokens[index] === token)
}

function stderrMatchesAny(text: string, signatures: readonly string[] | undefined): boolean {
  if (signatures === undefined || signatures.length === 0) return false
  const lowered = text.toLowerCase()
  return signatures.some(signature => lowered.includes(signature.toLowerCase()))
}

function assertStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some(entry => typeof entry !== 'string' || entry === '')) {
    throw new Error(`negative-ledger: ${label} must be a non-empty array of non-empty strings`)
  }
}

/** Tool lists may be empty (that tool class is disabled); entries must be names. */
function assertToolList(value: unknown, label: string): asserts value is string[] {
  if (value === undefined) return
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || entry === '')) {
    throw new Error(`negative-ledger: ${label} must be an array of non-empty strings`)
  }
}

function validateCommandRecordingRule(value: unknown, index: number): asserts value is CommandRecordingRule {
  const rule = asRecord(value)
  const label = `commandRecording.rules[${index}]`
  if (rule === undefined) throw new Error(`negative-ledger: ${label} must be an object`)
  if (rule.action !== 'record' && rule.action !== 'skip') {
    throw new Error(`negative-ledger: ${label}.action must be "record" or "skip"`)
  }
  if (rule.tools !== undefined) assertStringArray(rule.tools, `${label}.tools`)
  if (rule.commandTokens !== undefined) assertStringArray(rule.commandTokens, `${label}.commandTokens`)
  if (rule.exitCodes !== undefined) {
    if (!Array.isArray(rule.exitCodes) || rule.exitCodes.length === 0
      || rule.exitCodes.some(code => !Number.isInteger(code) || code < 1)) {
      throw new Error(`negative-ledger: ${label}.exitCodes must be a non-empty array of positive integers`)
    }
  }
  if (rule.skipWhenStderr !== undefined) {
    if (rule.action !== 'record') throw new Error(`negative-ledger: ${label}.skipWhenStderr requires action "record"`)
    assertStringArray(rule.skipWhenStderr, `${label}.skipWhenStderr`)
  }
}

function parseCommandRecording(policy: CommandRecordingPolicy | undefined): ResolvedCommandRecording {
  if (policy === undefined) {
    return {
      defaultAction: 'record',
      rules: DEFAULT_COMMAND_RECORDING_RULES,
      userRules: [],
      builtinRules: DEFAULT_COMMAND_RECORDING_RULES,
    }
  }
  const record = asRecord(policy)
  if (record === undefined) throw new Error('negative-ledger: commandRecording must be an object')
  const defaultAction = record.defaultAction ?? 'record'
  if (defaultAction !== 'record' && defaultAction !== 'skip') {
    throw new Error('negative-ledger: commandRecording.defaultAction must be "record" or "skip"')
  }
  if (record.replaceDefaults !== undefined && typeof record.replaceDefaults !== 'boolean') {
    throw new Error('negative-ledger: commandRecording.replaceDefaults must be a boolean')
  }
  if (record.rules !== undefined && !Array.isArray(record.rules)) {
    throw new Error('negative-ledger: commandRecording.rules must be an array')
  }
  const userRules = (record.rules ?? []) as unknown[]
  userRules.forEach(validateCommandRecordingRule)
  const builtinRules = record.replaceDefaults === true ? [] : DEFAULT_COMMAND_RECORDING_RULES
  const rules = [...userRules, ...builtinRules]
  return {
    defaultAction,
    rules: rules as CommandRecordingRule[],
    userRules: userRules as CommandRecordingRule[],
    builtinRules,
  }
}

/** Validate every policy knob before a store is opened. Throws on invalid config. */
export function validateLedgerPolicyConfig(config: LedgerPolicyConfig): void {
  const mode = config.mode ?? 'warn'
  if (mode !== 'off' && mode !== 'warn' && mode !== 'block') {
    throw new Error(`negative-ledger: invalid mode "${mode}" — expected off, warn, or block`)
  }
  const commandRetryAfterMs = config.commandRetryAfterMs ?? 300_000
  if (!Number.isInteger(commandRetryAfterMs) || commandRetryAfterMs < 1) {
    throw new Error(`negative-ledger: invalid commandRetryAfterMs ${commandRetryAfterMs} — must be an integer >= 1`)
  }
  const apiRetryAfterMs = config.apiRetryAfterMs ?? 60_000
  if (!Number.isInteger(apiRetryAfterMs) || apiRetryAfterMs < 1) {
    throw new Error(`negative-ledger: invalid apiRetryAfterMs ${apiRetryAfterMs} — must be an integer >= 1`)
  }
  const warningRepeatAfterMs = config.warningRepeatAfterMs ?? 60_000
  if (!Number.isInteger(warningRepeatAfterMs) || warningRepeatAfterMs < 0) {
    throw new Error(`negative-ledger: invalid warningRepeatAfterMs ${warningRepeatAfterMs} — must be an integer >= 0`)
  }
  const leaseTtlMs = config.leaseTtlMs ?? 60_000
  if (!Number.isInteger(leaseTtlMs) || leaseTtlMs < 1) {
    throw new Error(`negative-ledger: invalid leaseTtlMs ${leaseTtlMs} — must be an integer >= 1`)
  }
  const busyDeadlineMs = config.storeBusyDeadlineMs ?? 2000
  if (!Number.isInteger(busyDeadlineMs) || busyDeadlineMs < 1) {
    throw new Error(`negative-ledger: invalid storeBusyDeadlineMs ${busyDeadlineMs} — must be an integer >= 1`)
  }
  const commandEvidenceMaxAgeMs = config.commandEvidenceMaxAgeMs ?? 60_000
  if (!Number.isInteger(commandEvidenceMaxAgeMs) || commandEvidenceMaxAgeMs < 1) {
    throw new Error(`negative-ledger: invalid commandEvidenceMaxAgeMs ${commandEvidenceMaxAgeMs} — must be an integer >= 1`)
  }
  if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
    throw new Error('negative-ledger: enabled must be a boolean')
  }
  const failOpenTimeoutMs = config.failOpenTimeoutMs ?? 100
  if (!Number.isInteger(failOpenTimeoutMs) || failOpenTimeoutMs < 1) {
    throw new Error(`negative-ledger: invalid failOpenTimeoutMs ${failOpenTimeoutMs} — must be an integer >= 1`)
  }
  const failOpenAfterFailures = config.failOpenAfterFailures ?? 3
  if (!Number.isInteger(failOpenAfterFailures) || failOpenAfterFailures < 1) {
    throw new Error(`negative-ledger: invalid failOpenAfterFailures ${failOpenAfterFailures} — must be an integer >= 1`)
  }
  const failOpenCooldownMs = config.failOpenCooldownMs ?? 30_000
  if (!Number.isInteger(failOpenCooldownMs) || failOpenCooldownMs < 0) {
    throw new Error(`negative-ledger: invalid failOpenCooldownMs ${failOpenCooldownMs} — must be an integer >= 0`)
  }
  assertToolList(config.commandTools, 'commandTools')
  assertToolList(config.readTools, 'readTools')
  assertToolList(config.patchTools, 'patchTools')
  parseCommandDependencies(config.commandDependencies)
  parseCommandRecording(config.commandRecording)
}

function envKillSwitchActive(): boolean {
  const raw = process.env.DSH_NEGATIVE_LEDGER_DISABLED
  if (raw === undefined) return false
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

function createRawPolicy(
  store: LedgerStore,
  config: LedgerPolicyConfig,
  onFailOpen: (category: FailOpenCategory, detail?: unknown) => void,
): PolicyCore {
  const mode = config.mode ?? 'warn'
  const commandRetryAfterMs = config.commandRetryAfterMs ?? 300_000
  const apiRetryAfterMs = config.apiRetryAfterMs ?? 60_000
  const warningRepeatAfterMs = config.warningRepeatAfterMs ?? 60_000
  const leaseTtlMs = config.leaseTtlMs ?? 60_000
  const busyDeadlineMs = config.storeBusyDeadlineMs ?? 2000
  const commandEvidenceMaxAgeMs = config.commandEvidenceMaxAgeMs ?? 60_000
  const commandDependencyIndex = parseCommandDependencies(config.commandDependencies)
  const commandRecording = parseCommandRecording(config.commandRecording)
  const commandTools = new Set(config.commandTools ?? ['bash', 'pwsh'])
  const readTools = new Set(config.readTools ?? ['read'])
  const patchTools = new Set(config.patchTools ?? ['apply_patch'])
  /** Latest `fs/observed` value per observation key, with its receipt time (freshness). */
  const observed = new Map<string, { observation: FsObservationLike; at: number }>()
  /** Model-supplied path → backend displayPath, from the actor correlation. */
  const displayByModel = new Map<string, string>()
  /** Active verification leases granted to THIS policy instance's calls. */
  const leases = new Map<string, LeaseGrant>()
  /** In-progress advisories for calls that lost the lease competition. */
  const inProgressNotes = new Map<string, { owner: string; expiresAt: string }>()
  /**
   * Patch calls can match several per-file facts at once. Their leases are kept
   * separately from the single-call command/read map so one patch denial or
   * settlement never disturbs the existing one-fact-at-a-time paths.
   */
  interface PatchLeaseGrant {
    planIndex: number | undefined
    attempt: Attempt
    lease: LeaseGrant
  }
  const patchLeases = new Map<string, PatchLeaseGrant[]>()
  /**
   * Pre-dispatch dependency snapshots (see {@link DependencySnapshot}), keyed
   * by SESSION OBJECT and then by call identity. A tool call id is only unique
   * within the session that issued it, so the session must be part of the key:
   * two sessions reusing one id for the same command would otherwise swap
   * evidence. Only `freezeCommandDependencies` writes here, which is what makes
   * post-execution backfill structurally impossible.
   */
  const sessionDependencySnapshots = new WeakMap<object, Map<string, DependencySnapshot>>()
  /**
   * Snapshots of calls that carry no session object, keyed by execution object
   * identity. A harness that hands post-execute a different object finds
   * nothing and safely degrades to outcome + TTL.
   */
  const anonymousDependencySnapshots = new WeakMap<object, DependencySnapshot>()
  // Session objects are runtime identities, not persisted facts. Anonymous callers
  // share a policy-local bucket. Bound each bucket; eviction only adds a warning.
  type WarningStamp = { signature: string; at: number; settled: Promise<void> }
  const sessionWarnings = new WeakMap<object, Map<string, WarningStamp>>()
  const anonymousWarnings = new Map<string, WarningStamp>()
  function warningBucket(exec: ExecLike): Map<string, WarningStamp> {
    const owner = exec.agent?.session ?? exec.agent
    if (owner === undefined) return anonymousWarnings
    let bucket = sessionWarnings.get(owner)
    if (bucket === undefined) { bucket = new Map(); sessionWarnings.set(owner, bucket) }
    return bucket
  }

  /**
   * Controlled queue for background operations (fs/observed invalidation
   * passes). Every task chains onto the previous one, rejections are captured
   * so nothing can surface as an unhandled rejection, and `drain` flushes the
   * queue on shutdown so no invalidation is lost on exit.
   */
  let pending: Promise<void> = Promise.resolve()

  function enqueue(task: () => Promise<void>): Promise<void> {
    const run = pending.then(task)
    pending = run.catch(() => {})
    return run
  }

  function tracked(name: string): boolean {
    return commandTools.has(name) || readTools.has(name) || patchTools.has(name)
  }

  /**
   * Per-execution identity for lease and advisory bookkeeping. A call with a
   * tool call id keeps using it — that is the value the store records as the
   * lease owner. A call WITHOUT one is identified by its execution object:
   * keying those by tool name would let two concurrent anonymous commands share
   * one entry, so one call's settlement would resolve the other's fact.
   */
  const anonymousCallKeys = new WeakMap<object, string>()
  function callKey(exec: ExecLike): string {
    if (exec.callId !== undefined) return exec.callId
    let key = anonymousCallKeys.get(exec)
    if (key === undefined) { key = `anon:${randomUUID()}`; anonymousCallKeys.set(exec, key) }
    return key
  }

  /** The session-scoped snapshot bucket of a call, or undefined without a session. */
  function dependencyBucket(exec: ExecLike): Map<string, DependencySnapshot> | undefined {
    const owner = exec.agent?.session ?? exec.agent
    if (owner === undefined) return undefined
    let bucket = sessionDependencySnapshots.get(owner)
    if (bucket === undefined) { bucket = new Map(); sessionDependencySnapshots.set(owner, bucket) }
    return bucket
  }

  function opMeta(exec: ExecLike): OperationMeta {
    return { operationId: randomUUID(), ...(exec.callId !== undefined ? { toolCallId: exec.callId } : {}) }
  }

  /** Session cwd of the execution that produced an observation, when known. */
  function actorCwd(actor: unknown): string | undefined {
    if (typeof actor !== 'object' || actor === null) return undefined
    const agent = (actor as { agent?: unknown }).agent
    if (typeof agent !== 'object' || agent === null) return undefined
    const session = (agent as { session?: unknown }).session
    if (typeof session !== 'object' || session === null) return undefined
    const header = (session as { header?: unknown }).header
    if (typeof header !== 'object' || header === null) return undefined
    const cwd = (header as { cwd?: unknown }).cwd
    return typeof cwd === 'string' ? cwd : undefined
  }

  /** The model-supplied path of the tool execution that produced an observation. */
  function actorModelPath(actor: unknown): string | undefined {
    if (typeof actor !== 'object' || actor === null) return undefined
    const rawArgs = (actor as { arguments?: unknown }).arguments
    if (rawArgs === null || typeof rawArgs !== 'object') return undefined
    const filePath = (rawArgs as Record<string, unknown>).file_path
    return typeof filePath === 'string' ? filePath : undefined
  }

  function actorCallId(actor: unknown): string | undefined {
    if (typeof actor !== 'object' || actor === null) return undefined
    const callId = (actor as { callId?: unknown }).callId
    return typeof callId === 'string' ? callId : undefined
  }

  /** Observation key that scopes a model path to its session cwd. */
  function scopedModelKey(cwd: string, path: string): string {
    return cwd === '' ? path : `${cwd}\u0000${path}`
  }

  /** Effective session cwd of an execution, mirroring the tools' default. */
  function execCwd(exec: ExecLike): string {
    const args = argsOf(exec)
    const workdir = args !== null && typeof args.workdir === 'string' ? args.workdir : undefined
    return workdir ?? exec.agent?.session?.header?.cwd ?? ''
  }

  /**
   * Cached observations as precondition evidence for witness comparison. With
   * `maxAgeMs` the set is restricted to fresh entries: an expired observation
   * is unknown, so it neither confirms nor withdraws a fact.
   */
  function currentPreconditions(maxAgeMs?: number): PreconditionEvidence[] {
    const cutoff = maxAgeMs === undefined ? undefined : Date.now() - maxAgeMs
    const preconditions: PreconditionEvidence[] = []
    for (const [key, cached] of observed) {
      if (cutoff !== undefined && cached.at < cutoff) continue
      preconditions.push(cached.observation.kind === 'present'
        ? { role: 'precondition', kind: 'file-state', path: key, observed: 'present', version: cached.observation.version }
        : { role: 'precondition', kind: 'file-state', path: key, observed: 'absent' })
    }
    return preconditions
  }

  /** The newest fresh observation of one displayPath, if any. */
  function freshObservation(displayPath: string): FsObservationLike | undefined {
    const cached = observed.get(displayPath)
    if (cached === undefined) return undefined
    if (Date.now() - cached.at > commandEvidenceMaxAgeMs) return undefined
    return cached.observation
  }

  /** Declared dependency files for this invocation, or undefined when no rule matches. */
  function matchedDependencyFiles(exec: ExecLike): readonly string[] | undefined {
    if (!commandTools.has(exec.name)) return undefined
    const args = argsOf(exec)
    if (args === null || typeof args.command !== 'string' || args.command === '') return undefined
    return commandDependencyIndex.get(dependencyKey(exec.name, execCwd(exec), args.command))
  }

  /**
   * Freeze the declared dependencies of one command BEFORE it is dispatched.
   * All-or-nothing: a single unknown or expired file drops the whole snapshot,
   * so a partially observed command never claims evidence it does not have.
   */
  function freezeCommandDependencies(exec: ExecLike): void {
    // Clear this call's previous snapshot FIRST: a reused call identity must
    // never keep older evidence alive across an early return below.
    const bucket = dependencyBucket(exec)
    const key = callKey(exec)
    if (bucket === undefined) anonymousDependencySnapshots.delete(exec)
    else bucket.delete(key)
    const files = matchedDependencyFiles(exec)
    if (files === undefined) return
    const args = argsOf(exec)
    if (args === null || typeof args.command !== 'string') return
    const witnesses: PreconditionEvidence[] = []
    for (const file of files) {
      const observation = freshObservation(file)
      if (observation === undefined) return
      witnesses.push(observation.kind === 'present'
        ? { role: 'precondition', kind: 'file-state', path: file, observed: 'present', version: observation.version }
        : { role: 'precondition', kind: 'file-state', path: file, observed: 'absent' })
    }
    const snapshot: DependencySnapshot = { tool: exec.name, commandLine: args.command, cwd: execCwd(exec), witnesses }
    if (bucket === undefined) {
      // No session object: the execution OBJECT is the only identity available.
      anonymousDependencySnapshots.set(exec, snapshot)
      return
    }
    bucket.set(key, snapshot)
    if (bucket.size > 256) bucket.delete(bucket.keys().next().value!)
  }

  /**
   * Consume the frozen snapshot of this call, exactly once. The snapshot must
   * still describe the invocation settling now (same tool, command line, and
   * cwd), so neither an anonymous object swap nor a recycled call id can
   * attach one command's evidence to another's.
   */
  function takeCommandPreconditions(exec: ExecLike): PreconditionEvidence[] {
    let snapshot: DependencySnapshot | undefined
    const bucket = dependencyBucket(exec)
    if (bucket === undefined) {
      snapshot = anonymousDependencySnapshots.get(exec)
      if (snapshot !== undefined) anonymousDependencySnapshots.delete(exec)
    } else {
      const key = callKey(exec)
      snapshot = bucket.get(key)
      if (snapshot !== undefined) bucket.delete(key)
    }
    if (snapshot === undefined) return []
    const args = argsOf(exec)
    if (args === null || typeof args.command !== 'string') return []
    if (snapshot.tool !== exec.name || snapshot.commandLine !== args.command || snapshot.cwd !== execCwd(exec)) return []
    return snapshot.witnesses
  }

  function attemptFor(exec: ExecLike): Attempt | undefined {
    const args = argsOf(exec)
    if (args === null) return undefined
    if (commandTools.has(exec.name)) {
      if (typeof args.command !== 'string' || args.command === '') return undefined
      return {
        kind: 'command_failed',
        scope: execCwd(exec),
        fingerprintJson: JSON.stringify({ kind: 'command_failed', tool: exec.name, commandLine: args.command }),
        // Command facts compare against FRESH observations only: an expired
        // dependency is unknown, so the TTL verdict stands unchanged.
        preconditionNow: currentPreconditions(commandEvidenceMaxAgeMs),
      }
    }
    if (readTools.has(exec.name)) {
      if (typeof args.file_path !== 'string' || args.file_path === '') return undefined
      return {
        kind: 'file_missing',
        scope: execCwd(exec),
        fingerprintJson: JSON.stringify({ kind: 'file_missing', path: sanitize(args.file_path) }),
        preconditionNow: currentPreconditions(),
      }
    }
    if (patchTools.has(exec.name)) {
      if (typeof args.input !== 'string' || args.input === '') return undefined
      return {
        kind: 'command_failed',
        scope: execCwd(exec),
        fingerprintJson: JSON.stringify({ kind: 'command_failed', tool: exec.name, commandLine: args.input }),
        // Patch facts carry no declared dependencies; like command facts
        // they compare against fresh observations only.
        preconditionNow: currentPreconditions(commandEvidenceMaxAgeMs),
      }
    }
    return undefined
  }

  /** API attempt for the first HTTP(S) URL in a command; API facts are global and have no preconditions. */
  function apiAttemptFor(exec: ExecLike): Attempt | undefined {
    if (!commandTools.has(exec.name)) return undefined
    const args = argsOf(exec)
    if (args === null || typeof args.command !== 'string' || args.command === '') return undefined
    const endpoint = apiEndpointFromCommand(args.command)
    if (endpoint === undefined) return undefined
    return {
      kind: 'api_unavailable',
      scope: '',
      fingerprintJson: JSON.stringify({ kind: 'api_unavailable', endpoint }),
      preconditionNow: [],
    }
  }

  /** Parse the file operations of a patch-tool call; undefined means fall back to whole-patch. */
  function patchPlans(exec: ExecLike): PatchOperationPlan[] | undefined {
    const args = argsOf(exec)
    if (args === null || typeof args.input !== 'string' || args.input === '') return undefined
    return parsePatchOperations(args.input)
  }

  interface PatchShape {
    scope: string
    path: string
    destination?: string
    commandLine: string
    fingerprintJson: string
  }

  /** Canonical per-file fingerprint; no hunk content and no error code. */
  function patchShapeFor(exec: ExecLike, plan: PatchOperationPlan): PatchShape {
    const path = patchPathKey(plan.path)
    const destination = plan.destination === undefined ? undefined : patchPathKey(plan.destination)
    // Spec: the synthetic preview is `patch <operation> <path>`; the move
    // destination lives in its own fingerprint field and in the claim.
    const commandLine = `patch ${plan.kind} ${path}`
    return {
      scope: execCwd(exec),
      path,
      ...(destination === undefined ? {} : { destination }),
      commandLine,
      fingerprintJson: JSON.stringify({
        kind: 'command_failed',
        tool: exec.name,
        commandLine,
        patchOperation: plan.kind,
        patchPath: path,
        ...(destination === undefined ? {} : { destination }),
      }),
    }
  }

  function patchAttemptFor(exec: ExecLike, plan: PatchOperationPlan): Attempt {
    const shape = patchShapeFor(exec, plan)
    return {
      kind: 'command_failed',
      scope: shape.scope,
      fingerprintJson: shape.fingerprintJson,
      preconditionNow: currentPreconditions(commandEvidenceMaxAgeMs),
    }
  }

  /** The legacy exact-patch-text key, kept for reading 0.2.0/0.3.0 facts. */
  function patchWholeAttempt(exec: ExecLike): Attempt | undefined {
    const args = argsOf(exec)
    if (args === null || typeof args.input !== 'string' || args.input === '') return undefined
    return {
      kind: 'command_failed',
      scope: execCwd(exec),
      fingerprintJson: JSON.stringify({ kind: 'command_failed', tool: exec.name, commandLine: args.input }),
      preconditionNow: currentPreconditions(commandEvidenceMaxAgeMs),
    }
  }

  /**
   * File-state witnesses for the operation's paths. Commit outcomes and
   * single-refusal lines carry the host's resolved displayPath; when it is
   * available it is used, otherwise the scoped model key is the only
   * candidate. Unsatisfied paths simply contribute no precondition (outcome +
   * TTL remains).
   */
  function patchEvidenceFor(
    exec: ExecLike,
    plan: PatchOperationPlan,
    display: { source?: string; destination?: string } = {},
  ): Evidence[] {
    const shape = patchShapeFor(exec, plan)
    const evidence: Evidence[] = []
    const candidates: Array<{ path: string; displayPath?: string }> = [
      { path: shape.path, ...(display.source === undefined ? {} : { displayPath: display.source }) },
      ...(shape.destination === undefined
        ? []
        : [{ path: shape.destination, ...(display.destination === undefined ? {} : { displayPath: display.destination }) }]),
    ]
    const seen = new Set<string>()
    for (const candidate of candidates) {
      const keys = [candidate.displayPath, scopedModelKey(shape.scope, candidate.path)]
        .filter((key): key is string => key !== undefined)
      for (const key of keys) {
        if (seen.has(key)) continue
        seen.add(key)
        const cached = observed.get(key)
        if (cached === undefined || Date.now() - cached.at > commandEvidenceMaxAgeMs) continue
        evidence.push(cached.observation.kind === 'present'
          ? { role: 'precondition', kind: 'file-state', path: key, observed: 'present', version: cached.observation.version }
          : { role: 'precondition', kind: 'file-state', path: key, observed: 'absent' })
      }
    }
    return evidence
  }

  function patchFactFor(
    exec: ExecLike,
    plan: PatchOperationPlan,
    code: string,
    display: { source?: string; destination?: string } = {},
  ): FactInput {
    const shape = patchShapeFor(exec, plan)
    const claim = shape.destination === undefined
      ? `patch ${plan.kind} failed: ${shape.path} (${code})`
      : `patch move failed: ${shape.path} -> ${shape.destination} (${code})`
    return {
      kind: 'command_failed',
      scope: shape.scope,
      fingerprint: shape.fingerprintJson,
      claim,
      evidence: [{ role: 'outcome', kind: 'error-code', code }, ...patchEvidenceFor(exec, plan, display)],
      retryCondition: { type: 'after', at: new Date(Date.now() + commandRetryAfterMs).toISOString() },
    }
  }

  /** The 0.2.0 whole-patch fact used for unattributable/fallback failures. */
  function patchWholeFact(exec: ExecLike, code: string): FactInput | undefined {
    const args = argsOf(exec)
    if (args === null || typeof args.input !== 'string' || args.input === '') return undefined
    return {
      kind: 'command_failed',
      scope: execCwd(exec),
      fingerprint: JSON.stringify({ kind: 'command_failed', tool: exec.name, commandLine: args.input }),
      claim: `patch failed: ${code} (${exec.name})`,
      evidence: [{ role: 'outcome', kind: 'error-code', code }],
      retryCondition: { type: 'after', at: new Date(Date.now() + commandRetryAfterMs).toISOString() },
    }
  }

  /**
   * Whether a failed shell command is a fact the ledger should record. This is
   * the only classification gate; it reads the exit code, the lexical command
   * head, optional literal stderr markers, and the shell result's
   * cancellation/sandbox flags. It never changes the fingerprint or evidence.
   */
  function matchCommandRule(
    rules: readonly CommandRecordingRule[],
    exec: ExecLike,
    tokens: readonly string[],
    exitCode: number,
    stderrText: string,
  ): 'record' | 'skip' | undefined {
    for (const rule of rules) {
      if (rule.tools !== undefined && !rule.tools.includes(exec.name)) continue
      if (rule.exitCodes !== undefined && !rule.exitCodes.includes(exitCode)) continue
      if (!commandTokensMatch(tokens, rule.commandTokens)) continue
      if (rule.action === 'record' && stderrMatchesAny(stderrText, rule.skipWhenStderr)) return 'skip'
      return rule.action
    }
    return undefined
  }

  /**
   * Classify one failed command as skip, ordinary command failure, or a
   * service-level API outage. Explicit user rules win; the API classifier is
   * evaluated before built-in rules so curl -f 22 / wget 8 can still be
   * recognized as 429/5xx without changing their non-API skip behavior.
   */
  function classifyCommandFailure(
    exec: ExecLike,
    command: string,
    value: Record<string, unknown> | null,
    exitCode: number,
  ): { kind: 'skip' } | { kind: 'command' } | { kind: 'api'; failure: ApiFailure } {
    // A cancelled or sandbox-rejected invocation did not run to its own
    // failure semantics; recording it would be a false positive.
    if (value?.aborted === true) return { kind: 'skip' }
    const sandbox = asRecord(value?.sandbox)
    if (sandbox?.denied === true || sandbox?.runnerFailed === true) return { kind: 'skip' }
    const stderr = asRecord(value?.stderr)
    const stderrText = typeof stderr?.text === 'string' ? stderr.text : ''
    const tokens = commandHeadTokens(command)
    const user = matchCommandRule(commandRecording.userRules, exec, tokens, exitCode, stderrText)
    if (user !== undefined) return { kind: user === 'record' ? 'command' : 'skip' }
    const api = classifyApiFailure(command, exitCode, stderrText)
    if (api !== undefined) return { kind: 'api', failure: api }
    const builtin = matchCommandRule(commandRecording.builtinRules, exec, tokens, exitCode, stderrText)
    if (builtin !== undefined) return { kind: builtin === 'record' ? 'command' : 'skip' }
    return commandRecording.defaultAction === 'record' ? { kind: 'command' } : { kind: 'skip' }
  }

  function apiFact(failure: ApiFailure): FactInput {
    return {
      kind: 'api_unavailable',
      scope: '',
      fingerprint: JSON.stringify({ kind: 'api_unavailable', endpoint: failure.endpoint }),
      claim: `service temporarily unavailable: ${sanitize(failure.endpoint)} (${sanitize(failure.reason)})`,
      evidence: [{
        role: 'outcome',
        kind: 'command-exit',
        exitCode: failure.exitCode,
        stderrSignature: sanitize(failure.reason).slice(0, 200),
      }],
      retryCondition: {
        type: 'after',
        at: new Date(Date.now() + (failure.retryAfterMs ?? apiRetryAfterMs)).toISOString(),
      },
    }
  }

  /**
   * Detect the failure a settled call proves, if any, as a store FactInput.
   * `dependencyWitnesses` are the pre-dispatch command snapshot (empty when
   * the invocation declared no dependency or its snapshot was incomplete).
   */
  function failureToRecord(exec: ExecLike, result: ResultLike, dependencyWitnesses: PreconditionEvidence[]): FactInput | undefined {
    const args = argsOf(exec)
    if (args === null) return undefined
    if (commandTools.has(exec.name)) {
      if (typeof args.command !== 'string' || args.command === '') return undefined
      if (result.isError) return undefined
      const value = (result.value ?? null) as Record<string, unknown> | null
      const exitCode = value?.exitCode
      if (typeof exitCode !== 'number' || exitCode === 0) return undefined
      const disposition = classifyCommandFailure(exec, args.command, value, exitCode)
      if (disposition.kind === 'skip') return undefined
      if (disposition.kind === 'api') return apiFact(disposition.failure)
      const stderr = value?.stderr as { text?: unknown } | undefined
      const stderrText = sanitize(typeof stderr?.text === 'string' ? stderr.text : '').slice(0, 200)
      return {
        kind: 'command_failed',
        scope: execCwd(exec),
        fingerprint: JSON.stringify({ kind: 'command_failed', tool: exec.name, commandLine: args.command }),
        claim: `command exited ${exitCode} (${exec.name})`,
        evidence: [
          { role: 'outcome', kind: 'command-exit', exitCode, stderrSignature: stderrText },
          ...dependencyWitnesses,
        ],
        retryCondition: { type: 'after', at: new Date(Date.now() + commandRetryAfterMs).toISOString() },
      }
    }
    if (readTools.has(exec.name)) {
      if (typeof args.file_path !== 'string' || args.file_path === '') return undefined
      if (!result.isError || result.error?.info?.code !== 'FS_NOT_FOUND') return undefined
      const path = sanitize(args.file_path)
      const cwd = execCwd(exec)
      // Both witnesses are scoped by the SAME session key (`cwd + model path`):
      // the scoped key is the cache entry `observeFs` writes for a relative
      // path, and the display path is the absolute file that observation
      // resolved to. Looking the display path up by the bare model path would
      // let another session's file become this fact's evidence — a relative
      // path alias from another project, which the config contract forbids.
      const scopedKey = scopedModelKey(cwd, path)
      const witnessPaths = new Set([scopedKey])
      const displayPath = displayByModel.get(scopedKey)
      if (displayPath !== undefined) witnessPaths.add(displayPath)
      return {
        kind: 'file_missing',
        scope: cwd,
        fingerprint: JSON.stringify({ kind: 'file_missing', path }),
        claim: `file does not exist: ${path}`,
        evidence: [
          { role: 'outcome', kind: 'error-code', code: 'FS_NOT_FOUND' },
          ...[...witnessPaths].map(witnessPath => ({
            role: 'precondition' as const,
            kind: 'file-state' as const,
            path: witnessPath,
            observed: 'absent' as const,
          })),
        ],
      }
    }
    if (patchTools.has(exec.name)) {
      if (typeof args.input !== 'string' || args.input === '') return undefined
      let code: string | undefined
      if (result.isError) {
        code = result.error?.info?.code
      } else {
        // An unparsable patch that partially committed still has a failed
        // operation; keep the 0.2.0 whole-patch fact when its code was one the
        // old path recorded. A release here would lose a real failure.
        const value = asRecord(result.value)
        if (value?.phase === 'commit' && Array.isArray(value.operations)) {
          for (const rawOperation of value.operations) {
            const operation = asRecord(rawOperation)
            if (operation?.status === 'failed' && typeof operation.code === 'string' && PATCH_FALLBACK_FILE_CODES.has(operation.code)) {
              code = operation.code
              break
            }
          }
        }
      }
      if (code === undefined || !PATCH_FALLBACK_FILE_CODES.has(code)) return undefined
      return {
        kind: 'command_failed',
        scope: execCwd(exec),
        fingerprint: JSON.stringify({ kind: 'command_failed', tool: exec.name, commandLine: args.input }),
        claim: `patch failed: ${code} (${exec.name})`,
        evidence: [{ role: 'outcome', kind: 'error-code', code }],
        retryCondition: { type: 'after', at: new Date(Date.now() + commandRetryAfterMs).toISOString() },
      }
    }
    return undefined
  }

  /**
   * Whether a patch result is a complete success. A commit value can be
   * `isError=false` while later operations failed or are unknown; those must
   * never resolve a fact or count as success.
   */
  function patchResultCompleted(result: ResultLike): boolean {
    if (result.isError) return false
    const value = asRecord(result.value)
    // Custom/legacy patch tools without the host commit shape keep the old
    // non-error success behavior.
    if (value?.phase !== 'commit') return true
    if (value.cancelled === true || !Array.isArray(value.operations)) return false
    return value.operations.every(operation => asRecord(operation)?.status === 'completed')
  }

  /** Whether a settled call proves the attempted action now succeeds. */
  function isSuccess(exec: ExecLike, result: ResultLike): boolean {
    if (result.isError) return false
    if (commandTools.has(exec.name)) {
      const value = (result.value ?? null) as Record<string, unknown> | null
      return typeof value?.exitCode === 'number' && value.exitCode === 0
    }
    if (patchTools.has(exec.name)) return patchResultCompleted(result)
    return readTools.has(exec.name)
  }

  function clearPatchState(exec: ExecLike): void {
    const key = callKey(exec)
    patchLeases.delete(key)
    inProgressNotes.delete(key)
  }

  function verdictFor(fact: NegativeFact, preconditionNow: PreconditionEvidence[]): QueryVerdict {
    const stale = mismatchedWitnessKinds(fact, preconditionNow)
    if (stale.length > 0) return 'stale-allow'
    return retryVerdict(fact.retryCondition, nowIso())
  }

  /** Bounded conflict/busy retry: re-read, re-build, re-commit within the deadline. */
  async function commitWithRetry(
    attempt: Attempt,
    build: (entry: StoreFact) => Parameters<LedgerStore['commitAttemptDecision']>[0],
  ): Promise<AttemptDecisionResult> {
    const deadline = Date.now() + busyDeadlineMs
    let conflictRounds = 0
    for (;;) {
      const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
      if (entry === undefined) return { kind: 'unavailable', reason: 'fact vanished before the decision committed' }
      try {
        const result = await store.commitAttemptDecision(build(entry))
        if (result.kind !== 'conflict') return result
        conflictRounds += 1
        if (conflictRounds >= 3) return { kind: 'unavailable', reason: 'fact revision kept changing' }
      } catch (error) {
        if (!/store-busy/.test(String(error))) throw error
        if (Date.now() >= deadline) return { kind: 'unavailable', reason: 'store busy past the deadline' }
      }
      await new Promise(resolve => setTimeout(resolve, 10 + Math.floor(Math.random() * 20)))
    }
  }

  /** Sanitized, length-capped preview of a command for model-facing text. */
  function commandPreview(fact: NegativeFact): string | undefined {
    if (fact.fingerprint.kind === 'api_unavailable') return sanitize(fact.fingerprint.endpoint)
    if (fact.fingerprint.kind !== 'command_failed') return undefined
    const raw = sanitize(fact.fingerprint.commandLine)
    return raw.length <= 80 ? raw : `${raw.slice(0, 80)}…`
  }

  function message(text: string, summary: string): ContextMessage {
    return {
      // DSH persists `additionalContexts` verbatim as `user/message` events and
      // re-validates identity on restore, so every context needs its own id
      // and the user role before it leaves this boundary.
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:negative-ledger', plugin: 'negative-ledger', form: 'notice', summary },
    }
  }

  /** Sanitized, de-duplicated, length-capped path list for model-facing text. */
  function pathList(paths: readonly string[]): string {
    const unique = [...new Set(paths)]
    const listed = unique.slice(0, 3).map(path => sanitize(path))
    return `${listed.join(', ')}${unique.length > listed.length ? ` (+${unique.length - listed.length} more)` : ''}`
  }

  /**
   * Model-facing reason for a block or warning. It owes the model two honest
   * answers: what the plugin can still say about the recorded preconditions
   * NOW, and whether re-reading a recorded FILE could release the retry early.
   *
   * Only a `file-state` witness can be answered by re-reading. A witness the
   * freshness window no longer covers was observed here, so re-observing the
   * file may show the change that releases the retry; a witness never observed
   * in this context cannot be compared against anything, so no re-read shortens
   * the restriction; and a witness that is not file state at all (environment
   * or repository state) gets the concise generic answer, because this plugin
   * can neither re-observe it by reading a file nor tell "aged out" from "never
   * seen here" for it. None of these promises a release: an unchanged file
   * leaves the retry restriction — or its cooldown, for a timed condition — in
   * place.
   */
  function retryExplanation(fact: NegativeFact, current: PreconditionEvidence[]): string {
    if (fact.kind === 'api_unavailable') {
      const condition = fact.retryCondition
      const retry = condition?.type === 'after'
        ? `Retry the service after ${sanitize(condition.at)}; this is a service cooldown, not a verdict on the command or approach.`
        : condition?.type === 'manual'
          ? 'Retry requires explicit manual clearance.'
          : condition?.type === 'never'
            ? 'Retry is disabled by the recorded condition.'
            : condition?.type === 'anyOf'
              ? 'No alternative retry condition is satisfied.'
              : 'The service can be retried after the cooldown.'
      return `This is a service/API availability failure, not evidence that the command or approach is wrong. ${retry} No file re-read can release it early.`
    }
    const witnesses = fact.evidence.filter(e => e.role === 'precondition')
    const key = (e: PreconditionEvidence): string => {
      if ('path' in e) return `${e.kind}:${e.path}`
      if ('key' in e) return `${e.kind}:${e.key}`
      return `${e.kind}:${e.root}`
    }
    const known = new Set(current.map(key))
    // Recorded witnesses the comparison above could not speak to. Only a
    // file-state witness whose cached observation has AGED OUT of the window is
    // `expired` (the cache entry is what supplies the age); anything else is
    // `unknown` — never observed in this context, or not a file at all.
    const expired: string[] = []
    const unknown: string[] = []
    let unsupported = false
    for (const witness of witnesses) {
      if (known.has(key(witness))) continue
      if (witness.kind !== 'file-state') {
        unsupported = true
        continue
      }
      const label = displayByModel.get(witness.path) ?? witness.path
      const cached = observed.get(witness.path)
      if (cached !== undefined && Date.now() - cached.at > commandEvidenceMaxAgeMs) expired.push(label)
      else unknown.push(label)
    }
    const condition = fact.retryCondition
    // A timed condition really is a cooldown; every other restriction is
    // released by clearance or a confirmed change, not by elapsed time.
    const restriction = condition?.type === 'after' ? 'cooldown' : 'retry restriction'
    let evidence: string
    if (witnesses.length === 0) {
      // No witness can ever mismatch: the fact is released by its retry
      // condition alone, so saying "re-read the file" here would be a lie.
      evidence = 'No precondition evidence was recorded with this failure, so re-reading files cannot release the retry early'
        // No condition means nothing restricts the retry; do not name one.
        + (condition === undefined ? '.' : `; the ${restriction} stands.`)
    } else if (unsupported) {
      // Re-reading a file says nothing about environment or repository state,
      // so keep the pre-existing generic answer and make no freshness claim.
      evidence = 'Current precondition evidence is incomplete; no change has been confirmed.'
    } else if (expired.length === 0 && unknown.length === 0) {
      evidence = 'Observed preconditions still match.'
    } else {
      evidence = 'Current precondition evidence is incomplete; no change has been confirmed'
        + (expired.length > 0 ? ` — the recorded observation of ${pathList(expired)} is no longer fresh` : '')
        + (unknown.length > 0 ? `${expired.length > 0 ? ';' : ' —'} no observation of ${pathList(unknown)} was recorded in this context` : '')
        + `. Re-reading those files may confirm a change and enable an early retry; unchanged files leave the ${restriction} in place.`
    }
    const retry = condition?.type === 'after'
      ? `Retry cooldown until ${sanitize(condition.at)}; after expiry a verification retry is permitted.`
      : condition?.type === 'manual'
        ? 'Retry requires explicit manual clearance or a confirmed precondition change.'
        : condition?.type === 'never'
          ? 'Retry is disabled by the recorded condition unless a precondition changes.'
          : condition?.type === 'anyOf'
            ? 'No alternative retry condition is satisfied; a confirmed precondition change also permits verification.'
            : 'A confirmed precondition change permits verification.'
    return `${evidence} ${retry}`
  }

  function warnMessage(fact: NegativeFact, current: PreconditionEvidence[]): ContextMessage {
    if (fact.kind === 'api_unavailable') {
      return message(
        'Negative-ledger: the service/API was unavailable on a previous attempt. This is not evidence the command or approach is wrong; this call was not blocked.\n'
        + `- claim: ${fact.claim}\n`
        + `- endpoint: ${commandPreview(fact) ?? 'unknown'}\n`
        + retryExplanation(fact, current),
        'api_unavailable repeat',
      )
    }
    const preview = commandPreview(fact)
    return message(
      'Negative-ledger: this action previously failed. Advisory only; this call was not blocked.\n'
      + `- claim: ${fact.claim}\n`
      + (preview !== undefined ? `- action preview: ${preview}\n` : '')
      + retryExplanation(fact, current),
      `${fact.kind} repeat`,
    )
  }

  function staleNote(fact: NegativeFact): ContextMessage {
    const preview = commandPreview(fact)
    return message(
      'Negative-ledger: recorded preconditions changed; verification is allowed, but success is not guaranteed.\n'
      + `- claim: ${fact.claim}\n`
      + (preview !== undefined ? `- action preview: ${preview}\n` : ''),
      `${fact.kind} evidence changed`,
    )
  }

  function inProgressMessage(note: { owner: string; expiresAt: string }): ContextMessage {
    return message(
      `Negative-ledger: another agent is verifying this path (owner ${note.owner} until ${note.expiresAt}); wait for its result.`,
      'verification in progress',
    )
  }

  function denyReason(fact: NegativeFact, current: PreconditionEvidence[]): string {
    const suffix = retryExplanation(fact, current)
    if (fact.kind === 'api_unavailable') {
      return `blocked by negative-ledger (api_unavailable): ${fact.claim} — ${suffix}`
    }
    const preview = commandPreview(fact)
    return `blocked by negative-ledger (${fact.kind}): ${fact.claim}`
      + (preview !== undefined ? ` [${preview}]` : '')
      + ` — ${suffix}`
  }

  /**
   * API facts are outcome-only and global: no lease is needed. A warning/block
   * fact short-circuits the command fact (API precedence); an allow/stale or
   * absent API fact lets the command fact decide. Success resolves the API fact
   * without a lease.
   */
  async function guardApiAttempt(
    exec: ExecLike,
    attempt: Attempt,
  ): Promise<{ handled: boolean; outcome?: PreExecuteOutcome }> {
    const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
    if (entry === undefined || entry.fact.status === 'resolved' || entry.fact.status === 'superseded') return { handled: false }
    const verdict = verdictFor(entry.fact, attempt.preconditionNow)
    if (verdict !== 'warn' && verdict !== 'block') return { handled: false }
    if (mode !== 'block') return { handled: true }
    const result = await commitWithRetry(attempt, current => ({
      factId: current.fact.id,
      expectedRevision: current.revision,
      decision: 'deny',
      meta: opMeta(exec),
    }))
    if (result.kind !== 'applied') {
      onFailOpen('unavailable', 'store unavailable while committing an API deny')
      return { handled: true }
    }
    return { handled: true, outcome: { kind: 'deny', reason: denyReason(entry.fact, attempt.preconditionNow) } }
  }

  /** Resolve an existing API fact after a successful command to the same endpoint. */
  async function resolveApiOnSuccess(exec: ExecLike): Promise<void> {
    const attempt = apiAttemptFor(exec)
    if (attempt === undefined) return
    const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
    if (entry === undefined || entry.fact.status === 'resolved' || entry.lease !== undefined) return
    try {
      await store.transitionFacts([{
        id: entry.fact.id,
        expectedRevision: entry.revision,
        transition: {
          kind: 'resolved',
          at: nowIso(),
          ...(exec.callId !== undefined ? { via: exec.callId } : {}),
        },
      }], opMeta(exec))
    } catch (error) {
      if (!/store-busy/.test(String(error)) && !/revision conflict/.test(String(error))) throw error
    }
  }

  /**
   * Record an API outage and, on a repeat, attach the service-specific advisory.
   * API facts never hold a lease; a command lease that was granted before the
   * failure is released by the caller.
   */
  async function postApiFailure(
    exec: ExecLike,
    attempt: Attempt,
    failure: FactInput,
    contexts: ContextMessage[],
    note: { owner: string; expiresAt: string } | undefined,
  ): Promise<ContextMessage[]> {
    const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
    const verdict = entry === undefined ? undefined : verdictFor(entry.fact, attempt.preconditionNow)
    let warningFact: NegativeFact | undefined
    if (entry !== undefined && (verdict === 'warn' || verdict === 'block')) {
      const bucket = warningBucket(exec)
      const signature = JSON.stringify(failure.evidence)
      for (;;) {
        const pendingWarning = bucket.get(entry.fact.id)
        if (pendingWarning === undefined) break
        await pendingWarning.settled
        if (bucket.get(entry.fact.id) === pendingWarning) break
      }
      const previous = bucket.get(entry.fact.id)
      let release!: () => void
      const stamp = { signature, at: Date.now(), settled: new Promise<void>(resolve => { release = resolve }) }
      const emitWarning = warningRepeatAfterMs === 0 || previous === undefined
        || previous.signature !== signature || stamp.at - previous.at >= warningRepeatAfterMs
      if (emitWarning) {
        bucket.delete(entry.fact.id)
        bucket.set(entry.fact.id, stamp)
        if (bucket.size > 256) bucket.delete(bucket.keys().next().value!)
      }
      let applied = false
      try {
        const decision = await commitWithRetry(attempt, current => ({
          factId: current.fact.id,
          expectedRevision: current.revision,
          decision: 'observe-warn',
          emitWarning,
          meta: opMeta(exec),
        }))
        applied = decision.kind === 'applied'
        if (!applied) onFailOpen('unavailable', 'store unavailable while recording an API warning')
        if (applied && emitWarning) warningFact = entry.fact
      } finally {
        if (!applied && emitWarning && bucket.get(entry.fact.id) === stamp) {
          if (previous === undefined) bucket.delete(entry.fact.id)
          else bucket.set(entry.fact.id, previous)
        }
        release()
      }
    }
    try {
      const recorded = await store.recordFact(failure, opMeta(exec))
      if (warningFact !== undefined) warningFact = recorded.fact
    } catch (error) {
      if (!/active verification lease/.test(String(error)) && !/store-busy/.test(String(error))) throw error
    }
    if (warningFact !== undefined) contexts.push(warnMessage(warningFact, []))
    if (note !== undefined) contexts.push(inProgressMessage(note))
    return contexts
  }

  /** Pre-dispatch guard shared by both modes; only block mode denies. */
  async function guardAttempt(exec: ExecLike, attempt: Attempt): Promise<PreExecuteOutcome | undefined> {
    const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
    if (entry === undefined || entry.fact.status === 'resolved' || entry.fact.status === 'superseded') return undefined
    const verdict = verdictFor(entry.fact, attempt.preconditionNow)
    if (verdict === 'warn' || verdict === 'block') {
      if (mode !== 'block') return undefined
      const result = await commitWithRetry(attempt, current => ({
        factId: current.fact.id,
        expectedRevision: current.revision,
        decision: 'deny',
        meta: opMeta(exec),
      }))
      if (result.kind !== 'applied') {
        onFailOpen('unavailable', 'store unavailable while committing a deny')
        return undefined
      }
      return { kind: 'deny', reason: denyReason(entry.fact, attempt.preconditionNow) }
    }
    warningBucket(exec).delete(entry.fact.id)
    // allow / stale-allow: both are verification retries and compete for the lease.
    if (verdict === 'stale-allow') {
      // Read-through invalidation: commit the staleness BEFORE the lease so
      // the lease binds the new revision and its settlement cannot race a
      // queued batch transition (v0's read-through semantic, transactional).
      try {
        await store.transitionFacts([{
          id: entry.fact.id,
          expectedRevision: entry.revision,
          transition: {
            kind: 'stale',
            at: nowIso(),
            staleWitnesses: mismatchedWitnessKinds(entry.fact, attempt.preconditionNow),
          },
        }], opMeta(exec))
      } catch (error) {
        // A queued invalidation pass already transitioned it, or the store is
        // busy — the re-read below handles both.
        if (!/revision conflict/.test(String(error)) && !/store-busy/.test(String(error))) throw error
      }
    }
    const leaseRequest = { leaseId: randomUUID(), owner: callKey(exec), ttlMs: leaseTtlMs }
    const result = await commitWithRetry(attempt, current => ({
      factId: current.fact.id,
      expectedRevision: current.revision,
      decision: 'verify-retry',
      meta: opMeta(exec),
      leaseRequest,
    }))
    if (result.kind === 'applied') {
      leases.set(callKey(exec), {
        leaseId: leaseRequest.leaseId,
        factId: entry.fact.id,
        owner: leaseRequest.owner,
        // A stale-allow verdict IS "recorded preconditions changed", and the
        // read-through above commits that staleness to the store — so the
        // entry read BEFORE the transition cannot be asked whether the fact is
        // stale: it is always still `active` on the first repair-driven retry,
        // which would drop the withdrawal note exactly when it is most useful.
        // The `status === 'stale'` arm keeps the note for a lease granted on a
        // fact that was already stale without a witness mismatch.
        staleAtGrant: verdict === 'stale-allow' || entry.fact.status === 'stale',
      })
      return undefined
    }
    if (result.kind === 'in-progress') {
      inProgressNotes.set(callKey(exec), { owner: result.owner, expiresAt: result.expiresAt })
      if (mode === 'block') {
        return { kind: 'deny', reason: `blocked by negative-ledger: verification retry already in progress by ${result.owner} (until ${result.expiresAt})` }
      }
      return undefined
    }
    onFailOpen('unavailable', result.kind === 'unavailable' ? result.reason : 'store unavailable during verification')
    return undefined
  }

  async function settlePatchLease(
    grant: PatchLeaseGrant,
    request: { kind: 'succeeded' } | { kind: 'failed'; fact: FactInput } | { kind: 'released' },
    exec: ExecLike,
  ): Promise<SettleResult> {
    try {
      if (request.kind === 'succeeded') {
        return await store.settleLease({
          kind: 'succeeded', leaseId: grant.lease.leaseId, owner: grant.lease.owner, meta: opMeta(exec),
        })
      }
      if (request.kind === 'released') {
        return await store.settleLease({
          kind: 'released', leaseId: grant.lease.leaseId, owner: grant.lease.owner, meta: opMeta(exec),
        })
      }
      return await store.settleLease({
        kind: 'failed', leaseId: grant.lease.leaseId, owner: grant.lease.owner, fact: request.fact, meta: opMeta(exec),
      })
    } catch (error) {
      if (!/store-busy/.test(String(error))) throw error
      return 'not-active'
    }
  }

  async function releasePatchLeases(grants: readonly PatchLeaseGrant[], exec: ExecLike): Promise<void> {
    for (const grant of grants) await settlePatchLease(grant, { kind: 'released' }, exec)
  }

  async function noteStaleGrant(grant: PatchLeaseGrant, contexts: ContextMessage[]): Promise<void> {
    if (!grant.lease.staleAtGrant) return
    const entry = await store.getFact(grant.attempt.scope, grant.attempt.kind, grant.attempt.fingerprintJson)
    if (entry !== undefined) contexts.push(staleNote(entry.fact))
  }

  /** Resolve one per-file or legacy fact after a completed operation. */
  async function resolvePatchAttempt(exec: ExecLike, attempt: Attempt | undefined, contexts: ContextMessage[]): Promise<void> {
    if (attempt === undefined) return
    const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
    if (entry === undefined) return
    const verdict = verdictFor(entry.fact, attempt.preconditionNow)
    if (verdict === 'stale-allow') contexts.push(staleNote(entry.fact))
    // A successful retry resets this session's notification suppression.
    warningBucket(exec).delete(entry.fact.id)
    // A fact under another agent's active lease may only change through its holder.
    if (entry.lease !== undefined || entry.fact.status === 'resolved') return
    try {
      await store.transitionFacts([{
        id: entry.fact.id,
        expectedRevision: entry.revision,
        transition: {
          kind: 'resolved',
          at: nowIso(),
          ...(exec.callId !== undefined ? { via: exec.callId } : {}),
        },
      }], opMeta(exec))
    } catch (error) {
      if (!/store-busy/.test(String(error)) && !/revision conflict/.test(String(error))) throw error
    }
  }

  /**
   * Count an observed repeat and decide whether its advisory is emitted. This
   * mirrors the command/read no-lease path: `observe-warn` increments
   * duplicateFailuresObserved/warningsEmitted, while `recordFact` appends the
   * new evidence version.
   */
  async function observePatchRepeat(
    exec: ExecLike,
    attempt: Attempt,
    entry: StoreFact,
    failure: FactInput,
  ): Promise<NegativeFact | undefined> {
    const bucket = warningBucket(exec)
    const signature = JSON.stringify(failure.evidence)
    for (;;) {
      const pendingWarning = bucket.get(entry.fact.id)
      if (pendingWarning === undefined) break
      await pendingWarning.settled
      if (bucket.get(entry.fact.id) === pendingWarning) break
    }
    const previous = bucket.get(entry.fact.id)
    let release!: () => void
    const stamp = { signature, at: Date.now(), settled: new Promise<void>(resolve => { release = resolve }) }
    const emitWarning = warningRepeatAfterMs === 0 || previous === undefined
      || previous.signature !== signature || stamp.at - previous.at >= warningRepeatAfterMs
    if (emitWarning) {
      bucket.delete(entry.fact.id)
      bucket.set(entry.fact.id, stamp)
      if (bucket.size > 256) bucket.delete(bucket.keys().next().value!)
    }
    let applied = false
    try {
      const decision = await commitWithRetry(attempt, current => ({
        factId: current.fact.id,
        expectedRevision: current.revision,
        decision: 'observe-warn',
        emitWarning,
        meta: opMeta(exec),
      }))
      applied = decision.kind === 'applied'
      return applied && emitWarning ? entry.fact : undefined
    } finally {
      if (!applied && emitWarning && bucket.get(entry.fact.id) === stamp) {
        if (previous === undefined) bucket.delete(entry.fact.id)
        else bucket.set(entry.fact.id, previous)
      }
      release()
    }
  }

  async function recordPatchFailure(
    exec: ExecLike,
    attempt: Attempt | undefined,
    fact: FactInput,
    grant: PatchLeaseGrant | undefined,
    contexts: ContextMessage[],
  ): Promise<{ repeat: boolean; warned: boolean }> {
    // Query BEFORE recording so a first failure never turns into a self-warning.
    // The same path serves a direct post-execute call and a parsed patch whose
    // precheck only decided not to deny.
    let repeat = false
    let warned = false
    let repeatFact: NegativeFact | undefined
    if (mode === 'warn' && grant === undefined && attempt !== undefined) {
      const entry = await store.getFact(fact.scope, fact.kind, fact.fingerprint)
      if (entry !== undefined) {
        const verdict = verdictFor(entry.fact, attempt.preconditionNow)
        if (verdict === 'warn' || verdict === 'block') {
          repeat = true
          repeatFact = await observePatchRepeat(exec, attempt, entry, fact)
        }
      }
    }
    let recorded: StoreFact | undefined
    if (grant !== undefined) {
      await settlePatchLease(grant, { kind: 'failed', fact }, exec)
    } else {
      try {
        recorded = await store.recordFact(fact, opMeta(exec))
      } catch (error) {
        // A concurrent lease holder owns this fact, or the store is busy.
        if (!/active verification lease/.test(String(error)) && !/store-busy/.test(String(error))) throw error
      }
    }
    if (mode === 'warn' && repeatFact !== undefined) {
      contexts.push(warnMessage(recorded?.fact ?? repeatFact, attempt?.preconditionNow ?? currentPreconditions(commandEvidenceMaxAgeMs)))
      warned = true
    }
    return { repeat, warned }
  }

  /**
   * Pre-dispatch guard for a parsed patch: query every file operation plus the
   * legacy exact-text fact. Any blocking/warn fact denies the WHOLE patch in
   * block mode; verification retries lease each matched fact independently.
   */
  async function preExecutePatch(exec: ExecLike, plans: PatchOperationPlan[]): Promise<PreExecuteOutcome | undefined> {
    const key = callKey(exec)
    patchLeases.delete(key)
    type PatchFinding = {
      planIndex: number | undefined
      attempt: Attempt
      entry: StoreFact
      verdict: QueryVerdict
      fact: NegativeFact
    }
    const findings: PatchFinding[] = []
    // A patch may touch the same file twice (two hunks as separate operations).
    // Both plans share one fingerprint/fact; dedupe so precheck cannot compete
    // with its own lease and deny an allowed retry.
    const seenFacts = new Set<string>()
    const addFinding = (finding: PatchFinding): void => {
      const factKey = `${finding.attempt.scope}\u0000${finding.attempt.kind}\u0000${finding.attempt.fingerprintJson}`
      if (seenFacts.has(factKey)) return
      seenFacts.add(factKey)
      findings.push(finding)
    }
    for (const plan of plans) {
      const attempt = patchAttemptFor(exec, plan)
      const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
      if (entry !== undefined) {
        addFinding({ planIndex: plan.index, attempt, entry, verdict: verdictFor(entry.fact, attempt.preconditionNow), fact: entry.fact })
      }
    }
    const legacyAttempt = patchWholeAttempt(exec)
    if (legacyAttempt !== undefined) {
      const entry = await store.getFact(legacyAttempt.scope, legacyAttempt.kind, legacyAttempt.fingerprintJson)
      if (entry !== undefined) {
        addFinding({ planIndex: undefined, attempt: legacyAttempt, entry, verdict: verdictFor(entry.fact, legacyAttempt.preconditionNow), fact: entry.fact })
      }
    }

    if (mode === 'block') {
      const blocking = findings.filter(finding => finding.verdict === 'block' || finding.verdict === 'warn')
      if (blocking.length > 0) {
        const first = blocking[0]!
        const result = await commitWithRetry(first.attempt, current => ({
          factId: current.fact.id,
          expectedRevision: current.revision,
          decision: 'deny',
          meta: opMeta(exec),
        }))
        if (result.kind !== 'applied') {
          onFailOpen('unavailable', 'store unavailable while committing a patch deny')
          return undefined
        }
        const also = blocking.slice(1)
        const shown = also.slice(0, 3).map(finding => `also: ${finding.fact.claim}`)
        if (also.length > shown.length) shown.push(`and ${also.length - shown.length} more file(s)`)
        const reason = [denyReason(first.fact, first.attempt.preconditionNow), ...shown].join('; ')
        return { kind: 'deny', reason }
      }
    }

    const grants: PatchLeaseGrant[] = []
    for (const finding of findings) {
      if (finding.verdict !== 'allow' && finding.verdict !== 'stale-allow') continue
      // A verification retry resets this session's suppression entry, exactly
      // as the single-attempt guard does.
      warningBucket(exec).delete(finding.fact.id)
      if (finding.verdict === 'stale-allow') {
        try {
          await store.transitionFacts([{
            id: finding.fact.id,
            expectedRevision: finding.entry.revision,
            transition: {
              kind: 'stale',
              at: nowIso(),
              staleWitnesses: mismatchedWitnessKinds(finding.fact, finding.attempt.preconditionNow),
            },
          }], opMeta(exec))
        } catch (error) {
          if (!/revision conflict/.test(String(error)) && !/store-busy/.test(String(error))) throw error
        }
      }
      const leaseRequest = { leaseId: randomUUID(), owner: key, ttlMs: leaseTtlMs }
      const result = await commitWithRetry(finding.attempt, current => ({
        factId: current.fact.id,
        expectedRevision: current.revision,
        decision: 'verify-retry',
        meta: opMeta(exec),
        leaseRequest,
      }))
      if (result.kind === 'applied') {
        grants.push({
          planIndex: finding.planIndex,
          attempt: finding.attempt,
          lease: {
            leaseId: leaseRequest.leaseId,
            factId: finding.fact.id,
            owner: leaseRequest.owner,
            staleAtGrant: finding.verdict === 'stale-allow' || finding.fact.status === 'stale',
          },
        })
        continue
      }
      if (result.kind === 'in-progress') {
        if (mode === 'block') {
          await releasePatchLeases(grants, exec)
          return { kind: 'deny', reason: `blocked by negative-ledger: verification retry already in progress by ${result.owner} (until ${result.expiresAt})` }
        }
        inProgressNotes.set(key, { owner: result.owner, expiresAt: result.expiresAt })
        continue
      }
      onFailOpen('unavailable', 'store unavailable while leasing a patch retry')
      if (mode === 'block') {
        await releasePatchLeases(grants, exec)
        return undefined
      }
    }
    if (grants.length > 0) patchLeases.set(key, grants)
    return undefined
  }

  /** Post-dispatch settlement/recording for a parsed patch. */
  async function postExecutePatch(exec: ExecLike, result: ResultLike, plans: PatchOperationPlan[]): Promise<ContextMessage[]> {
    const key = callKey(exec)
    const grants = patchLeases.get(key) ?? []
    patchLeases.delete(key)
    const note = inProgressNotes.get(key)
    if (note !== undefined) inProgressNotes.delete(key)
    const contexts: ContextMessage[] = []
    const consumed = new Set<PatchLeaseGrant>()
    const grantFor = (planIndex: number | undefined): PatchLeaseGrant | undefined =>
      grants.find(grant => grant.planIndex === planIndex)
    const grantForPlan = (plan: PatchOperationPlan): PatchLeaseGrant | undefined => {
      const shape = patchShapeFor(exec, plan)
      return grants.find(grant =>
        grant.planIndex !== undefined
        && grant.attempt.scope === shape.scope
        && grant.attempt.fingerprintJson === shape.fingerprintJson)
    }
    const release = async (grant: PatchLeaseGrant | undefined): Promise<void> => {
      if (grant === undefined || consumed.has(grant)) return
      consumed.add(grant)
      await settlePatchLease(grant, { kind: 'released' }, exec)
    }
    const succeed = async (grant: PatchLeaseGrant): Promise<void> => {
      // Two operations can share one fact; settle its lease once.
      if (consumed.has(grant)) return
      consumed.add(grant)
      const settled = await settlePatchLease(grant, { kind: 'succeeded' }, exec)
      if (settled === 'applied') await noteStaleGrant(grant, contexts)
    }
    /**
     * Keep a 0.2.0/0.3.0 whole-patch fact advisory alive across the migration:
     * a first per-file failure has no per-file repeat to warn about, so the
     * exact-text legacy fact supplies the repeat advisory instead. Never used
     * when a per-file repeat existed (would double-count) or a legacy lease is
     * held (a verification retry does not warn).
     */
    const maybeWarnLegacy = async (code: string): Promise<void> => {
      if (mode !== 'warn' || grantFor(undefined) !== undefined) return
      const attempt = patchWholeAttempt(exec)
      if (attempt === undefined) return
      const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
      if (entry === undefined || entry.lease !== undefined) return
      const verdict = verdictFor(entry.fact, attempt.preconditionNow)
      if (verdict !== 'warn' && verdict !== 'block') return
      const whole = patchWholeFact(exec, code)
      if (whole === undefined) return
      const warning = await observePatchRepeat(exec, attempt, entry, whole)
      if (warning !== undefined) contexts.push(warnMessage(warning, attempt.preconditionNow))
    }

    if (result.isError) {
      const code = result.error?.info?.code
      const single = parseSinglePatchRefusal(typeof result.error?.message === 'string' ? result.error.message : '')
      let handled = false
      if (code !== undefined && single !== undefined && PATCH_FILE_ERROR_CODES.has(code)) {
        const plan = plans[single.index]
        if (plan !== undefined && plan.kind === single.kind) {
          const grant = grantForPlan(plan)
          if (grant !== undefined) consumed.add(grant)
          const outcome = await recordPatchFailure(
            exec,
            patchAttemptFor(exec, plan),
            patchFactFor(exec, plan, code, { source: single.path }),
            grant,
            contexts,
          )
          if (grant === undefined && !outcome.repeat) await maybeWarnLegacy(code)
          handled = true
        }
      }
      if (!handled && code !== undefined && PATCH_FALLBACK_FILE_CODES.has(code)) {
        const fact = patchWholeFact(exec, code)
        if (fact !== undefined) {
          const grant = grantFor(undefined)
          if (grant !== undefined) consumed.add(grant)
          await recordPatchFailure(exec, patchWholeAttempt(exec), fact, grant, contexts)
          handled = true
        }
      }
      for (const grant of grants) await release(grant)
      if (note !== undefined) contexts.push(inProgressMessage(note))
      return contexts
    }

    const raw = asRecord(result.value)
    if (raw?.phase === 'commit' && Array.isArray(raw.operations)) {
      const outcomes = raw.operations
      const cancelled = raw.cancelled === true
      let allCompleted = !cancelled && outcomes.length === plans.length
      const seenPlans = new Set<number>()
      for (const rawOutcome of outcomes) {
        const outcome = asRecord(rawOutcome)
        if (outcome === undefined || typeof outcome.index !== 'number' || typeof outcome.status !== 'string') {
          allCompleted = false
          continue
        }
        const plan = plans[outcome.index]
        if (plan === undefined || outcome.kind !== plan.kind || seenPlans.has(plan.index)) {
          allCompleted = false
          continue
        }
        seenPlans.add(plan.index)
        const grant = grantForPlan(plan)
        if (outcome.status === 'completed') {
          if (grant !== undefined) await succeed(grant)
          else await resolvePatchAttempt(exec, patchAttemptFor(exec, plan), contexts)
          continue
        }
        allCompleted = false
        if (outcome.status === 'failed') {
          const code = typeof outcome.code === 'string' ? outcome.code : undefined
          if (code === 'FS_SAME_TARGET') {
            // Whole-operation semantics cannot be attributed to one file.
            const fact = patchWholeFact(exec, code)
            const legacyGrant = grantFor(undefined)
            if (legacyGrant !== undefined) consumed.add(legacyGrant)
            if (fact !== undefined) await recordPatchFailure(exec, patchWholeAttempt(exec), fact, legacyGrant, contexts)
            await release(grant)
          } else if (code !== undefined && PATCH_FILE_ERROR_CODES.has(code)) {
            const fact = patchFactFor(exec, plan, code, {
              ...(typeof outcome.path === 'string' ? { source: outcome.path } : {}),
              ...(typeof outcome.destination === 'string' ? { destination: outcome.destination } : {}),
            })
            const activeGrant = grant !== undefined && !consumed.has(grant) ? grant : undefined
            if (activeGrant !== undefined) consumed.add(activeGrant)
            const recorded = await recordPatchFailure(exec, patchAttemptFor(exec, plan), fact, activeGrant, contexts)
            if (activeGrant === undefined && !recorded.repeat) await maybeWarnLegacy(code)
          } else {
            await release(grant)
          }
        } else {
          // unknown / skipped: never claim success or a disproven file effect.
          await release(grant)
        }
      }
      if (seenPlans.size !== plans.length) allCompleted = false
      const legacyGrant = grantFor(undefined)
      if (allCompleted) {
        if (legacyGrant !== undefined) await succeed(legacyGrant)
        else await resolvePatchAttempt(exec, patchWholeAttempt(exec), contexts)
      } else {
        await release(legacyGrant)
      }
      for (const grant of grants) await release(grant)
      if (note !== undefined) contexts.push(inProgressMessage(note))
      return contexts
    }

    // A non-error result without the host commit shape (custom patch tool):
    // preserve the legacy exact-text success behavior.
    const legacyGrant = grantFor(undefined)
    if (legacyGrant !== undefined) await succeed(legacyGrant)
    else await resolvePatchAttempt(exec, patchWholeAttempt(exec), contexts)
    for (const grant of grants) await release(grant)
    if (note !== undefined) contexts.push(inProgressMessage(note))
    return contexts
  }

  return {
    async observeFs(target, observation, actor) {
      const cached = { observation, at: Date.now() }
      observed.set(target.displayPath, cached)
      const modelPath = actorModelPath(actor)
      if (modelPath !== undefined) {
        // Scoped by cwd exactly as the read path looks it up: one session's
        // relative path must never resolve to another session's file. An
        // unknown cwd keeps the bare model path, which is the same key a
        // cwd-less failure looks up.
        const scopedKey = scopedModelKey(actorCwd(actor) ?? '', modelPath)
        observed.set(scopedKey, cached)
        displayByModel.set(scopedKey, target.displayPath)
      }
      if (mode === 'off') return
      await enqueue(async () => {
        // Command facts invalidate on fresh evidence only — the same rule their
        // queries use, so a pass and a query never disagree about staleness.
        const all = currentPreconditions()
        // Only facts carrying a precondition witness for one of the current
        // observations can be invalidated. Scope is not part of a witness key,
        // so the candidate query deliberately spans scopes.
        const candidateKeys = [...new Set(all.map(witness => witnessKey(witness)))]
        const entries = candidateKeys.length === 0
          ? []
          : await store.queryFactsByPreconditionWitnesses(candidateKeys)
        const batch: Parameters<LedgerStore['transitionFacts']>[0] = []
        let fresh: PreconditionEvidence[] | undefined
        for (const entry of entries) {
          if (entry.fact.status !== 'active') continue
          const now = entry.fact.kind === 'command_failed'
            ? (fresh ??= currentPreconditions(commandEvidenceMaxAgeMs))
            : all
          const staleWitnesses = mismatchedWitnessKinds(entry.fact, now)
          if (staleWitnesses.length === 0) continue
          const via = actorCallId(actor)
          const transition = via === undefined
            ? { kind: 'stale' as const, at: nowIso(), staleWitnesses }
            : { kind: 'stale' as const, at: nowIso(), staleWitnesses, via }
          batch.push({ id: entry.fact.id, expectedRevision: entry.revision, transition })
        }
        if (batch.length > 0) {
          try {
            const via = actorCallId(actor)
            const meta: OperationMeta = { operationId: randomUUID() }
            if (via !== undefined) meta.toolCallId = via
            await store.transitionFacts(batch, meta)
          } catch (error) {
            // A concurrent writer changed a revision or holds the write lock:
            // the next observation pass will re-derive and invalidate.
            if (!/revision conflict/.test(String(error)) && !/store-busy/.test(String(error))) throw error
          }
        }
      })
    },

    async preExecute(exec) {
      if (mode === 'off' || !tracked(exec.name)) return undefined
      if (patchTools.has(exec.name)) {
        const plans = patchPlans(exec)
        if (plans !== undefined) {
          // Patch dependencies are file-state observations, not declared
          // command dependencies; the call is still frozen for parity.
          freezeCommandDependencies(exec)
          return preExecutePatch(exec, plans)
        }
      }
      const attempt = attemptFor(exec)
      if (attempt === undefined) return undefined
      // Freeze declared dependencies before dispatch; this is the only place a
      // command precondition can originate.
      freezeCommandDependencies(exec)
      if (commandTools.has(exec.name)) {
        const apiAttempt = apiAttemptFor(exec)
        if (apiAttempt !== undefined) {
          const api = await guardApiAttempt(exec, apiAttempt)
          if (api.handled) return api.outcome
        }
      }
      return guardAttempt(exec, attempt)
    },

    async postExecute(exec, result) {
      if (mode === 'off' || !tracked(exec.name)) return []
      // Consume the snapshot on every path so a denied or unrecordable call
      // cannot leave evidence behind for a later invocation.
      const dependencyWitnesses = takeCommandPreconditions(exec)
      // A call this policy denied pre-execution still flows through
      // post-execute as an isError result carrying our denial reason.
      if (result.isError && typeof result.error?.message === 'string'
        && result.error.message.startsWith('blocked by negative-ledger')) {
        clearPatchState(exec)
        return []
      }
      if (patchTools.has(exec.name)) {
        const plans = patchPlans(exec)
        if (plans !== undefined) return postExecutePatch(exec, result, plans)
        // The parser refused this patch; fall through to the 0.2.0 whole-patch
        // path and drop any stale patch-call bookkeeping.
        clearPatchState(exec)
      }
      const attempt = attemptFor(exec)
      if (attempt === undefined) return []
      const apiAttempt = apiAttemptFor(exec)
      const failure = failureToRecord(exec, result, dependencyWitnesses)
      const contexts: ContextMessage[] = []
      const key = callKey(exec)
      // The in-progress advisory belongs to the call that LOST the lease
      // competition, which by definition has no lease — attach it on every
      // return path, not just the lease branch.
      const note = inProgressNotes.get(key)
      if (note !== undefined) inProgressNotes.delete(key)
      const lease = leases.get(key)
      const meta = opMeta(exec)
      const settle = async (request: Parameters<LedgerStore['settleLease']>[0]): Promise<SettleResult> => {
        try {
          return await store.settleLease(request)
        } catch (error) {
          // Busy: the settlement is lost; the next verification pass
          // re-derives. Anything else is a real failure.
          if (!/store-busy/.test(String(error))) throw error
          return 'not-active'
        }
      }
      // A service-level failure is not a failure of the command fact. Release
      // any command lease won during pre-execution, then record only the API
      // fact. This is the no-double-record boundary.
      if (failure?.kind === 'api_unavailable') {
        if (lease !== undefined) {
          leases.delete(key)
          await settle({ kind: 'released', leaseId: lease.leaseId, owner: lease.owner, meta })
        }
        if (apiAttempt !== undefined) return postApiFailure(exec, apiAttempt, failure, contexts, note)
        return contexts
      }
      if (lease !== undefined) {
        leases.delete(key)
        if (isSuccess(exec, result)) {
          const settled = await settle({ kind: 'succeeded', leaseId: lease.leaseId, owner: lease.owner, meta })
          if (settled === 'applied' && lease.staleAtGrant) {
            const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
            if (entry !== undefined) contexts.push(staleNote(entry.fact))
          }
          await resolveApiOnSuccess(exec)
        } else {
          if (failure !== undefined) {
            await settle({ kind: 'failed', leaseId: lease.leaseId, owner: lease.owner, fact: failure, meta })
          } else {
            await settle({ kind: 'released', leaseId: lease.leaseId, owner: lease.owner, meta })
          }
        }
        if (note !== undefined) contexts.push(inProgressMessage(note))
        return contexts
      }
      // No-lease path: first failures, warn-verdict repeats, and non-holders.
      const entry = await store.getFact(attempt.scope, attempt.kind, attempt.fingerprintJson)
      const verdict = entry === undefined ? undefined : verdictFor(entry.fact, attempt.preconditionNow)
      if (isSuccess(exec, result)) {
        if (entry !== undefined) warningBucket(exec).delete(entry.fact.id)
        if (entry !== undefined && verdict === 'stale-allow') contexts.push(staleNote(entry.fact))
        // A fact under an active lease may only change through its holder's
        // settlement; a non-holder's success is observed, never applied.
        if (entry !== undefined && entry.lease === undefined && entry.fact.status !== 'resolved') {
          try {
            await store.transitionFacts([{
              id: entry.fact.id,
              expectedRevision: entry.revision,
              transition: {
                kind: 'resolved',
                at: nowIso(),
                ...(exec.callId !== undefined ? { via: exec.callId } : {}),
              },
            }], opMeta(exec))
          } catch (error) {
            // Busy/conflict: the success is observed, the resolution is lost;
            // a later pass re-derives. Anything else is a real failure.
            if (!/store-busy/.test(String(error)) && !/revision conflict/.test(String(error))) throw error
          }
        }
        await resolveApiOnSuccess(exec)
        if (note !== undefined) contexts.push(inProgressMessage(note))
        return contexts
      }
      let warningFact: NegativeFact | undefined
      if (entry !== undefined && (verdict === 'warn' || verdict === 'block')) {
        const bucket = warningBucket(exec)
        // Exclude revision and sliding TTL: recording the same failure changes
        // both, but must not defeat notification suppression.
        const signature = JSON.stringify(failure?.evidence ?? entry.fact.evidence)
        // A pending advisory is not yet delivered. Wait for its commit before
        // letting it suppress another call, including when the first commit fails.
        for (;;) {
          const pendingWarning = bucket.get(entry.fact.id)
          if (pendingWarning === undefined) break
          await pendingWarning.settled
          if (bucket.get(entry.fact.id) === pendingWarning) break
        }
        const previous = bucket.get(entry.fact.id)
        let release!: () => void
        const stamp = { signature, at: Date.now(), settled: new Promise<void>(resolve => { release = resolve }) }
        const emitWarning = warningRepeatAfterMs === 0 || previous === undefined
          || previous.signature !== signature || stamp.at - previous.at >= warningRepeatAfterMs
        if (emitWarning) {
          bucket.delete(entry.fact.id)
          bucket.set(entry.fact.id, stamp)
          if (bucket.size > 256) bucket.delete(bucket.keys().next().value!)
        }
        let applied = false
        try {
          const decision = await commitWithRetry(attempt, current => ({
            factId: current.fact.id,
            expectedRevision: current.revision,
            decision: 'observe-warn',
            emitWarning,
            meta: opMeta(exec),
          }))
          applied = decision.kind === 'applied'
          if (!applied) onFailOpen('unavailable', 'store unavailable while recording a warning')
          if (applied && emitWarning) warningFact = entry.fact
        } finally {
          if (!applied && emitWarning && bucket.get(entry.fact.id) === stamp) {
            if (previous === undefined) bucket.delete(entry.fact.id)
            else bucket.set(entry.fact.id, previous)
          }
          release()
        }
      } else if (entry !== undefined && verdict === 'stale-allow') {
        warningBucket(exec).delete(entry.fact.id)
        contexts.push(staleNote(entry.fact))
      }
      if (failure !== undefined) {
        try {
          const recorded = await store.recordFact(failure, opMeta(exec))
          if (warningFact !== undefined) warningFact = recorded.fact
        } catch (error) {
          // A concurrent lease holder owns this fact, or the store is busy:
          // this non-holder only observes.
          if (!/active verification lease/.test(String(error)) && !/store-busy/.test(String(error))) throw error
        }
      }
      if (warningFact !== undefined) contexts.push(warnMessage(warningFact, attempt.preconditionNow))
      if (note !== undefined) contexts.push(inProgressMessage(note))
      return contexts
    },

    async drain() {
      return pending
    },
  }
}

/** Snapshot a mutable health state without leaking the internal warned set. */
function healthSnapshot(health: FailOpenHealth): FailOpenHealth {
  const snapshot: FailOpenHealth = {
    enabled: health.enabled,
    degraded: health.degraded,
    consecutiveFailures: health.consecutiveFailures,
    failOpen: { ...health.failOpen },
  }
  if (health.disabledBy !== undefined) snapshot.disabledBy = health.disabledBy
  if (health.circuitOpenUntil !== undefined) snapshot.circuitOpenUntil = health.circuitOpenUntil
  if (health.lastError !== undefined) snapshot.lastError = { ...health.lastError }
  return snapshot
}

function createBypassPolicy(
  disabledBy: NonNullable<FailOpenHealth['disabledBy']>,
  lastError?: { at: string; category: FailOpenCategory; message: string },
): PolicyCallbacks {
  const failOpen = { pre: 0, post: 0, observe: 0, timeout: 0, unavailable: 0, startup: 0 }
  if (disabledBy === 'startup' || disabledBy === 'config-error') failOpen.startup = 1
  const health: FailOpenHealth = {
    enabled: false,
    disabledBy,
    degraded: disabledBy === 'startup' || disabledBy === 'config-error',
    consecutiveFailures: 0,
    failOpen,
  }
  if (lastError !== undefined) health.lastError = lastError
  return {
    async preExecute() { return undefined },
    async postExecute() { return [] },
    async observeFs() {},
    async drain() {},
    health: () => healthSnapshot(health),
  }
}

/**
 * Mount the raw policy behind a fault boundary.
 *
 * - A hard timeout bounds every pre/post negotiation.
 * - Any internal exception becomes allow (pre) / no contexts (post).
 * - Consecutive fail-open events open a short circuit so a broken store cannot
 *   add its timeout to every call; a successful probe closes it.
 * - `enabled:false` and the env kill switch return a no-op policy before any
 *   store call; `apply` additionally avoids constructing the store.
 */
export function createLedgerPolicy(
  store: LedgerStore,
  config: LedgerPolicyConfig = {},
  options: LedgerPolicyOptions = {},
): PolicyCallbacks {
  if (envKillSwitchActive()) return createBypassPolicy('env')
  if (config.enabled === false) return createBypassPolicy('config')
  validateLedgerPolicyConfig(config)

  const timeoutMs = config.failOpenTimeoutMs ?? 100
  const afterFailures = config.failOpenAfterFailures ?? 3
  const cooldownMs = config.failOpenCooldownMs ?? 30_000
  const journalPath = options.healthJournalPath
  const health: FailOpenHealth = {
    enabled: true,
    degraded: false,
    consecutiveFailures: 0,
    failOpen: { pre: 0, post: 0, observe: 0, timeout: 0, unavailable: 0, startup: 0 },
  }
  const warned = new Set<string>()

  const warnOnce = (key: string, text: string): void => {
    if (warned.has(key)) return
    warned.add(key)
    console.warn(`[negative-ledger] ${text}`)
  }

  const circuitOpen = (): boolean => {
    if (health.circuitOpenUntil === undefined) return false
    const until = Date.parse(health.circuitOpenUntil)
    if (Number.isNaN(until) || Date.now() >= until) {
      delete health.circuitOpenUntil
      return false
    }
    return true
  }

  const reset = (): void => {
    health.consecutiveFailures = 0
    health.degraded = false
    delete health.circuitOpenUntil
  }

  const note = (category: FailOpenCategory, detail?: unknown): void => {
    health.failOpen[category] += 1
    health.consecutiveFailures += 1
    const raw = detail instanceof Error
      ? detail.message
      : typeof detail === 'string'
        ? detail
        : detail === undefined
          ? category
          : String(detail)
    const message = sanitize(raw).slice(0, 240)
    health.lastError = { at: nowIso(), category, message }
    warnOnce(category, `fail-open (${category}): ${message}`)
    if (journalPath !== undefined) appendHealthEvent(journalPath, category)
    if (health.consecutiveFailures >= afterFailures && !circuitOpen()) {
      health.circuitOpenUntil = new Date(Date.now() + cooldownMs).toISOString()
      health.degraded = true
      if (journalPath !== undefined) appendHealthEvent(journalPath, 'circuit')
      warnOnce('circuit', `circuit open after ${health.consecutiveFailures} consecutive fail-open events`)
    }
  }

  const raw = createRawPolicy(store, config, note)
  const TIMEOUT = Symbol('negative-ledger-timeout')

  async function guarded<T>(category: 'pre' | 'post', task: () => Promise<T>, fallback: T): Promise<T> {
    if (!health.enabled || circuitOpen()) return fallback
    const before = health.consecutiveFailures
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof TIMEOUT>(resolve => {
      timer = setTimeout(() => resolve(TIMEOUT), timeoutMs)
    })
    try {
      const work = Promise.resolve().then(task)
      const result = await Promise.race([work, timeout])
      if (result === TIMEOUT) {
        note('timeout', `pre/post exceeded ${timeoutMs}ms`)
        void work.catch(() => {})
        return fallback
      }
      if (health.consecutiveFailures === before) reset()
      return result
    } catch (error) {
      note(category, error)
      return fallback
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  return {
    preExecute: exec => guarded('pre', () => raw.preExecute(exec), undefined),
    postExecute: (exec, result) => guarded('post', () => raw.postExecute(exec, result), []),
    async observeFs(target, observation, actor) {
      if (!health.enabled || circuitOpen()) return
      const before = health.consecutiveFailures
      try {
        await raw.observeFs(target, observation, actor)
        if (health.consecutiveFailures === before) reset()
      } catch (error) {
        note('observe', error)
      }
    },
    async drain() {
      try {
        await raw.drain()
      } catch (error) {
        note('observe', error)
      }
    },
    health: () => healthSnapshot(health),
  }
}

/** Structural slice of a DSH `PreToolDecision` / `PostToolDecision` (verified against dsh-tools). */
export type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason?: string }

export type PostDecisionLike =
  | { kind: 'accept'; content?: unknown[]; value?: unknown; additionalContexts?: ContextMessage[] }
  | { kind: 'block'; feedback: unknown[]; additionalContexts?: ContextMessage[] }

/** Structural slice of a DSH Cordis context (event shapes verified against dsh-tools / dsh-fs). */
export interface DshContextLike {
  /** Register an effect whose returned disposer runs on context disposal. */
  effect(callback: () => () => void): void
  on(
    event: 'tools/pre-execute',
    listener: (
      exec: ExecLike,
      next: () => Promise<PreToolDecisionLike>,
    ) => Promise<PreToolDecisionLike>,
  ): () => void
  on(
    event: 'tools/post-execute',
    listener: (
      exec: ExecLike,
      result: ResultLike,
      next: () => Promise<PostDecisionLike>,
    ) => Promise<PostDecisionLike>,
  ): () => void
  on(
    event: 'fs/observed',
    listener: (target: FsTargetLike, observation: FsObservationLike, actor: unknown) => void,
  ): () => void
}

export const name = 'negative-ledger'

/** The plugin reads only events and its store; no hard service dependency. */
export const inject: readonly string[] = []

/** Plugin config: policy knobs, the store backend, and the ledger directory. */
export interface Config extends LedgerPolicyConfig {
  /**
   * Store backend. Defaults to `sqlite` (the transactional release store);
   * `jsonl` is the explicit legacy single-process mode.
   */
  backend?: 'jsonl' | 'sqlite'
  /** Ledger directory (ledger.jsonl or ledger.db); default `.ledger` under the cwd. */
  dir?: string
}

/**
 * Mount the plugin on a DSH context. All registrations live on the plugin's
 * scoped fiber: the context effect drains the background invalidation queue
 * and closes the store on disposal (HMR-safe, no leaked handles).
 */
function validatePluginConfig(config: Config): void {
  if (config.backend !== undefined && config.backend !== 'sqlite' && config.backend !== 'jsonl') {
    throw new Error(`negative-ledger: invalid backend "${String(config.backend)}" — expected sqlite or jsonl`)
  }
  if (config.dir !== undefined && (typeof config.dir !== 'string' || config.dir === '')) {
    throw new Error('negative-ledger: dir must be a non-empty string')
  }
  validateLedgerPolicyConfig(config)
}

function startupLogError(message: string): void {
  console.error(`[negative-ledger] ${sanitize(message).slice(0, 240)}`)
}

/**
 * Mount the plugin without ever throwing at the host.
 *
 * Kill switch / invalid config / unopenable store all mount a no-op policy
 * instead of failing plugin startup. Runtime store errors are handled by the
 * policy's fault boundary; the listener catches here are a second backstop so
 * a bug in that boundary still cannot turn a tool call into a host failure.
 */
export function apply(ctx: DshContextLike, config: Config = {}): PolicyCallbacks | undefined {
  const ledgerDir = typeof config.dir === 'string' && config.dir !== '' ? config.dir : join(process.cwd(), '.ledger')
  const journalPath = healthJournalPath(ledgerDir)
  const disabledBy = envKillSwitchActive() ? 'env' as const : config.enabled === false ? 'config' as const : undefined
  if (disabledBy !== undefined) {
    console.info(`[negative-ledger] disabled by ${disabledBy === 'env' ? 'DSH_NEGATIVE_LEDGER_DISABLED' : 'config.enabled=false'}`)
    return createBypassPolicy(disabledBy)
  }

  try {
    validatePluginConfig(config)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    startupLogError(`config error; plugin bypassed: ${message}`)
    appendHealthEvent(journalPath, 'startup')
    return createBypassPolicy('config-error', { at: nowIso(), category: 'startup', message: sanitize(message).slice(0, 240) })
  }

  const backend = config.backend ?? 'sqlite'
  let store: LedgerStore
  try {
    store = backend === 'sqlite'
      ? new SqliteLedgerStore(config.dir === undefined ? {} : { dir: config.dir })
      : new JsonlLedgerStore(config.dir === undefined ? {} : { dir: config.dir })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    startupLogError(`store unavailable; plugin bypassed: ${message}`)
    appendHealthEvent(journalPath, 'startup')
    return createBypassPolicy('startup', { at: nowIso(), category: 'startup', message: sanitize(message).slice(0, 240) })
  }

  let policy: PolicyCallbacks
  try {
    policy = createLedgerPolicy(store, config, { healthJournalPath: journalPath })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    startupLogError(`policy initialization failed; plugin bypassed: ${message}`)
    appendHealthEvent(journalPath, 'startup')
    void store.close().catch(() => {})
    return createBypassPolicy('startup', { at: nowIso(), category: 'startup', message: sanitize(message).slice(0, 240) })
  }

  ctx.effect(() => () => {
    void (async () => {
      try {
        await policy.drain()
      } catch {
        // captured: disposal is best-effort; nothing may surface late
      }
      try {
        await store.close()
      } catch {
        // captured: the process is going away
      }
    })()
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    let outcome: Awaited<ReturnType<PolicyCallbacks['preExecute']>>
    try {
      outcome = await policy.preExecute(exec)
    } catch (error) {
      // The policy boundary should already catch this; a backstop must still
      // allow the tool call.
      console.warn(`[negative-ledger] fail-open (pre backstop): ${sanitize(String(error)).slice(0, 240)}`)
      return next()
    }
    if (outcome?.kind === 'deny') return { kind: 'deny', reason: outcome.reason }
    return next()
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    // Run downstream first: a ledger failure must not change the tool result.
    const downstream = await next()
    let contexts: ContextMessage[] = []
    try {
      contexts = await policy.postExecute(exec, result)
    } catch (error) {
      console.warn(`[negative-ledger] fail-open (post backstop): ${sanitize(String(error)).slice(0, 240)}`)
      return downstream
    }
    if (contexts.length === 0) return downstream
    if (downstream.kind === 'block') {
      return {
        kind: 'block',
        feedback: downstream.feedback,
        additionalContexts: [...contexts, ...(downstream.additionalContexts ?? [])],
      }
    }
    return {
      ...downstream,
      additionalContexts: [...contexts, ...(downstream.additionalContexts ?? [])],
    }
  })

  ctx.on('fs/observed', (target, observation, actor) => {
    // fs/observed is a synchronous emit: the cache update is synchronous and
    // the batch invalidation rides a fire-and-forget promise. Never surface a
    // ledger failure to the host; the policy boundary records it.
    try {
      void policy.observeFs(target, observation, actor).catch(() => {})
    } catch {
      // captured: a synchronous throw from a broken store must not escape emit
    }
  })

  return policy
}
