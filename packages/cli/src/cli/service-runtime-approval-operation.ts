import type { SessionExecutionReviewer } from '../session-execution-review.js'
import { normalizeRuntimeApprovalAction } from '../runtime-approval-proof.js'
import type { ServiceApprovalRegistry, ServiceApprovalSource } from '../launcher/service-approval-registry.js'

/** This is called only after the owner has verified the Host document and its proof. */
export async function serviceRuntimeApprovalOperation(input: {
  readonly registry: ServiceApprovalRegistry | undefined
  readonly actor?: AbortSignal
  readonly reviewedExecution?: SessionExecutionReviewer | undefined
  readonly operation: unknown
  readonly source: Extract<ServiceApprovalSource, 'web' | 'codex'>
  readonly current: () => boolean
}) {
  const action = normalizeRuntimeApprovalAction(input.operation)
  if (!input.current()) throw new Error('RUNTIME_APPROVAL_UNAVAILABLE')
  if (
    action.kind === 'get-session-execution-v1' || action.kind === 'set-session-execution-v1'
    || action.kind === 'recover-session-execution-v1'
  ) {
    if (!input.reviewedExecution || !input.actor || input.actor.aborted) {
      throw Error('SESSION_EXECUTION_REVIEW_UNAVAILABLE')
    }
    const sessionExecutionReview = await input.reviewedExecution(action, input.current, input.actor)
    if (!input.current()) throw Error('SESSION_EXECUTION_RESULT_UNKNOWN')
    return { status: 'applied' as const, sessionExecutionReview }
  }
  if (action.kind === 'start-session-continuation-v1') throw Error('SESSION_CONTINUATION_REVIEW_UNAVAILABLE')
  if (!input.registry) throw new Error('RUNTIME_APPROVAL_UNAVAILABLE')
  if (action.kind === 'list') {
    const active = input.registry.listAll()
    const seen = new Set(active.map(item => item.id))
    const history = await input.registry.history()
    if (!input.current()) throw new Error('RUNTIME_APPROVAL_UNAVAILABLE')
    return { status: 'applied' as const, runtimeApprovals: [...active, ...history.filter(item => !seen.has(item.id))] }
  }
  const result = await input.registry.answer({ ...action, source: input.source, current: input.current })
  if (!input.current()) throw new Error('RUNTIME_APPROVAL_RESULT_UNKNOWN')
  return { status: 'applied' as const, runtimeApprovalResult: result.status }
}
