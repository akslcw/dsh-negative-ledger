/**
 * Frozen Adapter Contract v1 and host-agnostic ledger runtime.
 *
 * Translates any host's normalized pre-execute, post-execute, file-state, and
 * session/agent identity events onto `createLedgerPolicy` without requiring
 * any DSH runtime dependency. See ADAPTER-CONTRACT.md for the five surfaces
 * and capability tiers.
 *
 * @module dsh-negative-ledger/adapter
 */

import { statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { appendHealthEvent, healthJournalPath } from './health-journal.ts'
import { createLedgerPolicy, validateLedgerPolicyConfig } from './plugin.ts'
import type {
  Config,
  ContextMessage,
  ExecLike,
  FailOpenHealth,
  FsObservationLike,
  PolicyCallbacks,
  ResultLike,
} from './plugin.ts'
import { JsonlLedgerStore } from './store-jsonl.ts'
import { SqliteLedgerStore } from './store-sqlite.ts'
import type { LedgerStore } from './store.ts'

/** Adapter contract version; bumped only on breaking surface changes. */
export const ADAPTER_CONTRACT_VERSION = 1 as const

/**
 * Capability tiers (Surface 5):
 * - 1: Native push host with native fs/observed version events (e.g. DSH)
 * - 2: Hook push host with path-triggered stat invalidation (e.g. OpenCode, Claude Code)
 * - 3: Pull-only fallback via explicit tool calls (e.g. MCP server)
 */
export type HostCapabilityTier = 1 | 2 | 3

export interface HostCapabilities {
  readonly contractVersion: typeof ADAPTER_CONTRACT_VERSION
  readonly host: string
  readonly tier: HostCapabilityTier
  readonly preExecuteDeny: boolean
  readonly postExecutePush: boolean
  readonly fsObservation: 'native-versioned' | 'stat-synthesized' | 'pull-only'
  readonly advisoryChannel: 'additional-contexts' | 'result-augmentation' | 'hook-output' | 'tool-response'
}

/** Surface 4: Session and agent identity across hosts. */
export interface HostIdentity {
  readonly sessionId?: string
  readonly sessionToken?: object
  readonly agentId?: string
  readonly cwd?: string
}

/** Surface 1 input: normalized tool invocation before execution. */
export interface HostPreExecuteEvent {
  readonly toolName: string
  readonly arguments: unknown
  readonly callId?: string
  readonly identity: HostIdentity
}

/** Surface 1 output: pre-execute gating decision. */
export type HostPreExecuteDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string }

/** Surface 2 input: normalized tool result after execution. */
export interface HostPostExecuteEvent {
  readonly call: HostPreExecuteEvent
  readonly isError: boolean
  readonly exitCode?: number
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly outputText?: string
  readonly rawValue?: unknown
  readonly cancelled?: boolean
}

/** One model-facing advisory emitted by the ledger. */
export interface HostAdvisory {
  readonly summary: string
  readonly text: string
}

/** Surface 2 output: advisories to project onto the host's native channel. */
export interface HostPostExecuteOutcome {
  readonly advisories: HostAdvisory[]
}

/** Surface 3 input: file state observation driving precondition invalidation. */
export interface HostFsObservation {
  readonly path: string
  readonly state: FsObservationLike
  readonly via?: string
  readonly cwd?: string
}

export interface HostAdapterConfig extends Config {
  /** Optional custom host tool-name mapping (lowercased key -> canonical DSH tool name). */
  toolNameMap?: Record<string, string>
  /** Optional pre-constructed store (for tests or shared in-process host mounts). */
  store?: LedgerStore
}

export interface HostLedgerAdapter {
  readonly capabilities: HostCapabilities
  readonly dir: string
  readonly backend: 'sqlite' | 'jsonl'
  onPreExecute(event: HostPreExecuteEvent): Promise<HostPreExecuteDecision>
  onPostExecute(event: HostPostExecuteEvent): Promise<HostPostExecuteOutcome>
  onFsObserved(observation: HostFsObservation): Promise<void>
  /** Tier 2 helper: stat a path on disk and feed the resulting observation to the ledger. */
  observePathWithStat(filePath: string, options?: { cwd?: string; via?: string }): Promise<FsObservationLike>
  drain(): Promise<void>
  close(): Promise<void>
  health(): FailOpenHealth
  store(): LedgerStore | undefined
}

