import type { CordisXPlatformSessionRef } from './platform-contracts.js'
import type { PlatformExecutionPolicyV1 } from '@cordisx/protocol/platform-execution-policy/v1'

export type SessionExecutionReviewAction =
  | {
    readonly kind: 'recover-session-execution-v1'
    readonly session: CordisXPlatformSessionRef
  }
  | {
    readonly kind: 'get-session-execution-v1'
    readonly session: CordisXPlatformSessionRef
    readonly observationId: string
  }
  | {
    readonly kind: 'set-session-execution-v1'
    readonly session: CordisXPlatformSessionRef
    readonly observationId: string
    readonly choice: string
  }

export interface SessionExecutionChoice {
  readonly id: string
  readonly labelKind: 'ask-user' | 'ask-reviewer' | 'full-access' | 'read-only' | 'custom'
  readonly scope: PlatformExecutionPolicyV1['scope']
  readonly approval: PlatformExecutionPolicyV1['approval']
  readonly reviewer: NonNullable<PlatformExecutionPolicyV1['reviewer']>
  readonly networkAccess?: boolean
  readonly selected?: true
}
export type SessionExecutionReviewResult = {
  readonly status: 'ready'
  readonly session: CordisXPlatformSessionRef
  readonly observationId: string
  readonly current: PlatformExecutionPolicyV1
  readonly choices: readonly SessionExecutionChoice[]
} | {
  readonly status: 'recovered'
  readonly session: CordisXPlatformSessionRef
  readonly policy: PlatformExecutionPolicyV1
} | { readonly status: 'applied-for-next-turn' | 'unconfirmed' | 'unavailable' | 'changed' }
const object = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
const identifier = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\p{Cc}]/u.test(v)
const nonce = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(v)

export function normalizeSessionExecutionReview(value: unknown): SessionExecutionReviewAction {
  const row = object(value), ref = object(row?.session)
  if (
    !row || !ref || Object.keys(ref).length !== 2 || !identifier(ref.providerId) || !identifier(ref.remoteSessionId)
  ) throw Error('session-execution-review-invalid')
  if (row.kind === 'recover-session-execution-v1' && Object.keys(row).length === 2) {
    return { kind: row.kind, session: { providerId: ref.providerId, remoteSessionId: ref.remoteSessionId } }
  }
  if (!nonce(row.observationId)) throw Error('session-execution-review-invalid')
  const base = {
    session: { providerId: ref.providerId, remoteSessionId: ref.remoteSessionId },
    observationId: row.observationId,
  }
  if (row.kind === 'get-session-execution-v1' && Object.keys(row).length === 3) return { kind: row.kind, ...base }
  if (row.kind === 'set-session-execution-v1' && Object.keys(row).length === 4 && nonce(row.choice)) {
    return { kind: row.kind, ...base, choice: row.choice }
  }
  throw Error('session-execution-review-invalid')
}

export type SessionExecutionReviewer = (
  action: SessionExecutionReviewAction,
  current: () => boolean,
  actor: AbortSignal,
) => Promise<SessionExecutionReviewResult>
