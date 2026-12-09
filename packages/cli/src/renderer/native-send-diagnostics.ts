import {
  type NativeSubmissionOrchestratorDescriptor,
  type NativeSubmitIssue,
  nativeSubmitIssue,
  normalizeNativeSubmissionAction,
} from './adapter/native-submission-action-normalizer.js'

import type { NativeSendFailureCode } from './native-send-failure.js'

export const SEND_DIAGNOSTIC_CHANNEL = 'cordisx-send-timing-v1'
export const sendDiagnosticPhases = [
  'composer-submit',
  'submission-refusal',
  'submission-prepare',
  'queue-bind',
  'queue-bind-owner',
  'queue-bind-scope',
  'queue-bind-client',
  'queue-bind-context',
  'queue-bind-execution',
  'queue-bind-annotations',
  'queue-bind-payload-digest',
  'queue-bind-text-digest',
  'queue-bind-context-digest',
  'queue-bind-meta-preview',
  'queue-bind-meta-source',
  'queue-bind-meta-other',
  'queue-prepare-meta-preview',
  'queue-prepare-meta-source',
  'queue-prepare-meta-other',
  'queue-bind-host',
  'queue-retry-entry',
  'queue-retry-prepare',
  'queue-retry-thread',
  'queue-retry-row',
  'queue-retry-button',
  'question-status',
] as const
export const sendDiagnosticMethods = ['turn/start', 'turn/steer', 'thread/queue/add', 'unknown'] as const

type SendMethod = typeof sendDiagnosticMethods[number]

function methodFor(descriptor: NativeSubmissionOrchestratorDescriptor): SendMethod {
  const intent =
    normalizeNativeSubmissionAction({ operationId: 'diagnostic', operationGeneration: 0 }, descriptor).intent
  return methodForIntent(intent)
}

function methodForIntent(intent: unknown): SendMethod {
  return intent === 'ordinary-send' || intent === 'resume-interrupted'
    ? 'turn/start'
    : intent === 'steer'
    ? 'turn/steer'
    : intent === 'queue'
    ? 'thread/queue/add'
    : 'unknown'
}

