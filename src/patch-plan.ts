/**
 * Conservative, header-only parser for `apply_patch` text.
 *
 * The host parser owns hunk semantics; this module only needs the ordered file
 * operations so the ledger can key failures per file. It never interprets hunk
 * contents. Anything it cannot classify unambiguously returns `undefined`, and
 * the caller falls back to the 0.2.0 whole-patch fact instead of inventing a
 * file operation.
 *
 * Grammar recognized (Codex-style, from dsh-fs-patch):
 *   *** Begin Patch
 *   *** Add File: <path>
 *   *** Update File: <path>
 *   *** Move to: <path>          (only immediately after an Update, before hunks)
 *   *** Delete File: <path>
 *   *** End Patch
 *
 * Paths keep the host's lexical spelling: header whitespace is trimmed, but the
 * path itself (spaces, Unicode, `..`, `./`, absolute paths) is preserved. No
 * path resolution or normalization happens here.
 *
 * @module dsh-negative-ledger/patch-plan
 */

export type PatchOperationKind = 'add' | 'update' | 'delete' | 'move'

/** One file operation parsed from a patch header, in patch order. */
export interface PatchOperationPlan {
  /** Zero-based position in the patch, matching the host's operation index. */
  index: number
  kind: PatchOperationKind
  /** Raw source path (created path for add) exactly as written in the header. */
  path: string
  /** Raw move destination, when this operation is a move. */
  destination?: string
  /** One-based line of the header in this parser's trimmed view (informational). */
  patchLine: number
}

const BEGIN = '*** Begin Patch'
const END = '*** End Patch'
const ADD = '*** Add File: '
const UPDATE = '*** Update File: '
const DELETE = '*** Delete File: '
const MOVE = '*** Move to: '
const END_OF_FILE = '*** End of File'
const HEREDOCS = new Set(['<<EOF', "<<'EOF'", '<<"EOF"'])

interface DraftOperation {
  kind: 'add' | 'update' | 'delete'
  path: string
  patchLine: number
  destination?: string
  hunks: number
  hunkOpen: boolean
  hunkContent: boolean
  afterEndOfFile: boolean
}

/** Host hunk marker: exactly `@@` or `@@ context` (no other `@@x` form). */
function isHunkMarker(line: string): boolean {
  return line === '@@' || line.startsWith('@@ ')
}

function finish(draft: DraftOperation, operations: PatchOperationPlan[]): boolean {
  // The host rejects an Update without at least one non-empty hunk (including
  // move-only updates and a hunk header followed by nothing).
  if (draft.kind === 'update' && (draft.hunks === 0 || (draft.hunkOpen && !draft.hunkContent))) return false
  const plan: PatchOperationPlan = {
    index: operations.length,
    kind: draft.kind === 'update' && draft.destination !== undefined ? 'move' : draft.kind,
    path: draft.path,
    patchLine: draft.patchLine,
    ...(draft.kind === 'update' && draft.destination !== undefined ? { destination: draft.destination } : {}),
  }
  operations.push(plan)
  return true
}


/**
 * Parse the ordered file operations from one patch.
 * @param input - raw `apply_patch` input text.
 * @returns ordered operations (empty for a valid empty patch), or `undefined`
 *   when the text is not safely recognizable as a complete patch.
 */
export function parsePatchOperations(input: string): PatchOperationPlan[] | undefined {
  // The host's White_Space trim does not remove a BOM; a BOM before the first
  // marker is a syntax error there, so refuse it instead of parsing a patch
  // that can never run.
  if (/^[\p{White_Space}]*\uFEFF/u.test(input)) return undefined
  const trimmed = input.trim()
  if (trimmed === '') return undefined
  let lines = trimmed.split(/\r?\n/).map(line => line.replace(/\r$/, ''))
  if (lines.length >= 4 && HEREDOCS.has(lines[0]!) && lines.at(-1)!.trim().endsWith('EOF')) {
    lines = lines.slice(1, -1)
  }
  if (lines.length < 2) return undefined
  if (lines[0]!.trim() !== BEGIN) return undefined
  if (lines.at(-1)!.trim() !== END) return undefined

  const operations: PatchOperationPlan[] = []
  let draft: DraftOperation | undefined
  for (let index = 1; index < lines.length - 1; index += 1) {
    const line = lines[index]!
    const inUpdate = draft?.kind === 'update'
    // Inside an Update, structural hunk lines are not headers. We validate only
    // that a hunk has content and that `*** End of File` is followed by `@@` or
    // a new operation; hunk text itself is never interpreted.
    if (inUpdate) {
      if (draft!.afterEndOfFile) {
        if (line === '') continue
        if (!isHunkMarker(line.trimEnd())) {
          const next = line.trimEnd()
          if (!(next.startsWith(ADD) || next.startsWith(UPDATE) || next.startsWith(DELETE))) return undefined
        }
      } else if (line.trimEnd() === END_OF_FILE) {
        if (!draft!.hunkOpen || !draft!.hunkContent) return undefined
        draft!.afterEndOfFile = true
        continue
      }
      if (isHunkMarker(line.trimEnd())) {
        if (draft!.hunkOpen && !draft!.hunkContent) return undefined
        draft!.hunkOpen = true
        draft!.hunkContent = false
        draft!.hunks = 1
        draft!.afterEndOfFile = false
        continue
      }
      if (line === '' || line.startsWith(' ') || line.startsWith('+') || line.startsWith('-')) {
        draft!.hunkOpen = true
        draft!.hunkContent = true
        draft!.hunks = 1
        continue
      }
    }
    const header = inUpdate ? line.trimEnd() : line.trim()
    if (header === END) return undefined
    if (header.startsWith(MOVE)) {
      if (draft?.kind !== 'update' || draft.hunks !== 0 || draft.destination !== undefined) return undefined
      const destination = header.slice(MOVE.length)
      if (destination === '') return undefined
      draft.destination = destination
      continue
    }
    if (header.startsWith(ADD) || header.startsWith(UPDATE) || header.startsWith(DELETE)) {
      const kind = header.startsWith(ADD) ? 'add' : header.startsWith(UPDATE) ? 'update' : 'delete'
      const prefix = kind === 'add' ? ADD : kind === 'update' ? UPDATE : DELETE
      const path = header.slice(prefix.length)
      if (path === '') return undefined
      if (draft !== undefined && !finish(draft, operations)) return undefined
      draft = { kind, path, patchLine: index + 1, hunks: 0, hunkOpen: false, hunkContent: false, afterEndOfFile: false }
      continue
    }
    if (draft?.kind === 'add' && line.startsWith('+')) continue
    // Blank or content lines after Add/Delete, and any unprefixed content after
    // Update, are syntax errors in the host parser; refuse to guess.
    return undefined
  }
  if (draft !== undefined && !finish(draft, operations)) return undefined
  return operations
}
