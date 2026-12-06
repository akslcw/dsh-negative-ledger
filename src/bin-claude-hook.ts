#!/usr/bin/env node
/**
 * Claude Code hook CLI entrypoint (`dsh-negative-ledger-claude-hook`).
 * Reads one JSON hook payload from stdin and writes structured JSON to stdout.
 */
import { runClaudeHookStdin } from './adapters/claude-code.ts'

void runClaudeHookStdin(process.argv.slice(2))
