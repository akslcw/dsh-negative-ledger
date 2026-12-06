/**
 * Fail-open / kill-switch hardening.
 *
 * These tests inject store, config, and timeout failures and assert that the
 * host entry points still allow the call and preserve the downstream result.
 * @module dsh-negative-ledger/tests/fail-open
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { apply, createLedgerPolicy } from '../src/plugin.ts'
import type { DshContextLike, ExecLike, PolicyCallbacks } from '../src/plugin.ts'
import { JsonlLedgerStore } from '../src/store-jsonl.ts'
import type { FactInput, LedgerStore, StoreFact } from '../src/store.ts'

const CWD = '/ws'

function tempDir(prefix = 'negledger-failopen-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function exec(command = 'npm test', callId = 'call-1'): ExecLike {
  return { name: 'bash', arguments: { command }, callId, agent: { session: { header: { cwd: CWD } } } }
}

const failResult = { isError: false as const, value: { exitCode: 1, stderr: { text: '' } } }

function blockFact(): FactInput {
  return {
    kind: 'command_failed',
    scope: CWD,
    fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: 'npm test' }),
    claim: 'command exited 1 (bash)',
    evidence: [{ role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' }],
    retryCondition: { type: 'manual' },
  }
}

async function seeded(): Promise<{ dir: string; store: JsonlLedgerStore; fact: StoreFact }> {
  const dir = tempDir()
  const store = new JsonlLedgerStore({ dir })
  await store.recordFact(blockFact(), { operationId: 'seed' })
  const fact = await store.getFact(CWD, 'command_failed', JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: 'npm test' }))
  assert.ok(fact !== undefined)
  return { dir, store, fact }
}

function proxyStore(store: LedgerStore, overrides: Partial<Record<keyof LedgerStore, unknown>>): LedgerStore {
  return new Proxy(store, {
    get(target, property, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property as keyof LedgerStore]
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function captureCtx(): {
  ctx: DshContextLike
  listeners: Map<string, (...args: never[]) => unknown>
  effects: Array<() => () => void>
} {
  const listeners = new Map<string, (...args: never[]) => unknown>()
  const effects: Array<() => () => void> = []
  const ctx = {
    effect(callback: () => () => void) { effects.push(callback) },
    on(event: string, listener: (...args: never[]) => unknown) {
      listeners.set(event, listener)
      return () => {}
    },
  } as unknown as DshContextLike
  return { ctx, listeners, effects }
}

async function closeStore(store: LedgerStore): Promise<void> {
  await store.close()
}

describe('startup and kill switch', () => {
  it('invalid config bypasses the plugin without opening the store', () => {
    const dir = join(tempDir(), 'ledger')
    const { ctx, listeners, effects } = captureCtx()
    const original = console.error
    console.error = () => {}
    try {
      const policy = apply(ctx, { backend: 'sqlite', dir, mode: 'shout' as never })
      assert.ok(policy !== undefined)
      assert.equal(policy.health().enabled, false)
      assert.equal(policy.health().disabledBy, 'config-error')
      assert.equal(listeners.size, 0)
      assert.equal(effects.length, 0)
      assert.equal(existsSync(join(dir, 'ledger.db')), false)
      assert.equal(existsSync(join(dir, 'health.jsonl')), true)
    } finally {
      console.error = original
    }
  })

  it('a corrupt database bypasses startup instead of throwing at the host', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'ledger.db'), 'this is not a sqlite database')
    const { ctx, listeners } = captureCtx()
    const original = console.error
    console.error = () => {}
    try {
      const policy = apply(ctx, { backend: 'sqlite', dir })
      assert.ok(policy !== undefined)
      assert.equal(policy.health().enabled, false)
      assert.equal(policy.health().disabledBy, 'startup')
      assert.equal(policy.health().failOpen.startup, 1)
      assert.equal(listeners.size, 0)
    } finally {
      console.error = original
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an unwritable store path bypasses startup cleanly on all platforms', () => {
    const root = tempDir()
    const blocker = join(root, 'not-a-dir')
    writeFileSync(blocker, 'x')
    const dir = join(blocker, 'ledger')
    const { ctx, listeners } = captureCtx()
    const original = console.error
    console.error = () => {}
    try {
      const policy = apply(ctx, { backend: 'sqlite', dir })
      assert.ok(policy !== undefined)
      assert.equal(policy.health().disabledBy, 'startup')
      assert.equal(listeners.size, 0)
    } finally {
      console.error = original
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('enabled:false is a complete bypass and skips other config validation', () => {
    const dir = join(tempDir(), 'ledger')
    const { ctx, listeners } = captureCtx()
    const originalInfo = console.info
    console.info = () => {}
    try {
      const policy = apply(ctx, { backend: 'sqlite', dir, enabled: false, mode: 'shout' as never })
      assert.ok(policy !== undefined)
      assert.equal(policy.health().enabled, false)
      assert.equal(policy.health().disabledBy, 'config')
      assert.equal(listeners.size, 0)
      assert.equal(existsSync(dir), false)
    } finally {
      console.info = originalInfo
    }
  })

  it('the env kill switch wins over invalid config and never opens the store', () => {
    const dir = join(tempDir(), 'ledger')
    const { ctx, listeners } = captureCtx()
    const previous = process.env.DSH_NEGATIVE_LEDGER_DISABLED
    process.env.DSH_NEGATIVE_LEDGER_DISABLED = 'YES'
    const originalInfo = console.info
    console.info = () => {}
    try {
      const policy = apply(ctx, { backend: 'sqlite', dir, mode: 'shout' as never })
      assert.ok(policy !== undefined)
      assert.equal(policy.health().disabledBy, 'env')
      assert.equal(listeners.size, 0)
      assert.equal(existsSync(dir), false)
    } finally {
      console.info = originalInfo
      if (previous === undefined) delete process.env.DSH_NEGATIVE_LEDGER_DISABLED
      else process.env.DSH_NEGATIVE_LEDGER_DISABLED = previous
    }
  })

  it('a bypassed policy never calls the store', async () => {
    const dir = tempDir()
    const store = new JsonlLedgerStore({ dir })
    let calls = 0
    const spy = proxyStore(store, { getFact: async () => { calls += 1; return undefined } })
    try {
      const policy = createLedgerPolicy(spy, { enabled: false })
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.equal((await policy.postExecute(exec(), failResult)).length, 0)
      assert.equal(calls, 0)
      assert.equal(policy.health().enabled, false)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('runtime fail-open', () => {
  it('a query exception allows block-mode pre-execute', async () => {
    const { dir, store } = await seeded()
    try {
      const throwing = proxyStore(store, { getFact: async () => { throw new Error('boom-query') } })
      const policy = createLedgerPolicy(throwing, { mode: 'block', failOpenTimeoutMs: 50 })
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.equal(policy.health().failOpen.pre, 1)
      assert.match(policy.health().lastError?.message ?? '', /boom-query/)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an unavailable decision allows block-mode pre-execute', async () => {
    const { dir, store, fact } = await seeded()
    try {
      const unavailable = proxyStore(store, {
        getFact: async () => fact,
        commitAttemptDecision: async () => ({ kind: 'unavailable', reason: 'injected unavailable' }),
      })
      const policy = createLedgerPolicy(unavailable, { mode: 'block' })
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.equal(policy.health().failOpen.unavailable, 1)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the normal block deny for an in-progress lease', async () => {
    const { dir, store, fact } = await seeded()
    try {
      const allowFact: StoreFact = {
        ...fact,
        fact: { ...fact.fact, retryCondition: { type: 'after', at: '2000-01-01T00:00:00.000Z' } },
      }
      const inProgress = proxyStore(store, {
        getFact: async () => allowFact,
        commitAttemptDecision: async () => ({ kind: 'in-progress', owner: 'other', expiresAt: '2099-01-01T00:00:00.000Z' }),
      })
      const policy = createLedgerPolicy(inProgress, { mode: 'block' })
      const outcome = await policy.preExecute(exec())
      assert.equal(outcome?.kind, 'deny')
      assert.equal(policy.health().failOpen.unavailable, 0)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a post-execute query exception returns no contexts', async () => {
    const { dir, store } = await seeded()
    try {
      const throwing = proxyStore(store, { getFact: async () => { throw new Error('boom-post') } })
      const policy = createLedgerPolicy(throwing, { mode: 'warn' })
      assert.deepEqual(await policy.postExecute(exec(), failResult), [])
      assert.equal(policy.health().failOpen.post, 1)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a hung pre-execute is released by the hard timeout', async () => {
    const { dir, store } = await seeded()
    try {
      const hung = proxyStore(store, { getFact: () => new Promise<never>(() => {}) })
      const policy = createLedgerPolicy(hung, { mode: 'block', failOpenTimeoutMs: 20 })
      const started = Date.now()
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.ok(Date.now() - started < 500)
      assert.equal(policy.health().failOpen.timeout, 1)
      assert.equal(policy.health().degraded, false)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a failed fs/observed pass is swallowed and counted', async () => {
    const { dir, store } = await seeded()
    try {
      const throwing = proxyStore(store, {
        queryFactsByPreconditionWitnesses: async () => { throw new Error('boom-observe') },
      })
      const policy = createLedgerPolicy(throwing, { mode: 'warn' })
      await policy.observeFs({ displayPath: '/ws/a' }, { kind: 'present', version: 'v2' })
      assert.equal(policy.health().failOpen.observe, 1)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('opens the circuit after consecutive failures and probes after cooldown', async () => {
    const { dir, store } = await seeded()
    try {
      let calls = 0
      let fail = true
      const flaky = proxyStore(store, {
        getFact: async () => {
          calls += 1
          if (fail) throw new Error('boom-circuit')
          return undefined
        },
      })
      const policy = createLedgerPolicy(flaky, {
        mode: 'block', failOpenTimeoutMs: 50, failOpenAfterFailures: 2, failOpenCooldownMs: 20,
      })
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.equal(policy.health().degraded, true)
      assert.equal(calls, 2)
      // Open circuit: no store call.
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.equal(calls, 2)
      // Cooldown expires; a successful probe closes the circuit.
      await new Promise(resolve => setTimeout(resolve, 30))
      fail = false
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.equal(calls, 3)
      assert.equal(policy.health().degraded, false)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a lease-conflict exception allows block-mode pre-execute', async () => {
    const { dir, store, fact } = await seeded()
    try {
      const throwing = proxyStore(store, {
        getFact: async () => fact,
        commitAttemptDecision: async () => { throw new Error('lease conflict boom') },
      })
      const policy = createLedgerPolicy(throwing, { mode: 'block' })
      assert.equal(await policy.preExecute(exec()), undefined)
      assert.equal(policy.health().failOpen.pre, 1)
      assert.match(policy.health().lastError?.message ?? '', /lease conflict boom/)
    } finally {
      await closeStore(store)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('apply host boundary', () => {
  it('preserves the downstream post-execute result when recording fails', async () => {
    const dir = tempDir()
    const { ctx, listeners, effects } = captureCtx()
    const policy = apply(ctx, { backend: 'jsonl', dir, mode: 'warn' })
    assert.ok(policy !== undefined)
    const post = listeners.get('tools/post-execute')
    assert.ok(post !== undefined)
    const downstream = { kind: 'accept' as const, value: { ok: true } }
    try {
      await (post as unknown as (...args: unknown[]) => Promise<unknown>)(
        exec('npm test', 'call-1'), failResult, async () => downstream,
      )
      chmodSync(join(dir, 'ledger.jsonl'), 0o400)
      const returned = await (post as unknown as (...args: unknown[]) => Promise<unknown>)(
        exec('npm test -- second', 'call-2'), failResult, async () => downstream,
      )
      assert.deepEqual(returned, downstream)
      assert.equal(policy.health().failOpen.post, 1)
    } finally {
      try { chmodSync(join(dir, 'ledger.jsonl'), 0o600) } catch { /* absent */ }
      const dispose = effects[0]
      if (dispose !== undefined) await dispose()()
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('the apply pre listener allows when the policy itself throws', async () => {
    const dir = tempDir()
    const { ctx, listeners, effects } = captureCtx()
    const policy = apply(ctx, { backend: 'jsonl', dir, mode: 'warn' })
    assert.ok(policy !== undefined)
    const pre = listeners.get('tools/pre-execute')
    assert.ok(pre !== undefined)
    const originalWarn = console.warn
    console.warn = () => {}
    try {
      policy.preExecute = async () => { throw new Error('boom-host-pre') }
      const allow = { kind: 'allow' as const }
      const returned = await (pre as unknown as (...args: unknown[]) => Promise<unknown>)(
        exec(), async () => allow,
      )
      assert.deepEqual(returned, allow)
    } finally {
      console.warn = originalWarn
      const dispose = effects[0]
      if (dispose !== undefined) await dispose()()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the apply post listener preserves the downstream result when the policy itself throws', async () => {
    const dir = tempDir()
    const { ctx, listeners, effects } = captureCtx()
    const policy = apply(ctx, { backend: 'jsonl', dir, mode: 'warn' })
    assert.ok(policy !== undefined)
    const post = listeners.get('tools/post-execute')
    assert.ok(post !== undefined)
    const originalWarn = console.warn
    console.warn = () => {}
    try {
      policy.postExecute = async () => { throw new Error('boom-host-post') }
      const downstream = { kind: 'accept' as const, value: { ok: true } }
      const returned = await (post as unknown as (...args: unknown[]) => Promise<unknown>)(
        exec(), failResult, async () => downstream,
      )
      assert.deepEqual(returned, downstream)
    } finally {
      console.warn = originalWarn
      const dispose = effects[0]
      if (dispose !== undefined) await dispose()()
      rmSync(dir, { recursive: true, force: true })
    }
  })

})
