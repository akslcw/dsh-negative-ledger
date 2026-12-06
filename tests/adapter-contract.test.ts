/**
 * Adapter Contract v1 tests: verifies all five frozen surfaces
 * (pre-execute, post-execute, file-state observation, session/agent identity,
 * and capability tiers) plus fail-open & kill-switch guarantees.
 * @module dsh-negative-ledger/tests/adapter-contract
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  ADAPTER_CONTRACT_VERSION,
  canonicalToolName,
  createHostLedgerAdapter,
  normalizeErrorCode,
  normalizeToolArguments,
} from '../src/adapter.ts'
import type { HostCapabilities } from '../src/adapter.ts'

const TEST_CAPS: HostCapabilities = {
  contractVersion: ADAPTER_CONTRACT_VERSION,
  host: 'test-host',
  tier: 2,
  preExecuteDeny: true,
  postExecutePush: true,
  fsObservation: 'stat-synthesized',
  advisoryChannel: 'result-augmentation',
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'negledger-adapter-'))
}

describe('Adapter Contract v1 helpers', () => {
  it('maps host tool names and arguments to canonical shapes', () => {
    assert.equal(canonicalToolName('Bash'), 'bash')
    assert.equal(canonicalToolName('Read'), 'read')
    assert.equal(canonicalToolName('file_read'), 'read')
    assert.equal(canonicalToolName('custom_shell', { custom_shell: 'bash' }), 'bash')

    assert.deepEqual(
      normalizeToolArguments('read', { file_path: 'src/app.ts' }),
      { file_path: 'src/app.ts', path: 'src/app.ts' },
    )
    assert.deepEqual(
      normalizeToolArguments('bash', { cmd: 'npm test' }, '/repo'),
      { cmd: 'npm test', command: 'npm test', workdir: '/repo' },
    )
  })

  it('normalizes ENOENT and permission errors to DSH error codes', () => {
    assert.equal(normalizeErrorCode('ENOENT'), 'FS_NOT_FOUND')
    assert.equal(normalizeErrorCode(undefined, 'Error: ENOENT: no such file or directory'), 'FS_NOT_FOUND')
    assert.equal(normalizeErrorCode('EACCES'), 'FS_PERMISSION_DENIED')
  })
})

describe('createHostLedgerAdapter (five surfaces)', () => {
  it('records a failed command, denies repeat in block mode, and resolves on success', async () => {
    const dir = tempDir()
    const adapter = createHostLedgerAdapter(TEST_CAPS, { dir, mode: 'block' })
    try {
      const call = {
        toolName: 'Bash',
        arguments: { command: 'false --strict', cwd: '/repo' },
        callId: 'c1',
        identity: { sessionId: 'sess-1', agentId: 'main', cwd: '/repo' },
      }
      assert.equal((await adapter.onPreExecute(call)).kind, 'allow')
      await adapter.onPostExecute({ call, isError: false, exitCode: 1, outputText: 'boom' })

      const second = { ...call, callId: 'c2' }
      const decision = await adapter.onPreExecute(second)
      assert.equal(decision.kind, 'deny')
      if (decision.kind === 'deny') {
        assert.ok(decision.reason.length > 0)
      }
    } finally {
      await adapter.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('invalidates file_missing automatically via observePathWithStat when file is created', async () => {
    const dir = tempDir()
    const work = tempDir()
    const target = join(work, 'missing.txt')
    const adapter = createHostLedgerAdapter(TEST_CAPS, { dir, mode: 'block' })
    try {
      const call = {
        toolName: 'Read',
        arguments: { file_path: target },
        callId: 'r1',
        identity: { sessionId: 'sess-1', cwd: work },
      }
      assert.equal((await adapter.onPreExecute(call)).kind, 'allow')
      const absent = await adapter.observePathWithStat(target, { cwd: work, via: 'r1' })
      assert.equal(absent.kind, 'absent')
      await adapter.onPostExecute({
        call,
        isError: true,
        errorCode: 'ENOENT',
        errorMessage: 'ENOENT: no such file or directory',
      })

      // Repeat read while absent -> denied
      const denied = await adapter.onPreExecute({ ...call, callId: 'r2' })
      assert.equal(denied.kind, 'deny')

      // Create the file and stat-observe -> stale-allow
      writeFileSync(target, 'hello world\n')
      const present = await adapter.observePathWithStat(target, { cwd: work, via: 'w1' })
      assert.equal(present.kind, 'present')
      await adapter.drain()

      const allowed = await adapter.onPreExecute({ ...call, callId: 'r3' })
      assert.equal(allowed.kind, 'allow')
    } finally {
      await adapter.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('stabilizes string sessionId for warning deduplication and isolates separate sessions', async () => {
    const dir = tempDir()
    const adapter = createHostLedgerAdapter(TEST_CAPS, { dir, mode: 'warn', warningRepeatAfterMs: 60_000 })
    try {
      const base = {
        toolName: 'bash',
        arguments: { command: 'exit 2' },
        identity: { sessionId: 'sess-A', cwd: '/repo' },
      }
      await adapter.onPreExecute({ ...base, callId: 'c1' })
      await adapter.onPostExecute({ call: { ...base, callId: 'c1' }, isError: false, exitCode: 2 })

      // First repeat in sess-A -> emits advisory
      await adapter.onPreExecute({ ...base, callId: 'c2' })
      const firstRepeat = await adapter.onPostExecute({ call: { ...base, callId: 'c2' }, isError: false, exitCode: 2 })
      assert.equal(firstRepeat.advisories.length, 1)

      // Second repeat in sess-A within dedup window -> suppressed
      await adapter.onPreExecute({ ...base, callId: 'c3' })
      const secondRepeat = await adapter.onPostExecute({ call: { ...base, callId: 'c3' }, isError: false, exitCode: 2 })
      assert.equal(secondRepeat.advisories.length, 0)

      // Different session sess-B -> gets its own advisory
      const otherSess = { ...base, callId: 'c4', identity: { sessionId: 'sess-B', cwd: '/repo' } }
      await adapter.onPreExecute(otherSess)
      const otherRepeat = await adapter.onPostExecute({ call: otherSess, isError: false, exitCode: 2 })
      assert.equal(otherRepeat.advisories.length, 1)
    } finally {
      await adapter.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bypasses cleanly when enabled:false', async () => {
    const dir = tempDir()
    const adapter = createHostLedgerAdapter(TEST_CAPS, { dir, enabled: false, mode: 'block' })
    try {
      assert.equal(adapter.health().enabled, false)
      assert.equal(adapter.health().disabledBy, 'config')
      assert.equal(adapter.store(), undefined)
      const call = {
        toolName: 'bash',
        arguments: { command: 'exit 1' },
        callId: 'c1',
        identity: { sessionId: 's1', cwd: '/repo' },
      }
      assert.equal((await adapter.onPreExecute(call)).kind, 'allow')
      assert.deepEqual(await adapter.onPostExecute({ call, isError: false, exitCode: 1 }), { advisories: [] })
    } finally {
      await adapter.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
