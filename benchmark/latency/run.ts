// Latency microbenchmark for the negative-ledger policy.
//
// This is NOT the formal benchmark in benchmark/PROTOCOL.md: it measures the
// in-process cost of the policy's pre/post-execute and fs/observed paths with
// synthetic ledgers. It never calls a model and never changes plugin behavior.
//
// Usage:
//   node benchmark/latency/run.ts
//   node benchmark/latency/run.ts --sizes 0,100 --samples 100 --warmup 20 --repeat 1
//   node benchmark/latency/run.ts --stores sqlite --sizes 1000
//
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLedgerPolicy } from '../../src/plugin.ts'
import type { ExecLike, LedgerPolicyConfig, ResultLike } from '../../src/plugin.ts'
import { JsonlLedgerStore } from '../../src/store-jsonl.ts'
import { SqliteLedgerStore } from '../../src/store-sqlite.ts'
import type { FactInput, LedgerStore } from '../../src/store.ts'

type StoreKind = 'sqlite' | 'jsonl'
type PolicyMode = 'warn' | 'block' | 'off'
type TargetKind = 'none' | 'command' | 'file' | 'patch' | 'invalidate'
type Variant = 'main' | 'off' | 'first-record' | 'diagnostic'

interface Args {
  stores: StoreKind[]
  sizes: number[]
  samples: number
  warmup: number
  repeat: number
  firstRecordSamples: number
  out: string
  work: string
  keepWork: boolean
  paths: string[] | undefined
  skipDiagnostics: boolean
}

interface Stats {
  n: number
  p50: number
  p95: number
  p99: number
  max: number
  samples: number[]
}

interface Cell {
  run: number
  store: StoreKind
  scale: number
  path: string
  variant: Variant
  target: TargetKind
  mode: PolicyMode
  n: number
  warmup: number
  p50: number
  p95: number
  p99: number
  max: number
  samples: number[]
  note?: string
}

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CWD = '/ws'
const INVALIDATE_PATH = '/ws/invalidate-target.txt'
const PATCH_TEXT = '*** Begin Patch\n*** Update File: target.txt\n@@\n-old\n+new\n*** End Patch'
const RETRY_AT = new Date(Date.now() + 60 * 60 * 1000).toISOString()

function parseArgs(argv: string[]): Args {
  const value = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const list = <T extends string>(raw: string | undefined, fallback: T[]): T[] =>
    raw === undefined ? fallback : raw.split(',').filter(Boolean) as T[]
  const number = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined) return fallback
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`invalid numeric argument: ${raw}`)
    return parsed
  }
  const timestamp = new Date().toISOString().replaceAll(':', '-')
  const stores = list<StoreKind>(value('stores'), ['sqlite', 'jsonl'])
  for (const store of stores) if (store !== 'sqlite' && store !== 'jsonl') throw new Error(`invalid store: ${store}`)
  const sizesRaw = value('sizes')
  const sizes = sizesRaw === undefined ? [0, 100, 1000, 10000] : sizesRaw.split(',').map(Number)
  if (sizes.some(size => !Number.isInteger(size) || size < 0)) throw new Error(`invalid sizes: ${sizesRaw}`)
  return {
    stores,
    sizes,
    samples: number(value('samples'), 1000),
    warmup: number(value('warmup'), 200),
    repeat: number(value('repeat'), 2),
    firstRecordSamples: number(value('first-record-samples'), 200),
    out: value('out') ?? join(projectRoot, 'benchmark', 'latency', 'results', `latency-${timestamp}.json`),
    work: value('work') ?? join(projectRoot, 'benchmark', 'latency', `.work-${process.pid}-${timestamp}`),
    keepWork: argv.includes('--keep-work'),
    paths: value('paths')?.split(',').filter(Boolean),
    skipDiagnostics: argv.includes('--skip-diagnostics'),
  }
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return undefined
  }
}

