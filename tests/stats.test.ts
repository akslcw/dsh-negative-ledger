/**
 * Stats visibility: aggregate CLI output, privacy flags, fail-open journal,
 * empty-ledger UX, and JSONL/SQLite parity.
 * @module dsh-negative-ledger/tests/stats
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { runCli } from '../src/cli.ts'
import { createLedgerPolicy } from '../src/plugin.ts'
import type { ExecLike } from '../src/plugin.ts'
import { appendHealthEvent, healthJournalPath, readHealthJournal } from '../src/health-journal.ts'
import { collectLedgerStats } from '../src/stats.ts'
import { JsonlLedgerStore } from '../src/store-jsonl.ts'
import { SqliteLedgerStore } from '../src/store-sqlite.ts'
import type { FactInput, LedgerStore } from '../src/store.ts'

const CWD = '/ws'

function tempDir(prefix = 'negledger-stats-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function exec(command = 'npm test', callId = 'call-1'): ExecLike {
  return { name: 'bash', arguments: { command }, callId, agent: { session: { header: { cwd: CWD } } } }
}

function commandFact(command: string, after?: string): FactInput {
  return {
    kind: 'command_failed',
    scope: CWD,
    fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: command }),
    claim: `command failed: ${command}`,
    evidence: [{ role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' }],
    ...(after === undefined ? {} : { retryCondition: { type: 'after' as const, at: after } }),
  }
}

function fileFact(path: string): FactInput {
  return {
    kind: 'file_missing',
    scope: CWD,
    fingerprint: JSON.stringify({ kind: 'file_missing', path }),
    claim: `file does not exist: ${path}`,
    evidence: [{ role: 'outcome', kind: 'error-code', code: 'FS_NOT_FOUND' }],
  }
}

async function seed(store: LedgerStore): Promise<void> {
  const command = await store.recordFact(commandFact('npm test', '2000-01-01T00:00:00.000Z'), { operationId: 'seed-command' })
  const file = await store.recordFact(fileFact('/ws/missing.txt'), { operationId: 'seed-file' })
  await store.commitAttemptDecision({
    factId: command.fact.id, expectedRevision: command.revision, decision: 'deny', meta: { operationId: 'deny-command' },
  })
  await store.commitAttemptDecision({
    factId: file.fact.id, expectedRevision: file.revision, decision: 'observe-warn', meta: { operationId: 'warn-file' },
  })
}

async function fixture(backend: 'jsonl' | 'sqlite') {
  const dir = tempDir(`negledger-stats-${backend}-`)
  const store: LedgerStore = backend === 'sqlite' ? new SqliteLedgerStore({ dir }) : new JsonlLedgerStore({ dir })
  await store.open()
  return { dir, store, backend }
}

describe('ledger stats aggregate', () => {
  it('prints a human sentence for an empty ledger without a wall of zeros', async () => {
    const dir = tempDir()
    try {
      const result = await runCli(['--dir', dir, 'stats'])
      const text = result.lines.join('\n')
      assert.equal(result.code, 0)
      assert.ok(text.includes('No negative facts yet'))
      assert.ok(!text.includes('facts: 0'))
      assert.ok(!text.includes('duplicate failures'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults to aggregates and hides claims; --details and --facts are explicit', async () => {
    const f = await fixture('jsonl')
    try {
      await seed(f.store)
      const plain = await runCli(['--dir', f.dir, 'stats'])
      const text = plain.lines.join('\n')
      assert.equal(plain.code, 0)
      assert.ok(text.includes('facts: 2 (active 2, stale 0, resolved 0, superseded 0; ttl-expired 1)'))
      assert.ok(text.includes('command_failed 1 · file_missing 1'))
      assert.ok(text.includes('hit facts: 2'))
      assert.ok(text.includes('repeated failures observed: 1'))
      assert.ok(text.includes('warnings emitted: 1'))
      assert.ok(text.includes('dispatches avoided: 1'))
      assert.ok(!text.includes('command failed: npm test'))
      assert.ok(!text.includes('/ws/missing.txt'))
      assert.ok(text.includes('fail-open: not recorded'))

      const details = await runCli(['--dir', f.dir, 'stats', '--details'])
      const detailText = details.lines.join('\n')
      assert.ok(detailText.includes('by kind:'))
      assert.ok(detailText.includes('command_failed: facts 1'))
      assert.ok(detailText.includes('ttl-expired 1'))
      assert.ok(!detailText.includes('command failed: npm test'))

      const facts = await runCli(['--dir', f.dir, 'stats', '--facts'])
      const factsText = facts.lines.join('\n')
      assert.ok(factsText.includes('command failed: npm test'))
      assert.ok(factsText.includes('file does not exist: /ws/missing.txt'))
    } finally {
      await f.store.close()
      rmSync(f.dir, { recursive: true, force: true })
    }
  })

  it('aggregates JSONL and SQLite identically for the same logical ledger', async () => {
    const jsonl = await fixture('jsonl')
    const sqlite = await fixture('sqlite')
    try {
      await seed(jsonl.store)
      await seed(sqlite.store)
      const a = await collectLedgerStats(jsonl.store, jsonl.dir, 'jsonl')
      const b = await collectLedgerStats(sqlite.store, sqlite.dir, 'sqlite')
      const pick = (s: typeof a) => ({
        factsTotal: s.factsTotal, statuses: s.statuses, kinds: s.kinds, ttlExpired: s.ttlExpired,
        factsHit: s.factsHit, duplicateFailuresObserved: s.duplicateFailuresObserved,
        warningsEmitted: s.warningsEmitted, callsDenied: s.callsDenied,
      })
      assert.deepEqual(pick(a), pick(b))
    } finally {
      await jsonl.store.close()
      await sqlite.store.close()
      rmSync(jsonl.dir, { recursive: true, force: true })
      rmSync(sqlite.dir, { recursive: true, force: true })
    }
  })

  it('reads and displays the fail-open journal; absent journal is not zero', async () => {
    const dir = tempDir()
    try {
      const result = await runCli(['--dir', dir, 'stats'])
      assert.ok(result.lines.join('\n').includes('No negative facts yet'))
      appendHealthEvent(healthJournalPath(dir), 'pre')
      appendHealthEvent(healthJournalPath(dir), 'timeout')
      appendHealthEvent(healthJournalPath(dir), 'circuit')
      const withJournal = await runCli(['--dir', dir, 'stats'])
      const text = withJournal.lines.join('\n')
      assert.ok(text.includes('fail-open: 3 recorded'))
      assert.ok(text.includes('pre 1'))
      assert.ok(text.includes('timeout 1'))
      assert.ok(text.includes('circuit 1'))
      assert.ok(text.includes('health journal:'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes a fail-open journal event from the policy boundary', async () => {
    const dir = tempDir()
    const store = new JsonlLedgerStore({ dir })
    try {
      const path = healthJournalPath(dir)
      const policy = createLedgerPolicy(store, { mode: 'block', failOpenTimeoutMs: 20 }, { healthJournalPath: path })
      const throwing = new Proxy(store, {
        get(target, property, receiver) {
          if (property === 'getFact') return async () => { throw new Error('boom-journal') }
          const value = Reflect.get(target, property, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const throwingPolicy = createLedgerPolicy(throwing, { mode: 'block', failOpenTimeoutMs: 20 }, { healthJournalPath: path })
      assert.equal(await throwingPolicy.preExecute(exec()), undefined)
      assert.equal(readHealthJournal(path).byCategory.pre, 1)
      assert.equal((await runCli(['--dir', dir, 'stats'])).lines.join('\n').includes('fail-open: 1 recorded'), true)
      await policy.drain()
    } finally {
      await store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects detail flags outside stats', async () => {
    const result = await runCli(['--details', 'list'])
    assert.equal(result.code, 1)
    assert.ok(result.lines[0]?.includes('only valid with stats'))
  })
})
