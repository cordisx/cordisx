export const CORDISX_STREAM_PATHNAME = '/api/renderer/stream' as const
export const CORDISX_STREAM_SUBPROTOCOL = 'cordisx-stream-v1' as const
export const CORDISX_STREAM_AUTH_PREFIX = 'cordisx-auth.' as const

export type CordisXTaskStreamDeltaChannel = 'text' | 'reasoning' | 'tool-input' | 'tool-output'
export type CordisXTaskStreamItemType = 'message' | 'reasoning' | 'tool'
export type CordisXTaskStreamMessageRole = 'user' | 'assistant'
export type CordisXTaskStreamItemStatus = 'in-progress' | 'completed' | 'failed'
export type CordisXTaskStreamTurnStatus =
  | 'running'
  | 'idle'
  | 'completed'
  | 'interrupted'
  | 'failed'
  | 'awaiting-approval'
export type CordisXTaskStreamSessionStatus = 'running' | 'idle' | 'awaiting-approval' | 'error'
export type CordisXTaskStreamCatalogChangeReason = 'created' | 'updated' | 'archived' | 'deleted' | 'status'
export type CordisXTaskStreamResyncReason = 'gap' | 'reconnected' | 'snapshot-refresh'

export interface CordisXTaskStreamTarget {
  readonly providerId: string
  readonly sessionId: string
}

export type CordisXTaskStreamEvent =
  | {
    readonly kind: 'delta'
    readonly sessionId: string
    readonly providerId: string
    readonly turnId?: string
    readonly itemId?: string
    readonly channel: CordisXTaskStreamDeltaChannel
    readonly delta: string
    readonly ts: number
  }
  | {
    readonly kind: 'item'
    readonly sessionId: string
    readonly providerId: string
    readonly turnId?: string
    readonly itemId: string
    readonly itemType: CordisXTaskStreamItemType
    readonly role?: CordisXTaskStreamMessageRole
    readonly status: CordisXTaskStreamItemStatus
    readonly toolName?: string
    readonly text?: string
    readonly ts: number
  }
  | {
    readonly kind: 'turn'
    readonly sessionId: string
    readonly providerId: string
    readonly turnId?: string
    readonly status: CordisXTaskStreamTurnStatus
    readonly ts: number
  }
  | {
    readonly kind: 'snapshot'
    readonly sessionId: string
    readonly providerId: string
    readonly chat: unknown
    readonly ts: number
  }
  | {
    readonly kind: 'session-status'
    readonly sessionId: string
    readonly providerId: string
    readonly status: CordisXTaskStreamSessionStatus
    readonly updatedAt: number
  }
  | {
    readonly kind: 'sessions-changed'
    readonly sessionId: string
    readonly providerId: string
    readonly reason: CordisXTaskStreamCatalogChangeReason
    readonly updatedAt: number
    readonly title?: string
  }
  | {
    readonly kind: 'resync'
    readonly reason: CordisXTaskStreamResyncReason
    readonly ts?: number
  }

export type CordisXTaskStreamSubscribeRequest =
  | {
    readonly kind: 'session'
    readonly session: CordisXTaskStreamTarget
  }
  | {
    readonly kind: 'status'
  }

export interface CordisXTaskStreamSubscription {
  readonly unsubscribe: () => void
}

export type CordisXTaskStreamSubscribeResult =
  | { readonly ok: true; readonly value: CordisXTaskStreamSubscription }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

export interface CordisXStreamSubscribeAuth {
  readonly token: string
  readonly authorizationRequestId: string
}

export type CordisXStreamClientMessage =
  | {
    readonly type: 'subscribe'
    readonly subscriptionId: string
    readonly kind: 'session'
    readonly target: CordisXTaskStreamTarget
    readonly lastSeq?: number
    readonly auth?: CordisXStreamSubscribeAuth
  }
  | {
    readonly type: 'subscribe'
    readonly subscriptionId: string
    readonly kind: 'status'
    readonly lastSeq?: number
    readonly auth?: CordisXStreamSubscribeAuth
  }
  | {
    readonly type: 'unsubscribe'
    readonly subscriptionId: string
  }
  | {
    readonly type: 'ping'
    readonly ts: number
  }

export type CordisXStreamServerMessage =
  | {
    readonly type: 'subscribed'
    readonly subscriptionId: string
    readonly seq: number
  }
  | {
    readonly type: 'event'
    readonly subscriptionId: string
    readonly seq: number
    readonly event: CordisXTaskStreamEvent
  }
  | {
    readonly type: 'resync'
    readonly subscriptionId: string
    readonly seq: number
    readonly reason: CordisXTaskStreamResyncReason
  }
  | {
    readonly type: 'error'
    readonly subscriptionId?: string
    readonly code: string
    readonly message?: string
  }
  | {
    readonly type: 'pong'
    readonly ts: number
  }

export function isValidTaskStreamSubscriptionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(value)
}

export function isValidTaskStreamProviderId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
}

export function isValidTaskStreamSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

export function isValidTaskStreamTarget(value: unknown): value is CordisXTaskStreamTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Object.keys(record).every(key => key === 'providerId' || key === 'sessionId')
    && isValidTaskStreamProviderId(record.providerId)
    && isValidTaskStreamSessionId(record.sessionId)
}
