import type { CordisXPlatformSessionRef } from './platform-contracts.js'

export type PlatformSessionAction = 'rename-v1' | 'fork' | 'archive' | 'restore' | 'delete'
export interface RenameSessionV1 {
  readonly action: 'rename-v1'
  readonly session: CordisXPlatformSessionRef
  readonly title: string
}

export function isRenameSession(value: unknown): value is RenameSessionV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const request = value as Record<string, unknown>
  const ref = request.session
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return false
  const session = ref as Record<string, unknown>
  return Object.keys(request).length === 3 && request.action === 'rename-v1'
    && Object.keys(session).length === 2
    && typeof session.providerId === 'string' && !!session.providerId.trim()
    && typeof session.remoteSessionId === 'string' && !!session.remoteSessionId.trim()
    && typeof request.title === 'string' && request.title.length > 0 && request.title.length <= 120
    && request.title === request.title.trim() && !/[\p{Cc}]/u.test(request.title)
}
