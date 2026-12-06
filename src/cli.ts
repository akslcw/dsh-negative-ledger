/**
 * Zero-dependency CLI over a ledger directory.
 *
 * Usage: node cli/dsh-negative-ledger.ts [--dir <path>] [--backend sqlite|jsonl]
 *        <list | show <id> | stale | stats>
 *
 * Backend selection: the explicit flag wins; otherwise the directory is
 * auto-detected (`ledger.db` → sqlite, `ledger.jsonl` → jsonl); with neither
 * present the primary release backend (sqlite) is used.
 *
 * `runCli` is pure (no process exit, no console writes) and asynchronous so
 * tests run it in-process with `await`; `main` prints its lines and sets the
 * exit code.
 *
 * @module dsh-negative-ledger/cli
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { JsonlLedgerStore } from './store-jsonl.ts'
import { SqliteLedgerStore } from './store-sqlite.ts'
import type { LedgerStore } from './store.ts'
import { collectLedgerStats, formatAge, formatBytes, FACT_KINDS, FACT_STATUSES } from './stats.ts'
import type { LedgerStats } from './stats.ts'
import { runInit } from './init.ts'
import type { InitTarget } from './init.ts'

const USAGE = 'usage: dsh-negative-ledger [--dir <path>] [--backend sqlite|jsonl] <list | show <id> | stale | stats [--details] [--facts] | init --claude|--opencode|--antigravity|--mcp [--mode warn|block] [--global]>'

export interface CliResult {
  /** Process exit code: 0 on success, 1 on usage or ledger errors. */
  code: number
  /** Complete output, one line per entry. */
  lines: string[]
}

function resolveBackend(dir: string, flag: string | undefined): { backend: 'jsonl' | 'sqlite' } | { error: string } {
  if (flag !== undefined && flag !== 'jsonl' && flag !== 'sqlite') {
    return { error: `unknown backend "${flag}" — expected sqlite or jsonl` }
  }
  if (flag !== undefined) return { backend: flag }
  if (existsSync(join(dir, 'ledger.db'))) return { backend: 'sqlite' }
  if (existsSync(join(dir, 'ledger.jsonl'))) return { backend: 'jsonl' }
  return { backend: 'sqlite' }
}

