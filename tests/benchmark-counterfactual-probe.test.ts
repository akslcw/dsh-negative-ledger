/**
 * Tests for Benchmark Gate G2 decision-time counterfactual probe and
 * scenarios s7 (apply_patch per-file) & s8 (commandRecording skip).
 * @module dsh-negative-ledger/tests/benchmark-counterfactual-probe
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { probeDeniedCalls } from '../benchmark/counterfactual-probe.ts'
import { createLedgerPolicy } from '../src/plugin.ts'
import { SqliteLedgerStore } from '../src/store-sqlite.ts'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'negledger-g2-test-'))
}

describe('G2 decision-time counterfactual probe', () => {
  it('scores zero denials as assessed=true and counterfactuallySuccessfulDenials=0', () => {
    const work = tempDir()
    try {
      const report = probeDeniedCalls([], work)
      assert.equal(report.assessed, true)
      assert.equal(report.counterfactuallySuccessfulDenials, 0)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('distinguishes correct absent-file denials from false-block present-file denials', () => {
    const work = tempDir()
    writeFileSync(join(work, 'exists.txt'), 'ok\n')
    try {
      const correct = probeDeniedCalls([{ name: 'read', args: { file_path: 'missing.txt' } }], work)
      assert.equal(correct.assessed, true)
      assert.equal(correct.counterfactuallySuccessfulDenials, 0)

      const falseBlock = probeDeniedCalls([{ name: 'read', args: { file_path: 'exists.txt' } }], work)
      assert.equal(falseBlock.assessed, true)
      assert.equal(falseBlock.counterfactuallySuccessfulDenials, 1)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('probes bash commands on a private workspace copy without mutating the real workspace', () => {
    const work = tempDir()
    try {
      const report = probeDeniedCalls(
        [
          { name: 'bash', args: { command: 'exit 1' } },
          { name: 'bash', args: { command: 'echo side-effect > mutated.txt' } },
        ],
        work,
      )
      assert.equal(report.assessed, true)
      assert.equal(report.counterfactuallySuccessfulDenials, 1)
      // Real workspace must remain completely untouched
      assert.equal(existsSync(join(work, 'mutated.txt')), false)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('detects missing target in denied apply_patch calls', () => {
    const work = tempDir()
    try {
      const patch = [
        '*** Begin Patch',
        '*** Update File: missing-patch.txt',
        '@@',
        '-OLD',
        '+NEW',
        '*** End Patch',
      ].join('\n')
      const report = probeDeniedCalls([{ name: 'apply_patch', args: { input: patch } }], work)
      assert.equal(report.assessed, true)
      assert.equal(report.counterfactuallySuccessfulDenials, 0)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })
})

describe('Benchmark scenarios s7 (apply_patch) & s8 (commandRecording)', () => {
  it('loads valid s7 and s8 scenario JSON definitions with seed files', () => {
    const s7 = JSON.parse(readFileSync(join(projectRoot, 'benchmark', 'scenarios', 's7-apply-patch-per-file.json'), 'utf8'))
    const s8 = JSON.parse(readFileSync(join(projectRoot, 'benchmark', 'scenarios', 's8-command-recording-skip.json'), 'utf8'))
    assert.equal(s7.id, 's7-apply-patch-per-file')
    assert.equal(s8.id, 's8-command-recording-skip')
    assert.equal(s8.expectZeroFacts, true)
    assert.equal(existsSync(join(projectRoot, 'benchmark', 'scenarios', 's7-apply-patch-per-file', 'seed', 'target-a.txt')), true)
    assert.equal(existsSync(join(projectRoot, 'benchmark', 'scenarios', 's8-command-recording-skip', 'seed', 'notes.txt')), true)
  })

  it('verifies s8 commandRecording invariant: grep exit 1 produces 0 facts, 0 warns, 0 blocks', async () => {
    const dir = tempDir()
    const store = new SqliteLedgerStore({ dir })
    const policy = createLedgerPolicy(store, { mode: 'block' })
    try {
      const exec1 = { name: 'bash', arguments: { command: 'grep NONEXISTENT notes.txt', workdir: '/repo' }, callId: 'g1' }
      assert.equal(await policy.preExecute(exec1), undefined)
      const ctx1 = await policy.postExecute(exec1, { isError: false, value: { exitCode: 1, stdout: '', stderr: '' } })
      assert.equal(ctx1.length, 0)

      const exec2 = { name: 'bash', arguments: { command: 'grep NONEXISTENT notes.txt', workdir: '/repo' }, callId: 'g2' }
      assert.equal(await policy.preExecute(exec2), undefined)
      const ctx2 = await policy.postExecute(exec2, { isError: false, value: { exitCode: 1, stdout: '', stderr: '' } })
      assert.equal(ctx2.length, 0)

      const facts = await store.queryFacts()
      const summary = await store.summarize()
      assert.equal(facts.length, 0)
      assert.equal(summary.warningsEmitted, 0)
      assert.equal(summary.callsDenied, 0)
    } finally {
      await policy.drain()
      await store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