function machineInfo(work: string): Record<string, unknown> {
  const cpu = cpus()
  let gitHead = 'unknown'
  let dirty = true
  try {
    gitHead = execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    dirty = execFileSync('git', ['-C', projectRoot, 'status', '--porcelain'], { encoding: 'utf8' }).trim() !== ''
  } catch {
    // leave unknown
  }
  let filesystem = 'unknown'
  try {
    filesystem = execFileSync('df', ['-T', work], { encoding: 'utf8' }).split('\n')[1]?.trim() ?? 'unknown'
  } catch {
    // leave unknown
  }
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: readText('/proc/sys/kernel/osrelease') ?? 'unknown',
    laptopVendor: readText('/sys/class/dmi/id/sys_vendor') ?? 'unknown',
    laptopModel: readText('/sys/class/dmi/id/product_name') ?? 'unknown',
    cpuModel: cpu[0]?.model ?? 'unknown',
    cpuCount: cpu.length,
    totalMemoryBytes: totalmem(),
    node: process.version,
    betterSqlite3: (() => {
      try {
        return JSON.parse(readFileSync(join(projectRoot, 'node_modules', 'better-sqlite3', 'package.json'), 'utf8')).version as string
      } catch {
        return 'unknown'
      }
    })(),
    cpuGovernor: readText('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor') ?? 'unknown',
    filesystem,
    work,
    gitHead,
    workingTreeDirty: dirty,
  }
}

function stats(samples: number[]): Stats {
  if (samples.length === 0) throw new Error('no samples')
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
  const round = (value: number): number => Math.round(value * 10_000) / 10_000
  return {
    n: sorted.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    p99: round(at(0.99)),
    max: round(sorted.at(-1)!),
    samples: samples.map(round),
  }
}

function maybeGc(index: number): void {
  if (index > 0 && index % 25 === 0) {
    (globalThis as { gc?: () => void }).gc?.()
  }
}

function makeStore(kind: StoreKind, dir: string): LedgerStore {
  return kind === 'sqlite' ? new SqliteLedgerStore({ dir }) : new JsonlLedgerStore({ dir })
}

function seedFact(index: number): FactInput {
  const retry = { type: 'after' as const, at: RETRY_AT }
  if (index % 3 === 0) {
    return {
      kind: 'command_failed',
      scope: '/seed',
      fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: `seed-command-${index}` }),
      claim: `command exited 1 (bash)`,
      evidence: [{ role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' }],
      retryCondition: retry,
    }
  }
  if (index % 3 === 1) {
    return {
      kind: 'file_missing',
      scope: '/seed',
      fingerprint: JSON.stringify({ kind: 'file_missing', path: `seed-file-${index}.txt` }),
      claim: `file does not exist: seed-file-${index}.txt`,
      evidence: [{ role: 'outcome', kind: 'error-code', code: 'FS_NOT_FOUND' }],
    }
  }
  return {
    kind: 'command_failed',
    scope: '/seed',
    fingerprint: JSON.stringify({
      kind: 'command_failed',
      tool: 'apply_patch',
      commandLine: `patch update seed-patch-${index}.txt`,
      patchOperation: 'update',
      patchPath: `seed-patch-${index}.txt`,
    }),
    claim: `patch update failed: seed-patch-${index}.txt (FS_PATCH_MISMATCH)`,
    evidence: [{ role: 'outcome', kind: 'error-code', code: 'FS_PATCH_MISMATCH' }],
    retryCondition: retry,
  }
}

function commandTarget(): FactInput {
  return {
    kind: 'command_failed',
    scope: CWD,
    fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: 'npm test' }),
    claim: 'command exited 1 (bash)',
    evidence: [{ role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' }],
    retryCondition: { type: 'after', at: RETRY_AT },
  }
}

function fileTarget(): FactInput {
  return {
    kind: 'file_missing',
    scope: CWD,
    fingerprint: JSON.stringify({ kind: 'file_missing', path: 'missing-target.txt' }),
    claim: 'file does not exist: missing-target.txt',
    evidence: [{ role: 'outcome', kind: 'error-code', code: 'FS_NOT_FOUND' }],
  }
}

