// Merge and summarize the latency microbenchmark cells.
//
// Chunked cells (same store/scale/path/variant/run) are merged by concatenating
// their raw samples and recomputing nearest-rank percentiles. This lets the
// 10k SQLite invalidation cells run in separate processes without changing the
// N=1000 sample count.
//
//   node benchmark/latency/summarize.ts \
//     --inputs benchmark/latency/results/A.json,benchmark/latency/results/B.json
//
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

interface RawCell {
  run: number
  store: 'sqlite' | 'jsonl'
  scale: number
  path: string
  variant: 'main' | 'off' | 'first-record' | 'diagnostic'
  target: string
  mode: string
  n: number
  warmup: number
  p50: number
  p95: number
  p99: number
  max: number
  samples: number[]
  note?: string
}

interface MergedCell {
  store: string
  scale: number
  path: string
  variant: RawCell['variant']
  target: string
  mode: string
  run: number
  n: number
  warmupTotal: number
  chunks: number
  p50: number
  p95: number
  p99: number
  max: number
  note?: string
}

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const resultsDir = join(projectRoot, 'benchmark', 'latency', 'results')

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

function summarize(samples: number[]): { n: number; p50: number; p95: number; p99: number; max: number } {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted.at(-1)!),
  }
}

const inputs = (arg('inputs') ?? '')
  .split(',')
  .filter(Boolean)
  .map(file => resolve(projectRoot, file))
if (inputs.length === 0) {
  for (const file of readdirSync(resultsDir)) {
    if (file.endsWith('.json') && !file.startsWith('summary-') && !file.startsWith('latency-')) {
      inputs.push(join(resultsDir, file))
    }
  }
}
if (inputs.length === 0) throw new Error('no input result JSON files')

const raw: RawCell[] = []
let firstMeta: unknown
for (const input of inputs) {
  const parsed = JSON.parse(readFileSync(input, 'utf8')) as { meta: unknown; cells: RawCell[] }
  firstMeta ??= parsed.meta
  raw.push(...parsed.cells)
}

const groups = new Map<string, RawCell[]>()
for (const cell of raw) {
  const key = [cell.store, cell.scale, cell.path, cell.variant, cell.run].join('|')
  const list = groups.get(key) ?? []
  list.push(cell)
  groups.set(key, list)
}

const merged: MergedCell[] = []
for (const list of groups.values()) {
  const samples = list.flatMap(cell => cell.samples)
  const stats = summarize(samples)
  const first = list[0]!
  const cell: MergedCell = {
    store: first.store,
    scale: first.scale,
    path: first.path,
    variant: first.variant,
    target: first.target,
    mode: first.mode,
    run: first.run,
    warmupTotal: list.reduce((sum, cell) => sum + cell.warmup, 0),
    chunks: list.length,
    ...stats,
  }
  if (first.note !== undefined) cell.note = first.note
  merged.push(cell)
}

type Key = string
const byKey = new Map<Key, MergedCell>()
for (const cell of merged) {
  byKey.set([cell.store, cell.scale, cell.path, cell.variant, cell.run].join('|'), cell)
}

const pathOrder = [
  'pre-miss',
  'pre-hit-warn',
  'pre-hit-block',
  'post-command',
  'post-file-missing',
  'post-patch-file',
  'invalidate-dispatch',
  'invalidate-drained',
]
const scales = [...new Set(merged.map(cell => cell.scale))].sort((a, b) => a - b)
const stores = [...new Set(merged.map(cell => cell.store))].filter(store => store === 'sqlite' || store === 'jsonl')

function cellValue(store: string, scale: number, path: string, variant: RawCell['variant'], run: number, field: 'p50' | 'p95' | 'p99' | 'max'): string {
  const cell = byKey.get([store, scale, path, variant, run].join('|'))
  return cell === undefined ? '-' : String(cell[field])
}

