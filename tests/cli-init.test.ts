/**
 * Tests for `dsh-negative-ledger init` across Claude Code, OpenCode, Antigravity, and MCP.
 * @module dsh-negative-ledger/tests/cli-init
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { runInit } from '../src/init.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'negledger-init-'))
}

describe('runInit', () => {
  it('merges Claude Code hooks idempotently without clobbering existing hooks', () => {
    const work = tempDir()
    const home = tempDir()
    try {
      const settingsPath = join(work, '.claude', 'settings.json')
      runInit({ target: 'claude', cwd: work, homeDir: home, mode: 'warn' })
      // Add a pre-existing user hook and re-run init
      const first = JSON.parse(readFileSync(settingsPath, 'utf8'))
      first.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-hook' }] })
      writeFileSync(settingsPath, JSON.stringify(first))

      runInit({ target: 'claude', cwd: work, homeDir: home, mode: 'block' })
      const second = JSON.parse(readFileSync(settingsPath, 'utf8'))
      assert.equal(second.hooks.PreToolUse.length, 2)
      assert.equal(second.hooks.PreToolUse[0].hooks[0].command, 'echo user-hook')
      assert.ok(second.hooks.PreToolUse[1].hooks[0].command.includes('--mode block'))
    } finally {
      rmSync(work, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('writes OpenCode plugin file', () => {
    const work = tempDir()
    const home = tempDir()
    try {
      const res = runInit({ target: 'opencode', cwd: work, homeDir: home, mode: 'warn', dir: '.ledger' })
      assert.equal(existsSync(res.filePath), true)
      const content = readFileSync(res.filePath, 'utf8')
      assert.ok(content.includes("createOpenCodePlugin"))
      assert.ok(content.includes('"@akslcw/dsh-negative-ledger/opencode"') || content.includes("'@akslcw/dsh-negative-ledger/opencode'"))
    } finally {
      rmSync(work, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('merges Antigravity hooks.json and global mcp_config.json', () => {
    const work = tempDir()
    const home = tempDir()
    try {
      const agy = runInit({ target: 'antigravity', cwd: work, homeDir: home, global: true, mode: 'block' })
      const hooks = JSON.parse(readFileSync(agy.filePath, 'utf8'))
      assert.ok(hooks['negative-ledger'].PreToolUse)
      assert.ok(hooks['negative-ledger'].PostToolUse)

      const mcp = runInit({ target: 'mcp', cwd: work, homeDir: home, global: true, mode: 'block' })
      const mcpCfg = JSON.parse(readFileSync(mcp.filePath, 'utf8'))
      assert.ok(mcpCfg.mcpServers['negative-ledger'])
    } finally {
      rmSync(work, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })
})
