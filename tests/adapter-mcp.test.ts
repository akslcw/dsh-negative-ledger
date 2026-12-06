/**
 * MCP JSON-RPC 2.0 pull-fallback adapter tests (Tier 3).
 * @module dsh-negative-ledger/tests/adapter-mcp
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  MCP_CAPABILITIES,
  MCP_PROTOCOL_VERSION,
  createMcpLedgerServer,
} from '../src/adapters/mcp.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'negledger-mcp-'))
}

describe('MCP fallback adapter (Tier 3)', () => {
  it('handles initialize, notifications/initialized, ping, and tools/list', async () => {
    const dir = tempDir()
    const server = createMcpLedgerServer({ dir })
    try {
      assert.equal(MCP_CAPABILITIES.tier, 3)
      assert.equal(MCP_CAPABILITIES.fsObservation, 'pull-only')

      const init = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' })
      assert.equal(init?.id, 1)
      assert.equal((init?.result as { protocolVersion: string }).protocolVersion, MCP_PROTOCOL_VERSION)

      const notif = await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' })
      assert.equal(notif, undefined)

      const list = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      const tools = (list?.result as { tools: Array<{ name: string }> }).tools
      assert.deepEqual(
        tools.map(t => t.name),
        ['ledger_check', 'ledger_record_failure', 'ledger_record_success', 'ledger_observe_file', 'ledger_stats'],
      )
    } finally {
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports pull-model record_failure -> check (deny) -> record_success -> check (allow) and stats', async () => {
    const dir = tempDir()
    const server = createMcpLedgerServer({ dir })
    try {
      const check1 = await server.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ledger_check', arguments: { tool: 'bash', arguments: { command: 'npm run build' }, cwd: '/repo' } },
      })
      assert.equal((check1?.result as { structuredContent: { decision: string } }).structuredContent.decision, 'allow')

      await server.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ledger_record_failure',
          arguments: { tool: 'bash', arguments: { command: 'npm run build' }, cwd: '/repo', callId: 'm1', exitCode: 1 },
        },
      })

      const check2 = await server.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'ledger_check', arguments: { tool: 'bash', arguments: { command: 'npm run build' }, cwd: '/repo' } },
      })
      assert.equal((check2?.result as { structuredContent: { decision: string } }).structuredContent.decision, 'deny')

      await server.handleRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'ledger_record_success', arguments: { tool: 'bash', arguments: { command: 'npm run build' }, cwd: '/repo', callId: 'm2' } },
      })

      const check3 = await server.handleRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'ledger_check', arguments: { tool: 'bash', arguments: { command: 'npm run build' }, cwd: '/repo' } },
      })
      assert.equal((check3?.result as { structuredContent: { decision: string } }).structuredContent.decision, 'allow')

      const stats = await server.handleRequest({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'ledger_stats', arguments: {} },
      })
      const sc = (stats?.result as { structuredContent: { factsTotal: number; callsDenied: number } }).structuredContent
      assert.equal(sc.factsTotal, 1)
      assert.equal(sc.callsDenied, 1)
    } finally {
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('invalidates file_missing via ledger_observe_file', async () => {
    const dir = tempDir()
    const work = tempDir()
    const target = join(work, 'doc.txt')
    const server = createMcpLedgerServer({ dir })
    try {
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ledger_observe_file', arguments: { path: target, cwd: work } },
      })
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ledger_record_failure',
          arguments: { tool: 'read', arguments: { path: target }, cwd: work, callId: 'r1', errorCode: 'ENOENT' },
        },
      })

      const denied = await server.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'ledger_check', arguments: { tool: 'read', arguments: { path: target }, cwd: work } },
      })
      assert.equal((denied?.result as { structuredContent: { decision: string } }).structuredContent.decision, 'deny')

      writeFileSync(target, 'now present\n')
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'ledger_observe_file', arguments: { path: target, cwd: work } },
      })

      const allowed = await server.handleRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'ledger_check', arguments: { tool: 'read', arguments: { path: target }, cwd: work } },
      })
      assert.equal((allowed?.result as { structuredContent: { decision: string } }).structuredContent.decision, 'allow')
    } finally {
      await server.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })
})
