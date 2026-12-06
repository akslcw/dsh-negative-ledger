/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 fallback adapter
 * over Adapter Contract v1 (Tier 3 — pull model).
 *
 * For long-tail hosts without native pre/post tool hooks. Fidelity is
 * explicitly Tier 3: the host/agent must call `ledger_check` before retrying
 * and `ledger_record_failure` / `ledger_record_success` / `ledger_observe_file`
 * to update state.
 *
 * @module dsh-negative-ledger/adapters/mcp
 */

import { createInterface } from 'node:readline'
import {
  ADAPTER_CONTRACT_VERSION,
  createHostLedgerAdapter,
} from '../adapter.ts'
import type {
  HostAdapterConfig,
  HostCapabilities,
  HostLedgerAdapter,
} from '../adapter.ts'
import { collectLedgerStats } from '../stats.ts'

export const MCP_PROTOCOL_VERSION = '2024-11-05' as const

export const MCP_CAPABILITIES: HostCapabilities = {
  contractVersion: ADAPTER_CONTRACT_VERSION,
  host: 'mcp',
  tier: 3,
  preExecuteDeny: false,
  postExecutePush: false,
  fsObservation: 'pull-only',
  advisoryChannel: 'tool-response',
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

const MCP_TOOLS = [
  {
    name: 'ledger_check',
    description: 'Check whether a planned command or file read is already recorded as a disproven path in the negative-knowledge ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Tool name (e.g. bash, read, apply_patch)' },
        arguments: { type: 'object', description: 'Tool arguments (e.g. { command, workdir } or { path })' },
        cwd: { type: 'string', description: 'Working directory for scoping' },
        sessionId: { type: 'string', description: 'Optional session identifier' },
      },
      required: ['tool', 'arguments'],
    },
  },
  {
    name: 'ledger_record_failure',
    description: 'Record a failed command, missing file, or unavailable API call into the negative-knowledge ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Tool name (e.g. bash, read, apply_patch)' },
        arguments: { type: 'object', description: 'Tool arguments' },
        cwd: { type: 'string' },
        sessionId: { type: 'string' },
        callId: { type: 'string' },
        exitCode: { type: 'number', description: 'Non-zero exit code for shell commands' },
        errorCode: { type: 'string', description: 'Error code (e.g. FS_NOT_FOUND, ENOENT)' },
        errorMessage: { type: 'string' },
        outputText: { type: 'string' },
      },
      required: ['tool', 'arguments'],
    },
  },
  {
    name: 'ledger_record_success',
    description: 'Mark a previously failed command, file read, or API endpoint as resolved after a successful retry.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string' },
        arguments: { type: 'object' },
        cwd: { type: 'string' },
        sessionId: { type: 'string' },
        callId: { type: 'string' },
      },
      required: ['tool', 'arguments'],
    },
  },
  {
    name: 'ledger_observe_file',
    description: 'Observe a file state change on disk to invalidate stale file_missing or command-dependency facts.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file that changed' },
        cwd: { type: 'string' },
        via: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'ledger_stats',
    description: 'Return aggregate, privacy-preserving statistics for the negative-knowledge ledger.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
] as const

export interface McpLedgerServer {
  readonly adapter: HostLedgerAdapter
  handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse | undefined>
  close(): Promise<void>
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function toolResult(payload: unknown): { content: Array<{ type: 'text'; text: string }>; structuredContent: unknown } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  }
}

/**
 * Create an in-process MCP JSON-RPC 2.0 server backed by `createHostLedgerAdapter`.
 * Default mode is `block` on `ledger_check` so callers receive an explicit
 * `{ decision: 'deny', reason }` recommendation when a fact is active.
 */