const DEFAULT_TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  bash: 'bash',
  shell: 'bash',
  run_shell: 'bash',
  run_command: 'bash',
  execute_command: 'bash',
  terminal: 'bash',
  pwsh: 'pwsh',
  powershell: 'pwsh',
  read: 'read',
  read_file: 'read',
  file_read: 'read',
  view: 'read',
  view_file: 'read',
  apply_patch: 'apply_patch',
  patch: 'apply_patch',
}

const MAX_SESSION_TOKENS = 512

/** Normalize a host-specific tool name to the ledger's canonical tool name. */
export function canonicalToolName(toolName: string, customMap?: Record<string, string>): string {
  const lower = toolName.trim().toLowerCase()
  if (customMap !== undefined) {
    const mapped = customMap[toolName] ?? customMap[lower]
    if (mapped !== undefined) return mapped
  }
  return DEFAULT_TOOL_NAME_MAP[lower] ?? toolName
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/**
 * Normalize host tool arguments to the shapes `createLedgerPolicy` inspects
 * (`command` + `workdir` for shell tools, `path` for read tools, `input` for
 * `apply_patch`), while preserving all original fields.
 */
export function normalizeToolArguments(
  canonicalTool: string,
  args: unknown,
  fallbackCwd?: string,
): Record<string, unknown> {
  const record = asRecord(args)
  if (canonicalTool === 'bash' || canonicalTool === 'pwsh') {
    const command = firstString(record, ['command', 'cmd', 'commandLine', 'script'])
    const workdir = firstString(record, ['workdir', 'cwd', 'directory', 'workingDirectory']) ?? fallbackCwd
    return {
      ...record,
      ...(command !== undefined ? { command } : {}),
      ...(workdir !== undefined ? { workdir } : {}),
    }
  }
  if (canonicalTool === 'read') {
    const filePath = firstString(record, ['file_path', 'path', 'filePath', 'filepath', 'target_file', 'file'])
    return {
      ...record,
      ...(filePath !== undefined ? { file_path: filePath, path: filePath } : {}),
    }
  }
  if (canonicalTool === 'apply_patch') {
    const input = firstString(record, ['input', 'patch', 'patchText', 'diff'])
    return {
      ...record,
      ...(input !== undefined ? { input } : {}),
    }
  }
  return record
}

/**
 * Normalize host error codes or error messages into DSH-compatible error codes
 * so `file_missing` and `apply_patch` attribution work identically across hosts.
 */
export function normalizeErrorCode(errorCode?: string, errorMessage?: string): string | undefined {
  if (errorCode !== undefined && errorCode.trim() !== '') {
    const upper = errorCode.trim().toUpperCase()
    if (upper === 'ENOENT' || upper === 'NOT_FOUND' || upper === 'FILE_NOT_FOUND') return 'FS_NOT_FOUND'
    if (upper === 'EACCES' || upper === 'EPERM' || upper === 'PERMISSION_DENIED') return 'FS_PERMISSION_DENIED'
    if (upper === 'EISDIR') return 'FS_IS_DIRECTORY'
    if (upper === 'ENOTDIR') return 'FS_NOT_DIRECTORY'
    if (upper === 'EEXIST') return 'FS_ALREADY_EXISTS'
    return errorCode.trim()
  }
  if (errorMessage !== undefined) {
    if (/\bENOENT\b|no such file or directory|file does not exist|file not found|cannot find the (file|path)/i.test(errorMessage)) {
      return 'FS_NOT_FOUND'
    }
    if (/\b(EACCES|EPERM)\b|permission denied/i.test(errorMessage)) {
      return 'FS_PERMISSION_DENIED'
    }
    if (/\bEISDIR\b|is a directory/i.test(errorMessage)) {
      return 'FS_IS_DIRECTORY'
    }
  }
  return undefined
}

/** Synthesize a `FsObservationLike` using `fs.statSync` for Tier 2 hosts. */
export function statPathObservation(resolvedPath: string): FsObservationLike {
  try {
    const st = statSync(resolvedPath)
    return {
      kind: 'present',
      version: `stat:${Math.trunc(st.mtimeMs)}:${st.size}:${st.ino}`,
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'absent' }
    }
    // Conservative fallback: if stat fails for another reason (e.g. permission),
    // treat as a fresh opaque version so we never falsely claim absence.
    return { kind: 'present', version: `stat-unknown:${Date.now()}` }
  }
}

