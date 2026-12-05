/**
 * Differential tests for the fs/observed invalidation candidate index.
 *
 * The candidate store query must return exactly the facts a full table scan
 * would inspect for the same observation set, and the plugin must transition
 * exactly the same facts through either path.
 * @module dsh-negative-ledger/tests/precondition-index
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createLedgerPolicy } from '../src/plugin.ts'
import { witnessKey } from '../src/pure.ts'
import { JsonlLedgerStore } from '../src/store-jsonl.ts'
import { SqliteLedgerStore } from '../src/store-sqlite.ts'
import { openDatabase } from '../src/sqlite-driver.ts'
import type { FactInput, LedgerStore } from '../src/store.ts'

const CWD = '/ws'

function fileFact(claim: string, scope: string, path: string, witnessPath: string, version = 'v1'): FactInput {
  return {
    kind: 'file_missing',
    scope,
    fingerprint: JSON.stringify({ kind: 'file_missing', path }),
    claim,
    evidence: [
      { role: 'outcome', kind: 'error-code', code: 'FS_NOT_FOUND' },
      { role: 'precondition', kind: 'file-state', path: witnessPath, observed: 'present', version },
    ],
  }
}

function commandFact(claim: string, scope: string, witnessPath: string, version = 'v1'): FactInput {
  return {
    kind: 'command_failed',
    scope,
    fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: `seed ${claim}` }),
    claim,
    evidence: [
      { role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' },
      { role: 'precondition', kind: 'file-state', path: witnessPath, observed: 'present', version },
    ],
    retryCondition: { type: 'after', at: '2099-01-01T00:00:00.000Z' },
  }
}

function fullScanView(store: LedgerStore): LedgerStore {
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === 'queryFactsByPreconditionWitnesses') {
        return async () => target.queryFacts()
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

async function seed(store: LedgerStore): Promise<void> {
  const facts: FactInput[] = [
    fileFact('A', CWD, '/ws/a', '/ws/a'),
    commandFact('B', '/other', '/ws/b'),
    commandFact('C', CWD, '/ws/a'),
    fileFact('D', CWD, '/ws/c', '/ws/c'),
    fileFact('E', CWD, '/ws/d', '/ws/d'),
    fileFact('F', CWD, '/ws/e', '/ws/e'),
  ]
  let index = 0
  for (const fact of facts) {
    await store.recordFact(fact, { operationId: `seed-${index++}-${fact.claim}` })
  }
}

async function closeAndRemove(store: LedgerStore, dir: string): Promise<void> {
  await store.close()
  rmSync(dir, { recursive: true, force: true })
}

describe('fs/observed invalidation candidate index', () => {
  for (const backend of ['jsonl', 'sqlite'] as const) {
    it(`${backend}: candidate query matches a full scan and invalidates the same facts`, async () => {
      const dirA = mkdtempSync(join(tmpdir(), `negledger-cand-a-${backend}-`))
      const dirB = mkdtempSync(join(tmpdir(), `negledger-cand-b-${backend}-`))
      const storeA: LedgerStore = backend === 'sqlite'
        ? new SqliteLedgerStore({ dir: dirA })
        : new JsonlLedgerStore({ dir: dirA })
      const storeB: LedgerStore = backend === 'sqlite'
        ? new SqliteLedgerStore({ dir: dirB })
        : new JsonlLedgerStore({ dir: dirB })
      await storeA.open()
      await storeB.open()
      try {
        await seed(storeA)
        await seed(storeB)

        const keys = [
          'file-state:/ws/a',
          'file-state:/ws/b',
          'file-state:/ws/d',
          'file-state:/ws/unrelated',
        ]
        const candidateIds = (await storeA.queryFactsByPreconditionWitnesses(keys))
          .map(entry => entry.fact.claim)
          .sort()
        const fullIds = (await storeA.queryFacts())
          .filter(entry => entry.fact.evidence.some(witness =>
            witness.role === 'precondition' && keys.includes(witnessKey(witness))))
          .map(entry => entry.fact.claim)
          .sort()
        assert.deepEqual(candidateIds, fullIds)

        const candidatePolicy = createLedgerPolicy(storeA, { mode: 'warn' })
        const fullPolicy = createLedgerPolicy(fullScanView(storeB), { mode: 'warn' })
        for (const policy of [candidatePolicy, fullPolicy]) {
          await policy.observeFs({ displayPath: '/ws/a' }, { kind: 'present', version: 'v2' })
          await policy.observeFs({ displayPath: '/ws/b' }, { kind: 'present', version: 'v2' })
          await policy.observeFs({ displayPath: '/ws/d' }, { kind: 'present', version: 'v1' })
          await policy.observeFs({ displayPath: '/ws/unrelated' }, { kind: 'present', version: 'v2' })
          await policy.drain()
        }

        const candidateFacts = (await storeA.queryFacts())
          .map(entry => [entry.fact.claim, entry.fact.status] as const)
          .sort()
        const fullFacts = (await storeB.queryFacts())
          .map(entry => [entry.fact.claim, entry.fact.status] as const)
          .sort()
        assert.deepEqual(candidateFacts, fullFacts)
        assert.deepEqual(candidateFacts, [
          ['A', 'stale'],
          ['B', 'stale'],
          ['C', 'stale'],
          ['D', 'active'],
          ['E', 'active'],
          ['F', 'active'],
        ])
      } finally {
        await closeAndRemove(storeA, dirA)
        await closeAndRemove(storeB, dirB)
      }
    })
  }

describe('precondition index maintenance', () => {
  for (const backend of ['jsonl', 'sqlite'] as const) {
    it(`${backend}: reindexes a fact whose evidence precondition path changed`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `negledger-reindex-${backend}-`))
      const store: LedgerStore = backend === 'sqlite'
        ? new SqliteLedgerStore({ dir })
        : new JsonlLedgerStore({ dir })
      await store.open()
      try {
        const first = fileFact('moving', CWD, '/ws/moving', '/ws/a')
        await store.recordFact(first, { operationId: 'seed-1' })
        const second = fileFact('moving', CWD, '/ws/moving', '/ws/b')
        await store.recordFact(second, { operationId: 'seed-2' })
        assert.deepEqual(await store.queryFactsByPreconditionWitnesses(['file-state:/ws/a']), [])
        const current = await store.queryFactsByPreconditionWitnesses(['file-state:/ws/b'])
        assert.equal(current.length, 1)
        assert.equal(current[0]?.fact.claim, 'moving')
      } finally {
        await closeAndRemove(store, dir)
      }
    })
  }

  it('sqlite: indexes preconditions from imported v0 facts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'negledger-import-index-'))
    const store = new SqliteLedgerStore({ dir })
    await store.open()
    try {
      const source = join(dir, 'import.jsonl')
      writeFileSync(source, `${JSON.stringify({
        v: 1,
        fact: {
          id: 'imported-1',
          kind: 'file_missing',
          fingerprint: { kind: 'file_missing', path: '/ws/imported', cwd: CWD },
          claim: 'imported',
          evidence: [
            { role: 'outcome', kind: 'error-code', code: 'FS_NOT_FOUND' },
            { role: 'precondition', kind: 'file-state', path: '/ws/imported.txt', observed: 'present', version: 'v1' },
          ],
          status: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      })}\n`)
      await store.importJsonl(source)
      const candidates = await store.queryFactsByPreconditionWitnesses(['file-state:/ws/imported.txt'])
      assert.equal(candidates.length, 1)
      assert.equal(candidates[0]?.fact.claim, 'imported')
      const policy = createLedgerPolicy(store, { mode: 'warn' })
      await policy.observeFs({ displayPath: '/ws/imported.txt' }, { kind: 'present', version: 'v2' })
      await policy.drain()
      assert.equal((await store.queryFacts())[0]?.fact.status, 'stale')
    } finally {
      await closeAndRemove(store, dir)
    }
  })
})


describe('precondition index migration', () => {
  it('backfills indexed witnesses when an existing v1 database upgrades', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'negledger-index-migration-'))
    const first = new SqliteLedgerStore({ dir })
    await first.open()
    await first.recordFact(fileFact('legacy', CWD, '/ws/legacy', '/ws/legacy.txt'), { operationId: 'seed-1' })
    await first.close()

    // Simulate a database that predates migration v2.
    const db = openDatabase(join(dir, 'ledger.db'))
    db.exec('DROP TABLE fact_preconditions')
    db.exec('DELETE FROM schema_version WHERE version = 2')
    db.exec('PRAGMA user_version = 1')
    db.close()

    const upgraded = new SqliteLedgerStore({ dir })
    await upgraded.open()
    try {
      const candidates = await upgraded.queryFactsByPreconditionWitnesses(['file-state:/ws/legacy.txt'])
      assert.equal(candidates.length, 1)
      assert.equal(candidates[0]?.fact.claim, 'legacy')
    } finally {
      await upgraded.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})


describe('precondition index lease settlement', () => {
  it('sqlite: reindexes after a failed settlement updates the evidence version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'negledger-index-lease-'))
    const store = new SqliteLedgerStore({ dir })
    await store.open()
    try {
      const input = fileFact('leased', CWD, '/ws/leased', '/ws/a')
      const recorded = await store.recordFact(input, { operationId: 'seed-1' })
      const leaseId = 'lease-1'
      const owner = 'owner-1'
      const decision = await store.commitAttemptDecision({
        factId: recorded.fact.id,
        expectedRevision: recorded.revision,
        decision: 'verify-retry',
        meta: { operationId: 'op-lease' },
        leaseRequest: { leaseId, owner, ttlMs: 60_000 },
      })
      assert.equal(decision.kind, 'applied')
      const settled = await store.settleLease({
        kind: 'failed',
        leaseId,
        owner,
        fact: {
          ...input,
          evidence: [
            { role: 'outcome', kind: 'error-code', code: 'FS_NOT_FOUND' },
            { role: 'precondition', kind: 'file-state', path: '/ws/b', observed: 'present', version: 'v2' },
          ],
        },
        meta: { operationId: 'op-settle' },
      })
      assert.equal(settled, 'applied')
      assert.deepEqual(await store.queryFactsByPreconditionWitnesses(['file-state:/ws/a']), [])
      assert.equal((await store.queryFactsByPreconditionWitnesses(['file-state:/ws/b'])).length, 1)
    } finally {
      await closeAndRemove(store, dir)
    }
  })
})

})
