/**
 * Antigravity hooks.json adapter tests (PreToolUse, PostToolUse).
 * @module dsh-negative-ledger/tests/adapter-antigravity
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  ANTIGRAVITY_CAPABILITIES,
  antigravityHooksSnippet,
  handleAntigravityHookPayload,
} from '../src/adapters/antigravity.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'negledger-agy-'))
}

describe('Antigravity hooks.json adapter', () => {
  it('declares Tier 2 capabilities and generates a hooks.json snippet', () => {
    assert.equal(ANTIGRAVITY_CAPABILITIES.host, 'antigravity')
    assert.equal(ANTIGRAVITY_CAPABILITIES.tier, 2)
    const snippet = antigravityHooksSnippet({ dir: '.ledger', mode: 'block' }) as Record<string, unknown>
    assert.ok(snippet['negative-ledger'])
  })

  it('denies repeated failed run_command on PreToolUse with { decision: "deny", reason }', async () => {
    const dir = tempDir()
    try {
      const cfg = { dir, mode: 'block' as const }
      const pre1 = await handleAntigravityHookPayload({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        cwd: '/repo',
        toolCall: { id: 'tc_1', name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/repo' } },
      }, cfg)
      assert.deepEqual(pre1, { decision: 'ask' })

      const post1 = await handleAntigravityHookPayload({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        cwd: '/repo',
        toolCall: { id: 'tc_1', name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/repo' } },
        error: 'exit status 1',
      }, cfg)
      // Must never emit overwriteResult
      assert.deepEqual(post1, {})

      const pre2 = await handleAntigravityHookPayload({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        cwd: '/repo',
        toolCall: { id: 'tc_2', name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/repo' } },
      }, cfg)
      assert.equal(pre2.decision, 'deny')
      assert.ok((pre2.reason ?? '').length > 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('invalidates file_missing when Antigravity write_file creates the missing file', async () => {
    const dir = tempDir()
    const work = tempDir()
    const target = join(work, 'missing.txt')
    try {
      const cfg = { dir, mode: 'block' as const }
      await handleAntigravityHookPayload({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        cwd: work,
        toolCall: { id: 'r1', name: 'read_file', args: { Path: target } },
        error: 'ENOENT: no such file or directory',
      }, cfg)

      const denied = await handleAntigravityHookPayload({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        cwd: work,
        toolCall: { id: 'r2', name: 'read_file', args: { Path: target } },
      }, cfg)
      assert.equal(denied.decision, 'deny')

      writeFileSync(target, 'created\n')
      await handleAntigravityHookPayload({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        cwd: work,
        toolCall: { id: 'w1', name: 'write_file', args: { Path: target } },
      }, cfg)

      const allowed = await handleAntigravityHookPayload({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        cwd: work,
        toolCall: { id: 'r3', name: 'read_file', args: { Path: target } },
      }, cfg)
      assert.deepEqual(allowed, { decision: 'ask' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })
})