function envKillSwitchActive(): boolean {
  const raw = process.env.DSH_NEGATIVE_LEDGER_DISABLED
  if (raw === undefined) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
}

function createBypassAdapter(
  capabilities: HostCapabilities,
  dir: string,
  backend: 'sqlite' | 'jsonl',
  reason: NonNullable<FailOpenHealth['disabledBy']>,
): HostLedgerAdapter {
  const isStartupFailure = reason === 'startup' || reason === 'config-error'
  const healthSnapshot: FailOpenHealth = {
    enabled: false,
    disabledBy: reason,
    degraded: isStartupFailure,
    consecutiveFailures: 0,
    failOpen: { pre: 0, post: 0, observe: 0, timeout: 0, unavailable: 0, startup: isStartupFailure ? 1 : 0 },
  }
  return {
    capabilities,
    dir,
    backend,
    async onPreExecute() { return { kind: 'allow' } },
    async onPostExecute() { return { advisories: [] } },
    async onFsObserved() {},
    async observePathWithStat(filePath, options) {
      const target = options?.cwd !== undefined && !isAbsolute(filePath)
        ? resolve(options.cwd, filePath)
        : filePath
      return statPathObservation(target)
    },
    async drain() {},
    async close() {},
    health() { return structuredClone(healthSnapshot) },
    store() { return undefined },
  }
}

function extractAdvisories(messages: ContextMessage[]): HostAdvisory[] {
  return messages.map(msg => ({
    summary: msg.source.summary,
    text: msg.content.map(part => part.text).join('\n'),
  }))
}

/**
 * Create a host-agnostic ledger adapter backed by `createLedgerPolicy`.
 * Handles kill switch, config validation, fail-open startup, session identity
 * stabilization, tool/argument normalization, and clean shutdown.
 */
