/**
 * api_unavailable fact landing: trigger classification, endpoint keying,
 * precheck/deny, success resolution, no double recording, and old-ledger
 * compatibility.
 * @module dsh-negative-ledger/tests/api-unavailable
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createLedgerPolicy } from '../src/plugin.ts'
import type { ExecLike, LedgerPolicyConfig, ResultLike } from '../src/plugin.ts'
import { runCli } from '../src/cli.ts'
import { JsonlLedgerStore } from '../src/store-jsonl.ts'
import { SqliteLedgerStore } from '../src/store-sqlite.ts'
import type { FactInput, LedgerStore } from '../src/store.ts'

const CWD = '/ws'
const URL_ = 'https://api.example.test/v1/items?token=secret#frag'

function bashExec(command: string, callId = 'call-1'): ExecLike {
  return { name: 'bash', arguments: { command }, callId, agent: { session: { header: { cwd: CWD } } } }
}

function bashResult(exitCode: number, stderr = '', extra: Record<string, unknown> = {}): ResultLike {
  return { isError: false, value: { exitCode, stderr: { text: stderr }, ...extra } }
}

async function setup(backend: 'jsonl' | 'sqlite' = 'jsonl', extra: LedgerPolicyConfig = {}) {
  const dir = mkdtempSync(join(tmpdir(), `negledger-api-${backend}-`))
  const store: LedgerStore = backend === 'sqlite' ? new SqliteLedgerStore({ dir }) : new JsonlLedgerStore({ dir })
  await store.open()
  const policy = createLedgerPolicy(store, { mode: 'warn', ...extra })
  return {
    dir,
    store,
    policy,
    async facts() {
      return (await store.queryFacts()).map(entry => entry.fact)
    },
    async cleanup() {
      await store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function record(command: string, exitCode: number, stderr = '', extra: Record<string, unknown> = {}) {
  const fixture = await setup('jsonl')
  try {
    await fixture.policy.postExecute(bashExec(command), bashResult(exitCode, stderr, extra))
    return await fixture.facts()
  } finally {
    await fixture.cleanup()
  }
}

function commandFact(command: string): FactInput {
  return {
    kind: 'command_failed',
    scope: CWD,
    fingerprint: JSON.stringify({ kind: 'command_failed', tool: 'bash', commandLine: command }),
    claim: 'command exited 1 (bash)',
    evidence: [{ role: 'outcome', kind: 'command-exit', exitCode: 1, stderrSignature: '' }],
    retryCondition: { type: 'manual' },
  }
}

describe('api_unavailable trigger classification', () => {
  it('records transport failures as api_unavailable, not command_failed', async () => {
    for (const code of [7, 28, 52, 55, 56]) {
      const facts = await record(`curl ${URL_}`, code, 'connection refused')
      assert.equal(facts.length, 1)
      assert.equal(facts[0]?.kind, 'api_unavailable')
      assert.equal(facts[0]?.fingerprint.kind, 'api_unavailable')
      assert.equal(facts[0]?.fingerprint.kind === 'api_unavailable' && facts[0].fingerprint.endpoint, 'https://api.example.test/v1/items')
    }
  })

  it('keeps DNS/TLS/usage failures as command_failed or skip', async () => {
    assert.equal((await record(`curl ${URL_}`, 6))[0]?.kind, 'command_failed')
    assert.equal((await record(`curl ${URL_}`, 35))[0]?.kind, 'command_failed')
    assert.equal((await record('curl https://api.example.test', 1)).length, 0)
  })

  it('routes curl -f 22 and wget 8 to api_unavailable only for 408/429/5xx', async () => {
    assert.equal((await record(`curl -f ${URL_}`, 22, 'HTTP/1.1 503 Service Unavailable'))[0]?.kind, 'api_unavailable')
    assert.equal((await record(`curl -f ${URL_}`, 22, 'HTTP/1.1 404 Not Found')).length, 0)
    assert.equal((await record(`wget ${URL_}`, 8, 'HTTP/1.1 503 Service Unavailable'))[0]?.kind, 'api_unavailable')
    assert.equal((await record(`wget ${URL_}`, 8, 'HTTP/1.1 404 Not Found')).length, 0)
    assert.equal((await record(`wget ${URL_}`, 4))[0]?.kind, 'api_unavailable')
  })

  it('recognizes 429/5xx and transport markers for generic URL-bearing commands', async () => {
    assert.equal((await record('node script.js https://api.example.test/run', 1, 'HTTP/2 503'))[0]?.kind, 'api_unavailable')
    assert.equal((await record('node script.js https://api.example.test/run', 1, 'Error: ECONNREFUSED'))[0]?.kind, 'api_unavailable')
    assert.equal((await record('node script.js https://api.example.test/run', 1, 'HTTP/1.1 429 Too Many Requests'))[0]?.kind, 'api_unavailable')
    assert.equal((await record('node script.js https://api.example.test/run', 1, 'HTTP/1.1 404 Not Found'))[0]?.kind, 'command_failed')
  })

  it('does not classify a command without an http(s) URL', async () => {
    const facts = await record('curl', 7, 'connection refused')
    assert.equal(facts[0]?.kind, 'command_failed')
  })

  it('skips cancelled/sandbox-rejected invocations', async () => {
    assert.equal((await record(`curl ${URL_}`, 7, '', { aborted: true })).length, 0)
    assert.equal((await record(`curl ${URL_}`, 7, '', { sandbox: { denied: true } })).length, 0)
  })

  it('normalizes endpoint and strips query/userinfo/fragment from the claim', async () => {
    const facts = await record('curl https://User:pass@Example.COM:443/a/b/?token=secret#frag', 7)
    assert.equal(facts[0]?.kind, 'api_unavailable')
    assert.equal(facts[0]?.fingerprint.kind === 'api_unavailable' && facts[0].fingerprint.endpoint, 'https://example.com/a/b')
    assert.ok(!facts[0]?.claim.includes('secret'))
    assert.ok(!facts[0]?.claim.includes('User'))
  })

  it('honors Retry-After when the command exposes it', async () => {
    const before = Date.now()
    const facts = await record('curl -f https://api.example.test/v1/items', 22, 'HTTP/1.1 429 Too Many Requests\nRetry-After: 120')
    const condition = facts[0]?.retryCondition
    assert.ok(condition?.type === 'after')
    if (condition?.type !== 'after') return
    const delay = Date.parse(condition.at) - before
    assert.ok(delay >= 119_000 && delay <= 121_000, `Retry-After delay ${delay}`)
  })

  it('gives explicit user rules precedence over the API classifier', async () => {
    const skipped = await setup('jsonl', {
      commandRecording: { rules: [{ commandTokens: ['curl'], exitCodes: [7], action: 'skip' }] },
    })
    try {
      await skipped.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(7))
      assert.equal((await skipped.facts()).length, 0)
    } finally {
      await skipped.cleanup()
    }
    const recorded = await setup('jsonl', {
      commandRecording: { rules: [{ commandTokens: ['curl'], exitCodes: [22], action: 'record' }] },
    })
    try {
      await recorded.policy.postExecute(bashExec(`curl -f ${URL_}`), bashResult(22, 'HTTP/1.1 503 Service Unavailable'))
      assert.equal((await recorded.facts())[0]?.kind, 'command_failed')
    } finally {
      await recorded.cleanup()
    }
  })
})

describe('api_unavailable precheck and resolution', () => {
  it('denies a repeat to the same endpoint in block mode with service wording', async () => {
    const fixture = await setup('jsonl', { mode: 'block' })
    try {
      await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(7))
      const outcome = await fixture.policy.preExecute(bashExec(`curl ${URL_}`))
      assert.equal(outcome?.kind, 'deny')
      assert.ok(outcome?.kind === 'deny' && outcome.reason.includes('api_unavailable'))
      assert.ok(outcome?.kind === 'deny' && outcome.reason.includes('service'))
      assert.ok(outcome?.kind === 'deny' && !outcome.reason.includes('re-reading'))
    } finally {
      await fixture.cleanup()
    }
  })

  it('attaches the service advisory on a repeat and never suggests a file re-read', async () => {
    const fixture = await setup()
    try {
      await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(7))
      const contexts = await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(7))
      assert.equal(contexts.length, 1)
      assert.equal(contexts[0]?.source.summary, 'api_unavailable repeat')
      assert.ok(contexts[0]?.content[0]?.text.includes('service/API'))
      assert.ok(!contexts[0]?.content[0]?.text.includes('Re-reading'))
      assert.equal((await fixture.facts())[0]?.kind, 'api_unavailable')
    } finally {
      await fixture.cleanup()
    }
  })

  it('resolves the api fact on a successful call to the same endpoint', async () => {
    const fixture = await setup()
    try {
      await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(7))
      await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(0))
      const facts = await fixture.facts()
      assert.equal(facts.length, 1)
      assert.equal(facts[0]?.kind, 'api_unavailable')
      assert.equal(facts[0]?.status, 'resolved')
    } finally {
      await fixture.cleanup()
    }
  })

  it('resolves both api and command facts on a successful call', async () => {
    const fixture = await setup()
    try {
      const command = `curl ${URL_}`
      await fixture.store.recordFact(commandFact(command), { operationId: 'seed-command' })
      await fixture.policy.postExecute(bashExec(command), bashResult(7))
      await fixture.policy.postExecute(bashExec(command), bashResult(0))
      const facts = await fixture.facts()
      assert.equal(facts.length, 2)
      assert.deepEqual(facts.map(fact => fact.kind).sort(), ['api_unavailable', 'command_failed'])
      assert.ok(facts.every(fact => fact.status === 'resolved'))
    } finally {
      await fixture.cleanup()
    }
  })

  it('lets the api fact take precedence over a command fact for its endpoint', async () => {
    const fixture = await setup('jsonl', { mode: 'block' })
    try {
      const command = `curl ${URL_}`
      await fixture.store.recordFact(commandFact(command), { operationId: 'seed-command' })
      await fixture.policy.postExecute(bashExec(command), bashResult(7))
      const outcome = await fixture.policy.preExecute(bashExec(command))
      assert.equal(outcome?.kind, 'deny')
      assert.ok(outcome?.kind === 'deny' && outcome.reason.includes('api_unavailable'))
    } finally {
      await fixture.cleanup()
    }
  })

  it('allows a retry after apiRetryAfterMs and resolves on success', async () => {
    const fixture = await setup('jsonl', { mode: 'block', apiRetryAfterMs: 5 })
    try {
      await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(7))
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(await fixture.policy.preExecute(bashExec(`curl ${URL_}`)), undefined)
      await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(0))
      assert.equal((await fixture.facts())[0]?.status, 'resolved')
    } finally {
      await fixture.cleanup()
    }
  })

  it('does not double-record an api failure as command_failed', async () => {
    const fixture = await setup()
    try {
      await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(28))
      const facts = await fixture.facts()
      assert.equal(facts.length, 1)
      assert.equal(facts[0]?.kind, 'api_unavailable')
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('api_unavailable store/cli compatibility', () => {
  for (const backend of ['jsonl', 'sqlite'] as const) {
    it(`${backend}: stores the endpoint without a synthetic cwd and reads it back`, async () => {
      const fixture = await setup(backend)
      try {
        await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(7))
        const endpoint = 'https://api.example.test/v1/items'
        const entry = await fixture.store.getFact('', 'api_unavailable', JSON.stringify({ kind: 'api_unavailable', endpoint }))
        assert.ok(entry !== undefined)
        assert.equal(entry.fact.kind, 'api_unavailable')
        assert.equal(entry.fact.fingerprint.kind, 'api_unavailable')
        assert.ok(entry.fact.fingerprint.kind === 'api_unavailable')
        assert.equal('cwd' in (entry.fact.fingerprint as Record<string, unknown>), false)
      } finally {
        await fixture.cleanup()
      }
    })
  }

  it('an old ledger without api facts still reads cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'negledger-api-old-'))
    try {
      const first = new JsonlLedgerStore({ dir })
      await first.recordFact(commandFact('npm test'), { operationId: 'seed' })
      await first.close()
      const second = new JsonlLedgerStore({ dir })
      try {
        assert.equal((await second.queryFacts()).length, 1)
      } finally {
        await second.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('CLI lists the api_unavailable kind', async () => {
    const fixture = await setup('jsonl')
    try {
      await fixture.policy.postExecute(bashExec(`curl ${URL_}`), bashResult(7))
      await fixture.store.close()
      const result = await runCli(['--dir', fixture.dir, 'list'])
      assert.equal(result.code, 0)
      assert.ok(result.lines.some(line => line.includes('api_unavailable')))
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true })
    }
  })
})
