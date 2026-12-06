/**
 * Claude Code hooks adapter tests (PreToolUse, PostToolUse, PostToolUseFailure).
 * @module dsh-negative-ledger/tests/adapter-claude-code
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  CLAUDE_CODE_CAPABILITIES,
  claudeSettingsSnippet,
  handleClaudeHookPayload,
} from '../src/adapters/claude-code.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'negledger-claude-'))
}

describe('Claude Code hooks adapter', () => {
  it('declares Tier 2 capabilities and generates a valid settings.json snippet', () => {
    assert.equal(CLAUDE_CODE_CAPABILITIES.host, 'claude-code')
    assert.equal(CLAUDE_CODE_CAPABILITIES.tier, 2)
    const snippet = claudeSettingsSnippet({ dir: '.ledger', mode: 'block' }) as { hooks: Record<string, unknown> }
    assert.ok(snippet.hooks.PreToolUse)
    assert.ok(snippet.hooks.PostToolUse)
    assert.ok(snippet.hooks.PostToolUseFailure)
  })

  it('denies repeated failed Bash command on PreToolUse with hookSpecificOutput', async () => {
    const dir = tempDir()
    try {
      const cfg = { dir, mode: 'block' as const }
      const pre1 = await handleClaudeHookPayload({
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'pytest -q' },
        tool_use_id: 'tu_1',
      }, cfg)
      assert.deepEqual(pre1, {})

      await handleClaudeHookPayload({
        hook_event_name: 'PostToolUseFailure',
        session_id: 's1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'pytest -q' },
        tool_use_id: 'tu_1',
        error: 'Command exited with code 1',
      }, cfg)

      const pre2 = await handleClaudeHookPayload({
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'pytest -q' },
        tool_use_id: 'tu_2',
      }, cfg)
      assert.equal(pre2.hookSpecificOutput?.hookEventName, 'PreToolUse')
      assert.equal(pre2.hookSpecificOutput?.permissionDecision, 'deny')
      assert.ok((pre2.hookSpecificOutput?.permissionDecisionReason ?? '').length > 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('emits additionalContext on repeated failure in warn mode', async () => {
    const dir = tempDir()
    try {
      const cfg = { dir, mode: 'warn' as const, warningRepeatAfterMs: 0 }
      await handleClaudeHookPayload({
        hook_event_name: 'PostToolUseFailure',
        session_id: 's1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'npm run lint' },
        tool_use_id: 'tu_1',
        error: 'exit code 1',
      }, cfg)

      const repeat = await handleClaudeHookPayload({
        hook_event_name: 'PostToolUseFailure',
        session_id: 's1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'npm run lint' },
        tool_use_id: 'tu_2',
        error: 'exit code 1',
      }, cfg)
      assert.equal(repeat.hookSpecificOutput?.hookEventName, 'PostToolUseFailure')
      assert.ok((repeat.hookSpecificOutput?.additionalContext ?? '').length > 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('invalidates file_missing when Claude Write tool creates the missing file', async () => {
    const dir = tempDir()
    const work = tempDir()
    const target = join(work, 'new-file.md')
    try {
      const cfg = { dir, mode: 'block' as const }
      await handleClaudeHookPayload({
        hook_event_name: 'PostToolUseFailure',
        session_id: 's1',
        cwd: work,
        tool_name: 'Read',
        tool_input: { file_path: target },
        tool_use_id: 'r1',
        error: 'ENOENT: no such file or directory',
      }, cfg)

      const blocked = await handleClaudeHookPayload({
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        cwd: work,
        tool_name: 'Read',
        tool_input: { file_path: target },
        tool_use_id: 'r2',
      }, cfg)
      assert.equal(blocked.hookSpecificOutput?.permissionDecision, 'deny')

      // Simulate Write tool creating the file
      writeFileSync(target, '# created\n')
      await handleClaudeHookPayload({
        hook_event_name: 'PostToolUse',
        session_id: 's1',
        cwd: work,
        tool_name: 'Write',
        tool_input: { file_path: target },
        tool_use_id: 'w1',
        tool_response: { ok: true },
      }, cfg)

      const allowed = await handleClaudeHookPayload({
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        cwd: work,
        tool_name: 'Read',
        tool_input: { file_path: target },
        tool_use_id: 'r3',
      }, cfg)
      assert.deepEqual(allowed, {})
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('does not record user-interrupted tool calls', async () => {
    const dir = tempDir()
    try {
      const cfg = { dir, mode: 'block' as const }
      await handleClaudeHookPayload({
        hook_event_name: 'PostToolUseFailure',
        session_id: 's1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'sleep 10' },
        tool_use_id: 'tu_int',
        error: 'Interrupted by user',
        is_interrupt: true,
      }, cfg)

      const next = await handleClaudeHookPayload({
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'sleep 10' },
        tool_use_id: 'tu_next',
      }, cfg)
      assert.deepEqual(next, {})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
