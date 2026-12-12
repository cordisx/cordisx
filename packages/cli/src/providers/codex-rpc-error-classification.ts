import { JsonLineRpcError } from './json-line-rpc.js'

export type CodexPreDispatchRpcErrorKind =
  | 'thread-locked'
  | 'thread-not-found'
  | 'turn-not-active'
  | 'invalid-params'
  | 'provider-mismatch'

export interface CodexPreDispatchRpcErrorClassification {
  readonly kind: CodexPreDispatchRpcErrorKind
  readonly message: string
}

export const CODEX_THREAD_LOCKED_MESSAGE =
  'This Codex session is currently locked by another Codex instance (such as Codex Desktop). Send from that instance or close/unload the thread there before retrying.'

const THREAD_LOCKED_PATTERN =
  /thread[-_\s]?writer[-_\s]?lock|writer lock|locked by another|held by another|another (?:codex )?(?:process|instance)|already (?:locked|open in another)|failed to acquire.{0,40}lock|lock.{0,40}already held/iu

const THREAD_NOT_FOUND_PATTERN =
  /\bthread not found\b|\bunknown thread\b|\bthread\b.{0,80}\bnot loaded\b|\bsession not found\b|\bno rollout found\b/iu

const TURN_NOT_ACTIVE_PATTERN = /\bno active turn\b|\bexpected active turn id\b|\bturn not found\b/iu

const PROVIDER_MISMATCH_PATTERN = /cannot change this thread['’]s model provider\b/iu

function rpcDataCode(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  if (typeof record.type === 'string') return record.type
  if (typeof record.code === 'string') return record.code
  return undefined
}

/**
 * Classifies structured JSON-RPC rejections from `codex app-server` that prove
 * the requested mutation was rejected before execution. Transport drops,
 * timeouts, and unstructured errors have no numeric `rpcCode` and always
 * return `undefined` so callers fail closed as uncertain.
 */
export function classifyCodexPreDispatchRpcError(
  error: unknown,
): CodexPreDispatchRpcErrorClassification | undefined {
  if (!(error instanceof JsonLineRpcError) || typeof error.rpcCode !== 'number') return undefined
  const dataCode = rpcDataCode(error.rpcData)

  if (
    (error.rpcCode === -32600 || error.rpcCode === -32000 || error.rpcCode === -32603)
    && (THREAD_LOCKED_PATTERN.test(error.message)
      || (dataCode !== undefined && /thread[-_]?writer[-_]?lock|thread[-_]?locked/iu.test(dataCode)))
  ) {
    return { kind: 'thread-locked', message: CODEX_THREAD_LOCKED_MESSAGE }
  }

  if (
    (error.rpcCode === -32600 || error.rpcCode === -32602 || error.rpcCode === -32000)
    && THREAD_NOT_FOUND_PATTERN.test(error.message)
  ) {
    return { kind: 'thread-not-found', message: 'The local Codex session is not loaded or was not found' }
  }

  if (error.rpcCode === -32600 && TURN_NOT_ACTIVE_PATTERN.test(error.message)) {
    return { kind: 'turn-not-active', message: 'No active turn matched the requested turn operation' }
  }

  if (
    error.rpcCode === -32600
    && (dataCode === 'modelProviderMismatch' || PROVIDER_MISMATCH_PATTERN.test(error.message))
  ) {
    return { kind: 'provider-mismatch', message: error.message }
  }

  if (error.rpcCode === -32602) {
    return { kind: 'invalid-params', message: error.message }
  }

  return undefined
}

export function isCodexThreadLockedMessage(message: string): boolean {
  return message === CODEX_THREAD_LOCKED_MESSAGE || THREAD_LOCKED_PATTERN.test(message)
}

export function isLegacyExcludeTurnsRejection(error: unknown): boolean {
  const rpcError =
    error instanceof Error && error.name === 'Error' && error.message === 'SESSION_EXECUTION_NOT_DISPATCHED'
      && error.cause instanceof JsonLineRpcError
      ? error.cause
      : error
  return rpcError instanceof JsonLineRpcError && rpcError.rpcCode === -32602
    && /excludeTurns|unknown field/iu.test(rpcError.message)
}
