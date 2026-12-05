// RSS regression probe for SqliteLedgerStore.queryFacts().
//
// This is not a normal unit test: it seeds 10k facts and runs 200 full queries.
// Run it separately with --expose-gc:
//
//   node --expose-gc benchmark/latency/memory-check.ts
//
// Failure means the native/heap growth is back (observed before the fix:
// ~0.4 GB -> 7.8 GB, which killed the 10k invalidation benchmark).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { SqliteLedgerStore } from '../../src/store-sqlite.ts'
import type { FactInput } from '../../src/store.ts'

const SIZE = 10_000
const QUERIES = 200
const MAX_GROWTH_BYTES = 100 * 1024 * 1024

const gc = (globalThis as { gc?: () => void }).gc
if (gc === undefined) {
  console.error('memory-check: run with --expose-gc (RSS is not comparable without forced GC)')
  process.exit(1)
}
const rss = (): number => process.memoryUsage().rss
const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)}MB`

function seedFact(index: number): FactInput {
  return {
    kind: 'command_failed',
    scope: '/seed',
    fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: `memory-seed-${index}` }),
    claim: 'command exited 1 (bash)',
    evidence: [{ role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' }],
  }
}

const dir = mkdtempSync(join(tmpdir(), 'negledger-memory-'))
const store = new SqliteLedgerStore({ dir })
await store.open()
try {
  for (let index = 0; index < SIZE; index += 1) {
    await store.recordFact(seedFact(index), { operationId: randomUUID() })
  }
  gc()
  const baseline = rss()
  let peak = baseline
  for (let index = 0; index < QUERIES; index += 1) {
    await store.queryFacts()
    peak = Math.max(peak, rss())
    if ((index + 1) % 10 === 0) gc()
  }
  gc()
  const final = rss()
  const growth = final - baseline
  const peakGrowth = peak - baseline
  console.log(JSON.stringify({
    size: SIZE,
    queries: QUERIES,
    baseline: mb(baseline),
    peak: mb(peak),
    final: mb(final),
    growth: mb(growth),
    peakGrowth: mb(peakGrowth),
    limit: mb(MAX_GROWTH_BYTES),
    pass: growth <= MAX_GROWTH_BYTES,
  }, null, 2))
  if (growth > MAX_GROWTH_BYTES) {
    console.error(`memory-check FAILED: RSS grew ${mb(growth)} > ${mb(MAX_GROWTH_BYTES)}`)
    process.exitCode = 1
  }
} finally {
  await store.close()
  rmSync(dir, { recursive: true, force: true })
}