/** Log only opaque correlation and timing; observation must never delay or alter submission. */
function start(threadId: unknown, method: SendMethod) {
  try {
    if (typeof threadId !== 'string' || !threadId || threadId.length > 512 || /[\0\r\n]/u.test(threadId)) {
      return undefined
    }
    const requestRef = crypto.randomUUID()
    const started = performance.now()
    const hashed = crypto.subtle.digest('SHA-256', new TextEncoder().encode(threadId)).then(bytes =>
      [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('').slice(0, 20)
    )
    const record = (
      phase: typeof sendDiagnosticPhases[number],
      state: 'pending' | 'ready' | 'failed',
      reason?: NativeSendFailureCode,
      outcome?: NativeSubmitIssue,
    ) => {
      try {
        const elapsedMs = Math.min(86_400_000, Math.max(0, Math.round(performance.now() - started)))
        void hashed.then(threadRef => {
          try {
            console.debug(
              SEND_DIAGNOSTIC_CHANNEL,
              JSON.stringify({
                phase,
                state,
                method,
                threadRef,
                requestRef,
                elapsedMs,
                ...(reason ? { reason } : {}),
                ...(outcome ? { outcome } : {}),
              }),
            )
          } catch { /* Ignore an unavailable console. */ }
        }).catch(() => undefined)
      } catch { /* Timing is never allowed to affect a submission. */ }
    }
    return Object.assign(record, { requestRef })
  } catch {
    return undefined
  }
}

type Trace = NonNullable<ReturnType<typeof start>>
const traces = new WeakMap<object, Trace>()

/** Record only known metadata field presence, never its content or arbitrary keys. */
export function traceNativeQueueMetadata(descriptor: NativeSubmissionOrchestratorDescriptor): void {
  try {
    const metadata = descriptor.queueMetadata
    const keys = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? Object.keys(metadata) : []
    const known = new Set([
      'source',
      'client_type',
      'in_space',
      'codex_app_used_dictation',
      'browser_preview_history_requested',
    ])
    const trace = traces.get(descriptor)
    trace?.('queue-prepare-meta-preview', keys.includes('browser_preview_history_requested') ? 'ready' : 'failed')
    trace?.('queue-prepare-meta-source', keys.includes('source') ? 'ready' : 'failed')
    trace?.('queue-prepare-meta-other', keys.some(key => !known.has(key)) ? 'ready' : 'failed')
  } catch { /* Observation is optional. */ }
}

export function traceNativeSendRefusal(
  descriptor: NativeSubmissionOrchestratorDescriptor,
  code: NativeSendFailureCode,
): void {
  traces.get(descriptor)?.(
    'submission-refusal',
    'failed',
    code,
    code === 'CX-SEND-INTENT' ? nativeSubmitIssue(descriptor) : undefined,
  )
}

/** Keep the same diagnostic identity when the native router makes its owned descriptor copy. */
export function linkNativeSendTrace(source: object, target: object): void {
  try {
    const trace = traces.get(source)
    if (trace) traces.set(target, trace)
  } catch { /* Observation is optional. */ }
}

export function beginNativeProviderPrepareTrace(
  descriptor: NativeSubmissionOrchestratorDescriptor,
  threadId: unknown,
  intent: unknown,
) {
  const trace = traces.get(descriptor) ?? start(threadId, methodForIntent(intent))
  trace?.('submission-prepare', 'pending')
  return Object.assign(
    (state: 'ready' | 'failed') => trace?.('submission-prepare', state),
    { requestRef: trace?.requestRef },
  )
}

export async function traceNativeSubmit<T extends { allow: boolean }>(
  descriptor: NativeSubmissionOrchestratorDescriptor,
  operation: () => Promise<T>,
): Promise<T> {
  let trace: Trace | undefined
  try {
    const thread = typeof descriptor.thread === 'string' && descriptor.thread !== ''
      ? descriptor.thread
      : descriptor.followUpThread
    trace = start(thread, methodFor(descriptor))
    if (trace) traces.set(descriptor, trace)
  } catch { /* Observation is optional. */ }
  trace?.('composer-submit', 'pending')
  try {
    const result = await operation()
    trace?.('composer-submit', result.allow ? 'ready' : 'failed')
    return result
  } catch (error) {
    trace?.('composer-submit', 'failed')
    throw error
  }
}

export async function traceNativeQueueBind<T>(
  threadId: string,
  context: unknown,
  operation: (step: QueueBindDiagnostic) => Promise<T>,
): Promise<T> {
  let method: SendMethod = 'unknown'
  try {
    const kind = context && typeof context === 'object'
      ? (context as { __cordisxQueueKind?: unknown }).__cordisxQueueKind
      : undefined
    method = kind === 'steer' ? 'turn/steer' : kind === 'queue' ? 'thread/queue/add' : 'unknown'
  } catch { /* Observation is optional. */ }
  const trace = start(threadId, method)
  trace?.('queue-bind', 'pending')
  try {
    const step = Object.assign((phase: Parameters<QueueBindDiagnostic>[0], state: 'ready' | 'failed') => {
      try {
        trace?.(phase, state)
      } catch { /* Observation is optional. */ }
    }, trace ? { requestRef: trace.requestRef } : {})
    const result = await operation(step)
    trace?.('queue-bind', result === undefined ? 'failed' : 'ready')
    return result
  } catch (error) {
    trace?.('queue-bind', 'failed')
    throw error
  }
}

export type QueueBindDiagnostic =
  & ((
    phase:
      | 'queue-bind-owner'
      | 'queue-bind-scope'
      | 'queue-bind-client'
      | 'queue-bind-context'
      | 'queue-bind-execution'
      | 'queue-bind-annotations'
      | 'queue-bind-payload-digest'
      | 'queue-bind-text-digest'
      | 'queue-bind-context-digest'
      | 'queue-bind-meta-preview'
      | 'queue-bind-meta-source'
      | 'queue-bind-meta-other'
      | 'queue-bind-host',
    state: 'ready' | 'failed',
  ) => void)
  & { readonly requestRef?: string }
/** Observe retry boundaries without recording the queued content or row identity. */
export function traceNativeQueueRetryButton(trusted: unknown): void {
  const trace = start('[unavailable]', 'unknown')
  trace?.('queue-retry-button', trusted === true ? 'ready' : 'failed')
}

export function traceNativeQueueRetryAction(threadId: unknown, threadAvailable: boolean, rowAvailable: boolean): void {
  const trace = start(retryThread(threadId), 'unknown')
  trace?.('queue-retry-thread', threadAvailable ? 'ready' : 'failed')
  trace?.('queue-retry-row', rowAvailable ? 'ready' : 'failed')
}

export function traceNativeQueueRetryEntry<T>(threadId: unknown, operation: () => T): T {
  const trace = start(retryThread(threadId), 'unknown')
  trace?.('queue-retry-entry', 'pending')
  try {
    const result = operation()
    trace?.('queue-retry-entry', 'ready')
    return result
  } catch (error) {
    trace?.('queue-retry-entry', 'failed')
    throw error
  }
}

export async function traceNativeQueueRetryPrepare<T>(
  threadId: unknown,
  mode: unknown,
  operation: () => Promise<T>,
): Promise<T> {
  const trace = start(
    retryThread(threadId),
    mode === 'steer' ? 'turn/steer' : mode === 'start' ? 'turn/start' : 'unknown',
  )
  trace?.('queue-retry-prepare', 'pending')
  try {
    const result = await operation()
    trace?.('queue-retry-prepare', 'ready')
    return result
  } catch (error) {
    trace?.('queue-retry-prepare', 'failed')
    throw error
  }
}

function retryThread(threadId: unknown): string {
  return typeof threadId === 'string' && threadId.length > 0 && threadId.length <= 512
      && !/[\0\r\n]/u.test(threadId)
    ? threadId
    : '[unavailable]'
}

/** Record question preflight without including the question, answer, or raw thread ID. */
export async function traceNativeQuestionStatus<T>(threadId: string, operation: () => Promise<T | undefined>) {
  const trace = start(threadId, 'unknown')
  trace?.('question-status', 'pending')
  try {
    const result = await operation()
    trace?.('question-status', result === undefined ? 'failed' : 'ready')
    return result
  } catch (error) {
    trace?.('question-status', 'failed')
    throw error
  }
}
