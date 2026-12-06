# Adapter Contract v1 (Phase 3 — Host-Agnostic Ledger)

This document freezes the host-agnostic adapter contract for `@akslcw/dsh-negative-ledger` so the core negative-knowledge ledger (SQLite WAL store, evidence witnesses, retry leases, fail-open circuit breaker, `commandRecording`, `apply_patch` per-file gating, `api_unavailable`, `stats`) can be mounted into multiple coding-agent hosts without coupling to DeepSeek Harness (DSH).

## 1. Package Layout Decision

**Single package, multi-entrypoint (`package.json` `exports`)** — `@akslcw/dsh-negative-ledger`:

| Export / Bin | Target | Purpose |
|---|---|---|
| `.` | `./dist/index.mjs` | Core engine, stores, CLI, stats, and DSH `apply()` (100% backward compatible) |
| `./cordis.patch.yml` | `./cordis.patch.yml` | DSH bundle layer (unchanged) |
| `./adapter` | `./dist/adapter.mjs` | Frozen Adapter Contract v1 types & `createHostLedgerAdapter()` runtime |
| `./opencode` | `./dist/opencode.mjs` | OpenCode v2.x (`ctx.tool.hook`) & v1.x thin plugin adapter |
| `./claude-code` | `./dist/claude-code.mjs` | Claude Code `PreToolUse` / `PostToolUse` / `PostToolUseFailure` hook handler |
| `./mcp` | `./dist/mcp.mjs` | Zero-dependency MCP JSON-RPC 2.0 stdio server (Tier 3 pull fallback) |
| `bin: dsh-negative-ledger` | `./dist/bin.mjs` | Existing CLI (`list`, `show`, `stale`, `stats`) |
| `bin: dsh-negative-ledger-claude-hook` | `./dist/bin-claude-hook.mjs` | Stdin/stdout hook entrypoint for Claude Code `settings.json` |
| `bin: dsh-negative-ledger-mcp` | `./dist/bin-mcp.mjs` | Stdio MCP server entrypoint for long-tail hosts |

Why single-package multi-entrypoint instead of splitting a separate `@akslcw/negative-ledger-core` package now:
1. One `better-sqlite3` native dependency, one release train, zero version-skew across adapters.
2. Zero churn to DSH consumers: `.` and `./cordis.patch.yml` remain byte-compatible.
3. The internal boundary (`src/adapter.ts` + `src/adapters/*`) is already clean enough to extract into a separate package later if adoption warrants it.

## 2. The Five Frozen Contract Surfaces

All host adapters translate host-native events into five canonical surfaces defined in `src/adapter.ts`:

### Surface 1: Pre-Execute Decision (`onPreExecute`)
- **Input (`HostPreExecuteEvent`)**:
  - `toolName`: host tool name (normalized by adapter or default canonical mapper: e.g. `Bash`/`shell` → `bash`, `Read`/`file_read` → `read`, `apply_patch` → `apply_patch`).
  - `arguments`: raw tool input object.
  - `callId?`: unique invocation identifier (used for idempotency & lease correlation).
  - `identity`: `HostIdentity` (session/agent/cwd).
- **Output (`HostPreExecuteDecision`)**:
  - `{ kind: 'allow' }`
  - `{ kind: 'deny', reason: string }`
- **Guarantee**: Fail-open. Any store error, timeout (`failOpenTimeoutMs`), or circuit-open state returns `{ kind: 'allow' }`.

### Surface 2: Post-Execute Observation (`onPostExecute`)
- **Input (`HostPostExecuteEvent`)**:
  - `call`: the same `HostPreExecuteEvent` (or reconstructed equivalent with `callId` + `identity`).
  - `isError`: boolean failure flag.
  - `exitCode?`: numeric process exit code when known (shell tools).
  - `errorCode?`: canonical or host error code (e.g. `FS_NOT_FOUND`, `ENOENT`, `FS_PERMISSION_DENIED`).
  - `errorMessage?`: human/stderr error string.
  - `outputText?`: stdout/stderr/result text (used for `api_unavailable` HTTP/transport classification and `Retry-After` parsing).
  - `rawValue?`: optional structured host result value (passed through for `apply_patch` per-operation results).
  - `cancelled?`: true if aborted/cancelled by user or sandbox (never recorded as a negative fact).
