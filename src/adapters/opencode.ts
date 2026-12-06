/**
 * OpenCode thin plugin adapter over Adapter Contract v1 (Tier 2).
 *
 * Verified against OpenCode v2.4.5 runtime (`@opencode/plugin` v2):
 * - `ctx.tool.hook("execute.before", handler)` — throwing an Error denies dispatch.
 * - `ctx.tool.hook("execute.after", handler)` — fires for both `status: "completed"`
 *   and `status: "error"`; mutating `event.result` or `event.error` surfaces
 *   advisories back to the model.
 * - `file.edited` event / write-tool completions trigger `stat`-synthesized
 *   file-state observations for automatic `file_missing` / dependency invalidation.
 *
 * Also exports `createOpenCodeV1Hooks()` for legacy OpenCode 1.x hook maps
 * (`"tool.execute.before"` / `"tool.execute.after"`).
 *
 * Zero runtime dependency on `@opencode/plugin` (structural typing only).
 *
 * @module dsh-negative-ledger/adapters/opencode
 */

import {
  ADAPTER_CONTRACT_VERSION,
  canonicalToolName,
  createHostLedgerAdapter,
  normalizeErrorCode,
} from '../adapter.ts'
import type {
  HostAdapterConfig,
  HostAdvisory,
  HostCapabilities,
  HostLedgerAdapter,
  HostPreExecuteEvent,
} from '../adapter.ts'

export const OPENCODE_CAPABILITIES: HostCapabilities = {
  contractVersion: ADAPTER_CONTRACT_VERSION,
  host: 'opencode',
  tier: 2,
  preExecuteDeny: true,
  postExecutePush: true,
  fsObservation: 'stat-synthesized',
  advisoryChannel: 'result-augmentation',
}

/** Structural slice of an OpenCode v2 `execute.before` event. */
export interface OpenCodeToolBeforeEvent {
  tool: string
  input: unknown
  id?: string
  sessionID?: string
  agent?: string
  messageID?: string
  codemode?: boolean
}

/** Structural slice of an OpenCode v2 `execute.after` event. */
export interface OpenCodeToolAfterEvent extends OpenCodeToolBeforeEvent {
  status: 'completed' | 'error'
  result?: {
    output?: unknown
    content?: unknown
    metadata?: Record<string, unknown>
  }
  error?: unknown
}

/** Structural slice of an OpenCode `file.edited` bus event. */
export interface OpenCodeBusEvent {
  readonly type: string
  readonly properties?: Record<string, unknown>
}

/** Structural slice of an OpenCode v2 plugin setup context. */
export interface OpenCodeV2ContextLike {
  readonly directory?: string
  readonly worktree?: string
  readonly tool: {
    hook(event: 'execute.before', handler: (event: OpenCodeToolBeforeEvent) => unknown): unknown
    hook(event: 'execute.after', handler: (event: OpenCodeToolAfterEvent) => unknown): unknown
  }
  readonly event?: {
    subscribe?(handler: (event: OpenCodeBusEvent) => unknown): unknown
  }
}

export interface OpenCodeAdapterConfig extends HostAdapterConfig {
  /** Default workspace directory when the host context does not supply one. */
  cwd?: string
}

const WRITE_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'file_write', 'file_edit', 'write_file', 'edit_file', 'create_file', 'patch', 'apply_patch',
])

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function extractFilePaths(args: unknown): string[] {
  const rec = asRecord(args)
  const paths: string[] = []
  for (const key of ['filePath', 'file_path', 'filepath', 'path', 'target_file', 'file']) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim() !== '') paths.push(val.trim())
  }
  return paths
}

function extractTextFromResult(result: OpenCodeToolAfterEvent['result']): string | undefined {
  if (result === undefined) return undefined
  if (typeof result.output === 'string') return result.output
  if (typeof result.content === 'string') return result.content
  if (Array.isArray(result.content)) {
    const parts = result.content
      .map(item => {
        if (typeof item === 'string') return item
        const rec = asRecord(item)
        return typeof rec.text === 'string' ? rec.text : undefined
      })
      .filter((s): s is string => s !== undefined)
    if (parts.length > 0) return parts.join('\n')
  }
  return undefined
}

function extractExitCode(event: OpenCodeToolAfterEvent, outputText?: string): number | undefined {
  const meta = event.result?.metadata
  if (meta !== undefined) {
    for (const key of ['exit', 'exitCode', 'exit_code', 'code']) {
      const val = meta[key]
      if (typeof val === 'number' && Number.isInteger(val)) return val
    }
  }
  if (event.error !== undefined && typeof event.error === 'object' && event.error !== null) {
    const errRec = event.error as Record<string, unknown>
    if (typeof errRec.exitCode === 'number' && Number.isInteger(errRec.exitCode)) return errRec.exitCode
  }
  if (outputText !== undefined) {
    const match = outputText.match(/(?:^|\n)\s*(?:\[exit code:\s*(-?\d+)\]|Exit code:\s*(-?\d+)|Command exited with code\s+(-?\d+))/i)
    const raw = match?.[1] ?? match?.[2] ?? match?.[3]
    if (raw !== undefined) {
      const parsed = Number.parseInt(raw, 10)
      if (Number.isInteger(parsed)) return parsed
    }
  }
  // OpenCode bash tool returns status: "completed" with no metadata exit code when exit code is 0.
  if (event.status === 'completed') return 0
  return undefined
}

