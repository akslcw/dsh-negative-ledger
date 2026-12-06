#!/usr/bin/env node
/**
 * Antigravity hook CLI entrypoint (`dsh-negative-ledger-antigravity-hook`).
 * Reads one camelCase JSON hook payload from stdin and writes JSON to stdout.
 */
import { runAntigravityHookStdin } from './adapters/antigravity.ts'

void runAntigravityHookStdin(process.argv.slice(2))