function p95Table(store: string, variant: RawCell['variant'], run = 1, field: 'p50' | 'p95' | 'p99' | 'max' = 'p95'): string {
  const header = `| path | ${scales.map(scale => `${scale}`).join(' | ')} |`
  const divider = `|---|${scales.map(() => '---').join('|')}|`
  const rows = pathOrder.map(path => `| ${path} | ${scales.map(scale => cellValue(store, scale, path, variant, run, field)).join(' | ')} |`)
  return [header, divider, ...rows].join('\n')
}

function netTable(store: string): string {
  const header = `| path | ${scales.map(scale => `${scale}`).join(' | ')} |`
  const divider = `|---|${scales.map(() => '---').join('|')}|`
  const rows = pathOrder.map(path => {
    const cells = scales.map(scale => {
      const main = byKey.get([store, scale, path, 'main', 1].join('|'))
      const off = byKey.get([store, scale, path, 'off', 1].join('|'))
      if (main === undefined || off === undefined) return '-'
      const net = main.p95 - off.p95
      return `${net >= 0 ? '+' : ''}${net.toFixed(3)}`
    })
    return `| ${path} | ${cells.join(' | ')} |`
  })
  return [header, divider, ...rows].join('\n')
}

function runDiffTable(store: string): string {
  const lines = ['| path | scale | run 1 p95 | run 2 p95 | Δ p95 | Δ % |', '|---|---|---|---|---|---|']
  for (const path of pathOrder) {
    for (const scale of scales) {
      const first = byKey.get([store, scale, path, 'main', 1].join('|'))
      const second = byKey.get([store, scale, path, 'main', 2].join('|'))
      if (first === undefined || second === undefined) continue
      const delta = second.p95 - first.p95
      const pct = first.p95 === 0 ? 0 : (delta / first.p95) * 100
      lines.push(`| ${path} | ${scale} | ${first.p95} | ${second.p95} | ${delta >= 0 ? '+' : ''}${delta.toFixed(3)} | ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% |`)
    }
  }
  return lines.join('\n')
}

function variantTable(store: string, variant: RawCell['variant']): string {
  const paths = [...new Set(merged.filter(cell => cell.store === store && cell.variant === variant).map(cell => cell.path))]
  const header = `| path | scale | n | chunks | p50 | p95 | p99 | max |`
  const divider = '|---|---|---|---|---|---|---|---|'
  const rows = paths.flatMap(path => scales.filter(scale => byKey.has([store, scale, path, variant, 1].join('|'))).map(scale => {
    const cell = byKey.get([store, scale, path, variant, 1].join('|'))!
    return `| ${path} | ${scale} | ${cell.n} | ${cell.chunks} | ${cell.p50} | ${cell.p95} | ${cell.p99} | ${cell.max} |`
  }))
  return [header, divider, ...rows].join('\n')
}

const out = arg('out') ?? join(resultsDir, 'summary.json')
writeFileSync(out, `${JSON.stringify({ meta: firstMeta, inputs, scales, merged }, null, 2)}\n`)
console.log(`# raw inputs: ${inputs.length}; merged cells: ${merged.length}; output: ${out}`)
for (const store of stores) {
  console.log(`\n## ${store}: main p95 (ms), run 1\n`)
  console.log(p95Table(store, 'main'))
  console.log(`\n## ${store}: mode-off p95 (ms), run 1\n`)
  console.log(p95Table(store, 'off'))
  console.log(`\n## ${store}: net p95 (ms) = main - off, run 1\n`)
  console.log(netTable(store))
  console.log(`\n## ${store}: repeat p95 (main, run 2 - run 1)\n`)
  console.log(runDiffTable(store))
  console.log(`\n## ${store}: first-record diagnostics\n`)
  console.log(variantTable(store, 'first-record'))
  console.log(`\n## ${store}: store diagnostics\n`)
  console.log(variantTable(store, 'diagnostic'))
}
