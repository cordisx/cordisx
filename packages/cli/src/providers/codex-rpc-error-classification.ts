import { SessionExecutionNotDispatched } from '../launcher/headless-session-policy-fence.js'
import { JsonLineRpcError } from './json-line-rpc.js'

export type CodexPreDispatchRpcErrorKind =
  | 'thread-locked'
  | 'thread-not-found'
  | 'thread-not-materialized'
  | 'turn-not-active'
  | 'invalid-params'
  | 'provider-mismatch'
  | 'pre-dispatch-unavailable'

export interface CodexPreDispatchRpcErrorClassification {
  readonly kind: CodexPreDispatchRpcErrorKind
  readonly message: string
}

export const CODEX_THREAD_LOCKED_MESSAGE =
  'This Codex session is currently locked by another Codex instance (such as Codex Desktop). Send from that instance or close/unload the thread there before retrying.'

export const CODEX_THREAD_NOT_MATERIALIZED_MESSAGE =
  'This Codex session has no persisted rollout yet (0 turns) and cannot be resumed from disk.'

const THREAD_LOCKED_PATTERN =
  /thread[-_\s]?writer[-_\s]?lock|writer lock|locked by another|held by another|another (?:codex )?(?:process|instance)|already (?:locked|open in another)|failed to acquire.{0,40}lock|lock.{0,40}already held/iu

const THREAD_NOT_MATERIALIZED_PATTERN =
  /\bnot materialized yet\b|\bempty rollout\b|\brollout\b.{0,40}\b(?:empty|missing)\b/iu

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

function bridgeErrorReason(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const reason = (error as { readonly reason?: unknown }).reason
  return typeof reason === 'string' && reason.length > 0 ? reason : undefined
}

/**
 * Classifies structured JSON-RPC rejections from `codex app-server` (or the
 * authenticated native bridge) that prove the requested mutation was rejected
 * before execution. Transport drops, timeouts, and unstructured errors have no
 * numeric `rpcCode` or pre-dispatch bridge `reason` and always return
 * `undefined` so callers fail closed as uncertain.
 */
export function classifyCodexPreDispatchRpcError(
  error: unknown,
): CodexPreDispatchRpcErrorClassification | undefined {
  const reason = bridgeErrorReason(error)
  if (reason !== undefined && !(error instanceof JsonLineRpcError)) {
    if (reason === 'thread-not-found') {
      return { kind: 'thread-not-found', message: 'The local Codex session is not loaded or was not found' }
    }
    if (reason === 'no-active-turn') {
      return { kind: 'turn-not-active', message: 'No active turn matched the requested turn operation' }
    }
    if (reason === 'native-rpc-rejected') {
      const detail = error instanceof Error && error.message && error.message !== 'Native request failed'
        ? error.message
        : 'The local Codex app-server rejected the request'
      return { kind: 'invalid-params', message: detail }
    }
    if (
      reason === 'execution-settings-changed' || reason === 'execution-route-changed'
      || reason === 'execution-state-unconfirmed' || reason === 'thread-recovery-in-progress'
    ) {
      return {
        kind: 'pre-dispatch-unavailable',
        message: error instanceof Error && error.message
          ? error.message
          : `Codex operation rejected before dispatch (${reason})`,
      }
    }
    return undefined
  }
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
    && THREAD_NOT_MATERIALIZED_PATTERN.test(error.message)
  ) {
    return { kind: 'thread-not-materialized', message: CODEX_THREAD_NOT_MATERIALIZED_MESSAGE }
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

  if (error.rpcCode === -32602 || error.rpcCode === -32600 || error.rpcCode === -32601) {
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

export function isUnmaterializedThreadReadError(error: unknown, threadId: string): boolean {
  const rpcError = error instanceof SessionExecutionNotDispatched && error.cause !== undefined ? error.cause : error
  return rpcError instanceof JsonLineRpcError && rpcError.rpcCode === -32600
    && (rpcError.message
        === `thread/read failed: thread ${threadId} is not materialized yet; includeTurns is unavailable before first user message`
      || (rpcError.message.includes(threadId) && /\bnot materialized yet\b/iu.test(rpcError.message)))
}

/**
 * When `thread/resume` fails with a pre-dispatch error (e.g. a 0-turn thread
 * that has not been materialized to disk yet), probe `thread/read` metadata:
 * - If the thread is already loaded (`idle` or `active`), treat resume as a clean success.
 * - If it is `notLoaded` with no rollout on disk, surface a structured `thread-not-materialized` error.
 */
export async function recoverZeroTurnResumeFailure(
  rpc: { request<Result>(method: string, params: unknown): Promise<Result> },
  threadId: string,
  error: unknown,
): Promise<{ thread?: unknown; model?: unknown; modelProvider?: unknown; serviceTier?: unknown } | undefined> {
  const cause = error instanceof SessionExecutionNotDispatched && error.cause !== undefined ? error.cause : error
  const classified = classifyCodexPreDispatchRpcError(cause)
  if (
    classified?.kind !== 'thread-not-materialized'
    && classified?.kind !== 'thread-not-found'
    && classified?.kind !== 'invalid-params'
  ) return undefined
  const metadata = await rpc.request<{ thread?: unknown }>('thread/read', { threadId, includeTurns: false })
    .catch(() => undefined)
  const raw = metadata?.thread
  const live = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : undefined
  const statusObj = live?.status
  const liveStatus = statusObj !== null && typeof statusObj === 'object' && !Array.isArray(statusObj)
    ? (statusObj as Record<string, unknown>).type
    : undefined
  if (live?.id === threadId && (liveStatus === 'idle' || liveStatus === 'active')) return { thread: live }
  if (
    live?.id === threadId && liveStatus === 'notLoaded'
    && (classified.kind === 'thread-not-materialized'
      || (cause instanceof JsonLineRpcError && /\bno rollout found\b/iu.test(cause.message)))
  ) {
    throw new SessionExecutionNotDispatched(
      'thread-not-materialized',
      new JsonLineRpcError(CODEX_THREAD_NOT_MATERIALIZED_MESSAGE, -32600),
    )
  }
  return undefined
}
