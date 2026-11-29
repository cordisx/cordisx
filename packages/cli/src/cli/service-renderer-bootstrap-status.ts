import type { ServiceRendererBootstrapEntry } from './service-renderer-bootstrap-state.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { createManagerManagedServiceUIBridge } from './manager-managed-service-ui.js'

/** Check the owner snapshot and close a stale renderer peer. */
export async function serviceRendererBootstrapStatus(input: {
  readonly entry: ServiceRendererBootstrapEntry | undefined
  readonly context: ManagerRendererChannelContext
  readonly hasPeer: boolean
  readonly managedServiceUI: ReturnType<typeof createManagerManagedServiceUIBridge> | undefined
  readonly current: (entry: ServiceRendererBootstrapEntry) => boolean
  readonly configurationCurrent: (entry: ServiceRendererBootstrapEntry) => Promise<boolean>
}): Promise<{ readonly status: 'ok'; readonly current: boolean }> {
  const { entry } = input
  if (!input.hasPeer) throw new Error('renderer-bootstrap-unavailable')
  if (entry?.lifecycleTransition) {
    const current = input.current(entry) && entry.lifecycleTransition.isCurrent()
    if (!current) entry.peer.close()
    return { status: 'ok', current }
  }
  if (entry?.channelTransition) {
    const current = input.current(entry) && entry.channelTransition.isCurrent()
    if (!current) entry.peer.close()
    return { status: 'ok', current }
  }
  if (entry?.config && !await input.configurationCurrent(entry)) {
    entry.stale = true
    entry.peer.close()
    return { status: 'ok', current: false }
  }
  if (entry?.managedContext) {
    try {
      if (!input.managedServiceUI) throw new Error('renderer-bootstrap-unavailable')
      input.managedServiceUI.assertStatusCurrent(input.context)
    } catch {
      return { status: 'ok', current: false }
    }
  }
  return { status: 'ok', current: true }
}
