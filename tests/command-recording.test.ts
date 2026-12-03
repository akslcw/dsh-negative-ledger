import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createLedgerPolicy } from '../src/plugin.ts'
import type { CommandRecordingPolicy, ExecLike, LedgerPolicyConfig, ResultLike } from '../src/plugin.ts'
import { JsonlLedgerStore } from '../src/store-jsonl.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'negledger-recording-'))
}

function bashExec(command: string): ExecLike {
  return { name: 'bash', arguments: { command } }
}

function bashResult(exitCode: number, stderr = '', extra: Record<string, unknown> = {}): ResultLike {
  return { isError: false, value: { exitCode, stderr: { text: stderr }, ...extra } }
}

async function setup(extra: LedgerPolicyConfig = {}) {
  const dir = tempDir()
  const store = new JsonlLedgerStore({ dir })
  const policy = createLedgerPolicy(store, { mode: 'warn', ...extra })
  return {
    dir,
    store,
    policy,
    async facts() {
      return (await store.queryFacts()).map(entry => entry.fact)
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function recorded(
  extra: LedgerPolicyConfig,
  command: string,
  exitCode: number,
  stderr = '',
  valueExtra: Record<string, unknown> = {},
): Promise<boolean> {
  const fixture = await setup(extra)
  try {
    await fixture.policy.postExecute(bashExec(command), bashResult(exitCode, stderr, valueExtra))
    return (await fixture.facts()).length > 0
  } finally {
    fixture.cleanup()
  }
}

describe('command recording policy: expected-non-zero commands', () => {
  it('skips grep/rg no-match and usage errors, records an unexpected exit', async () => {
    assert.equal(await recorded({}, 'grep -q needle file', 1), false)
    assert.equal(await recorded({}, 'grep -q needle file', 2), false)
    assert.equal(await recorded({}, 'grep -q needle file', 3), true)
    assert.equal(await recorded({}, 'rg needle .', 1), false)
    assert.equal(await recorded({}, 'rg needle .', 2), false)
  })

  it('skips diff differences and trouble exits, records an unexpected exit', async () => {
    assert.equal(await recorded({}, 'diff a.txt b.txt', 1), false)
    assert.equal(await recorded({}, 'diff a.txt b.txt', 2), false)
    assert.equal(await recorded({}, 'diff a.txt b.txt', 3), true)
  })

  it('skips find partial failures', async () => {
    assert.equal(await recorded({}, 'find . -name x', 1), false)
    assert.equal(await recorded({}, 'find . -name x', 2), true)
  })

  it('matches the lexical command head only', async () => {
    // Leading env assignments and a path prefix are normalized.
    assert.equal(await recorded({}, 'FOO=bar /usr/bin/grep -q x file', 1), false)
    // Token boundary: grepfoo is not grep.
    assert.equal(await recorded({}, 'grepfoo x', 1), true)
    // Compound/wrapped commands fall back to the default action (record).
    assert.equal(await recorded({}, 'cd . && grep x', 1), true)
    assert.equal(await recorded({}, 'sudo grep x', 1), true)
  })
})

describe('command recording policy: test runners', () => {
  it('records a red pytest and skips runner/setup exits', async () => {
    assert.equal(await recorded({}, 'pytest -q', 1), true)
    for (const code of [2, 3, 4, 5]) assert.equal(await recorded({}, 'pytest -q', code), false)
    assert.equal(await recorded({}, 'python -m pytest', 3), false)
    assert.equal(await recorded({}, 'python3 -m pytest', 5), false)
  })

  it('distinguishes a red go test from a build failure', async () => {
    assert.equal(await recorded({}, 'go test ./...', 1, 'FAIL example 0.1s'), true)
    assert.equal(await recorded({}, 'go test ./...', 1, 'FAIL example [build failed]'), false)
    assert.equal(await recorded({}, 'go test ./...', 2), false)
  })

  it('distinguishes a red cargo test from a compile error', async () => {
    assert.equal(await recorded({}, 'cargo test', 101, 'test result: FAILED. 1 passed; 1 failed'), true)
    assert.equal(await recorded({}, 'cargo test', 101, 'error[E0425]: cannot find value `x`'), false)
  })

  it('distinguishes npm/pnpm/yarn test red from setup failures', async () => {
    assert.equal(await recorded({}, 'npm test', 1, '1 failing'), true)
    assert.equal(await recorded({}, 'npm test', 1, 'npm ERR! Missing script: "test"'), false)
    assert.equal(await recorded({}, 'pnpm test', 1, 'No test files found'), false)
    assert.equal(await recorded({}, 'yarn run test', 1, 'Failed to load config'), false)
    // A non-test npm script is not classified as a test runner.
    assert.equal(await recorded({}, 'npm run build', 1, 'boom'), true)
  })

  it('distinguishes jest/vitest red from setup failures', async () => {
    assert.equal(await recorded({}, 'jest', 1, 'Tests: 1 failed'), true)
    assert.equal(await recorded({}, 'jest', 1, 'No tests found, exiting with code 1'), false)
    assert.equal(await recorded({}, 'vitest run', 1, 'Failed to load config'), false)
  })

  it('matches setup signatures case-insensitively', async () => {
    assert.equal(await recorded({}, 'npm test', 1, 'NPM ERR! MISSING SCRIPT: "test"'), false)
  })
})

describe('command recording policy: network and invocation failures', () => {
  it('records curl transport failures, skips HTTP -f and usage exits', async () => {
    for (const code of [6, 7, 28, 35, 52, 56]) assert.equal(await recorded({}, 'curl https://example.test', code), true)
    assert.equal(await recorded({}, 'curl -f https://example.test', 22), false)
    assert.equal(await recorded({}, 'curl ftp://example.test', 1), false)
    assert.equal(await recorded({}, 'curl not-a-url', 3), false)
  })

  it('records wget network failures and skips server error responses', async () => {
    assert.equal(await recorded({}, 'wget https://example.test', 4), true)
    assert.equal(await recorded({}, 'wget https://example.test', 8), false)
  })

  it('skips invocation errors, sandbox rejections, runner failures, and cancellations', async () => {
    assert.equal(await recorded({}, 'make', 126), false)
    assert.equal(await recorded({}, 'make', 127), false)
    assert.equal(await recorded({}, 'make', 1, '', { aborted: true }), false)
    assert.equal(await recorded({}, 'make', 1, '', { sandbox: { denied: true } }), false)
    assert.equal(await recorded({}, 'make', 1, '', { sandbox: { runnerFailed: true } }), false)
    // A sandbox that did not deny the call leaves the normal failure recorded.
    assert.equal(await recorded({}, 'make', 1, '', { sandbox: { denied: false } }), true)
  })
})

describe('command recording policy: configuration', () => {
  it('lets a user rule override a built-in skip', async () => {
    const commandRecording: CommandRecordingPolicy = {
      rules: [{ commandTokens: ['grep'], exitCodes: [1], action: 'record' }],
    }
    assert.equal(await recorded({ commandRecording }, 'grep -q x file', 1), true)
  })

  it('applies defaultAction only when no rule matches', async () => {
    assert.equal(await recorded({ commandRecording: { defaultAction: 'skip' } }, 'make', 1), false)
    // Explicit record rules still win over a global skip default.
    assert.equal(await recorded({ commandRecording: { defaultAction: 'skip' } }, 'pytest -q', 1), true)
    assert.equal(await recorded({ commandRecording: { defaultAction: 'skip' } }, 'curl https://example.test', 7), true)
  })

  it('replaceDefaults removes the built-in table', async () => {
    const commandRecording: CommandRecordingPolicy = {
      replaceDefaults: true,
      rules: [{ commandTokens: ['grep'], exitCodes: [1], action: 'skip' }],
    }
    assert.equal(await recorded({ commandRecording }, 'grep -q x file', 1), false)
    assert.equal(await recorded({ commandRecording }, 'diff a.txt b.txt', 1), true)
  })

  it('scopes a rule to the configured tools', async () => {
    const fixture = await setup({
      commandRecording: {
        replaceDefaults: true,
        rules: [{ tools: ['bash'], commandTokens: ['grep'], exitCodes: [1], action: 'skip' }],
      },
    })
    try {
      await fixture.policy.postExecute({ name: 'bash', arguments: { command: 'grep x' } }, bashResult(1))
      await fixture.policy.postExecute({ name: 'pwsh', arguments: { command: 'grep x' } }, bashResult(1))
      const tools = (await fixture.facts()).map(fact => fact.fingerprint.kind === 'command_failed' ? fact.fingerprint.tool : '')
      assert.deepEqual(tools, ['pwsh'])
    } finally {
      fixture.cleanup()
    }
  })

  it('rejects malformed commandRecording configuration', async () => {
    const dir = tempDir()
    const store = new JsonlLedgerStore({ dir })
    const bad: unknown[] = [
      { defaultAction: 'maybe' },
      { rules: 'nope' },
      { replaceDefaults: 'yes' },
      { rules: [{ commandTokens: [], action: 'skip' }] },
      { rules: [{ commandTokens: [''], action: 'skip' }] },
      { rules: [{ commandTokens: ['grep'], exitCodes: [0], action: 'skip' }] },
      { rules: [{ commandTokens: ['grep'], action: 'skip', skipWhenStderr: ['x'] }] },
      { rules: [{ commandTokens: ['grep'], action: 'record', skipWhenStderr: [] }] },
      { rules: [null] },
    ]
    try {
      for (const commandRecording of bad) {
        assert.throws(
          () => createLedgerPolicy(store, { commandRecording: commandRecording as never }),
          /commandRecording/,
        )
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
