/** Shared validation for the private native control socket. */
export const MAX_LINE = 256 * 1024
export const TIMEOUT = 30_000
export const valid = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/u.test(value)
export const optionalResumeModel = (value: unknown): string | undefined | null =>
  value === undefined || value === null || value === '' ? undefined : valid(value) ? value : null
export function parseResumeRequest(
  value: Record<string, unknown>,
): Readonly<{ threadId: string; providerId: string; model?: string; managedOnly?: boolean }> | undefined {
  if (!valid(value.threadId) || !valid(value.providerId, 128)) return undefined
  const model = optionalResumeModel(value.model)
  if (model === null) return undefined
  return {
    threadId: value.threadId,
    providerId: value.providerId,
    ...(model === undefined ? {} : { model }),
    ...(value.type === 'managed-resume' ? { managedOnly: true } : {}),
  }
}
export const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
export const requestId = (value: unknown): value is string | number =>
  (typeof value === 'string' && valid(value)) || (typeof value === 'number' && Number.isSafeInteger(value))
export const processId = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

export function rejectionReason(error: unknown): string {
  const reasons: Readonly<Record<string, string>> = {
    'Invalid control id': 'invalid-id',
    'Unauthenticated response': 'unauthenticated-response',
    'Unknown control response': 'unknown-response',
    'Unauthenticated diagnostic': 'unauthenticated-diagnostic',
    'Invalid control authentication': 'invalid-authentication',
    'Control unavailable': 'control-unavailable',
    'Invalid native thread': 'invalid-thread',
    'Invalid native request id': 'invalid-request-id',
  }
  return error instanceof Error ? reasons[error.message] ?? 'protocol-validation' : 'protocol-validation'
}

export const BRIDGE_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'thread-not-found',
  'no-active-turn',
  'thread-recovery-in-progress',
  'execution-state-unconfirmed',
  'execution-settings-changed',
  'execution-route-changed',
  'execution-owner-unavailable',
  'execution-context-unavailable',
  'native-effect-uncertain',
  'project-association-unconfirmed',
  'project-execution-unconfirmed',
  'project-roots-changed',
  'native-request-timeout',
  'native-rpc-rejected',
])

export function nativeControlRejectionError(reason: unknown, taskCreation?: boolean): Error {
  if (taskCreation && reason === 'native-source-thread-not-loaded') {
    return Object.assign(new Error('Native source thread not loaded'), {
      code: 'NATIVE_TASK_SOURCE_THREAD_NOT_LOADED',
    })
  }
  if (typeof reason === 'string' && BRIDGE_FAILURE_REASONS.has(reason)) {
    return Object.assign(new Error(`Native request rejected: ${reason}`), { reason })
  }
  return new Error('Native switch rejected')
}