function formatAdvisoryBlock(advisories: HostAdvisory[]): string {
  return advisories.map(a => a.text).join('\n\n')
}

function appendAdvisoryToAfterEvent(event: OpenCodeToolAfterEvent, advisories: HostAdvisory[]): void {
  if (advisories.length === 0) return
  const block = formatAdvisoryBlock(advisories)
  if (event.status === 'completed') {
    if (event.result === undefined) {
      event.result = { output: block }
      return
    }
    if (typeof event.result.output === 'string') {
      event.result = { ...event.result, output: `${event.result.output}\n\n${block}` }
      return
    }
    if (typeof event.result.content === 'string') {
      event.result = { ...event.result, content: `${event.result.content}\n\n${block}` }
      return
    }
    if (Array.isArray(event.result.content)) {
      event.result = {
        ...event.result,
        content: [...event.result.content, { type: 'text', text: block }],
      }
      return
    }
    event.result = { ...event.result, output: block }
    return
  }
  // status === 'error'
  if (event.error instanceof Error) {
    event.error = new Error(`${event.error.message}\n\n${block}`)
  } else if (typeof event.error === 'string') {
    event.error = `${event.error}\n\n${block}`
  }
}

function toPreEvent(
  event: OpenCodeToolBeforeEvent,
  defaultCwd: string | undefined,
): HostPreExecuteEvent {
  const rec = asRecord(event.input)
  const workdir = typeof rec.workdir === 'string'
    ? rec.workdir
    : typeof rec.cwd === 'string'
      ? rec.cwd
      : defaultCwd
  return {
    toolName: event.tool,
    arguments: event.input,
    ...(event.id !== undefined ? { callId: event.id } : {}),
    identity: {
      ...(event.sessionID !== undefined ? { sessionId: event.sessionID } : {}),
      ...(event.agent !== undefined ? { agentId: event.agent } : {}),
      ...(workdir !== undefined ? { cwd: workdir } : {}),
    },
  }
}

export interface RegisteredOpenCodeHooks {
  readonly adapter: HostLedgerAdapter
  readonly onBefore: (event: OpenCodeToolBeforeEvent) => Promise<void>
  readonly onAfter: (event: OpenCodeToolAfterEvent) => Promise<void>
  readonly onBusEvent: (event: OpenCodeBusEvent) => Promise<void>
}

/**
 * Wire the negative ledger into an OpenCode v2 plugin context (`ctx.tool.hook`).
 * Returns the bound handlers and underlying `HostLedgerAdapter` for testing/lifecycle.
 */
export async function registerOpenCodeHooks(
  ctx: OpenCodeV2ContextLike,
  config: OpenCodeAdapterConfig = {},
): Promise<RegisteredOpenCodeHooks> {
  const adapter = createHostLedgerAdapter(OPENCODE_CAPABILITIES, config)
  const defaultCwd = config.cwd ?? ctx.directory ?? ctx.worktree

  const onBefore = async (event: OpenCodeToolBeforeEvent): Promise<void> => {
    const decision = await adapter.onPreExecute(toPreEvent(event, defaultCwd))
    if (decision.kind === 'deny') {
      throw new Error(decision.reason)
    }
  }

  const onAfter = async (event: OpenCodeToolAfterEvent): Promise<void> => {
    const call = toPreEvent(event, defaultCwd)
    const canonical = canonicalToolName(event.tool, config.toolNameMap)
    const outputText = extractTextFromResult(event.result)
    const errorMessage = event.status === 'error'
      ? (event.error instanceof Error ? event.error.message : String(event.error ?? 'tool error'))
      : undefined
    const rawCode = event.status === 'error' && typeof event.error === 'object' && event.error !== null
      ? (typeof (event.error as Record<string, unknown>).code === 'string'
        ? (event.error as Record<string, unknown>).code as string
        : undefined)
      : undefined
    const errorCode = normalizeErrorCode(rawCode, errorMessage ?? outputText)

    // Tier 2 FS observation: on failed reads, stat-observe so `file_missing`
    // gets an `absent` precondition witness; on completed writes/edits, stat-observe
    // so any existing `file_missing` or dependency facts invalidate immediately.
    const paths = extractFilePaths(event.input)
    if (canonical === 'read' && (event.status === 'error' || errorCode === 'FS_NOT_FOUND')) {
      for (const p of paths) {
        await adapter.observePathWithStat(p, {
          ...(call.identity.cwd !== undefined ? { cwd: call.identity.cwd } : {}),
          ...(call.callId !== undefined ? { via: call.callId } : {}),
        })
      }
    }

    const exitCode = (canonical === 'bash' || canonical === 'pwsh')
      ? extractExitCode(event, outputText)
      : undefined

    const outcome = await adapter.onPostExecute({
      call,
      isError: event.status === 'error',
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(outputText !== undefined ? { outputText } : {}),
    })

    if (event.status === 'completed' && WRITE_TOOLS.has(event.tool.trim().toLowerCase())) {
      for (const p of paths) {
        await adapter.observePathWithStat(p, {
          ...(call.identity.cwd !== undefined ? { cwd: call.identity.cwd } : {}),
          ...(call.callId !== undefined ? { via: call.callId } : {}),
        })
      }
    }

    appendAdvisoryToAfterEvent(event, outcome.advisories)
  }

  const onBusEvent = async (event: OpenCodeBusEvent): Promise<void> => {
    if (event.type !== 'file.edited') return
    const file = event.properties?.file
    if (typeof file === 'string' && file.trim() !== '') {
      await adapter.observePathWithStat(file.trim(), {
        ...(defaultCwd !== undefined ? { cwd: defaultCwd } : {}),
        via: 'opencode:file.edited',
      })
    }
  }

  await ctx.tool.hook('execute.before', onBefore)
  await ctx.tool.hook('execute.after', onAfter)
  if (ctx.event?.subscribe !== undefined) {
    await ctx.event.subscribe(onBusEvent)
  }

  return { adapter, onBefore, onAfter, onBusEvent }
}