function patchTarget(): FactInput {
  return {
    kind: 'command_failed',
    scope: CWD,
    fingerprint: JSON.stringify({
      kind: 'command_failed',
      tool: 'apply_patch',
      commandLine: 'patch update target.txt',
      patchOperation: 'update',
      patchPath: 'target.txt',
    }),
    claim: 'patch update failed: target.txt (FS_PATCH_MISMATCH)',
    evidence: [{ role: 'outcome', kind: 'error-code', code: 'FS_PATCH_MISMATCH' }],
    retryCondition: { type: 'after', at: RETRY_AT },
  }
}

function invalidateTarget(): FactInput {
  return {
    kind: 'command_failed',
    scope: CWD,
    fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: 'invalidate-target' }),
    claim: 'command exited 1 (bash)',
    evidence: [
      { role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' },
      { role: 'precondition', kind: 'file-state', path: INVALIDATE_PATH, observed: 'present', version: 'v1' },
    ],
    retryCondition: { type: 'after', at: RETRY_AT },
  }
}

function targetFact(target: TargetKind): FactInput | undefined {
  switch (target) {
    case 'none': return undefined
    case 'command': return commandTarget()
    case 'file': return fileTarget()
    case 'patch': return patchTarget()
    case 'invalidate': return invalidateTarget()
  }
}

function bashExec(command: string): ExecLike {
  return { name: 'bash', arguments: { command }, agent: { session: { header: { cwd: CWD } } } }
}

function readExec(filePath: string): ExecLike {
  return { name: 'read', arguments: { file_path: filePath }, agent: { session: { header: { cwd: CWD } } } }
}

function patchExec(input: string): ExecLike {
  return { name: 'apply_patch', arguments: { input }, agent: { session: { header: { cwd: CWD } } } }
}

const commandFail: ResultLike = { isError: false, value: { exitCode: 1, stderr: { text: '' } } }
const fileFail: ResultLike = { isError: true, error: { message: 'not found', info: { code: 'FS_NOT_FOUND' } } }
const patchFail: ResultLike = {
  isError: false,
  value: {
    phase: 'commit',
    cancelled: false,
    operations: [{
      index: 0, kind: 'update', path: '/ws/target.txt', patchLine: 2,
      status: 'failed', code: 'FS_PATCH_MISMATCH', message: 'mismatch',
    }],
    affectedPaths: [],
  },
}

function patchFailFor(filePath: string, index: number): { exec: ExecLike; result: ResultLike } {
  const input = `*** Begin Patch\n*** Update File: ${filePath}\n@@\n-old\n+new\n*** End Patch`
  return {
    exec: patchExec(input),
    result: {
      isError: false,
      value: {
        phase: 'commit',
        cancelled: false,
        operations: [{
          index, kind: 'update', path: `${CWD}/${filePath}`, patchLine: 2,
          status: 'failed', code: 'FS_PATCH_MISMATCH', message: 'mismatch',
        }],
        affectedPaths: [],
      },
    },
  }
}

async function seedBase(kind: StoreKind, size: number, dir: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const store = makeStore(kind, dir)
  await store.open()
  const started = Date.now()
  for (let index = 0; index < size; index += 1) {
    await store.recordFact(seedFact(index), { operationId: randomUUID() })
    if (size >= 1000 && (index + 1) % 1000 === 0) {
      process.stdout.write(`[seed] ${kind} ${index + 1}/${size}\r`)
    }
  }
  await store.close()
  if (size >= 1000) process.stdout.write('\n')
  console.log(`[seed] ${kind} size=${size} ${Date.now() - started}ms`)
}

async function addTarget(store: LedgerStore, policy: ReturnType<typeof createLedgerPolicy>, target: TargetKind): Promise<void> {
  const fact = targetFact(target)
  if (fact === undefined) return
  await store.recordFact(fact, { operationId: randomUUID() })
  if (target === 'invalidate') {
    await policy.observeFs({ displayPath: INVALIDATE_PATH }, { kind: 'present', version: 'v1' })
  }
}

