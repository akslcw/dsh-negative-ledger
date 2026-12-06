/**
 * Claude Code hooks adapter over Adapter Contract v1 (Tier 2).
 *
 * Implements Claude Code's command-hook JSON protocol over stdin/stdout:
 * - `PreToolUse`: returns `hookSpecificOutput` with `permissionDecision: "deny"`
 *   and `permissionDecisionReason` when `block` mode denies a repeated failure.
 * - `PostToolUse`: records successes (resolving facts), records non-zero Bash
 *   exits when surfaced in `tool_response`, invalidates `file_missing` on
 *   `Write`/`Edit`/`MultiEdit`, and returns `additionalContext` on warnings.
 * - `PostToolUseFailure`: records failures (`Bash`, `Read`, etc.) and returns
 *   `additionalContext` on warnings.
 *
 * Fail-open: malformed stdin, config errors, or store errors always output `{}`
 * and exit 0 so Claude Code is never stalled.
 *
 * @module dsh-negative-ledger/adapters/claude-code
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

export const CLAUDE_CODE_CAPABILITIES: HostCapabilities = {
  contractVersion: ADAPTER_CONTRACT_VERSION,
  host: 'claude-code',
  tier: 2,
  preExecuteDeny: true,
  postExecutePush: true,
  fsObservation: 'stat-synthesized',
  advisoryChannel: 'hook-output',
}

export type ClaudeHookEventName = 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure'

/** JSON payload Claude Code pipes to a hook command's stdin. */
export interface ClaudeHookInput {
  readonly hook_event_name: ClaudeHookEventName | string
  readonly session_id?: string
  readonly cwd?: string
  readonly tool_name?: string
  readonly tool_input?: Record<string, unknown>
  readonly tool_use_id?: string
  readonly tool_response?: unknown
  readonly error?: string
  readonly is_interrupt?: boolean
}

/** Structured JSON response Claude Code reads from stdout. */
export interface ClaudeHookOutput {
  readonly hookSpecificOutput?: {
    readonly hookEventName: ClaudeHookEventName
    readonly permissionDecision?: 'allow' | 'deny' | 'ask'
    readonly permissionDecisionReason?: string
    readonly additionalContext?: string
  }
}

const CLAUDE_WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit'])

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function extractClaudePaths(toolInput: unknown): string[] {
  const rec = asRecord(toolInput)
  const paths: string[] = []
  for (const key of ['file_path', 'notebook_path', 'path', 'filePath']) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim() !== '') paths.push(val.trim())
  }
  return paths
}