- **Output (`HostPostExecuteOutcome`)**:
  - `{ advisories: HostAdvisory[] }` where each advisory has `{ summary: string, text: string }`.
- **Host Projection**:
  - DSH: attaches to `additionalContexts` (`ContextMessage`).
  - OpenCode v2: appends notice to `event.result` (when `status === 'completed'`) or `event.error` (when `status === 'error'`).
  - Claude Code: emits `hookSpecificOutput.additionalContext` on `PostToolUse` / `PostToolUseFailure`.
  - MCP: returns structured JSON `{ decision, advisories, fact }` directly in the tool response.

### Surface 3: File State Observation (`onFsObserved` / `observePathWithStat`)
- **Input (`HostFsObservation`)**:
  - `path`: absolute or cwd-scoped file path.
  - `state`: `{ kind: 'present', version: string } | { kind: 'absent' }`.
  - `via?`: triggering tool/event id.
  - `cwd?`: optional session cwd for relative path scoping.
- **Native vs. Stat-Synthesized Versions**:
  - **Tier 1 (DSH)**: consumes native `fs/observed` (`present`+opaque version or `absent`), zero extra I/O.
  - **Tier 2 (OpenCode, Claude Code)**: consumes path-only edit signals (`file.edited` or `PostToolUse` on `Write`/`Edit`/`MultiEdit`) and synthesizes a version token via `fs.stat` (`mtimeMs:size:ino`) or `absent` on `ENOENT` through `observePathWithStat()`.
  - **Tier 3 (MCP)**: exposes `ledger_observe_file` for explicit invalidation; otherwise relies on TTL expiry.

### Surface 4: Session & Agent Identity (`HostIdentity`)
- **Fields**:
  - `sessionId?`: string identifier for the current conversation/session.
  - `sessionToken?`: optional stable object reference (if the host provides an in-memory session object).
  - `agentId?`: actor identifier (e.g. parent vs. subagent name/id) used for lease ownership.
  - `cwd?`: effective working directory for relative path and command scoping.
- **Invariants**:
  - `sessionId` is mapped to a stable per-adapter session token so `warningRepeatAfterMs` deduplication works identically across string-ID hosts (OpenCode, Claude Code) and object-identity hosts (DSH).
  - Subagents share the same SQLite ledger directory (`dir`), so a parent's failed path immediately informs child agents with transactional lease safety.

### Surface 5: Degradation Tiers (`HostCapabilityTier`)
Each adapter declares its static `HostCapabilities` so callers and diagnostics know what fidelity is guaranteed:

| Tier | Name | Hosts | Pre-Execute Deny | Post-Execute Push | FS Invalidation | Advisory Channel |
|---|---|---|---|---|---|---|
| **Tier 1** | `native-push` | DSH | Native `pre-execute` | Native `post-execute` (structured) | Native `fs/observed` (zero extra stat) | `additionalContexts` |
| **Tier 2** | `hook-push` | OpenCode v2/v1, Claude Code | Native hook deny (`throw` / `permissionDecision: deny`) | Hook `execute.after` / `PostToolUse`+`PostToolUseFailure` | Path-triggered `stat` version token | Result/error augmentation or `additionalContext` |
| **Tier 3** | `pull-mcp` | Any MCP client | Pull (`ledger_check` before calling) | Pull (`ledger_record_failure` / `ledger_record_success`) | Pull (`ledger_observe_file`) + TTL | Tool JSON response |

## 3. Regression Guarantee

- DSH (`src/plugin.ts` `apply()` and `createLedgerPolicy()`) remains the Tier 1 reference path with zero behavioral regressions.
- All 317 existing unit tests and existing smoke tests must remain green without weakening any assertion.
