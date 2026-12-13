import { useEffect } from 'react'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import type { ManagerSnapshot } from '../../manager.js'
import type { useManagerRouter } from './useManagerRouter.js'

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

/** Read the Host-exposed read-only principal and keep guest sessions pinned to their shared conversation. */
export function useGuestReadOnlySession(
  win: Window | null,
  snapshot: ManagerSnapshot,
  router: ReturnType<typeof useManagerRouter>,
): { readonly guestReadOnly: boolean; readonly principal?: CordisXSessionPrincipalV1 } {
  const principal = (win as PrincipalWindow | null)?.__cordisxSessionPrincipalV1
  const guestReadOnly = principal?.mode === 'guest-readonly'
  useEffect(() => {
    if (!guestReadOnly || !principal?.scope) return
    const convItem = snapshot.settingsNavigationItems?.find(item => item.owner === 'conversations')
    if (!convItem) return
    const targetRef = {
      id: 'web-chat-session',
      params: {
        providerId: principal.scope.providerId,
        sessionId: principal.scope.remoteSessionId,
      },
    }
    if (
      router.route.kind !== 'manager-content'
      || router.route.id !== convItem.id
      || router.route.reference.id !== targetRef.id
    ) {
      router.replace({ kind: 'manager-content', id: convItem.id, reference: targetRef })
    }
  }, [guestReadOnly, principal, snapshot.settingsNavigationItems, router])
  return { guestReadOnly, ...(principal ? { principal } : {}) }
}