function extractResponseText(response: unknown): string | undefined {
  if (typeof response === 'string') return response
  const rec = asRecord(response)
  const parts: string[] = []
  for (const key of ['stdout', 'stderr', 'output', 'content', 'message', 'error']) {
    const val = rec[key]
    if (typeof val === 'string' && val.length > 0) parts.push(val)
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function extractClaudeExitCode(payload: ClaudeHookInput, outputText?: string): number | undefined {
  const rec = asRecord(payload.tool_response)
  for (const key of ['exitCode', 'exit_code', 'code', 'returnCode']) {
    const val = rec[key]
    if (typeof val === 'number' && Number.isInteger(val)) return val
  }
  const search = [payload.error, outputText].filter((s): s is string => typeof s === 'string').join('\n')
  const match = search.match(/(?:exit code|exited with code|status)\s*[:=]?\s*(-?\d+)/i)
  if (match?.[1] !== undefined) {
    const parsed = Number.parseInt(match[1], 10)
    if (Number.isInteger(parsed)) return parsed
  }
  if (payload.hook_event_name === 'PostToolUse') return 0
  if (payload.hook_event_name === 'PostToolUseFailure') return 1
  return undefined
}

function toPreEvent(payload: ClaudeHookInput): HostPreExecuteEvent {
  return {
    toolName: payload.tool_name ?? '',
    arguments: payload.tool_input ?? {},
    ...(payload.tool_use_id !== undefined ? { callId: payload.tool_use_id } : {}),
    identity: {
      ...(payload.session_id !== undefined ? { sessionId: payload.session_id } : {}),
      ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
    },
  }
}

/**
 * Process one Claude Code hook payload using an existing `HostLedgerAdapter`
 * (or create a short-lived one for single-shot CLI hook invocations).
 */
export async function handleClaudeHookPayload(
  payload: ClaudeHookInput,
  adapterOrConfig: HostLedgerAdapter | HostAdapterConfig = {},
): Promise<ClaudeHookOutput> {
  const isAdapter = typeof (adapterOrConfig as HostLedgerAdapter).onPreExecute === 'function'
  const adapter = isAdapter
    ? (adapterOrConfig as HostLedgerAdapter)
    : createHostLedgerAdapter(CLAUDE_CODE_CAPABILITIES, adapterOrConfig as HostAdapterConfig)

  try {
    const eventName = payload.hook_event_name
    if (!payload.tool_name) return {}

    if (eventName === 'PreToolUse') {
      const canonical = canonicalToolName(payload.tool_name)
      if (canonical === 'read') {
        for (const p of extractClaudePaths(payload.tool_input)) {
          await adapter.observePathWithStat(p, {
            ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
            ...(payload.tool_use_id !== undefined ? { via: payload.tool_use_id } : {}),
          })
        }
        await adapter.drain()
      }
      const decision = await adapter.onPreExecute(toPreEvent(payload))
      if (decision.kind === 'deny') {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: decision.reason,
          },
        }
      }
      return {}
    }

    if (eventName === 'PostToolUse' || eventName === 'PostToolUseFailure') {
      const call = toPreEvent(payload)
      const canonical = canonicalToolName(payload.tool_name)
      const isFailure = eventName === 'PostToolUseFailure'
      const outputText = extractResponseText(payload.tool_response)
      const errorMessage = payload.error ?? (isFailure ? outputText : undefined)
      const errorCode = normalizeErrorCode(undefined, errorMessage ?? outputText)
      const paths = extractClaudePaths(payload.tool_input)

      if (canonical === 'read' && (isFailure || errorCode === 'FS_NOT_FOUND')) {
        for (const p of paths) {
          await adapter.observePathWithStat(p, {
            ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
            ...(payload.tool_use_id !== undefined ? { via: payload.tool_use_id } : {}),
          })
        }
      }

      const exitCode = (canonical === 'bash' || canonical === 'pwsh')
        ? extractClaudeExitCode(payload, outputText)
        : undefined

      const outcome = await adapter.onPostExecute({
        call,
        isError: isFailure,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(outputText !== undefined ? { outputText } : {}),
        ...(payload.is_interrupt ? { cancelled: true } : {}),
      })

      if (!isFailure && CLAUDE_WRITE_TOOLS.has(payload.tool_name.trim().toLowerCase())) {
        for (const p of paths) {
          await adapter.observePathWithStat(p, {
            ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
            ...(payload.tool_use_id !== undefined ? { via: payload.tool_use_id } : {}),
          })
        }
      }

      if (outcome.advisories.length > 0) {
        return {
          hookSpecificOutput: {
            hookEventName: eventName,
            additionalContext: outcome.advisories.map(a => a.text).join('\n\n'),
          },
        }
      }
      return {}
    }

    return {}
  } catch {
    // Fail-open: never block Claude Code on an adapter error.
    return {}
  } finally {
    if (!isAdapter) {
      await adapter.close()
    }
  }
}

/**
 * Generate a `.claude/settings.json` hooks snippet wiring `PreToolUse`,
 * `PostToolUse`, and `PostToolUseFailure` to `dsh-negative-ledger-claude-hook`.
 */
export function claudeSettingsSnippet(options: {
  command?: string
  dir?: string
  mode?: 'warn' | 'block'
} = {}): Record<string, unknown> {
  const baseCmd = options.command ?? 'npx dsh-negative-ledger-claude-hook'
  const args: string[] = [baseCmd]
  if (options.dir !== undefined) args.push('--dir', options.dir)
  if (options.mode !== undefined) args.push('--mode', options.mode)
  const command = args.join(' ')
  const hookEntry = [{ matcher: 'Bash|Read|Write|Edit|MultiEdit', hooks: [{ type: 'command', command }] }]
  return {
    hooks: {
      PreToolUse: hookEntry,
      PostToolUse: hookEntry,
      PostToolUseFailure: hookEntry,
    },
  }
}

/** Parse CLI flags (`--dir`, `--mode`, `--backend`) for the Claude Code hook bin. */
export function parseClaudeHookArgs(argv: string[]): HostAdapterConfig {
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
export async function runClaudeHookStdin(argv: string[] = []): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') {
    process.stdout.write('{}\n')
    return
  }
  let payload: ClaudeHookInput
  try {
    payload = JSON.parse(raw) as ClaudeHookInput
  } catch {
    process.stdout.write('{}\n')
    return
  }
  const config = parseClaudeHookArgs(argv)
  const output = await handleClaudeHookPayload(payload, config)
  process.stdout.write(`${JSON.stringify(output)}\n`)
}
