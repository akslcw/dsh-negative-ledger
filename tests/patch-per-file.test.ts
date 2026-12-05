import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createLedgerPolicy } from '../src/plugin.ts'
import type { ExecLike, LedgerPolicyConfig, ResultLike } from '../src/plugin.ts'
import { JsonlLedgerStore } from '../src/store-jsonl.ts'
import { SqliteLedgerStore } from '../src/store-sqlite.ts'
import type { NegativeFact } from '../src/types.ts'

const CWD = '/ws'

function commandFingerprint(fact: NegativeFact) {
  return fact.fingerprint.kind === 'command_failed' ? fact.fingerprint : undefined
}

function patchExec(input: string, cwd = CWD): ExecLike {
  return { name: 'apply_patch', arguments: { input }, agent: { session: { header: { cwd } } } }
}

function patch(...lines: string[]): string {
  return ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
}

function refusal(
  code: string,
  entries: Array<{ index: number; kind: string; path: string; line: number }>,
  detail = 'cannot apply operation',
): ResultLike {
  const lines = entries.map(entry =>
    `- operation ${entry.index + 1} (${entry.kind} ${CWD}/${entry.path}, patch line ${entry.line}): ${detail}`,
  )
  return {
    isError: true,
    error: {
      message: `Patch rejected before any change (${entries.length} problems):\n${lines.join('\n')}`,
      info: { code },
    },
  }
}

function commitOp(
  index: number,
  kind: string,
  path: string,
  status: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { index, kind, path, patchLine: index + 2, status, ...extra }
}

function commit(operations: Record<string, unknown>[], cancelled = false): ResultLike {
  return { isError: false, value: { phase: 'commit', cancelled, operations, affectedPaths: [] } }
}

async function setupSqlite(mode: 'warn' | 'block' = 'block', extra: LedgerPolicyConfig = {}, dir?: string) {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'negledger-patch-sqlite-'))
  const store = new SqliteLedgerStore({ dir: root })
  const policy = createLedgerPolicy(store, { mode, ...extra })
  return {
    dir: root,
    store,
    policy,
    owned: dir === undefined,
    async facts() {
      return (await store.queryFacts()).map(entry => entry.fact)
    },
    async entries() {
      return await store.queryFacts()
    },
    async cleanup() {
      await store.close()
      if (dir === undefined) rmSync(root, { recursive: true, force: true })
    },
  }
}

async function setup(mode: 'warn' | 'block' = 'warn', extra: LedgerPolicyConfig = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'negledger-patch-'))
  const store = new JsonlLedgerStore({ dir })
  const policy = createLedgerPolicy(store, { mode, ...extra })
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