export async function runCli(argv: string[]): Promise<CliResult> {
  const result: CliResult = { code: 0, lines: [] }
  const emit = (line: string): void => { result.lines.push(line) }

  let dir: string | undefined
  let backendFlag: string | undefined
  let command: string | undefined
  let id: string | undefined
  let details = false
  let facts = false
  let initTarget: InitTarget | undefined
  let initMode: 'warn' | 'block' | undefined
  let initGlobal = false
  let initCommand: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--details') { details = true; continue }
    if (arg === '--facts') { facts = true; continue }
    if (arg === '--global') { initGlobal = true; continue }
    if (arg === '--claude') { initTarget = 'claude'; continue }
    if (arg === '--opencode') { initTarget = 'opencode'; continue }
    if (arg === '--antigravity') { initTarget = 'antigravity'; continue }
    if (arg === '--mcp') { initTarget = 'mcp'; continue }
    if (arg === '--dir' || arg === '--backend' || arg === '--mode' || arg === '--command') {
      const value = argv[index + 1]
      if (value === undefined) {
        emit(`missing value for ${arg}`)
        emit(USAGE)
        return { code: 1, lines: result.lines }
      }
      if (arg === '--dir') dir = value
      else if (arg === '--backend') backendFlag = value
      else if (arg === '--mode') {
        if (value !== 'warn' && value !== 'block') {
          emit(`invalid --mode "${value}" — expected warn or block`)
          return { code: 1, lines: result.lines }
        }
        initMode = value
      } else initCommand = value
      index += 1
      continue
    }
    if (arg.startsWith('-')) {
      emit(`unknown option ${arg}`)
      emit(USAGE)
      return { code: 1, lines: result.lines }
    }
    if (command === undefined) command = arg
    else if (id === undefined) id = arg
    else {
      emit(USAGE)
      return { code: 1, lines: result.lines }
    }
  }
  if (command === undefined) {
    emit(USAGE)
    return { code: 1, lines: result.lines }
  }
  if ((details || facts) && command !== 'stats') {
    emit('--details and --facts are only valid with stats')
    return { code: 1, lines: result.lines }
  }

  if (command === 'init') {
    if (initTarget === undefined) {
      emit('init requires one target: --claude, --opencode, --antigravity, or --mcp')
      emit(USAGE)
      return { code: 1, lines: result.lines }
    }
    try {
      const initResult = runInit({
        target: initTarget,
        cwd: process.cwd(),
        global: initGlobal,
        ...(dir !== undefined ? { dir } : {}),
        ...(initMode !== undefined ? { mode: initMode } : {}),
        ...(initCommand !== undefined ? { command: initCommand } : {}),
      })
      emit(initResult.summary)
      return result
    } catch (error) {
      emit(`init failed: ${String(error)}`)
      return { code: 1, lines: result.lines }
    }
  }

  const effectiveDir = dir ?? join(process.cwd(), '.ledger')
  const resolvedBackend = resolveBackend(effectiveDir, backendFlag)
  if ('error' in resolvedBackend) {
    emit(resolvedBackend.error)
    return { code: 1, lines: result.lines }
  }
  let store: LedgerStore
  try {
    store = resolvedBackend.backend === 'sqlite'
      ? new SqliteLedgerStore({ dir: effectiveDir })
      : new JsonlLedgerStore({ dir: effectiveDir })
  } catch (error) {
    emit(`cannot open ledger: ${String(error)}`)
    return { code: 1, lines: result.lines }
  }

  try {
    switch (command) {
      case 'list': {
        const facts = (await store.queryFacts()).map(entry => entry.fact)
        if (facts.length === 0) emit('(empty ledger)')
        for (const fact of facts) {
          emit(`${fact.status}\t${fact.kind}\t${fact.id}\t${fact.claim}`)
        }
        return result
      }
      case 'show': {
        if (id === undefined) {
          emit('show requires a fact id')
          emit(USAGE)
          return { code: 1, lines: result.lines }
        }
        const entry = (await store.queryFacts()).find(candidate => candidate.fact.id === id)
        if (entry === undefined) {
          emit(`no fact with id ${id}`)
          return { code: 1, lines: result.lines }
        }
        for (const line of JSON.stringify(entry.fact, null, 2).split('\n')) emit(line)
        return result
      }
      case 'stale': {
        const facts = (await store.queryFacts()).filter(entry => entry.fact.status === 'stale')
        if (facts.length === 0) emit('(no stale facts)')
        for (const entry of facts) {
          emit(`${entry.fact.id}\t${entry.fact.kind}\t${entry.fact.claim}`)
        }
        return result
      }
      case 'stats': {
        const stats = await collectLedgerStats(store, effectiveDir, resolvedBackend.backend)
        emit(`negative-ledger — ${effectiveDir} (${resolvedBackend.backend})`)
        if (stats.factsTotal === 0) {
          emit('No negative facts yet — nothing has been disproven in this ledger.')
          if (stats.failOpen.present && stats.failOpen.events > 0) {
            emit(formatFailOpen(stats))
            emit(`health journal: ${formatBytes(stats.healthBytes)}`)
          }
          return result
        }
        emit(`facts: ${stats.factsTotal} (active ${stats.statuses.active}, stale ${stats.statuses.stale}, resolved ${stats.statuses.resolved}, superseded ${stats.statuses.superseded}; ttl-expired ${stats.ttlExpired})`)
        const kindCounts = FACT_KINDS
          .filter(kind => stats.kinds[kind].facts > 0)
          .map(kind => `${kind} ${stats.kinds[kind].facts}`)
        if (kindCounts.length > 0) emit(`  ${kindCounts.join(' · ')}`)
        emit(`hit facts: ${stats.factsHit}`)
        emit(`  repeated failures observed: ${stats.duplicateFailuresObserved}`)
        emit(`  warnings emitted: ${stats.warningsEmitted}`)
        emit(`  dispatches avoided: ${stats.callsDenied}`)
        emit(formatFailOpen(stats))
        if (stats.ledgerBytes > 0 || stats.oldestAt !== undefined) {
          const parts: string[] = [`ledger: ${formatBytes(stats.ledgerBytes)}`]
          if (stats.oldestAt !== undefined) parts.push(`oldest ${formatAge(Date.now() - Date.parse(stats.oldestAt))}`)
          if (stats.lastUpdatedAt !== undefined) parts.push(`last update ${formatAge(Date.now() - Date.parse(stats.lastUpdatedAt))}`)
          emit(parts.join(' · '))
        }
        if (stats.failOpen.present) emit(`health journal: ${formatBytes(stats.healthBytes)}`)

        if (details) {
          emit('by kind:')
          for (const kind of FACT_KINDS) {
            const entry = stats.kinds[kind]
            if (entry.facts === 0) continue
            const statuses = FACT_STATUSES
              .filter(status => entry[status] > 0)
              .map(status => `${status} ${entry[status]}`)
            emit(`  ${kind}: facts ${entry.facts} (${statuses.join(', ')}${entry.ttlExpired > 0 ? `; ttl-expired ${entry.ttlExpired}` : ''}), hit ${entry.hitFacts}, warnings ${entry.warningsEmitted}, avoided ${entry.callsDenied}`)
          }
        }

        if (facts) {
          emit('facts:')
          const entries = await store.queryFacts()
          for (const entry of entries) {
            emit(`  ${entry.fact.status}\t${entry.fact.kind}\t${entry.fact.id}\t${entry.fact.claim}`)
          }
        }
        return result
      }
      default:
        emit(`unknown command "${command}"`)
        emit(USAGE)
        return { code: 1, lines: result.lines }
    }
  } finally {
    await store.close().catch(() => {})
  }
}

function formatFailOpen(stats: LedgerStats): string {
  if (!stats.failOpen.present) return 'fail-open: not recorded (health journal absent)'
  if (stats.failOpen.events === 0) return 'fail-open: 0 recorded (health journal present)'
  const categories = (Object.entries(stats.failOpen.byCategory) as Array<[string, number]>)
    .filter(([, count]) => count > 0)
    .map(([category, count]) => `${category} ${count}`)
  const last = stats.failOpen.lastAt === undefined ? '' : `; last ${stats.failOpen.lastAt}`
  return `fail-open: ${stats.failOpen.events} recorded (${categories.join(', ')}${last})`
}

/** Print a {@link runCli} result and set the exit code. */
export async function main(argv: string[]): Promise<void> {
  const result = await runCli(argv)
  for (const line of result.lines) console.log(line)
  if (result.code !== 0) process.exitCode = result.code
}

const invoked = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invoked) void main(process.argv.slice(2))
