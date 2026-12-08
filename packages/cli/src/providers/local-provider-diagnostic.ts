import type { CordisXPlatformDiagnostic, CordisXPlatformResult } from '../contracts.js'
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
  if (error instanceof JsonLineRpcError && error.message.includes('timed out')) {
    return failure('timeout', 'Local Codex provider request timed out', true)
  }
  if (error instanceof JsonLineRpcError && /not found|unknown thread/i.test(error.message)) {
    return failure('task-not-found', 'The local Codex session was not found')
  }
  return failure('adapter-failure', 'Local Codex provider operation failed', true)
}
