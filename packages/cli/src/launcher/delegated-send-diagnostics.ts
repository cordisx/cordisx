import { AsyncLocalStorage } from 'node:async_hooks'
import { bindDiagnostic, type DiagnosticEvent, diagnosticId, diagnosticRef } from '../diagnostics/context.js'
import { isNativeSendFailureCode } from '../renderer/native-send-failure.js'
import { BRIDGE_REASONS } from './agent-bridge-contract.js'
import { callerThreadId } from './agent-bridge-context.js'

type Stage = 'attached-route' | 'native-request' | 'bridge-request' | 'bridge-unavailable'
type Handler = (
  operation: unknown,
  input: unknown,
  metadata?: unknown,
  beforeEffect?: () => Promise<boolean>,
) => Promise<unknown>
type Data = Readonly<Record<string, unknown>>
const object = (value: unknown): Data => value && typeof value === 'object' ? value as Data : {}
const id = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 512
const reasons = new Set<string>([
  ...BRIDGE_REASONS,
  'preparation-read-only',
  'session-scope-unavailable',
  'session-source-unavailable',
  'session-operations-unavailable',
  'runtime-session-operations-unavailable',
  'session-operation-capacity',
  'operation-id-required',
  'session-state-changed',
  'session-authority-changed',
  'session-authority-changed-after-effect',
  'invalid-session-send',
  'invalid-session-id',
  'invalid-parameters',
  'session-target-mismatch',
  'selection-outside-catalog',
  'send-association-unavailable',
  'session-scope-or-provider-unavailable',
  'provider-state-unavailable',
  'provider-switch-unconfirmed',
  'provider-switch-in-progress',
  'send-unconfirmed',
  'turn-changed',
])
const active = new AsyncLocalStorage<{
  stage: (stage: Stage) => void
  observeTarget: (target: string, provider: unknown) => void
}>()

/** Mark a routing boundary already reached. Starting an RPC does not prove delivery. */
export function delegatedSendStage(stage: Stage): void {
  active.getStore()?.stage(stage)
}

/** Use the provider already returned by the guarded target read. Never perform a lookup for logging. */
export function observeDelegatedTarget(target: string, provider: unknown): void {
  active.getStore()?.observeTarget(target, provider)
}

/** Capture the launch journal when binding the tool, independently of incoming socket async context. */
export function observeDelegatedSends(handler: Handler): Handler {
  const emit = bindDiagnostic()
  return async (operation, input, metadata, beforeEffect) => {
    if (operation !== 'unified-session:send' && operation !== 'session:send_message') {
      return handler(operation, input, metadata, beforeEffect)
    }
    const args = object(input), source = callerThreadId(metadata)
    const target = id(args.sessionId) ? args.sessionId : undefined
    if (!target && !source) return handler(operation, input, metadata, beforeEffect)
    const method = operation === 'session:send_message' ? 'send_message' : 'session_send'
    const started = performance.now()
    const requestRef = diagnosticId()
    let attempted = false, providerRef: string | undefined
    const threadRef = diagnosticRef(target ?? source!)
    const sourceThreadRef = source ? diagnosticRef(source) : undefined
    const operationRef = id(args.operationId) ? diagnosticRef(args.operationId) : undefined
    const record = (phase: string, state: string, extra?: Omit<DiagnosticEvent, 'event'>) =>
      emit({
        event: 'delegated-send-stage',
        phase,
        state,
        method,
        requestRef,
        threadRef,
        ...(sourceThreadRef ? { sourceThreadRef } : {}),
        ...(target ? { targetThreadRef: threadRef } : {}),
        ...(operationRef ? { operationRef } : {}),
        ...(providerRef ? { providerRef } : {}),
        elapsedMs: Math.max(0, Math.round(performance.now() - started)),
        ...extra,
      })
    record('tool-call', 'pending')
    return active.run({
      stage(stage) {
        if (stage === 'native-request' || stage === 'bridge-request') attempted = true
        record(stage, 'pending')
      },
      observeTarget(observed, provider) {
        if (target === observed && id(provider)) {
          providerRef = diagnosticRef(provider)
          record('target-observed', 'ready')
        }
      },
    }, async () => {
      try {
        const result = await handler(operation, input, metadata, beforeEffect)
        const reply = object(result)
        const reason = typeof reply.reason === 'string' && reasons.has(reply.reason) ? reply.reason : undefined
        const code = isNativeSendFailureCode(reply.code) ? reply.code : undefined
        const details = new Set([
          'evidence-unavailable',
          'witness-unavailable',
          'witness-check-unavailable',
          'native-call-unavailable',
          'native-call-consumed-or-ambiguous',
          'native-call-mismatch',
          'desktop-decision-unavailable',
          'desktop-decision-unconfirmed',
          'desktop-decision-mismatch',
        ])
        const associationDetail = typeof reply.associationDetail === 'string' && details.has(reply.associationDetail)
          ? reply.associationDetail
          : undefined
        const unknown = reply.status === 'reconciliation-required'
          || reason === 'turn-delivery-unknown' || reason === 'timeout' || reason === 'send-unconfirmed'
        let outcome = 'delivery-unknown'
        if (!unknown) {
          if (reply.status === 'sent' || reply.status === 'accepted') outcome = 'accepted'
          else if (reply.status === 'submitted' || reply.status === 'queued') outcome = 'submitted'
          else if (reply.status === 'started' || reply.status === 'running' || reply.status === 'done') {
            outcome = 'acknowledged'
          } else if (
            reply.status === 'rejected' && (!attempted || reason === 'turn-changed'
              || code === 'CX-SEND-EXACT-AUTH' || code === 'CX-SEND-PROVIDER' || code === 'CX-SEND-CONFIRM'
              || code === 'CX-SEND-BUSY')
          ) outcome = 'rejected'
          else if (reply.status === 'unavailable' && !attempted && reason) outcome = 'unavailable'
        }
        record('tool-result', 'finished', {
          outcome,
          ...(reason ? { reason } : {}),
          ...(code ? { errorCode: code } : {}),
          ...(associationDetail ? { associationDetail } : {}),
          ...(reply.repeated === true ? { repeated: true } : {}),
          ...(id(reply.operationId) && !id(args.operationId) ? { operationRef: diagnosticRef(reply.operationId) } : {}),
          ...(id(reply.turnId) ? { turnRef: diagnosticRef(reply.turnId) } : {}),
        })
        return result
      } catch (error) {
        record('tool-result', 'failed', { outcome: 'delivery-unknown' })
        throw error
      }
    })
  }
}
