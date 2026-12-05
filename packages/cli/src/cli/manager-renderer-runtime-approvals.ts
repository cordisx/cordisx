import type { ManagerPermissionProofAuthority } from './manager-permission-proof-authority.js'
import { normalizeRuntimeApprovalAction, runtimeReviewWrite } from '../runtime-approval-proof.js'
import { rejectedUndispatchedRendererWrite } from './manager-renderer-sessions.js'
import type { ManagerRendererChannel, ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ServiceApprovalRegistry } from '../launcher/service-approval-registry.js'
import { serviceRuntimeApprovalOperation } from './service-runtime-approval-operation.js'

export function createManagerRendererRuntimeApprovals(input: {
  readonly profileId: string
  readonly generation: string
  readonly isCurrent: (context: ManagerRendererChannelContext) => boolean
  readonly proof: ManagerPermissionProofAuthority
  readonly registry: () => ServiceApprovalRegistry | undefined
  readonly reviewedExecution?: import('../session-execution-review.js').SessionExecutionReviewer
  readonly reviewedContinuation?: (
    action: import('../platform-continuation-review.js').PlatformContinuationReviewAction,
    context: ManagerRendererChannelContext,
    current: () => boolean,
  ) => Promise<unknown>
  readonly other?: ManagerRendererChannel
}): ManagerRendererChannel {
  const current = (context: ManagerRendererChannelContext) => {
    try {
      return context.admitted === true && !context.signal.aborted && context.profileId === input.profileId
        && context.ownerGeneration === input.generation && input.isCurrent(context)
    } catch {
      return false
    }
  }
  return {
    prepare(payload, context) {
      if (typeof payload !== 'string' || Buffer.byteLength(payload) > 8192) throw new Error('RUNTIME_APPROVAL_INVALID')
      const value: unknown = JSON.parse(payload)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('RUNTIME_APPROVAL_INVALID')
      const request = value as Record<string, unknown>
      if (request.action !== 'runtime-approvals') {
        if (!input.other) throw new Error('RUNTIME_APPROVAL_UNAVAILABLE')
        return input.other.prepare(payload, context)
      }
      const keys = ['version', 'token', 'requestId', 'action', 'operation', 'proof']
      if (
        !current(context) || Object.keys(request).length !== keys.length
        || Object.keys(request).some(key => !keys.includes(key)) || request.version !== 1
        || request.token !== 'renderer-binding-placeholder' || typeof request.requestId !== 'string'
        || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
      ) throw new Error('RUNTIME_APPROVAL_INVALID')
      const requestId = request.requestId, operation = normalizeRuntimeApprovalAction(request.operation)
      const write = runtimeReviewWrite(operation)
      return {
        mode: write ? 'write' : 'read',
        channelConfigurationIndependent: true,
        dispatch: async () => {
          if (
            !current(context) || !input.proof.authorizeRuntimeApproval({
              context,
              requestId,
              action: operation,
              proof: request.proof,
            })
          ) {
            if (write) return rejectedUndispatchedRendererWrite(requestId, 'unavailable')
            throw new Error('RUNTIME_APPROVAL_UNAVAILABLE')
          }
          if (operation.kind === 'start-session-continuation-v1') {
            if (!input.reviewedContinuation) return rejectedUndispatchedRendererWrite(requestId, 'unavailable')
            const value = await input.reviewedContinuation(operation, context, () => current(context))
            return { requestId, ok: true, value }
          }
          const value = await serviceRuntimeApprovalOperation({
            actor: context.signal,
            reviewedExecution: input.reviewedExecution,
            registry: input.registry(),
            operation,
            source: 'web',
            current: () => current(context),
          })
          return { requestId, ok: true, value }
        },
      }
    },
  }
}
