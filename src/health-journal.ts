/**
 * Best-effort, append-only health journal for fail-open events.
 *
 * The store may be the broken component, so this file deliberately carries
 * only a category and a timestamp — never an error message, path, command, or
 * endpoint. It is written only on startup failure / fail-open / circuit-open,
 * never on the normal pre/post path, and every write is swallowed.
 * @module dsh-negative-ledger/health-journal
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const HEALTH_EVENT_CATEGORIES = [
  'pre',
  'post',
  'observe',
  'timeout',
  'unavailable',
  'startup',
  'circuit',
] as const

export type HealthEventCategory = typeof HEALTH_EVENT_CATEGORIES[number]

export interface HealthJournalSummary {
  /** Whether the journal file exists (an empty journal is still "present"). */
  present: boolean
  /** Valid v1 event lines only. Malformed lines are ignored. */
  events: number
  byCategory: Record<HealthEventCategory, number>
  /** ISO timestamp of the newest valid event. */
  lastAt?: string
  /** File size in bytes, when present. */
  bytes: number
}

export function healthJournalPath(dir: string): string {
  return join(dir, 'health.jsonl')
}

const ZERO_COUNTS = (): Record<HealthEventCategory, number> => ({
  pre: 0,
  post: 0,
  observe: 0,
  timeout: 0,
  unavailable: 0,
  startup: 0,
  circuit: 0,
})

function isCategory(value: unknown): value is HealthEventCategory {
  return typeof value === 'string' && (HEALTH_EVENT_CATEGORIES as readonly string[]).includes(value)
}

/** Append one event. Never throws: a read-only or missing directory loses the event. */
export function appendHealthEvent(path: string, category: HealthEventCategory, at = new Date().toISOString()): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    appendFileSync(path, `${JSON.stringify({ v: 1, at, category })}\n`, { mode: 0o600 })
  } catch {
    // Best effort: the ledger directory itself may be the failure.
  }
}

/** Read and aggregate the journal. Missing file => present:false, not "zero events". */
export function readHealthJournal(path: string): HealthJournalSummary {
  const byCategory = ZERO_COUNTS()
  if (!existsSync(path)) return { present: false, events: 0, byCategory, bytes: 0 }
  let bytes = 0
  try { bytes = statSync(path).size } catch { /* keep zero */ }
  let events = 0
  let lastAt: string | undefined
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch { continue }
      if (typeof parsed !== 'object' || parsed === null) continue
      const record = parsed as Record<string, unknown>
      if (record.v !== 1 || !isCategory(record.category) || typeof record.at !== 'string') continue
      if (Number.isNaN(Date.parse(record.at))) continue
      events += 1
      byCategory[record.category] += 1
      if (lastAt === undefined || record.at > lastAt) lastAt = record.at
    }
  } catch {
    // A read error is reported as "present with no readable events".
  }
  const summary: HealthJournalSummary = { present: true, events, byCategory, bytes }
  if (lastAt !== undefined) summary.lastAt = lastAt
  return summary
}
