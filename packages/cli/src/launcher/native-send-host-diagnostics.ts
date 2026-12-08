import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { bindDiagnostic, diagnosticRef } from '../diagnostics/context.js'
import type { NativeSubmissionScope } from './native-submission-controller-contracts.js'

type Trace = {
  emit: ReturnType<typeof bindDiagnostic>
  requestRef: string
  threadRef: string
  providerRef?: string
  method: 'turn/start' | 'turn/steer' | 'thread/queue/add' | 'unknown'
  started: number
}
const active = new AsyncLocalStorage<Trace>()
const preparations = new WeakMap<object, string>()

/** Only the owner that reserved this exact action can correlate the native receipt. */
export function nativeDispatchCorrelation(action: object): { preparationRef?: string } {
  const preparationRef = preparations.get(action)
  return preparationRef ? { preparationRef } : {}
}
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
      ...(trace.providerRef ? { providerRef: trace.providerRef } : {}),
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
  correlation?: { requestRef: unknown; providerId: string | undefined; action?: object },
): Promise<T> {
  if (!scope.threadId) return operation()
  let trace: Trace
  try {
    trace = {
      emit: bindDiagnostic(),
      requestRef: typeof correlation?.requestRef === 'string'
          && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(correlation.requestRef)
        ? correlation.requestRef
        : randomUUID(),
      ...(correlation?.providerId ? { providerRef: diagnosticRef(correlation.providerId) } : {}),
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
  if (correlation?.action) preparations.set(correlation.action, trace.requestRef)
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

/** Record a bounded validation result without retaining the checked value. */
export function traceNativeHostCheck(phase: string, valid: boolean): void {
  const trace = active.getStore()
  if (trace) record(trace, phase, valid ? 'ready' : 'failed')
}
