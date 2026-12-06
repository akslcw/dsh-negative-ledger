/**
 * Antigravity CLI / IDE / 2.0 hooks adapter over Adapter Contract v1 (Tier 2).
 *
 * Implements Antigravity's `hooks.json` command-hook JSON protocol (camelCase):
 * - `PreToolUse`: reads `{ conversationId, cwd, toolCall: { id, name, args } }`
 *   from stdin and outputs `{ decision: "deny", reason }` when `block` mode
 *   denies a repeated failure (or `{}` otherwise).
 * - `PostToolUse`: reads `{ conversationId, cwd, toolCall: { id, name, args }, error? }`
 *   from stdin, records failures or resolves successes, stat-observes
 *   `write_file`/`edit_file` mutations to invalidate stale facts, and outputs `{}`
 *   (never `overwriteResult`, since Antigravity replaces rather than appends).
 *
 * Fail-open: malformed stdin, config errors, or store errors always output `{}`
 * and exit 0 so Antigravity is never stalled.
 *
 * @module dsh-negative-ledger/adapters/antigravity
 */

import {
  ADAPTER_CONTRACT_VERSION,
  canonicalToolName,
  createHostLedgerAdapter,
  normalizeErrorCode,
} from '../adapter.ts'
import type {
  HostAdapterConfig,
  HostCapabilities,
  HostLedgerAdapter,
  HostPreExecuteEvent,
} from '../adapter.ts'

export const ANTIGRAVITY_CAPABILITIES: HostCapabilities = {
  contractVersion: ADAPTER_CONTRACT_VERSION,
  host: 'antigravity',
  tier: 2,
  preExecuteDeny: true,
  postExecutePush: true,
  fsObservation: 'stat-synthesized',
  advisoryChannel: 'hook-output',
}

export type AntigravityHookEventName = 'PreToolUse' | 'PostToolUse'

/** JSON payload Antigravity pipes to a hook command's stdin (camelCase). */
export interface AntigravityHookInput {
  readonly hookEventName: AntigravityHookEventName | string
  readonly conversationId?: string
  readonly cwd?: string
  readonly toolCall?: {
    readonly id?: string
    readonly name?: string
    readonly args?: Record<string, unknown>
  }
  readonly error?: string
}

/** Structured JSON response Antigravity reads from stdout. */
export interface AntigravityHookOutput {
  readonly decision?: 'allow' | 'deny' | 'ask' | 'force_ask'
  readonly reason?: string
}

const ANTIGRAVITY_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content'])

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function normalizeAntigravityArgs(toolName: string, rawArgs: unknown): Record<string, unknown> {
  const rec = asRecord(rawArgs)
  const lower = toolName.trim().toLowerCase()
  if (lower === 'run_command') {
    const command = typeof rec.CommandLine === 'string'
      ? rec.CommandLine
      : typeof rec.command === 'string'
        ? rec.command
        : undefined
    const workdir = typeof rec.Cwd === 'string'
      ? rec.Cwd
      : typeof rec.workdir === 'string'
        ? rec.workdir
        : undefined
    return {
      ...rec,
      ...(command !== undefined ? { command } : {}),
      ...(workdir !== undefined ? { workdir } : {}),
    }
  }
  if (lower === 'read_file' || lower === 'view_file') {
    const filePath = typeof rec.Path === 'string'
      ? rec.Path
      : typeof rec.AbsolutePath === 'string'
        ? rec.AbsolutePath
        : typeof rec.path === 'string'
          ? rec.path
          : undefined
    return {
      ...rec,
      ...(filePath !== undefined ? { file_path: filePath, path: filePath } : {}),
    }
  }
  return rec
}

function extractAntigravityPaths(rawArgs: unknown): string[] {
  const rec = asRecord(rawArgs)
  const paths: string[] = []
  for (const key of ['Path', 'AbsolutePath', 'TargetFile', 'file_path', 'path']) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim() !== '') paths.push(val.trim())
  }
  return paths
}

function extractAntigravityExitCode(payload: AntigravityHookInput): number | undefined {
  if (typeof payload.error === 'string' && payload.error.length > 0) {
    const match = payload.error.match(/(?:exit status|exit code|exited with code)\s*[:=]?\s*(-?\d+)/i)
    if (match?.[1] !== undefined) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isInteger(parsed)) return parsed
    }
    return 1
  }
  return 0
}

function toPreEvent(payload: AntigravityHookInput): HostPreExecuteEvent {
  const toolName = payload.toolCall?.name ?? ''
  const args = normalizeAntigravityArgs(toolName, payload.toolCall?.args)
  const workdir = typeof args.workdir === 'string' ? args.workdir : payload.cwd
  return {
    toolName,
    arguments: args,
    ...(payload.toolCall?.id !== undefined ? { callId: payload.toolCall.id } : {}),
    identity: {
      ...(payload.conversationId !== undefined ? { sessionId: payload.conversationId } : {}),
      ...(workdir !== undefined ? { cwd: workdir } : {}),
    },
  }
}

