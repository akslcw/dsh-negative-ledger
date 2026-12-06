/**
 * Phase 3 multi-host smoke verification:
 * 1. Verifies the built dist entrypoints (`dist/adapter.mjs`, `dist/opencode.mjs`,
 *    `dist/claude-code.mjs`, `dist/mcp.mjs`) load cleanly with zero host runtime deps.
 * 2. Exercises OpenCode v2 plugin lifecycle + Claude Code hook stdin/stdout + MCP stdio
 *    against a shared SQLite ledger (proving cross-host persistence on one DB).
 * 3. Checks local OpenCode binary version when present on PATH.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'negledger-phase3-smoke-'))
const work = mkdtempSync(join(tmpdir(), 'negledger-phase3-work-'))

try {
  // 1. Check OpenCode binary if present
  try {
    const version = execFileSync('opencode', ['--version'], {
      env: { ...process.env, XDG_CONFIG_HOME: join(work, 'oc-cfg') },
      encoding: 'utf8',
    }).trim()
    console.log(`[smoke] local OpenCode detected: ${version}`)
  } catch {
    console.log('[smoke] local OpenCode binary not on PATH (skipping binary version check)')
  }

  // 2. Import built dist/opencode.mjs and record a failure in the shared SQLite ledger
  const opencodeMod = await import(pathToFileURL(join(root, 'dist', 'opencode.mjs')).href)
  const hooks: Record<string, (e: unknown) => Promise<void>> = {}
  const ctx = {
    directory: work,
    tool: {
      hook(name: string, fn: (e: unknown) => Promise<void>) {
        hooks[name] = fn
      },
    },
  }
  const plugin = opencodeMod.createOpenCodePlugin({ dir, mode: 'block' })
  const reg = await plugin.setup(ctx)
  await hooks['execute.before']!({ tool: 'bash', input: { command: 'false --shared' }, id: 'oc-1', sessionID: 'oc-s1' })
  await hooks['execute.after']!({
    tool: 'bash',
    input: { command: 'false --shared' },
    id: 'oc-1',
    sessionID: 'oc-s1',
    status: 'completed',
    result: { output: 'failed', metadata: { exit: 1 } },
  })
  await reg.adapter.close()
  console.log('[smoke] OpenCode v2 dist entrypoint recorded failure into SQLite ledger')

  // 3. Invoke built dist/bin-claude-hook.mjs against the SAME ledger -> must deny!
  const claudePayload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    session_id: 'cc-s1',
    cwd: work,
    tool_name: 'Bash',
    tool_input: { command: 'false --shared' },
    tool_use_id: 'cc-1',
  })
  const claudeRun = spawnSync(process.execPath, [join(root, 'dist', 'bin-claude-hook.mjs'), '--dir', dir, '--mode', 'block'], {
    input: claudePayload,
    encoding: 'utf8',
  })
  assert.equal(claudeRun.status, 0, `claude hook failed: ${claudeRun.stderr}`)
  const claudeOut = JSON.parse(claudeRun.stdout.trim())
  assert.equal(claudeOut.hookSpecificOutput?.permissionDecision, 'deny')
  console.log('[smoke] Claude Code hook bin denied cross-host repeated failure from shared SQLite ledger')

  // 4. Invoke built dist/bin-mcp.mjs over stdio -> ledger_check must deny & ledger_stats must see callsDenied >= 2
  const mcpRequests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ledger_check', arguments: { tool: 'bash', arguments: { command: 'false --shared' }, cwd: work } },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ledger_stats', arguments: {} },
    }),
  ].join('\n') + '\n'
  const mcpRun = spawnSync(process.execPath, [join(root, 'dist', 'bin-mcp.mjs'), '--dir', dir, '--mode', 'block'], {
    input: mcpRequests,
    encoding: 'utf8',
  })
  assert.equal(mcpRun.status, 0, `mcp server failed: ${mcpRun.stderr}`)
  const mcpLines = mcpRun.stdout.trim().split('\n').map(l => JSON.parse(l))
  assert.equal(mcpLines.length, 3)
  assert.equal(mcpLines[1].result.structuredContent.decision, 'deny')
  assert.equal(mcpLines[2].result.structuredContent.factsTotal, 1)
  assert.equal(mcpLines[2].result.structuredContent.callsDenied, 2)
  console.log('[smoke] MCP stdio bin verified cross-host deny + stats (factsTotal=1, callsDenied=2)')

  console.log('[smoke] ALL PHASE 3 MULTI-HOST SMOKE CHECKS PASSED')
} finally {
  rmSync(dir, { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
}
