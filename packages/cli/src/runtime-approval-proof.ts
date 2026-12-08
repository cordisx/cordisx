import {
  normalizePlatformContinuationReview,
  type PlatformContinuationReviewAction,
} from './platform-continuation-review.js'
import { normalizeSessionExecutionReview, type SessionExecutionReviewAction } from './session-execution-review.js'
export type RuntimeApprovalAction =
  | SessionExecutionReviewAction
  | PlatformContinuationReviewAction
  | { readonly kind: 'list' }
  | {
    readonly kind: 'answer'
    readonly id: string
    readonly threadId: string
    readonly decision: 'accept' | 'acceptForSession' | 'decline'
  }

const bounded = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value)

export function normalizeRuntimeApprovalAction(value: unknown): RuntimeApprovalAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('approval-proof-invalid')
  const item = value as Record<string, unknown>
  if (item.kind === 'start-session-continuation-v1') return normalizePlatformContinuationReview(item)
  if (
    item.kind === 'get-session-execution-v1' || item.kind === 'set-session-execution-v1'
    || item.kind === 'recover-session-execution-v1'
  ) {
    return normalizeSessionExecutionReview(item)
  }
  if (item.kind === 'list' && Object.keys(item).length === 1) return { kind: 'list' }
  if (
    item.kind !== 'answer' || Object.keys(item).length !== 4
    || Object.keys(item).some(key => !['kind', 'id', 'threadId', 'decision'].includes(key))
    || typeof item.id !== 'string' || !/^[a-f0-9-]{36}$/u.test(item.id) || !bounded(item.threadId)
    || !['accept', 'acceptForSession', 'decline'].includes(String(item.decision))
  ) throw new Error('approval-proof-invalid')
  return {
    kind: 'answer',
    id: item.id,
    threadId: item.threadId,
    decision: item.decision as 'accept' | 'acceptForSession' | 'decline',
  }
}

export type RuntimeReviewWrite = Exclude<RuntimeApprovalAction, { readonly kind: 'list' | 'get-session-execution-v1' }>
export function runtimeReviewWrite(action: RuntimeApprovalAction): action is RuntimeReviewWrite {
  return action.kind !== 'list' && action.kind !== 'get-session-execution-v1'
}

export function normalizeRuntimeApprovalProof(value: unknown, target: 'standalone' | 'native') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('approval-proof-invalid')
  const item = value as Record<string, unknown>
  const keys = [
    'version',
    'target',
    'rendererId',
    'profileId',
    'ownerGeneration',
    'requestId',
    'decisionId',
    'issuedAt',
    'action',
  ]
  if (
    Object.keys(item).length !== keys.length || Object.keys(item).some(key => !keys.includes(key))
    || item.version !== 1 || item.target !== target
    || typeof item.rendererId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.rendererId)
    || typeof item.profileId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.profileId)
    || typeof item.ownerGeneration !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item.ownerGeneration)
    || typeof item.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(item.requestId)
    || typeof item.decisionId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.decisionId)
    || !Number.isSafeInteger(item.issuedAt) || Number(item.issuedAt) < 0
  ) throw new Error('approval-proof-invalid')
  return {
    version: 1 as const,
    target,
    rendererId: item.rendererId,
    profileId: item.profileId,
    ownerGeneration: item.ownerGeneration,
    requestId: item.requestId,
    decisionId: item.decisionId,
    issuedAt: Number(item.issuedAt),
    action: normalizeRuntimeApprovalAction(item.action),
  }
}

export function runtimeApprovalProofBytes(value: unknown, target: 'standalone' | 'native'): Uint8Array<ArrayBuffer> {
  const proof = normalizeRuntimeApprovalProof(value, target)
  const domain = proof.action.kind === 'start-session-continuation-v1'
    ? 'session-continuation-review'
    : proof.action.kind === 'get-session-execution-v1' || proof.action.kind === 'set-session-execution-v1'
        || proof.action.kind === 'recover-session-execution-v1'
    ? 'session-execution-review'
    : 'runtime-approval'
  return new TextEncoder().encode(`cordisx.${domain}-proof/v1\n${JSON.stringify(proof)}`)
}
