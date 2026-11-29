import { normalizeRuntimeApprovalAction } from '../runtime-approval-proof.js'
import type { ServiceApprovalRegistry, ServiceApprovalSource } from '../launcher/service-approval-registry.js'

/** This is called only after the owner has verified the Host document and its proof. */
export async function serviceRuntimeApprovalOperation(input: {
  readonly registry: ServiceApprovalRegistry | undefined
  readonly operation: unknown
  readonly source: Extract<ServiceApprovalSource, 'web' | 'codex'>
  readonly current: () => boolean
}) {
  const action = normalizeRuntimeApprovalAction(input.operation)
  if (!input.registry || !input.current()) throw new Error('RUNTIME_APPROVAL_UNAVAILABLE')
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