async function measure(
  fn: (index: number) => Promise<unknown>,
  n: number,
  warmup: number,
  options: { dispatchOnly?: boolean; after?: () => Promise<void> } = {},
): Promise<Stats> {
  const { dispatchOnly = false, after } = options
  for (let index = 0; index < warmup; index += 1) {
    if (dispatchOnly) {
      const pending = fn(index)
      await pending
    } else {
      await fn(index)
    }
    if (after !== undefined) await after()
    maybeGc(index)
  }
  const samples: number[] = []
  for (let index = 0; index < n; index += 1) {
    const started = process.hrtime.bigint()
    if (dispatchOnly) {
      const pending = fn(index)
      const ended = process.hrtime.bigint()
      samples.push(Number(ended - started) / 1_000_000)
      await pending
    } else {
      await fn(index)
      const ended = process.hrtime.bigint()
      samples.push(Number(ended - started) / 1_000_000)
    }
    if (after !== undefined) await after()
    maybeGc(index)
  }
  return stats(samples)
}

interface CellSpec {
  path: string
  mode: PolicyMode
  target: TargetKind
  make: (store: LedgerStore, policy: ReturnType<typeof createLedgerPolicy>) => (index: number) => Promise<unknown>
  dispatchOnly?: boolean
  after?: (policy: ReturnType<typeof createLedgerPolicy>) => Promise<void>
  note?: string
}

function specs(): CellSpec[] {
  const specs: CellSpec[] = [
    {
      path: 'pre-miss', mode: 'warn', target: 'none',
      make: (_store, policy) => async () => policy.preExecute(bashExec('unseen-command')),
    },
    {
      path: 'pre-hit-warn', mode: 'warn', target: 'command',
      make: (_store, policy) => async () => policy.preExecute(bashExec('npm test')),
    },
    {
      path: 'pre-hit-block', mode: 'block', target: 'command',
      make: (_store, policy) => async () => policy.preExecute(bashExec('npm test')),
    },
    {
      path: 'post-command', mode: 'warn', target: 'command',
      make: (_store, policy) => async () => policy.postExecute(bashExec('npm test'), commandFail),
    },
    {
      path: 'post-file-missing', mode: 'warn', target: 'file',
      make: (_store, policy) => async () => policy.postExecute(readExec('missing-target.txt'), fileFail),
    },
    {
      path: 'post-patch-file', mode: 'warn', target: 'patch',
      make: (_store, policy) => async () => policy.postExecute(patchExec(PATCH_TEXT), patchFail),
    },
    {
      path: 'invalidate-dispatch', mode: 'warn', target: 'invalidate', dispatchOnly: true,
      make: (_store, policy) => (index) => policy.observeFs(
        { displayPath: INVALIDATE_PATH },
        { kind: 'present', version: `v${index + 2}` },
      ),
      after: policy => policy.drain(),
    },
    {
      path: 'invalidate-drained', mode: 'warn', target: 'invalidate',
      make: (_store, policy) => async (index) => {
        await policy.observeFs({ displayPath: INVALIDATE_PATH }, { kind: 'present', version: `v${index + 2}` })
      },
    },
  ]
  return specs
}

async function warmCopy(
  kind: StoreKind,
  baseDir: string,
  cellDir: string,
  mode: PolicyMode,
  target: TargetKind,
  make: CellSpec['make'],
  warmup: number,
  options: { dispatchOnly?: boolean; after?: CellSpec['after'] },
): Promise<void> {
  rmSync(cellDir, { recursive: true, force: true })
  mkdirSync(dirname(cellDir), { recursive: true })
  cpSync(baseDir, cellDir, { recursive: true })
  const store = makeStore(kind, cellDir)
  await store.open()
  const policy = createLedgerPolicy(store, { mode } as LedgerPolicyConfig)
  try {
    await addTarget(store, policy, target)
    const fn = make(store, policy)
    const after = options.after === undefined ? undefined : () => options.after!(policy)
    for (let index = 0; index < warmup; index += 1) {
      if (options.dispatchOnly === true) {
        const pending = fn(index)
        await pending
      } else {
        await fn(index)
      }
      if (after !== undefined) await after()
      maybeGc(index)
    }
  } finally {
    await policy.drain()
    await store.close()
    rmSync(cellDir, { recursive: true, force: true })
  }
}