/**
 * Convenience factory for OpenCode v2 plugins (`export default createOpenCodePlugin(...)`).
 */
export function createOpenCodePlugin(config: OpenCodeAdapterConfig = {}): {
  readonly id: string
  setup(ctx: OpenCodeV2ContextLike): Promise<RegisteredOpenCodeHooks>
} {
  return {
    id: 'dsh-negative-ledger',
    setup(ctx: OpenCodeV2ContextLike) {
      return registerOpenCodeHooks(ctx, config)
    },
  }
}

/**
 * Legacy OpenCode v1.x hook-map adapter (`"tool.execute.before"` / `"tool.execute.after"`).
 */
export function createOpenCodeV1Hooks(config: OpenCodeAdapterConfig = {}): {
  readonly adapter: HostLedgerAdapter
  readonly 'tool.execute.before': (
    input: { tool: string; sessionID?: string; callID?: string },
    output: { args: unknown },
  ) => Promise<void>
  readonly 'tool.execute.after': (
    input: { tool: string; sessionID?: string; callID?: string; args?: unknown },
    output: { title?: string; output?: string; metadata?: Record<string, unknown> },
  ) => Promise<void>
  readonly event: (payload: { event: OpenCodeBusEvent }) => Promise<void>
} {
  const adapter = createHostLedgerAdapter(OPENCODE_CAPABILITIES, config)
  const pendingArgs = new Map<string, unknown>()

  return {
    adapter,
    'tool.execute.before': async (input, output) => {
      if (input.callID !== undefined) pendingArgs.set(input.callID, output.args)
      const decision = await adapter.onPreExecute({
        toolName: input.tool,
        arguments: output.args,
        ...(input.callID !== undefined ? { callId: input.callID } : {}),
        identity: {
          ...(input.sessionID !== undefined ? { sessionId: input.sessionID } : {}),
          ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
        },
      })
      if (decision.kind === 'deny') {
        throw new Error(decision.reason)
      }
    },
    'tool.execute.after': async (input, output) => {
      const args = input.args ?? (input.callID !== undefined ? pendingArgs.get(input.callID) : undefined)
      if (input.callID !== undefined) pendingArgs.delete(input.callID)
      const canonical = canonicalToolName(input.tool, config.toolNameMap)
      const outputText = typeof output.output === 'string' ? output.output : undefined
      const metaExit = typeof output.metadata?.exit === 'number'
        ? output.metadata.exit
        : typeof output.metadata?.exitCode === 'number'
          ? output.metadata.exitCode
          : undefined
      const exitCode = (canonical === 'bash' || canonical === 'pwsh')
        ? (metaExit ?? 0)
        : undefined

      const outcome = await adapter.onPostExecute({
        call: {
          toolName: input.tool,
          arguments: args,
          ...(input.callID !== undefined ? { callId: input.callID } : {}),
          identity: {
            ...(input.sessionID !== undefined ? { sessionId: input.sessionID } : {}),
            ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
          },
        },
        isError: false,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(outputText !== undefined ? { outputText } : {}),
      })
      if (WRITE_TOOLS.has(input.tool.trim().toLowerCase())) {
        for (const p of extractFilePaths(args)) {
          await adapter.observePathWithStat(p, {
            ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
            ...(input.callID !== undefined ? { via: input.callID } : {}),
          })
        }
      }
      if (outcome.advisories.length > 0) {
        const block = formatAdvisoryBlock(outcome.advisories)
        output.output = outputText === undefined ? block : `${outputText}\n\n${block}`
      }
    },
    event: async ({ event }) => {
      if (event.type !== 'file.edited') return
      const file = event.properties?.file
      if (typeof file === 'string' && file.trim() !== '') {
        await adapter.observePathWithStat(file.trim(), {
          ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
          via: 'opencode:file.edited',
        })
      }
    },
  }
}
