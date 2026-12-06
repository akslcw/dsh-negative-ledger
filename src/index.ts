/**
 * Public surface of dsh-negative-ledger.
 * @module dsh-negative-ledger
 */

export { fingerprintKey, NegativeLedger, normalizeCommandLine } from './engine.ts'
export type { LedgerOptions } from './engine.ts'
export { fingerprintKey as fingerprintKeyPure, normalizeCommandLine as normalizeCommandLinePure } from './pure.ts'
export type {
  AttemptDecisionRequest,
  AttemptDecisionResult,
  FactInput,
  FactTransitionItem,
  ImportReport,
  LeaseSettlement,
  LedgerStore,
  OperationMeta,
  SettleResult,
  StoreFact,
} from './store.ts'
export { JsonlLedgerStore } from './store-jsonl.ts'
export type { JsonlLedgerStoreOptions } from './store-jsonl.ts'
export { SqliteLedgerStore } from './store-sqlite.ts'
export type { SqliteLedgerStoreOptions } from './store-sqlite.ts'
export { runCli } from './cli.ts'
export type { CliResult } from './cli.ts'
export { collectLedgerStats, formatAge, formatBytes } from './stats.ts'
export type { KindStats, LedgerStats } from './stats.ts'
export { appendHealthEvent, healthJournalPath, readHealthJournal, HEALTH_EVENT_CATEGORIES } from './health-journal.ts'
export type { HealthEventCategory, HealthJournalSummary } from './health-journal.ts'
export { apply, createLedgerPolicy, validateLedgerPolicyConfig, DEFAULT_COMMAND_RECORDING_RULES, name, inject } from './plugin.ts'
export type {
  CommandDependency,
  CommandRecordingPolicy,
  CommandRecordingRule,
  Config,
  ContextMessage,
  DshContextLike,
  ExecLike,
  FailOpenCategory,
  FailOpenHealth,
  FsObservationLike,
  FsTargetLike,
  LedgerPolicyConfig,
  LedgerPolicyOptions,
  PolicyCallbacks,
  PreExecuteOutcome,
  ResultLike,
} from './plugin.ts'
export type {
  AttemptContext,
  Evidence,
  FactKind,
  FactMatch,
  FactStatus,
  Fingerprint,
  InvalidatedFact,
  NegativeFact,
  NegativeFactInput,
  PreconditionEvidence,
  QueryVerdict,
  RetryCondition,
  Savings,
  SavingsSummary,
} from './types.ts'
export {
  ADAPTER_CONTRACT_VERSION,
  canonicalToolName,
  createHostLedgerAdapter,
  normalizeErrorCode,
  normalizeToolArguments,
  statPathObservation,
} from './adapter.ts'
export type {
  HostAdapterConfig,
  HostAdvisory,
  HostCapabilities,
  HostCapabilityTier,
  HostFsObservation,
  HostIdentity,
  HostLedgerAdapter,
  HostPostExecuteEvent,
  HostPostExecuteOutcome,
  HostPreExecuteDecision,
  HostPreExecuteEvent,
} from './adapter.ts'
export {
  OPENCODE_CAPABILITIES,
  createOpenCodePlugin,
  createOpenCodeV1Hooks,
  registerOpenCodeHooks,
} from './adapters/opencode.ts'
export type {
  OpenCodeAdapterConfig,
  OpenCodeBusEvent,
  OpenCodeToolAfterEvent,
  OpenCodeToolBeforeEvent,
  OpenCodeV2ContextLike,
  RegisteredOpenCodeHooks,
} from './adapters/opencode.ts'
export {
  CLAUDE_CODE_CAPABILITIES,
  claudeSettingsSnippet,
  handleClaudeHookPayload,
  parseClaudeHookArgs,
  runClaudeHookStdin,
} from './adapters/claude-code.ts'
export type {
  ClaudeHookEventName,
  ClaudeHookInput,
  ClaudeHookOutput,
} from './adapters/claude-code.ts'
export {
  ANTIGRAVITY_CAPABILITIES,
  antigravityHooksSnippet,
  handleAntigravityHookPayload,
  parseAntigravityHookArgs,
  runAntigravityHookStdin,
} from './adapters/antigravity.ts'
export type {
  AntigravityHookEventName,
  AntigravityHookInput,
  AntigravityHookOutput,
} from './adapters/antigravity.ts'
export {
  MCP_CAPABILITIES,
  MCP_PROTOCOL_VERSION,
  createMcpLedgerServer,
  parseMcpServerArgs,
  runMcpStdioServer,
} from './adapters/mcp.ts'
export type {
  JsonRpcRequest,
  JsonRpcResponse,
  McpLedgerServer,
} from './adapters/mcp.ts'
