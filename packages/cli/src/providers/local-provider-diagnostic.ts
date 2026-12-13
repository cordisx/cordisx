import type { CordisXPlatformDiagnostic, CordisXPlatformResult } from '../contracts.js'
import { SessionExecutionNotDispatched } from '../launcher/headless-session-policy-fence.js'
import { classifyCodexPreDispatchRpcError } from './codex-rpc-error-classification.js'
import { JsonLineRpcError } from './json-line-rpc.js'

export function failure(
  code: CordisXPlatformDiagnostic['code'],
  message: string,
  retryable = false,
): CordisXPlatformResult<never> {
  return { ok: false, error: { code, message, ...(retryable ? { retryable: true } : {}) } }
}

export function diagnostic(error: unknown): CordisXPlatformResult<never> {
  if (error instanceof Error && error.message === 'SERVICE_RUNTIME_RESULT_UNKNOWN') {
    return failure('adapter-failure', 'The service could not confirm whether the task operation completed.')
  }
  const rpcError = error instanceof SessionExecutionNotDispatched && error.cause !== undefined
    ? error.cause
    : error
  const preDispatch = classifyCodexPreDispatchRpcError(rpcError)
  if (preDispatch) {
    switch (preDispatch.kind) {
      case 'thread-locked':
      case 'pre-dispatch-unavailable':
        return failure('adapter-unavailable', preDispatch.message, true)
      case 'thread-not-found':
        return failure('task-not-found', preDispatch.message)
      case 'thread-not-materialized':
        return failure('invalid-request', preDispatch.message)
      case 'turn-not-active':
        return failure('turn-not-found', preDispatch.message)
      case 'invalid-params':
      case 'provider-mismatch':
        return failure('invalid-request', preDispatch.message)
    }
  }
  if (rpcError instanceof JsonLineRpcError && rpcError.message.includes('timed out')) {
    return failure('timeout', 'Local Codex provider request timed out', true)
  }
  if (rpcError instanceof JsonLineRpcError && /not found|unknown thread/i.test(rpcError.message)) {
    return failure('task-not-found', 'The local Codex session was not found')
  }
  return failure('adapter-failure', 'Local Codex provider operation failed', true)
}
