import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parsePatchOperations } from '../src/patch-plan.ts'

function patch(...lines: string[]): string {
  return ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
}

describe('patch-plan: header-only operation parsing', () => {
  it('preserves file order, repeated paths, and move endpoints', () => {
    const input = patch(
      '*** Add File: dir/a.txt', '+hello',
      '*** Update File: dir/a.txt', '*** Move to: dir/b.txt',
      '@@ hello', '-hello', '+hi', ' same',
      '*** Delete File: /tmp/obsolete',
      '*** Add File: dir/a.txt',
    )
    assert.deepEqual(parsePatchOperations(input)?.map(({ index, kind, path, destination }) => ({
      index, kind, path, ...(destination === undefined ? {} : { destination }),
    })), [
      { index: 0, kind: 'add', path: 'dir/a.txt' },
      { index: 1, kind: 'move', path: 'dir/a.txt', destination: 'dir/b.txt' },
      { index: 2, kind: 'delete', path: '/tmp/obsolete' },
      { index: 3, kind: 'add', path: 'dir/a.txt' },
    ])
  })

  it('accepts an empty patch and empty creation', () => {
    assert.deepEqual(parsePatchOperations(patch()), [])
    assert.deepEqual(parsePatchOperations(patch('*** Add File: empty')), [
      { index: 0, kind: 'add', path: 'empty', patchLine: 2 },
    ])
  })

  it('preserves path spelling: spaces, Unicode, ./, .., absolute', () => {
    const input = patch(
      '*** Add File: dir with spaces/文件.txt', '+x',
      '*** Update File: ../a/./b.txt', '@@', '-a', '+b',
      '*** Delete File: /tmp/obsolete',
    )
    assert.deepEqual(parsePatchOperations(input)?.map(op => op.path), [
      'dir with spaces/文件.txt',
      '../a/./b.txt',
      '/tmp/obsolete',
    ])
  })

  it('unwraps the literal heredoc form and normalizes CRLF', () => {
    const wrapped = `\n<<'EOF'\n${patch('*** Add File: $(touch sentinel)', '+`literal` $HOME')}\nEOF\n`
    assert.deepEqual(parsePatchOperations(wrapped), [
      { index: 0, kind: 'add', path: '$(touch sentinel)', patchLine: 2 },
    ])
    const crlf = patch('*** Add File: a', '+a', '+b').replaceAll('\n', '\r\n')
    assert.deepEqual(parsePatchOperations(crlf), [{ index: 0, kind: 'add', path: 'a', patchLine: 2 }])
  })

  it('keeps indented markers as update context and detects unprefixed headers', () => {
    const context = parsePatchOperations(patch('*** Update File: a', ' *** Add File: b', ' *** Delete File: c'))
    assert.deepEqual(context, [{ index: 0, kind: 'update', path: 'a', patchLine: 2 }])
    const next = parsePatchOperations(patch('*** Update File: a', '@@', '-a', '+b', '*** Add File: c'))
    assert.deepEqual(next?.map(op => [op.kind, op.path]), [['update', 'a'], ['add', 'c']])
  })

  it('refuses malformed or unsupported text instead of guessing', () => {
    const invalid = [
      '',
      'not a patch',
      '*** Begin Patch\n*** End Patch', // missing End line? this is valid empty; see below
    ]
    for (const input of invalid.slice(0, 2)) assert.equal(parsePatchOperations(input), undefined)
    // The third entry is a valid empty patch; the test above covers it.
    assert.deepEqual(parsePatchOperations('*** Begin Patch\n*** End Patch'), [])

    for (const input of [
      '*** Begin Patch\n*** Add File: a\n*** End Patch\ntrailing',
      patch('*** Add File: '),
      patch('*** Unknown: a'),
      patch('*** Add File: a', 'unprefixed'),
      patch('*** Delete File: a', '+content'),
      patch('*** Move to: b'),
      patch('*** Update File: a'),
      patch('*** Update File: a', '*** Move to: b'),
      patch('*** Update File: a', '*** Move to: b', '*** Move to: c'),
      patch('*** Update File: a', '@@', '*** Move to: b'),
      patch('*** Update File: a', '@@', '*** End of File', '+b'),
      patch('*** Update File: a', '@@x', '+b'),
      patch('*** Update File: a', '*** Environment ID: e'),
    ]) {
      assert.equal(parsePatchOperations(input), undefined, input)
    }
  })

  it('accepts hunk anchors and multiple hunks without interpreting them', () => {
    const input = patch(
      '*** Update File: a',
      '@@ first', '-a', '+b',
      '@@ second', ' c', '*** End of File',
      '*** Update File: b',
      '@@', '+x',
    )
    assert.deepEqual(parsePatchOperations(input), [
      { index: 0, kind: 'update', path: 'a', patchLine: 2 },
      { index: 1, kind: 'update', path: 'b', patchLine: 9 },
    ])
  })
})