async function runMeasure(
  kind: StoreKind,
  baseDir: string,
  workDir: string,
  run: number,
  scale: number,
  spec: CellSpec,
  variant: Variant,
  mode: PolicyMode,
  n: number,
  warmup: number,
): Promise<Cell> {
  const key = `${run}-${kind}-${scale}-${spec.path.replaceAll(':', '-')}-${variant}`
  await warmCopy(kind, baseDir, join(workDir, 'cells', `${key}-warm`), mode, spec.target, spec.make, warmup, {
    dispatchOnly: spec.dispatchOnly ?? false,
    after: spec.after,
  })
  const result = await runMeasureCopy(kind, baseDir, join(workDir, 'cells', `${key}-measure`), mode, spec.target, spec.make, n, {
    dispatchOnly: spec.dispatchOnly ?? false,
    after: spec.after,
  })
  return { run, store: kind, scale, path: spec.path, variant, target: spec.target, mode, warmup, ...result, ...(spec.note === undefined ? {} : { note: spec.note }) }
}

async function runMeasureCopy(
  kind: StoreKind,
  baseDir: string,
  cellDir: string,
  mode: PolicyMode,
  target: TargetKind,
  make: CellSpec['make'],
  n: number,
  options: { dispatchOnly?: boolean; after?: CellSpec['after'] },
): Promise<Stats> {
  rmSync(cellDir, { recursive: true, force: true })
  mkdirSync(dirname(cellDir), { recursive: true })
  cpSync(baseDir, cellDir, { recursive: true })
  const store = makeStore(kind, cellDir)
  await store.open()
  const policy = createLedgerPolicy(store, { mode } as LedgerPolicyConfig)
  try {
    await addTarget(store, policy, target)
    // Warmup already ran on its own copy; the measured copy must start at the
    // exact scale, so no warmup iterations write to it.
    return await measure(make(store, policy), n, 0, {
      dispatchOnly: options.dispatchOnly === true,
      ...(options.after === undefined ? {} : { after: () => options.after!(policy) }),
    })
  } finally {
    await policy.drain()
    await store.close()
    rmSync(cellDir, { recursive: true, force: true })
  }
}

async function runDiagnostics(
  kind: StoreKind,
  baseDir: string,
  workDir: string,
  run: number,
  scale: number,
  samples: number,
  warmup: number,
  firstRecordSamples: number,
): Promise<Cell[]> {
  const cells: Cell[] = []
  const storeCell = async (path: string, fn: (store: LedgerStore, index: number) => Promise<unknown>, n: number): Promise<void> => {
    const key = `${run}-${kind}-${scale}-${path}-diag`
    const warm = join(workDir, 'cells', `${key}-warm`)
    const measure = join(workDir, 'cells', `${key}-measure`)
    for (const [dir, isWarm] of [[warm, true], [measure, false]] as const) {
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dirname(dir), { recursive: true })
      cpSync(baseDir, dir, { recursive: true })
      const store = makeStore(kind, dir)
      await store.open()
      try {
        const result = await measureStore(fn, store, isWarm ? 0 : n, isWarm ? warmup : 0)
        if (!isWarm && result !== undefined) cells.push({ run, store: kind, scale, path, variant: 'diagnostic', target: 'none', mode: 'off', warmup, ...result })
      } finally {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
  await storeCell('store-get', async (store) => store.getFact(CWD, 'command_failed', JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: 'never' })), samples)
  await storeCell('store-record', async (store, index) => store.recordFact({
    kind: 'command_failed',
    scope: '/diag',
    fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: `diag-${run}-${scale}-${index}` }),
    claim: 'command exited 1 (bash)',
    evidence: [{ role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' }],
  }, { operationId: randomUUID() }), firstRecordSamples)

  // First-record diagnostics: no target fact; every sample creates a new key.
  for (const [name, make] of [
    ['first-record-command', (index: number) => ({
      exec: bashExec(`first-record-${index}`), result: commandFail,
    })],
    ['first-record-file', (index: number) => ({
      exec: readExec(`first-missing-${index}.txt`), result: fileFail,
    })],
    ['first-record-patch', (index: number) => patchFailFor(`first-target-${index}.txt`, 0)],
  ] as const) {
    const spec: CellSpec = {
      path: name, mode: 'warn', target: 'none',
      make: (_store, policy) => async (index) => {
        const { exec, result } = make(index)
        await policy.postExecute(exec, result)
      },
    }
    const key = `${run}-${kind}-${scale}-${name}`
    await warmCopy(kind, baseDir, join(workDir, 'cells', `${key}-warm`), 'warn', 'none', spec.make, firstRecordSamples, {})
    const result = await runMeasureCopy(kind, baseDir, join(workDir, 'cells', `${key}-measure`), 'warn', 'none', spec.make, firstRecordSamples, {})
    cells.push({ run, store: kind, scale, path: name, variant: 'first-record', target: 'none', mode: 'warn', warmup: firstRecordSamples, ...result, note: `starts at ${scale}, ends at ${scale + firstRecordSamples}` })
  }
  return cells
}