export function createMcpLedgerServer(config: HostAdapterConfig = {}): McpLedgerServer {
  const effectiveConfig: HostAdapterConfig = {
    mode: 'block',
    ...config,
  }
  const adapter = createHostLedgerAdapter(MCP_CAPABILITIES, effectiveConfig)

  async function callTool(name: string, rawArgs: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'ledger_check': {
        const tool = typeof rawArgs.tool === 'string' ? rawArgs.tool : ''
        const args = asRecord(rawArgs.arguments)
        const cwd = typeof rawArgs.cwd === 'string' ? rawArgs.cwd : undefined
        const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId : undefined
        const decision = await adapter.onPreExecute({
          toolName: tool,
          arguments: args,
          identity: {
            ...(cwd !== undefined ? { cwd } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
          },
        })
        return toolResult({
          tier: MCP_CAPABILITIES.tier,
          decision: decision.kind,
          ...(decision.kind === 'deny' ? { reason: decision.reason } : {}),
        })
      }
      case 'ledger_record_failure': {
        const tool = typeof rawArgs.tool === 'string' ? rawArgs.tool : ''
        const args = asRecord(rawArgs.arguments)
        const cwd = typeof rawArgs.cwd === 'string' ? rawArgs.cwd : undefined
        const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId : undefined
        const callId = typeof rawArgs.callId === 'string' ? rawArgs.callId : undefined
        const exitCode = typeof rawArgs.exitCode === 'number' ? rawArgs.exitCode : undefined
        const errorCode = typeof rawArgs.errorCode === 'string' ? rawArgs.errorCode : undefined
        const errorMessage = typeof rawArgs.errorMessage === 'string' ? rawArgs.errorMessage : undefined
        const outputText = typeof rawArgs.outputText === 'string' ? rawArgs.outputText : undefined
        const outcome = await adapter.onPostExecute({
          call: {
            toolName: tool,
            arguments: args,
            ...(callId !== undefined ? { callId } : {}),
            identity: {
              ...(cwd !== undefined ? { cwd } : {}),
              ...(sessionId !== undefined ? { sessionId } : {}),
            },
          },
          isError: exitCode === undefined,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(errorMessage !== undefined ? { errorMessage } : {}),
          ...(outputText !== undefined ? { outputText } : {}),
        })
        return toolResult({ recorded: true, advisories: outcome.advisories })
      }
      case 'ledger_record_success': {
        const tool = typeof rawArgs.tool === 'string' ? rawArgs.tool : ''
        const args = asRecord(rawArgs.arguments)
        const cwd = typeof rawArgs.cwd === 'string' ? rawArgs.cwd : undefined
        const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId : undefined
        const callId = typeof rawArgs.callId === 'string' ? rawArgs.callId : undefined
        const isShell = tool.toLowerCase() === 'bash' || tool.toLowerCase() === 'pwsh'
        await adapter.onPostExecute({
          call: {
            toolName: tool,
            arguments: args,
            ...(callId !== undefined ? { callId } : {}),
            identity: {
              ...(cwd !== undefined ? { cwd } : {}),
              ...(sessionId !== undefined ? { sessionId } : {}),
            },
          },
          isError: false,
          ...(isShell ? { exitCode: 0 } : {}),
        })
        return toolResult({ resolved: true })
      }
      case 'ledger_observe_file': {
        const filePath = typeof rawArgs.path === 'string' ? rawArgs.path : ''
        const cwd = typeof rawArgs.cwd === 'string' ? rawArgs.cwd : undefined
        const via = typeof rawArgs.via === 'string' ? rawArgs.via : 'mcp:observe'
        const state = await adapter.observePathWithStat(filePath, {
          ...(cwd !== undefined ? { cwd } : {}),
          via,
        })
        await adapter.drain()
        return toolResult({ observed: true, path: filePath, state })
      }
      case 'ledger_stats': {
        const store = adapter.store()
        if (store === undefined) {
          return toolResult({ bypassed: true, health: adapter.health() })
        }
        const stats = await collectLedgerStats(store, adapter.dir, adapter.backend)
        return toolResult(stats)
      }
      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  }

  return {
    adapter,
    async handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
      // Notifications carry no `id` and expect no response.
      const isNotification = request.id === undefined
      const id = request.id ?? null

      try {
        switch (request.method) {
          case 'initialize':
            return isNotification ? undefined : {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: {
                  name: 'dsh-negative-ledger',
                  version: '1.1.0',
                },
              },
            }
          case 'notifications/initialized':
          case 'initialized':
            return undefined
          case 'ping':
            return isNotification ? undefined : { jsonrpc: '2.0', id, result: {} }
          case 'tools/list':
            return isNotification ? undefined : {
              jsonrpc: '2.0',
              id,
              result: { tools: MCP_TOOLS },
            }
          case 'tools/call': {
            const params = asRecord(request.params)
            const toolName = typeof params.name === 'string' ? params.name : ''
            const toolArgs = asRecord(params.arguments)
            const result = await callTool(toolName, toolArgs)
            return isNotification ? undefined : { jsonrpc: '2.0', id, result }
          }
          default:
            return isNotification ? undefined : {
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Method not found: ${request.method}` },
            }
        }
      } catch (error) {
        if (isNotification) return undefined
        const message = error instanceof Error ? error.message : String(error)
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message },
        }
      }
    },
    async close(): Promise<void> {
      await adapter.close()
    },
  }
}

/** Parse CLI flags (`--dir`, `--mode`, `--backend`) for the MCP stdio server bin. */
export function parseMcpServerArgs(argv: string[]): HostAdapterConfig {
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

/** Run the MCP JSON-RPC 2.0 server over stdin/stdout (newline-delimited JSON). */
export async function runMcpStdioServer(argv: string[] = []): Promise<void> {
  const server = createMcpLedgerServer(parseMcpServerArgs(argv))
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      let req: JsonRpcRequest
      try {
        req = JSON.parse(trimmed) as JsonRpcRequest
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`)
        continue
      }
      const res = await server.handleRequest(req)
      if (res !== undefined) {
        process.stdout.write(`${JSON.stringify(res)}\n`)
      }
    }
  } finally {
    await server.close()
  }
}
