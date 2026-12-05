import { normalizeRuntimeApprovalAction } from '../runtime-approval-proof.js'
import type { ServiceApprovalRegistry } from '../launcher/service-approval-registry.js'
import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'
import type { OwnerAdapterPermissionProof } from './owner-adapter-permission-proof.js'
import { serviceRuntimeApprovalOperation } from './service-runtime-approval-operation.js'

export function createOwnerAdapterRuntimeApprovals(input: {
  readonly reviewedExecution?: import('../session-execution-review.js').SessionExecutionReviewer
  readonly proof: OwnerAdapterPermissionProof
  readonly registry: () => ServiceApprovalRegistry | undefined
}) {
  return async (value: unknown, context: OwnerAdapterManagementContext) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !context.live() || !context.current(true)) {
      return { status: 'unavailable' as const, code: 'RUNTIME_APPROVAL_UNAVAILABLE' }
    }
    const request = value as Record<string, unknown>
    const keys = ['kind', 'requestId', 'operation', 'proof']
    if (
      request.kind !== 'runtime-approvals' || Object.keys(request).length !== keys.length
      || Object.keys(request).some(key => !keys.includes(key)) || typeof request.requestId !== 'string'
      || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
    ) return { status: 'unavailable' as const, code: 'RUNTIME_APPROVAL_INVALID' }
    let operation: ReturnType<typeof normalizeRuntimeApprovalAction>
    try {
      operation = normalizeRuntimeApprovalAction(request.operation)
    } catch {
      return { status: 'unavailable' as const, code: 'RUNTIME_APPROVAL_INVALID' }
    }
    if (
      !input.proof.authorizeRuntimeApproval({
        context,
        requestId: request.requestId,
        action: operation,
        proof: request.proof,
      })
    ) return { status: 'unavailable' as const, code: 'RUNTIME_APPROVAL_UNAVAILABLE' }
    return await serviceRuntimeApprovalOperation({
      actor: context.signal,
      reviewedExecution: input.reviewedExecution,
      registry: input.registry(),
      operation,
      source: 'codex',
      current: () => context.live() && context.current(true),
    })
  }
}
