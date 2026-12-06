#!/usr/bin/env node
/**
 * MCP stdio server CLI entrypoint (`dsh-negative-ledger-mcp`).
 * Serves Tier 3 pull-model negative-ledger tools over newline-delimited JSON-RPC 2.0.
 */
import { runMcpStdioServer } from './adapters/mcp.ts'

void runMcpStdioServer(process.argv.slice(2))