async function measureStore(
  fn: (store: LedgerStore, index: number) => Promise<unknown>,
  store: LedgerStore,
  n: number,
  warmup: number,
): Promise<Stats | undefined> {
  for (let index = 0; index < warmup; index += 1) { await fn(store, index); maybeGc(index) }
  if (n === 0) return undefined
  const samples: number[] = []
  for (let index = 0; index < n; index += 1) {
    const started = process.hrtime.bigint()
    await fn(store, index)
    const ended = process.hrtime.bigint()
    samples.push(Number(ended - started) / 1_000_000)
    maybeGc(index)
  }
  return stats(samples)
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  mkdirSync(args.work, { recursive: true })
  mkdirSync(dirname(args.out), { recursive: true })
  const meta = machineInfo(args.work)
  console.log(`[meta] ${JSON.stringify(meta)}`)
  if ((globalThis as { gc?: () => void }).gc === undefined) {
    console.warn('[gc] not exposed; long 10k invalidation runs may need --expose-gc')
  }
  const cells: Cell[] = []
  const startedAt = new Date().toISOString()

  try {
    for (let run = 1; run <= args.repeat; run += 1) {
      for (const kind of args.stores) {
        for (const scale of args.sizes) {
          const baseDir = join(args.work, 'base', `${run}-${kind}-${scale}`)
          await seedBase(kind, scale, baseDir)
          for (const spec of specs()) {
            if (args.paths !== undefined && !args.paths.includes(spec.path)) continue
            process.stdout.write(`[run ${run} ${kind} ${scale}] ${spec.path} ... `)
            const main = await runMeasure(kind, baseDir, args.work, run, scale, spec, 'main', spec.mode, args.samples, args.warmup)
            cells.push(main)
            const off = await runMeasure(kind, baseDir, args.work, run, scale, spec, 'off', 'off', args.samples, args.warmup)
            cells.push(off)
            console.log(`p95 main=${main.p95}ms off=${off.p95}ms`)
          }
          if (!args.skipDiagnostics) {
            const diagnostics = await runDiagnostics(kind, baseDir, args.work, run, scale, args.samples, args.warmup, args.firstRecordSamples)
            cells.push(...diagnostics)
            console.log(`[run ${run} ${kind} ${scale}] diagnostics ${diagnostics.length} cells`)
          }
          rmSync(baseDir, { recursive: true, force: true })
        }
      }
      // Bare async no-op floor, once per run.
      const noopSamples: number[] = []
      for (let index = 0; index < args.warmup; index += 1) await Promise.resolve()
      for (let index = 0; index < args.samples; index += 1) {
        const started = process.hrtime.bigint()
        await Promise.resolve()
        const ended = process.hrtime.bigint()
        noopSamples.push(Number(ended - started) / 1_000_000)
      }
      const noop = stats(noopSamples)
      cells.push({ run, store: 'sqlite', scale: 0, path: 'noop', variant: 'diagnostic', target: 'none', mode: 'off', warmup: args.warmup, ...noop })
    }
  } finally {
    writeFileSync(args.out, `${JSON.stringify({
      generatedAt: startedAt,
      finishedAt: new Date().toISOString(),
      meta,
      args,
      cells,
    }, null, 2)}\n`)
    if (!args.keepWork) rmSync(args.work, { recursive: true, force: true })
    console.log(`[results] ${args.out}`)
  }
}

await main()