/**
 * Process one Antigravity `hooks.json` payload using an existing
 * `HostLedgerAdapter` (or a short-lived one for CLI hook invocations).
 */
export async function handleAntigravityHookPayload(
  payload: AntigravityHookInput,
  adapterOrConfig: HostLedgerAdapter | HostAdapterConfig = {},
): Promise<AntigravityHookOutput> {
  const isAdapter = typeof (adapterOrConfig as HostLedgerAdapter).onPreExecute === 'function'
  const adapter = isAdapter
    ? (adapterOrConfig as HostLedgerAdapter)
    : createHostLedgerAdapter(ANTIGRAVITY_CAPABILITIES, adapterOrConfig as HostAdapterConfig)

  const isPre = payload.hookEventName === 'PreToolUse'
  const passThrough = (): AntigravityHookOutput => (isPre ? { decision: 'ask' } : {})

  try {
    const toolName = payload.toolCall?.name
    if (!toolName) return passThrough()

    if (isPre) {
      const canonical = canonicalToolName(toolName)
      if (canonical === 'read') {
        for (const p of extractAntigravityPaths(payload.toolCall?.args)) {
          await adapter.observePathWithStat(p, {
            ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
            ...(payload.toolCall?.id !== undefined ? { via: payload.toolCall.id } : {}),
          })
        }
        await adapter.drain()
      }
      const decision = await adapter.onPreExecute(toPreEvent(payload))
      if (decision.kind === 'deny') {
        return { decision: 'deny', reason: decision.reason }
      }
      return { decision: 'ask' }
    }

    if (payload.hookEventName === 'PostToolUse') {
      const call = toPreEvent(payload)
      const canonical = canonicalToolName(toolName)
      const isFailure = typeof payload.error === 'string' && payload.error.length > 0
      const errorCode = normalizeErrorCode(undefined, payload.error)
      const paths = extractAntigravityPaths(payload.toolCall?.args)

      if (canonical === 'read' && (isFailure || errorCode === 'FS_NOT_FOUND')) {
        for (const p of paths) {
          await adapter.observePathWithStat(p, {
            ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
            ...(payload.toolCall?.id !== undefined ? { via: payload.toolCall.id } : {}),
          })
        }
      }

      const exitCode = (canonical === 'bash' || canonical === 'pwsh')
        ? extractAntigravityExitCode(payload)
        : undefined

      await adapter.onPostExecute({
        call,
        isError: isFailure,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(payload.error !== undefined ? { errorMessage: payload.error } : {}),
      })

      if (!isFailure && ANTIGRAVITY_WRITE_TOOLS.has(toolName.trim().toLowerCase())) {
        for (const p of paths) {
          await adapter.observePathWithStat(p, {
            ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
            ...(payload.toolCall?.id !== undefined ? { via: payload.toolCall.id } : {}),
          })
        }
      }

      return {}
    }

    return passThrough()
  } catch {
    return passThrough()
  } finally {
    if (!isAdapter) {
      await adapter.close()
    }
  }
}

/** Generate a `hooks.json` entry wiring Antigravity `PreToolUse` + `PostToolUse`. */
export function antigravityHooksSnippet(options: {
  command?: string
  dir?: string
  mode?: 'warn' | 'block'
} = {}): Record<string, unknown> {
  const baseCmd = options.command ?? 'npx -y --package=@akslcw/dsh-negative-ledger dsh-negative-ledger-antigravity-hook'
  const args = [baseCmd]
  if (options.dir !== undefined) args.push('--dir', options.dir)
  if (options.mode !== undefined) args.push('--mode', options.mode)
  const command = args.join(' ')
  const entry = [{
    matcher: 'run_command|read_file|write_file|edit_file',
    hooks: [{ type: 'command', command, timeout: 5 }],
  }]
  return {
    'negative-ledger': {
      PreToolUse: entry,
      PostToolUse: entry,
    },
  }
}

/** Parse CLI flags (`--dir`, `--mode`, `--backend`) for the Antigravity hook bin. */
export function parseAntigravityHookArgs(argv: string[]): HostAdapterConfig {
  const config: HostAdapterConfig = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--dir' && next !== undefined) { config.dir = next; i += 1 }
    else if (arg === '--mode' && (next === 'warn' || next === 'block' || next === 'off')) { config.mode = next; i += 1 }
    else if (arg === '--backend' && (next === 'sqlite' || next === 'jsonl')) { config.backend = next; i += 1 }
  }
  return config
}

/** Read one JSON payload from stdin, run the hook handler, and write JSON to stdout. */
export async function runAntigravityHookStdin(argv: string[] = []): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') {
    process.stdout.write('{}\n')
    return
  }
  let payload: AntigravityHookInput
  try {
    payload = JSON.parse(raw) as AntigravityHookInput
  } catch {
    process.stdout.write('{}\n')
    return
  }
  const config = parseAntigravityHookArgs(argv)
  const output = await handleAntigravityHookPayload(payload, config)
  process.stdout.write(`${JSON.stringify(output)}\n`)
}
