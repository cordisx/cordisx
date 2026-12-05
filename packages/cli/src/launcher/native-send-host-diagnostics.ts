import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { bindDiagnostic, diagnosticRef } from '../diagnostics/context.js'
import type { NativeSubmissionScope } from './native-submission-controller-contracts.js'

type Trace = {
  emit: ReturnType<typeof bindDiagnostic>
  requestRef: string
  threadRef: string
  method: 'turn/start' | 'turn/steer' | 'thread/queue/add' | 'unknown'
  started: number
}
const active = new AsyncLocalStorage<Trace>()
const reasons = new Set([
  'provider-preparation-failed',
  'stale-operation',
  'scope-mismatch',
  'unknown-provider',
  'provider-switch-unsupported',
  'provider-switch-reconciliation-required',
  'unsupported-submission-intent',
])

function record(trace: Trace, phase: string, state: 'pending' | 'ready' | 'failed', reason?: string): void {
  try {
    trace.emit({
      event: 'send-stage',
      phase,
      state,
      method: trace.method,
      threadRef: trace.threadRef,
      requestRef: trace.requestRef,
      elapsedMs: Math.max(0, Math.round(performance.now() - trace.started)),
      ...(reason && reasons.has(reason) ? { reason } : {}),
    })
  } catch { /* Observation never controls a send. */ }
}

/** Preserve the original promise: timing must not add a wait to submission. */
export function traceNativeHostPrepare<T>(
  scope: NativeSubmissionScope,
  intent: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (!scope.threadId) return operation()
  let trace: Trace
  try {
    trace = {
      emit: bindDiagnostic(),
      requestRef: randomUUID(),
      threadRef: diagnosticRef(scope.threadId),
      method: intent === 'steer'
        ? 'turn/steer'
        : intent === 'queue'
        ? 'thread/queue/add'
        : intent === 'ordinary-send'
        ? 'turn/start'
        : 'unknown',
      started: performance.now(),
    }
  } catch {
    return operation()
  }
  return active.run(trace, () => {
    record(trace, 'host-prepare', 'pending')
    let promise: Promise<T>
    try {
      promise = operation()
    } catch (error) {
      record(trace, 'host-prepare', 'failed')
      throw error
    }
    try {
      void promise.then(value => {
        const result = value && typeof value === 'object' ? value as { kind?: unknown; reason?: unknown } : undefined
        record(
          trace,
          'host-prepare',
          result?.kind === 'reject' ? 'failed' : 'ready',
          typeof result?.reason === 'string' ? result.reason : undefined,
        )
      }, () => record(trace, 'host-prepare', 'failed'))
    } catch { /* Observation is optional. */ }
    return promise
  })
}

export function traceNativeHostStep<T>(phase: string, promise: Promise<T>): Promise<T> {
  const trace = active.getStore()
  if (!trace) return promise
  record(trace, phase, 'pending')
  try {
    void promise.then(
      value => record(trace, phase, value === false ? 'failed' : 'ready'),
      () => record(trace, phase, 'failed'),
    )
  } catch { /* Observation is optional. */ }
  return promise
}
