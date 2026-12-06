/**
 * One-command host wiring (`dsh-negative-ledger init`).
 *
 * Safely merges negative-ledger configuration into Claude Code, OpenCode,
 * Antigravity (`hooks.json`), or MCP config files without clobbering existing
 * user hooks or servers.
 *
 * @module dsh-negative-ledger/init
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { antigravityHooksSnippet } from './adapters/antigravity.ts'
import { claudeSettingsSnippet } from './adapters/claude-code.ts'

export type InitTarget = 'claude' | 'opencode' | 'antigravity' | 'mcp'

export interface InitOptions {
  readonly target: InitTarget
  readonly cwd: string
  readonly homeDir?: string
  readonly global?: boolean
  readonly dir?: string
  readonly mode?: 'warn' | 'block'
  /** Override the invoked hook/server command (useful for local checkouts). */
  readonly command?: string
}

export interface InitResult {
  readonly target: InitTarget
  readonly filePath: string
  readonly summary: string
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {}
  const raw = readFileSync(filePath, 'utf8').trim()
  if (raw === '') return {}
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${filePath} does not contain a top-level JSON object`)
  }
  return parsed as Record<string, unknown>
}

function writeJsonObject(filePath: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

function isLedgerCommandEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false
  const hooks = (entry as { hooks?: unknown }).hooks
  if (!Array.isArray(hooks)) return false
  return hooks.some(h => typeof h === 'object' && h !== null && typeof (h as { command?: unknown }).command === 'string'
    && (h as { command: string }).command.includes('dsh-negative-ledger'))
}

function initClaude(options: InitOptions, home: string): InitResult {
  const filePath = options.global
    ? join(home, '.claude', 'settings.json')
    : join(options.cwd, '.claude', 'settings.json')
  const existing = readJsonObject(filePath)
  const mode = options.mode ?? 'warn'
  const command = options.command ?? 'npx -y --package=@akslcw/dsh-negative-ledger dsh-negative-ledger-claude-hook'
  const snippet = claudeSettingsSnippet({
    command,
    ...(options.dir !== undefined ? { dir: options.dir } : {}),
    mode,
  }) as { hooks: Record<string, unknown[]> }

  const existingHooks = (typeof existing.hooks === 'object' && existing.hooks !== null && !Array.isArray(existing.hooks))
    ? { ...(existing.hooks as Record<string, unknown>) }
    : {}

  for (const eventName of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const) {
    const prevList = Array.isArray(existingHooks[eventName]) ? existingHooks[eventName] as unknown[] : []
    const filtered = prevList.filter(entry => !isLedgerCommandEntry(entry))
    existingHooks[eventName] = [...filtered, ...snippet.hooks[eventName]!]
  }

  writeJsonObject(filePath, { ...existing, hooks: existingHooks })
  return {
    target: 'claude',
    filePath,
    summary: `Configured Claude Code hooks (mode=${mode}) in ${filePath}`,
  }
}

function initAntigravity(options: InitOptions, home: string): InitResult {
  const filePath = options.global
    ? join(home, '.gemini', 'config', 'hooks.json')
    : join(options.cwd, '.agents', 'hooks.json')
  const existing = readJsonObject(filePath)
  const mode = options.mode ?? 'block'
  const command = options.command ?? 'npx -y --package=@akslcw/dsh-negative-ledger dsh-negative-ledger-antigravity-hook'
  const snippet = antigravityHooksSnippet({
    command,
    ...(options.dir !== undefined ? { dir: options.dir } : {}),
    mode,
  })
  writeJsonObject(filePath, { ...existing, ...snippet })
  return {
    target: 'antigravity',
    filePath,
    summary: `Configured Antigravity hooks (mode=${mode}) in ${filePath}`,
  }
}

function initOpenCode(options: InitOptions, home: string): InitResult {
  const filePath = options.global
    ? join(home, '.config', 'opencode', 'plugins', 'negative-ledger.ts')
    : join(options.cwd, '.opencode', 'plugins', 'negative-ledger.ts')
  mkdirSync(dirname(filePath), { recursive: true })
  const mode = options.mode ?? 'warn'
  const dirLine = options.dir !== undefined ? `  dir: ${JSON.stringify(options.dir)},\n` : ''
  const content = [
    `import { createOpenCodePlugin } from '@akslcw/dsh-negative-ledger/opencode'`,
    ``,
    `export default createOpenCodePlugin({`,
    dirLine + `  mode: ${JSON.stringify(mode)},`,
    `})`,
    ``,
  ].join('\n')
  writeFileSync(filePath, content, 'utf8')
  return {
    target: 'opencode',
    filePath,
    summary: `Wrote OpenCode plugin (mode=${mode}) to ${filePath}`,
  }
}

function initMcp(options: InitOptions, home: string): InitResult {
  const filePath = options.global
    ? join(home, '.gemini', 'config', 'mcp_config.json')
    : join(options.cwd, '.mcp.json')
  const existing = readJsonObject(filePath)
  const existingServers = (typeof existing.mcpServers === 'object' && existing.mcpServers !== null && !Array.isArray(existing.mcpServers))
    ? { ...(existing.mcpServers as Record<string, unknown>) }
    : {}
  const mode = options.mode ?? 'block'
  const args: string[] = ['-y', '--package=@akslcw/dsh-negative-ledger', 'dsh-negative-ledger-mcp', '--mode', mode]
  if (options.dir !== undefined) args.push('--dir', options.dir)

  existingServers['negative-ledger'] = options.command !== undefined
    ? {
      command: 'node',
      args: [options.command, '--mode', mode, ...(options.dir !== undefined ? ['--dir', options.dir] : [])],
    }
    : {
      command: 'npx',
      args,
    }

  writeJsonObject(filePath, { ...existing, mcpServers: existingServers })
  return {
    target: 'mcp',
    filePath,
    summary: `Configured MCP server "negative-ledger" (mode=${mode}) in ${filePath}`,
  }
}

/** Apply `init` configuration for a target host. */
export function runInit(options: InitOptions): InitResult {
  const home = options.homeDir ?? homedir()
  switch (options.target) {
    case 'claude': return initClaude(options, home)
    case 'antigravity': return initAntigravity(options, home)
    case 'opencode': return initOpenCode(options, home)
    case 'mcp': return initMcp(options, home)
  }
}