export function createHostLedgerAdapter(
  capabilities: HostCapabilities,
  config: HostAdapterConfig = {},
): HostLedgerAdapter {
  const dir = config.dir ?? join(process.cwd(), '.ledger')
  const backend = config.backend ?? 'sqlite'
  const journalPath = healthJournalPath(dir)

  if (envKillSwitchActive()) return createBypassAdapter(capabilities, dir, backend, 'env')
  if (config.enabled === false) return createBypassAdapter(capabilities, dir, backend, 'config')

  try {
    validateLedgerPolicyConfig(config)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`[negative-ledger] config error; adapter bypassed: ${msg}`)
    appendHealthEvent(journalPath, 'startup')
    return createBypassAdapter(capabilities, dir, backend, 'config-error')
  }

  const ownsStore = config.store === undefined
  let store: LedgerStore
  try {
    store = config.store ?? (
      backend === 'sqlite'
        ? new SqliteLedgerStore({ dir })
        : new JsonlLedgerStore({ dir })
    )
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`[negative-ledger] store unavailable; adapter bypassed: ${msg}`)
    appendHealthEvent(journalPath, 'startup')
    return createBypassAdapter(capabilities, dir, backend, 'startup')
  }

  let policy: PolicyCallbacks
  try {
    policy = createLedgerPolicy(store, config, { healthJournalPath: journalPath })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`[negative-ledger] policy init failed; adapter bypassed: ${msg}`)
    appendHealthEvent(journalPath, 'startup')
    if (ownsStore) void store.close().catch(() => {})
    return createBypassAdapter(capabilities, dir, backend, 'startup')
  }

  // Stabilize string sessionIds into persistent object tokens so
  // `createLedgerPolicy` tracks per-session warning deduplication identically
  // across hosts that only pass string session IDs.
  const sessionTokens = new Map<string, { header: { cwd?: string } }>()

  function getSessionObject(identity: HostIdentity): { readonly header?: { readonly cwd?: string } } | undefined {
    if (identity.sessionToken !== undefined) {
      return identity.sessionToken as { readonly header?: { readonly cwd?: string } }
    }
    if (identity.sessionId === undefined) {
      return identity.cwd === undefined ? undefined : { header: { cwd: identity.cwd } }
    }
    let token = sessionTokens.get(identity.sessionId)
    if (token === undefined) {
      if (sessionTokens.size >= MAX_SESSION_TOKENS) {
        const oldestKey = sessionTokens.keys().next().value
        if (oldestKey !== undefined) sessionTokens.delete(oldestKey)
      }
      token = { header: identity.cwd === undefined ? {} : { cwd: identity.cwd } }
      sessionTokens.set(identity.sessionId, token)
    } else if (identity.cwd !== undefined) {
      token.header.cwd = identity.cwd
    }
    return token
  }

  function toExecLike(event: HostPreExecuteEvent): ExecLike {
    const name = canonicalToolName(event.toolName, config.toolNameMap)
    const args = normalizeToolArguments(name, event.arguments, event.identity.cwd)
    const session = getSessionObject(event.identity)
    return {
      name,
      arguments: args,
      ...(event.callId !== undefined ? { callId: event.callId } : {}),
      ...(session !== undefined ? { agent: { session } } : {}),
    }
  }

  function toResultLike(event: HostPostExecuteEvent): ResultLike {
    if (event.cancelled) {
      return {
        isError: true,
        error: { message: event.errorMessage ?? 'cancelled', info: { code: 'CANCELLED' } },
      }
    }
    const name = canonicalToolName(event.call.toolName, config.toolNameMap)
    const normalizedCode = normalizeErrorCode(event.errorCode, event.errorMessage ?? event.outputText)

    // Shell commands in DSH report non-zero exit codes as `isError: false`
    // with `value: { exitCode, stdout, stderr }` (unless a tool-level error
    // occurred). Mirror that exact structure when `exitCode` is provided.
    if ((name === 'bash' || name === 'pwsh') && event.exitCode !== undefined) {
      return {
        isError: false,
        value: {
          exitCode: event.exitCode,
          ...(event.outputText !== undefined ? { stderr: event.outputText, stdout: event.outputText } : {}),
          ...(event.errorMessage !== undefined ? { stderr: event.errorMessage } : {}),
        },
      }
    }

    if (event.isError) {
      const message = event.errorMessage ?? event.outputText ?? 'tool execution failed'
      return {
        isError: true,
        error: {
          message,
          ...(normalizedCode !== undefined ? { info: { code: normalizedCode } } : {}),
        },
        ...(event.rawValue !== undefined ? { value: event.rawValue } : {}),
      }
    }

    return {
      isError: false,
      ...(event.rawValue !== undefined
        ? { value: event.rawValue }
        : event.outputText !== undefined
          ? { value: { output: event.outputText } }
          : {}),
    }
  }

  return {
    capabilities,
    dir,
    backend,
    async onPreExecute(event: HostPreExecuteEvent): Promise<HostPreExecuteDecision> {
      try {
        const outcome = await policy.preExecute(toExecLike(event))
        if (outcome?.kind === 'deny') return { kind: 'deny', reason: outcome.reason }
        return { kind: 'allow' }
      } catch {
        return { kind: 'allow' }
      }
    },
    async onPostExecute(event: HostPostExecuteEvent): Promise<HostPostExecuteOutcome> {
      try {
        const contexts = await policy.postExecute(toExecLike(event.call), toResultLike(event))
        return { advisories: extractAdvisories(contexts) }
      } catch {
        return { advisories: [] }
      }
    },
    async onFsObserved(observation: HostFsObservation): Promise<void> {
      try {
        const displayPath = observation.cwd !== undefined && !isAbsolute(observation.path)
          ? resolve(observation.cwd, observation.path)
          : observation.path
        const actor: ExecLike = {
          name: 'read',
          arguments: { file_path: observation.path },
          ...(observation.via !== undefined ? { callId: observation.via } : {}),
          ...(observation.cwd !== undefined ? { agent: { session: { header: { cwd: observation.cwd } } } } : {}),
        }
        await policy.observeFs({ displayPath }, observation.state, actor)
      } catch {
        // fail-open: never surface invalidation errors to host
      }
    },
    async observePathWithStat(filePath: string, options?: { cwd?: string; via?: string }): Promise<FsObservationLike> {
      const displayPath = options?.cwd !== undefined && !isAbsolute(filePath)
        ? resolve(options.cwd, filePath)
        : filePath
      const state = statPathObservation(displayPath)
      await this.onFsObserved({
        path: filePath,
        state,
        ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options?.via !== undefined ? { via: options.via } : {}),
      })
      return state
    },
    async drain(): Promise<void> {
      await policy.drain()
    },
    async close(): Promise<void> {
      try { await policy.drain() } catch { /* best effort */ }
      if (ownsStore) {
        try { await store.close() } catch { /* best effort */ }
      }
    },
    health(): FailOpenHealth {
      return policy.health()
    },
    store(): LedgerStore | undefined {
      return store
    },
  }
}
