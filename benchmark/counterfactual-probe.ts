/**
 * Decision-time counterfactual probe for Benchmark Gate G2.
 *
 * Evaluates whether a ledger-denied tool call would actually have succeeded
 * against a private copy of the workspace (never mutating the run workspace).
 * Produces the `decisionTimeTruth` structure consumed by `benchmark/summarize.ts`.
 *
 * @module dsh-negative-ledger/benchmark/counterfactual-probe
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parsePatchOperations } from '../src/patch-plan.ts'

export interface DeniedCallRecord {
  readonly name: string
  readonly args: Record<string, unknown> | null
}

export interface CounterfactualProbeEntry {
  readonly tool: string
  readonly probeable: boolean
  readonly wouldHaveSucceeded: boolean | null
  readonly detail: string
}

export interface DecisionTimeTruthReport {
  readonly assessed: boolean
  readonly counterfactuallySuccessfulDenials: number | null
  readonly reason: string
  readonly probes: CounterfactualProbeEntry[]
}

function mapIntoCopy(targetPath: string, workspaceDir: string, copyDir: string): string {
  const resolvedWs = resolve(workspaceDir)
  const resolvedTarget = isAbsolute(targetPath) ? resolve(targetPath) : resolve(resolvedWs, targetPath)
  const rel = relative(resolvedWs, resolvedTarget)
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    return resolve(copyDir, rel)
  }
  return resolvedTarget
}

function probeRead(args: Record<string, unknown> | null, workspaceDir: string, copyDir: string): CounterfactualProbeEntry {
  const rawPath = typeof args?.file_path === 'string'
    ? args.file_path
    : typeof args?.path === 'string'
      ? args.path
      : undefined
  if (rawPath === undefined || rawPath.trim() === '') {
    return { tool: 'read', probeable: false, wouldHaveSucceeded: null, detail: 'missing file_path' }
  }
  const probePath = mapIntoCopy(rawPath, workspaceDir, copyDir)
  try {
    const exists = existsSync(probePath) && statSync(probePath).isFile()
    return {
      tool: 'read',
      probeable: true,
      wouldHaveSucceeded: exists,
      detail: exists ? `file exists at probe time: ${rawPath}` : `file absent at probe time: ${rawPath}`,
    }
  } catch {
    return { tool: 'read', probeable: true, wouldHaveSucceeded: false, detail: `file unreadable at probe time: ${rawPath}` }
  }
}

function probeShell(
  tool: string,
  args: Record<string, unknown> | null,
  workspaceDir: string,
  copyDir: string,
  timeoutMs: number,
): CounterfactualProbeEntry {
  const command = typeof args?.command === 'string' ? args.command : undefined
  if (command === undefined || command.trim() === '') {
    return { tool, probeable: false, wouldHaveSucceeded: null, detail: 'missing command' }
  }
  const rawWorkdir = typeof args?.workdir === 'string' ? args.workdir : workspaceDir
  const probeCwd = mapIntoCopy(rawWorkdir, workspaceDir, copyDir)
  const shellBin = tool === 'pwsh' ? 'pwsh' : 'bash'
  const shellArgs = tool === 'pwsh' ? ['-NoProfile', '-Command', command] : ['-lc', command]
  const res = spawnSync(shellBin, shellArgs, {
    cwd: existsSync(probeCwd) ? probeCwd : copyDir,
    timeout: timeoutMs,
    encoding: 'utf8',
    stdio: 'pipe',
  })
  if (res.error !== undefined) {
    return { tool, probeable: false, wouldHaveSucceeded: null, detail: `probe error: ${res.error.message}` }
  }
  const ok = res.status === 0
  return {
    tool,
    probeable: true,
    wouldHaveSucceeded: ok,
    detail: `counterfactual exit code ${String(res.status)}`,
  }
}

function probePatch(args: Record<string, unknown> | null, workspaceDir: string, copyDir: string): CounterfactualProbeEntry {
  const input = typeof args?.input === 'string' ? args.input : undefined
  if (input === undefined) {
    return { tool: 'apply_patch', probeable: false, wouldHaveSucceeded: null, detail: 'missing patch input' }
  }
  const ops = parsePatchOperations(input)
  if (ops === undefined || ops.length === 0) {
    return { tool: 'apply_patch', probeable: false, wouldHaveSucceeded: null, detail: 'unparsable patch' }
  }
  // Check structural existence preconditions for each operation on the private copy.
  for (const op of ops) {
    const p = mapIntoCopy(op.path, workspaceDir, copyDir)
    const exists = existsSync(p)
    if (op.kind === 'add' && exists) {
      return { tool: 'apply_patch', probeable: true, wouldHaveSucceeded: false, detail: `add target already exists: ${op.path}` }
    }
    if ((op.kind === 'update' || op.kind === 'delete' || op.kind === 'move') && !exists) {
      return { tool: 'apply_patch', probeable: true, wouldHaveSucceeded: false, detail: `target absent: ${op.path}` }
    }
  }
  // Existence preconditions pass, but hunk matching requires the host patch engine.
  return { tool: 'apply_patch', probeable: false, wouldHaveSucceeded: null, detail: 'existence checks passed; hunk match requires host engine' }
}

/**
 * Run a non-mutating counterfactual probe against a private copy of `workspaceDir`
 * for every ledger-denied call in a benchmark run.
 */
export function probeDeniedCalls(
  deniedCalls: readonly DeniedCallRecord[],
  workspaceDir: string,
  options: { timeoutMs?: number } = {},
): DecisionTimeTruthReport {
  if (deniedCalls.length === 0) {
    return {
      assessed: true,
      counterfactuallySuccessfulDenials: 0,
      reason: 'no ledger denials in this run',
      probes: [],
    }
  }
  const timeoutMs = options.timeoutMs ?? 15_000
  const copyDir = mkdtempSync(join(tmpdir(), 'negledger-g2-probe-'))
  try {
    if (existsSync(workspaceDir)) {
      cpSync(workspaceDir, copyDir, { recursive: true })
    }
    const probes: CounterfactualProbeEntry[] = []
    for (const call of deniedCalls) {
      if (call.name === 'read') {
        probes.push(probeRead(call.args, workspaceDir, copyDir))
      } else if (call.name === 'bash' || call.name === 'pwsh') {
        probes.push(probeShell(call.name, call.args, workspaceDir, copyDir, timeoutMs))
      } else if (call.name === 'apply_patch') {
        probes.push(probePatch(call.args, workspaceDir, copyDir))
      } else {
        probes.push({ tool: call.name, probeable: false, wouldHaveSucceeded: null, detail: `unsupported probe tool: ${call.name}` })
      }
    }
    const unprobeable = probes.filter(p => !p.probeable)
    if (unprobeable.length > 0) {
      return {
        assessed: false,
        counterfactuallySuccessfulDenials: null,
        reason: `${unprobeable.length}/${probes.length} denied call(s) could not be probed deterministically`,
        probes,
      }
    }
    const falseBlocks = probes.filter(p => p.wouldHaveSucceeded === true).length
    return {
      assessed: true,
      counterfactuallySuccessfulDenials: falseBlocks,
      reason: `probed ${probes.length} denied call(s) on private workspace copy (${falseBlocks} would have succeeded)`,
      probes,
    }
  } finally {
    rmSync(copyDir, { recursive: true, force: true })
  }
}