describe('apply_patch per-file recording', () => {
  it('records a single-refusal Update as one per-file fact and denies a repeat of that file', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      const facts = await fixture.facts()
      assert.equal(facts.length, 1)
      const fact = facts[0]!
      assert.deepEqual(fact.fingerprint, {
        kind: 'command_failed',
        tool: 'apply_patch',
        commandLine: 'patch update a.txt',
        patchOperation: 'update',
        patchPath: 'a.txt',
        cwd: CWD,
      })
      assert.equal(fact.claim, 'patch update failed: a.txt (FS_PATCH_MISMATCH)')
      assert.deepEqual(fact.evidence[0], { role: 'outcome', kind: 'error-code', code: 'FS_PATCH_MISMATCH' })

      const block = await setup('block')
      try {
        await block.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
        const outcome = await block.policy.preExecute(patchExec(text))
        assert.equal(outcome?.kind, 'deny')
        assert.ok(outcome?.kind === 'deny' && outcome.reason.includes('a.txt'))
        // A different file does not match.
        assert.equal(await block.policy.preExecute(patchExec(patch('*** Update File: b.txt', '@@', '-old', '+new'))), undefined)
      } finally {
        block.cleanup()
      }
    } finally {
      fixture.cleanup()
    }
  })

  it('records an Add commit failure (FS_ALREADY_EXISTS) per file and denies a repeat', async () => {
    const fixture = await setup('block')
    try {
      const text = patch('*** Add File: b.txt', '+x')
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'add', '/ws/b.txt', 'failed', { code: 'FS_ALREADY_EXISTS', message: 'exists' }),
      ]))
      const fact = (await fixture.facts())[0]!
      assert.equal(fact.fingerprint.kind, 'command_failed')
      assert.equal(fact.fingerprint.patchOperation, 'add')
      assert.equal(fact.fingerprint.patchPath, 'b.txt')
      assert.equal(fact.claim, 'patch add failed: b.txt (FS_ALREADY_EXISTS)')
      assert.equal((await fixture.policy.preExecute(patchExec(text)))?.kind, 'deny')
    } finally {
      fixture.cleanup()
    }
  })

  it('records a Delete commit failure (FS_PERMISSION_DENIED) per file and denies a repeat', async () => {
    const fixture = await setup('block')
    try {
      const text = patch('*** Delete File: c.txt')
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'delete', '/ws/c.txt', 'failed', { code: 'FS_PERMISSION_DENIED', message: 'denied' }),
      ]))
      const fact = (await fixture.facts())[0]!
      const fingerprint = commandFingerprint(fact)!
      assert.equal(fingerprint.patchOperation, 'delete')
      assert.equal(fingerprint.patchPath, 'c.txt')
      assert.equal(fact.claim, 'patch delete failed: c.txt (FS_PERMISSION_DENIED)')
      assert.equal((await fixture.policy.preExecute(patchExec(text)))?.kind, 'deny')
    } finally {
      fixture.cleanup()
    }
  })

  it('records a partial Move failure against both source and destination', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '*** Move to: b.txt', '@@', '-old', '+new')
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'move', '/ws/a.txt', 'failed', {
          destination: '/ws/b.txt', code: 'FS_PERMISSION_DENIED', message: 'source removal denied',
          changes: [{ path: '/ws/b.txt', before: null, after: 'new\n' }],
        }),
      ]))
      const fact = (await fixture.facts())[0]!
      const fingerprint = commandFingerprint(fact)!
      assert.equal(fingerprint.commandLine, 'patch move a.txt')
      assert.equal(fingerprint.patchOperation, 'move')
      assert.equal(fingerprint.patchPath, 'a.txt')
      assert.equal(fingerprint.destination, 'b.txt')
      assert.equal(fact.claim, 'patch move failed: a.txt -> b.txt (FS_PERMISSION_DENIED)')

      const block = await setup('block')
      try {
        await block.policy.postExecute(patchExec(text), commit([
          commitOp(0, 'move', '/ws/a.txt', 'failed', {
            destination: '/ws/b.txt', code: 'FS_PERMISSION_DENIED', message: 'source removal denied',
          }),
        ]))
        assert.equal((await block.policy.preExecute(patchExec(text)))?.kind, 'deny')
      } finally {
        block.cleanup()
      }
    } finally {
      fixture.cleanup()
    }
  })

  it('falls back to the whole patch for FS_SAME_TARGET', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '*** Move to: ./a.txt', '@@', '-old', '+new')
      await fixture.policy.postExecute(patchExec(text), refusal('FS_SAME_TARGET', [{ index: 0, kind: 'move', path: 'a.txt', line: 2 }]))
      const fact = (await fixture.facts())[0]!
      assert.deepEqual(fact.fingerprint, {
        kind: 'command_failed', tool: 'apply_patch', commandLine: text, cwd: CWD,
      })
      assert.equal(fact.claim, 'patch failed: FS_SAME_TARGET (apply_patch)')
    } finally {
      fixture.cleanup()
    }
  })

  it('falls back to the whole patch for multi-refusal errors', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-a', '+b', '*** Update File: c.txt', '@@', '-c', '+d')
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [
        { index: 0, kind: 'update', path: 'a.txt', line: 2 },
        { index: 1, kind: 'update', path: 'c.txt', line: 6 },
      ]))
      const facts = await fixture.facts()
      assert.equal(facts.length, 1)
      assert.deepEqual(facts[0]!.fingerprint, {
        kind: 'command_failed', tool: 'apply_patch', commandLine: text, cwd: CWD,
      })
    } finally {
      fixture.cleanup()
    }
  })

  it('falls back to the whole patch when the parser refuses the text', async () => {
    const fixture = await setup('warn')
    try {
      const text = '*** Begin Patch\n*** Unknown: a\n*** End Patch'
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      const fact = (await fixture.facts())[0]!
      assert.deepEqual(fact.fingerprint, {
        kind: 'command_failed', tool: 'apply_patch', commandLine: text, cwd: CWD,
      })
    } finally {
      fixture.cleanup()
    }
  })

  it('keeps reading a legacy whole-patch fact for the exact same patch text', async () => {
    const fixture = await setup('block')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new', '*** Update File: b.txt', '@@', '-x', '+y')
      // Multi-refusal creates the legacy whole-patch fact.
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [
        { index: 0, kind: 'update', path: 'a.txt', line: 2 },
        { index: 1, kind: 'update', path: 'b.txt', line: 6 },
      ]))
      const legacyFingerprint = commandFingerprint((await fixture.facts())[0]!)
      assert.equal(legacyFingerprint?.commandLine, text)
      assert.equal((await fixture.policy.preExecute(patchExec(text)))?.kind, 'deny')
      assert.equal(await fixture.policy.preExecute(patchExec(patch('*** Update File: a.txt', '@@', '-old', '+new'))), undefined)
    } finally {
      fixture.cleanup()
    }
  })

  it('does not resolve a fact or the legacy fact on a partial commit value', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new', '*** Update File: b.txt', '@@', '-x', '+y')
      // Per-file fact for a (first failure), and a legacy whole-patch fact.
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [
        { index: 0, kind: 'update', path: 'a.txt', line: 2 },
        { index: 1, kind: 'update', path: 'b.txt', line: 6 },
      ]))
      // Partial commit: a completed, b failed. Neither a's fact nor the legacy
      // exact-text fact is a success.
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
        commitOp(1, 'update', '/ws/b.txt', 'failed', { code: 'FS_PATCH_MISMATCH', message: 'mismatch' }),
        commitOp(2, 'update', '/ws/c.txt', 'skipped'),
      ]))
      const facts = await fixture.facts()
      const a = facts.find(fact => commandFingerprint(fact)?.patchPath === 'a.txt')
      const legacy = facts.find(fact => commandFingerprint(fact)?.commandLine === text)
      assert.equal(a?.status, 'resolved')
      assert.equal(legacy?.status, 'active')
      // b's failure is now a per-file fact.
      const b = facts.find(fact => commandFingerprint(fact)?.patchPath === 'b.txt')
      assert.equal(b?.status, 'active')
      assert.equal(b?.claim, 'patch update failed: b.txt (FS_PATCH_MISMATCH)')
    } finally {
      fixture.cleanup()
    }
  })

  it('resolves per-file facts only for completed operations on a full commit', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new', '*** Add File: b.txt', '+x')
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
        commitOp(1, 'add', '/ws/b.txt', 'completed', { changes: [{ path: '/ws/b.txt', before: null, after: 'x\n' }] }),
      ]))
      const a = (await fixture.facts()).find(fact => commandFingerprint(fact)?.patchPath === 'a.txt')
      assert.equal(a?.status, 'resolved')
    } finally {
      fixture.cleanup()
    }
  })

  it('warns on a direct repeat with honest counters', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      const error = refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }])
      await fixture.policy.postExecute(patchExec(text), error)
      const contexts = await fixture.policy.postExecute(patchExec(text), error)
      assert.equal(contexts.length, 1)
      assert.ok(contexts[0]?.content[0]?.text.includes('a.txt'))
      const summary = await fixture.store.summarize()
      assert.equal(summary.duplicateFailuresObserved, 1)
      assert.equal(summary.warningsEmitted, 1)
    } finally {
      fixture.cleanup()
    }
  })

  it('warns and counts when a precheck advisory is followed by a failed operation', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      const error = refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }])
      await fixture.policy.postExecute(patchExec(text), error)
      assert.equal(await fixture.policy.preExecute(patchExec(text)), undefined)
      const contexts = await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'failed', { code: 'FS_PATCH_MISMATCH', message: 'mismatch' }),
      ]))
      assert.equal(contexts.length, 1)
      assert.ok(contexts[0]?.content[0]?.text.includes('a.txt'))
      const summary = await fixture.store.summarize()
      assert.equal(summary.duplicateFailuresObserved, 1)
      assert.equal(summary.warningsEmitted, 1)
    } finally {
      fixture.cleanup()
    }
  })

  it('lists every blocking file when a patch matches more than one fact', async () => {
    const fixture = await setup('block')
    try {
      const updateText = patch('*** Update File: a.txt', '@@', '-old', '+new')
      await fixture.policy.postExecute(patchExec(updateText), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      const addText = patch('*** Add File: b.txt', '+x')
      await fixture.policy.postExecute(patchExec(addText), commit([
        commitOp(0, 'add', '/ws/b.txt', 'failed', { code: 'FS_ALREADY_EXISTS', message: 'exists' }),
      ]))
      const both = patch('*** Update File: a.txt', '@@', '-old', '+new', '*** Add File: b.txt', '+x')
      const outcome = await fixture.policy.preExecute(patchExec(both))
      assert.equal(outcome?.kind, 'deny')
      assert.ok(outcome?.kind === 'deny' && outcome.reason.includes('a.txt') && outcome.reason.includes('b.txt'))
    } finally {
      fixture.cleanup()
    }
  })

  it('leases a stale-allow per-file fact and resolves it on a completed operation', async () => {
    const fixture = await setup('block')
    try {
      const actor = (filePath: string) => ({
        name: 'read', arguments: { file_path: filePath },
        agent: { session: { header: { cwd: CWD } } },
      })
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v1' }, actor('a.txt'))
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      const recorded = (await fixture.facts())[0]!
      assert.ok(recorded.evidence.some(witness => witness.role === 'precondition' && witness.kind === 'file-state'))
      // The file changes: the fact is no longer a hard block, so the patch is
      // allowed to compete for a verification lease.
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v2' }, actor('a.txt'))
      assert.equal(await fixture.policy.preExecute(patchExec(text)), undefined)
      const contexts = await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
      ]))
      assert.ok(contexts.some(context => context.content[0]?.text.includes('verification is allowed')))
      assert.equal((await fixture.facts())[0]!.status, 'resolved')
      const summary = await fixture.store.summarize()
      assert.equal(summary.callsDenied, 0)
    } finally {
      fixture.cleanup()
    }
  })

  it('releases a lease without resolving or recording on an unknown outcome', async () => {
    const fixture = await setup('block')
    try {
      const actor = {
        name: 'read', arguments: { file_path: 'a.txt' },
        agent: { session: { header: { cwd: CWD } } },
      }
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v1' }, actor)
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v2' }, actor)
      assert.equal(await fixture.policy.preExecute(patchExec(text)), undefined)
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'unknown', { code: 'FS_IO_ERROR', message: 'reply lost' }),
      ]))
      const entries = await fixture.store.queryFacts()
      assert.equal(entries.length, 1)
      // The precheck already committed the stale transition; an unknown outcome
      // neither resolves nor records, and the lease is released.
      assert.equal(entries[0]?.fact.status, 'stale')
      assert.equal(entries[0]?.lease, undefined)
    } finally {
      fixture.cleanup()
    }
  })

  it('resolves the legacy exact-text fact only on a fully completed commit', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new', '*** Update File: b.txt', '@@', '-x', '+y')
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [
        { index: 0, kind: 'update', path: 'a.txt', line: 2 },
        { index: 1, kind: 'update', path: 'b.txt', line: 6 },
      ]))
      const legacy = (await fixture.facts()).find(fact => commandFingerprint(fact)?.commandLine === text)!
      assert.equal(legacy.status, 'active')
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
        commitOp(1, 'update', '/ws/b.txt', 'completed', { changes: [{ path: '/ws/b.txt', before: 'x\n', after: 'y\n' }] }),
      ]))
      const after = (await fixture.facts()).find(fact => commandFingerprint(fact)?.commandLine === text)!
      assert.equal(after.status, 'resolved')
    } finally {
      fixture.cleanup()
    }
  })


  it('falls back to the whole patch for a commit-level FS_SAME_TARGET operation', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '*** Move to: ./a.txt', '@@', '-old', '+new')
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'move', '/ws/a.txt', 'failed', {
          destination: '/ws/a.txt', code: 'FS_SAME_TARGET', message: 'move to itself',
        }),
      ]))
      const fact = (await fixture.facts())[0]!
      assert.equal(commandFingerprint(fact)?.commandLine, text)
      assert.equal(fact.claim, 'patch failed: FS_SAME_TARGET (apply_patch)')
    } finally {
      fixture.cleanup()
    }
  })


  it('grants and settles one lease per matched file in a multi-file patch', async () => {
    const fixture = await setup('block')
    try {
      const actor = (filePath: string) => ({
        name: 'read', arguments: { file_path: filePath },
        agent: { session: { header: { cwd: CWD } } },
      })
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new', '*** Update File: b.txt', '@@', '-x', '+y')
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'a1' }, actor('a.txt'))
      await fixture.policy.observeFs({ displayPath: '/ws/b.txt' }, { kind: 'present', version: 'b1' }, actor('b.txt'))
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 1, kind: 'update', path: 'b.txt', line: 6 }]))
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'a2' }, actor('a.txt'))
      await fixture.policy.observeFs({ displayPath: '/ws/b.txt' }, { kind: 'present', version: 'b2' }, actor('b.txt'))
      assert.equal(await fixture.policy.preExecute(patchExec(text)), undefined)
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
        commitOp(1, 'update', '/ws/b.txt', 'completed', { changes: [{ path: '/ws/b.txt', before: 'x\n', after: 'y\n' }] }),
      ]))
      const perFile = (await fixture.facts()).filter(fact => commandFingerprint(fact)?.patchPath !== undefined)
      assert.deepEqual(perFile.map(fact => fact.status).sort(), ['resolved', 'resolved'])
    } finally {
      fixture.cleanup()
    }
  })

  it('settles completed and failed operations independently when both had leases', async () => {
    const fixture = await setup('block')
    try {
      const actor = (filePath: string) => ({
        name: 'read', arguments: { file_path: filePath },
        agent: { session: { header: { cwd: CWD } } },
      })
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new', '*** Update File: b.txt', '@@', '-x', '+y')
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'a1' }, actor('a.txt'))
      await fixture.policy.observeFs({ displayPath: '/ws/b.txt' }, { kind: 'present', version: 'b1' }, actor('b.txt'))
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [{ index: 1, kind: 'update', path: 'b.txt', line: 6 }]))
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'a2' }, actor('a.txt'))
      await fixture.policy.observeFs({ displayPath: '/ws/b.txt' }, { kind: 'present', version: 'b2' }, actor('b.txt'))
      assert.equal(await fixture.policy.preExecute(patchExec(text)), undefined)
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
        commitOp(1, 'update', '/ws/b.txt', 'failed', { code: 'FS_PATCH_MISMATCH', message: 'mismatch' }),
      ]))
      const facts = await fixture.facts()
      const a = facts.find(fact => commandFingerprint(fact)?.patchPath === 'a.txt')
      const b = facts.find(fact => commandFingerprint(fact)?.patchPath === 'b.txt')
      assert.equal(a?.status, 'resolved')
      assert.equal(b?.status, 'active')
    } finally {
      fixture.cleanup()
    }
  })


  it('keeps a legacy whole-patch advisory alive on the first per-file repeat', async () => {
    const fixture = await setup('warn')
    try {
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new', '*** Update File: b.txt', '@@', '-x', '+y')
      // A 0.3.0-era legacy fact: the multi-refusal fallback has no per-file key.
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [
        { index: 0, kind: 'update', path: 'a.txt', line: 2 },
        { index: 1, kind: 'update', path: 'b.txt', line: 6 },
      ]))
      assert.equal(await fixture.policy.preExecute(patchExec(text)), undefined)
      // The next failure is attributed to one file (single refusal); the new
      // per-file fact is a first failure, so the legacy fact supplies the repeat
      // advisory.
      const contexts = await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [
        { index: 0, kind: 'update', path: 'a.txt', line: 2 },
      ]))
      assert.equal(contexts.length, 1)
      assert.ok(contexts[0]?.content[0]?.text.includes('patch failed: FS_PATCH_MISMATCH'))
      const summary = await fixture.store.summarize()
      assert.equal(summary.duplicateFailuresObserved, 1)
      assert.equal(summary.warningsEmitted, 1)
      const facts = await fixture.facts()
      assert.equal(facts.filter(fact => commandFingerprint(fact)?.patchPath === 'a.txt').length, 1)
      assert.equal(facts.filter(fact => commandFingerprint(fact)?.commandLine === text).length, 1)
    } finally {
      fixture.cleanup()
    }
  })


  it('uses the refusal displayPath for preflight evidence when only that key was observed', async () => {
    const fixture = await setup('warn')
    try {
      // A patch-created file is observed only under its resolved displayPath
      // (apply_patch has no file_path actor, so no scoped model key exists).
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v1' })
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      await fixture.policy.postExecute(patchExec(text), refusal('FS_PATCH_MISMATCH', [
        { index: 0, kind: 'update', path: 'a.txt', line: 2 },
      ]))
      const fact = (await fixture.facts())[0]!
      assert.ok(fact.evidence.some(witness =>
        witness.role === 'precondition' && witness.kind === 'file-state'
        && witness.path === '/ws/a.txt' && witness.observed === 'present' && witness.version === 'v1'))
    } finally {
      fixture.cleanup()
    }
  })


  it('records a whole-patch fallback for an unparsable partial commit', async () => {
    const fixture = await setup('warn')
    try {
      // The host accepts this degenerate EOF form; the header-only parser
      // refuses it, so the 0.2.0 whole-patch path must cover the failed commit.
      const text = '*** Begin Patch\n*** Update File: a.txt\n*** End of File\n+b\n*** End Patch'
      await fixture.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'failed', { code: 'FS_PATCH_MISMATCH', message: 'mismatch' }),
      ]))
      const fact = (await fixture.facts())[0]!
      assert.equal(commandFingerprint(fact)?.commandLine, text)
      assert.equal(fact.claim, 'patch failed: FS_PATCH_MISMATCH (apply_patch)')
    } finally {
      fixture.cleanup()
    }
  })


  it('does not self-collide when one patch touches the same file twice (SQLite leases)', async () => {
    const fixture = await setupSqlite('block')
    let dir = fixture.dir
    try {
      const actor = {
        name: 'read', arguments: { file_path: 'a.txt' },
        agent: { session: { header: { cwd: CWD } } },
      }
      const text = patch(
        '*** Update File: a.txt', '@@', '-old', '+new',
        '*** Update File: a.txt', '@@', '-more', '+other',
      )
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v1' }, actor)
      const exec = patchExec(text)
      await fixture.policy.postExecute(exec, refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v2' }, actor)
      assert.equal(await fixture.policy.preExecute(exec), undefined)
      await fixture.policy.postExecute(exec, commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
        commitOp(1, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'more\n', after: 'other\n' }] }),
      ]))
      const perFile = (await fixture.facts()).filter(fact => commandFingerprint(fact)?.patchPath === 'a.txt')
      assert.deepEqual(perFile.map(fact => fact.status), ['resolved'])
    } finally {
      await fixture.cleanup()
    }
  })

  it('settles a stale-allow lease as failed on a failed operation (SQLite)', async () => {
    const fixture = await setupSqlite('block')
    try {
      const actor = {
        name: 'read', arguments: { file_path: 'a.txt' },
        agent: { session: { header: { cwd: CWD } } },
      }
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v1' }, actor)
      const exec = patchExec(text)
      await fixture.policy.postExecute(exec, refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v2' }, actor)
      assert.equal(await fixture.policy.preExecute(exec), undefined)
      await fixture.policy.postExecute(exec, commit([
        commitOp(0, 'update', '/ws/a.txt', 'failed', { code: 'FS_PATCH_MISMATCH', message: 'mismatch' }),
      ]))
      const entries = await fixture.entries()
      assert.equal(entries.length, 1)
      assert.equal(entries[0]?.fact.status, 'active')
      assert.equal(entries[0]?.lease, undefined)
    } finally {
      await fixture.cleanup()
    }
  })

  it('does not resolve a completed operation while another owner holds the lease (SQLite)', async () => {
    const first = await setupSqlite('block')
    const second = await setupSqlite('block', {}, first.dir)
    try {
      const actor = {
        name: 'read', arguments: { file_path: 'a.txt' },
        agent: { session: { header: { cwd: CWD } } },
      }
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      await first.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v1' }, actor)
      const firstExec = patchExec(text)
      await first.policy.postExecute(firstExec, refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await first.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v2' }, actor)
      assert.equal(await first.policy.preExecute(firstExec), undefined)
      // The second policy has no lease, sees a completed operation, and must
      // leave the actively leased (already stale) fact alone.
      await second.policy.postExecute(patchExec(text), commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
      ]))
      assert.equal((await second.entries())[0]?.fact.status, 'stale')
      assert.notEqual((await second.entries())[0]?.lease, undefined)
      await first.policy.postExecute(firstExec, commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
      ]))
      assert.equal((await first.entries())[0]?.fact.status, 'resolved')
    } finally {
      await second.cleanup()
      await first.cleanup()
    }
  })

  it('denies a second concurrent precheck while the lease is held (SQLite)', async () => {
    const first = await setupSqlite('block')
    const second = await setupSqlite('block', {}, first.dir)
    try {
      const actor = {
        name: 'read', arguments: { file_path: 'a.txt' },
        agent: { session: { header: { cwd: CWD } } },
      }
      const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
      await first.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v1' }, actor)
      const firstExec = patchExec(text)
      await first.policy.postExecute(firstExec, refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await first.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v2' }, actor)
      assert.equal(await first.policy.preExecute(firstExec), undefined)
      // The second owner must hold a changed observation to reach the
      // verification-retry branch; without one the conservative verdict is the
      // fact's own cooldown block, not a lease conflict.
      await second.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v2' })
      const outcome = await second.policy.preExecute(patchExec(text))
      assert.equal(outcome?.kind, 'deny')
      assert.ok(outcome?.kind === 'deny' && /in progress/.test(outcome.reason))
    } finally {
      await second.cleanup()
      await first.cleanup()
    }
  })


  it('records a fresh fact when a later same-file operation fails after an earlier one completed (SQLite)', async () => {
    const fixture = await setupSqlite('block')
    try {
      const actor = {
        name: 'read', arguments: { file_path: 'a.txt' },
        agent: { session: { header: { cwd: CWD } } },
      }
      const text = patch(
        '*** Update File: a.txt', '@@', '-old', '+new',
        '*** Update File: a.txt', '@@', '-more', '+other',
      )
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v1' }, actor)
      const exec = patchExec(text)
      await fixture.policy.postExecute(exec, refusal('FS_PATCH_MISMATCH', [{ index: 0, kind: 'update', path: 'a.txt', line: 2 }]))
      await fixture.policy.observeFs({ displayPath: '/ws/a.txt' }, { kind: 'present', version: 'v2' }, actor)
      assert.equal(await fixture.policy.preExecute(exec), undefined)
      await fixture.policy.postExecute(exec, commit([
        commitOp(0, 'update', '/ws/a.txt', 'completed', { changes: [{ path: '/ws/a.txt', before: 'old\n', after: 'new\n' }] }),
        commitOp(1, 'update', '/ws/a.txt', 'failed', { code: 'FS_PATCH_MISMATCH', message: 'second hunk mismatch' }),
      ]))
      const perFile = (await fixture.facts()).filter(fact => commandFingerprint(fact)?.patchPath === 'a.txt')
      assert.equal(perFile.length, 1)
      assert.equal(perFile[0]?.status, 'active')
      assert.equal(perFile[0]?.claim, 'patch update failed: a.txt (FS_PATCH_MISMATCH)')
    } finally {
      await fixture.cleanup()
    }
  })


  it('records first-operation commit-wrapper refusals per file for the expanded file codes', async () => {
    const codes = ['FS_PERMISSION_DENIED', 'FS_NOT_FOUND', 'FS_NOT_TEXT', 'FS_TOO_LARGE', 'FS_NOT_REGULAR_FILE']
    for (const code of codes) {
      const fixture = await setup('warn')
      try {
        const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
        // The host wraps a first-operation commit failure in the same
        // preflight-shaped error: isError + one refusal line, no operations[].
        await fixture.policy.postExecute(patchExec(text), refusal(code, [
          { index: 0, kind: 'update', path: 'a.txt', line: 2 },
        ]))
        const fact = (await fixture.facts())[0]!
        const fingerprint = commandFingerprint(fact)!
        assert.equal(fingerprint.patchPath, 'a.txt', code)
        assert.equal(fact.claim, `patch update failed: a.txt (${code})`)
      } finally {
        fixture.cleanup()
      }
    }
  })

  it('keeps multi-refusal expanded codes as a whole-patch fallback', async () => {
    for (const code of ['FS_PERMISSION_DENIED', 'FS_NOT_FOUND']) {
      const fixture = await setup('warn')
      try {
        const text = patch('*** Update File: a.txt', '@@', '-a', '+b', '*** Update File: c.txt', '@@', '-c', '+d')
        await fixture.policy.postExecute(patchExec(text), refusal(code, [
          { index: 0, kind: 'update', path: 'a.txt', line: 2 },
          { index: 1, kind: 'update', path: 'c.txt', line: 6 },
        ]))
        const fact = (await fixture.facts())[0]!
        assert.equal(commandFingerprint(fact)?.commandLine, text)
        assert.equal(fact.claim, `patch failed: ${code} (apply_patch)`)
      } finally {
        fixture.cleanup()
      }
    }
  })

  it('still ignores single-refusal codes that are not disproven file effects', async () => {
    for (const code of ['FS_NOT_OBSERVED', 'FS_STALE_VERSION', 'FS_SANDBOX_DENIED', 'FS_ABORTED', 'FS_IO_ERROR']) {
      const fixture = await setup('warn')
      try {
        const text = patch('*** Update File: a.txt', '@@', '-old', '+new')
        await fixture.policy.postExecute(patchExec(text), refusal(code, [
          { index: 0, kind: 'update', path: 'a.txt', line: 2 },
        ]))
        assert.equal((await fixture.facts()).length, 0, code)
      } finally {
        fixture.cleanup()
      }
    }
  })

})
