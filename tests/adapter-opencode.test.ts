/**
 * OpenCode adapter tests (v2.x ctx.tool.hook + file.edited, and v1.x hook map).
 * @module dsh-negative-ledger/tests/adapter-opencode
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  OPENCODE_CAPABILITIES,
  createOpenCodePlugin,
  createOpenCodeV1Hooks,
  registerOpenCodeHooks,
} from '../src/adapters/opencode.ts'
import type {
  OpenCodeBusEvent,
  OpenCodeToolAfterEvent,
  OpenCodeToolBeforeEvent,
  OpenCodeV2ContextLike,
} from '../src/adapters/opencode.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'negledger-opencode-'))
}

function mockOpenCodeV2Context(directory: string): {
  ctx: OpenCodeV2ContextLike
  before: () => ((event: OpenCodeToolBeforeEvent) => unknown) | undefined
  after: () => ((event: OpenCodeToolAfterEvent) => unknown) | undefined
  bus: () => ((event: OpenCodeBusEvent) => unknown) | undefined
} {
  let beforeFn: ((event: OpenCodeToolBeforeEvent) => unknown) | undefined
  let afterFn: ((event: OpenCodeToolAfterEvent) => unknown) | undefined
  let busFn: ((event: OpenCodeBusEvent) => unknown) | undefined
  const ctx: OpenCodeV2ContextLike = {
    directory,
    tool: {
      hook(event: 'execute.before' | 'execute.after', handler: (e: never) => unknown) {
        if (event === 'execute.before') beforeFn = handler as (e: OpenCodeToolBeforeEvent) => unknown
        else afterFn = handler as (e: OpenCodeToolAfterEvent) => unknown
      },
    },
    event: {
      subscribe(handler) {
        busFn = handler
      },
    },
  }
  return { ctx, before: () => beforeFn, after: () => afterFn, bus: () => busFn }
}

describe('OpenCode v2 adapter', () => {
  it('declares Tier 2 capabilities', () => {
    assert.equal(OPENCODE_CAPABILITIES.host, 'opencode')
    assert.equal(OPENCODE_CAPABILITIES.tier, 2)
    assert.equal(OPENCODE_CAPABILITIES.preExecuteDeny, true)
    assert.equal(OPENCODE_CAPABILITIES.fsObservation, 'stat-synthesized')
  })

  it('blocks repeated failed bash commands by throwing in execute.before', async () => {
    const dir = tempDir()
    const work = tempDir()
    const mock = mockOpenCodeV2Context(work)
    const plugin = createOpenCodePlugin({ dir, mode: 'block' })
    const registered = await plugin.setup(mock.ctx)
    try {
      const before = mock.before()!
      const after = mock.after()!

      await before({ tool: 'bash', input: { command: 'npm test' }, id: 'c1', sessionID: 's1' })
      await after({
        tool: 'bash',
        input: { command: 'npm test' },
        id: 'c1',
        sessionID: 's1',
        status: 'completed',
        result: { output: 'FAIL', metadata: { exit: 1 } },
      })

      await assert.rejects(
        async () => {
          await before({ tool: 'bash', input: { command: 'npm test' }, id: 'c2', sessionID: 's1' })
        },
        /negative-ledger|failed|retry/i,
      )
    } finally {
      await registered.adapter.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('augments event.result with advisory in warn mode without throwing', async () => {
    const dir = tempDir()
    const work = tempDir()
    const mock = mockOpenCodeV2Context(work)
    const registered = await registerOpenCodeHooks(mock.ctx, { dir, mode: 'warn', warningRepeatAfterMs: 0 })
    try {
      const before = mock.before()!
      const after = mock.after()!

      await before({ tool: 'bash', input: { command: 'make build' }, id: 'c1', sessionID: 's1' })
      await after({
        tool: 'bash',
        input: { command: 'make build' },
        id: 'c1',
        sessionID: 's1',
        status: 'completed',
        result: { output: 'error: missing target', metadata: { exit: 2 } },
      })

      await before({ tool: 'bash', input: { command: 'make build' }, id: 'c2', sessionID: 's1' })
      const repeatEvent: OpenCodeToolAfterEvent = {
        tool: 'bash',
        input: { command: 'make build' },
        id: 'c2',
        sessionID: 's1',
        status: 'completed',
        result: { output: 'error: missing target', metadata: { exit: 2 } },
      }
      await after(repeatEvent)
      assert.ok(typeof repeatEvent.result?.output === 'string')
      assert.ok(repeatEvent.result.output.includes('error: missing target'))
      assert.ok(repeatEvent.result.output.length > 'error: missing target'.length)
    } finally {
      await registered.adapter.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('invalidates file_missing on file.edited bus event after file creation', async () => {
    const dir = tempDir()
    const work = tempDir()
    const missing = join(work, 'absent.ts')
    const mock = mockOpenCodeV2Context(work)
    const registered = await registerOpenCodeHooks(mock.ctx, { dir, mode: 'block' })
    try {
      const before = mock.before()!
      const after = mock.after()!
      const bus = mock.bus()!

      await before({ tool: 'read', input: { filePath: missing }, id: 'r1', sessionID: 's1' })
      await after({
        tool: 'read',
        input: { filePath: missing },
        id: 'r1',
        sessionID: 's1',
        status: 'error',
        error: new Error('ENOENT: no such file or directory'),
      })

      // Blocked while absent
      await assert.rejects(
        async () => { await before({ tool: 'read', input: { filePath: missing }, id: 'r2', sessionID: 's1' }) },
      )

      // File created + file.edited event -> unblocked
      writeFileSync(missing, 'export const ok = true\n')
      await bus({ type: 'file.edited', properties: { file: missing } })
      await registered.adapter.drain()

      await before({ tool: 'read', input: { filePath: missing }, id: 'r3', sessionID: 's1' })
    } finally {
      await registered.adapter.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })
})

describe('OpenCode v1 compatibility adapter', () => {
  it('blocks repeated failed bash commands via tool.execute.before', async () => {
    const dir = tempDir()
    const work = tempDir()
    const hooks = createOpenCodeV1Hooks({ dir, mode: 'block', cwd: work })
    try {
      await hooks['tool.execute.before']({ tool: 'bash', sessionID: 's1', callID: 'c1' }, { args: { command: 'cargo check' } })
      await hooks['tool.execute.after'](
        { tool: 'bash', sessionID: 's1', callID: 'c1' },
        { output: 'error[E0425]', metadata: { exit: 101 } },
      )

      await assert.rejects(
        async () => {
          await hooks['tool.execute.before']({ tool: 'bash', sessionID: 's1', callID: 'c2' }, { args: { command: 'cargo check' } })
        },
      )
    } finally {
      await hooks.adapter.close()
      rmSync(dir, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })
})
