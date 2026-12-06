/**
 * Aggregate, privacy-preserving ledger statistics for the CLI.
 *
 * All counters are cumulative and keep the store's existing definitions:
 * `factsHit` counts facts with any saving, not events; duplicate failures are
 * observed repeats (including suppressed warnings); callsDenied is the only
 * "avoided dispatch" count. No token/cost estimate is derived.
 * @module dsh-negative-ledger/stats
 */

import { statSync } from 'node:fs'
import { join } from 'node:path'
import { healthJournalPath, readHealthJournal } from './health-journal.ts'
import type { HealthJournalSummary } from './health-journal.ts'
import type { LedgerStore } from './store.ts'
import type { FactKind, FactStatus, SavingsSummary } from './types.ts'

export interface KindStats {
  facts: number
  active: number
  stale: number
  resolved: number
  superseded: number
  ttlExpired: number
  hitFacts: number
  duplicateFailuresObserved: number
  warningsEmitted: number
  callsDenied: number
}

export interface LedgerStats {
  dir: string
  backend: 'sqlite' | 'jsonl'
  factsTotal: number
  statuses: Record<FactStatus, number>
  kinds: Record<FactKind, KindStats>
  ttlExpired: number
  factsHit: number
  duplicateFailuresObserved: number
  warningsEmitted: number
  callsDenied: number
  failOpen: HealthJournalSummary
  ledgerBytes: number
  healthBytes: number
  oldestAt?: string
  lastUpdatedAt?: string
}

export const FACT_KINDS: readonly FactKind[] = ['command_failed', 'file_missing', 'approach_rejected', 'api_unavailable']
export const FACT_STATUSES: readonly FactStatus[] = ['active', 'stale', 'resolved', 'superseded']

function emptyKind(): KindStats {
  return {
    facts: 0, active: 0, stale: 0, resolved: 0, superseded: 0,
    ttlExpired: 0, hitFacts: 0,
    duplicateFailuresObserved: 0, warningsEmitted: 0, callsDenied: 0,
  }
}

function fileBytes(path: string): number {
  try { return statSync(path).size } catch { return 0 }
}

function ledgerBytes(dir: string, backend: 'sqlite' | 'jsonl'): number {
  if (backend === 'jsonl') return fileBytes(join(dir, 'ledger.jsonl'))
  return fileBytes(join(dir, 'ledger.db'))
    + fileBytes(join(dir, 'ledger.db-wal'))
    + fileBytes(join(dir, 'ledger.db-shm'))
}

/** Collect cumulative stats from a store. Both adapters use the same fact/summary definitions. */
export async function collectLedgerStats(
  store: LedgerStore,
  dir: string,
  backend: 'sqlite' | 'jsonl',
  now = Date.now(),
): Promise<LedgerStats> {
  const entries = await store.queryFacts()
  const summary: SavingsSummary = await store.summarize()
  const statuses: Record<FactStatus, number> = { active: 0, stale: 0, resolved: 0, superseded: 0 }
  const kinds = Object.fromEntries(FACT_KINDS.map(kind => [kind, emptyKind()])) as Record<FactKind, KindStats>
  let ttlExpired = 0
  let oldestAt: string | undefined
  let lastUpdatedAt: string | undefined
  for (const entry of entries) {
    const fact = entry.fact
    statuses[fact.status] += 1
    const kind = kinds[fact.kind]
    kind.facts += 1
    kind[fact.status] += 1
    const expired = fact.status === 'active'
      && fact.retryCondition?.type === 'after'
      && Date.parse(fact.retryCondition.at) <= now
    if (expired) {
      ttlExpired += 1
      kind.ttlExpired += 1
    }
    const savings = fact.savings
    kind.duplicateFailuresObserved += savings.duplicateFailuresObserved
    kind.warningsEmitted += savings.warningsEmitted
    kind.callsDenied += savings.callsDenied
    if (savings.duplicateFailuresObserved + savings.warningsEmitted + savings.callsDenied > 0) kind.hitFacts += 1
    if (oldestAt === undefined || fact.createdAt < oldestAt) oldestAt = fact.createdAt
    if (lastUpdatedAt === undefined || fact.updatedAt > lastUpdatedAt) lastUpdatedAt = fact.updatedAt
  }
  const failOpen = readHealthJournal(healthJournalPath(dir))
  const stats: LedgerStats = {
    dir,
    backend,
    factsTotal: entries.length,
    statuses,
    kinds,
    ttlExpired,
    factsHit: summary.factsHit,
    duplicateFailuresObserved: summary.duplicateFailuresObserved,
    warningsEmitted: summary.warningsEmitted,
    callsDenied: summary.callsDenied,
    failOpen,
    ledgerBytes: ledgerBytes(dir, backend),
    healthBytes: failOpen.bytes,
  }
  if (oldestAt !== undefined) stats.oldestAt = oldestAt
  if (lastUpdatedAt !== undefined) stats.lastUpdatedAt = lastUpdatedAt
  return stats
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

/** Compact, human age: 45s / 12m / 3h 4m / 2d 3h. */
export function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}
