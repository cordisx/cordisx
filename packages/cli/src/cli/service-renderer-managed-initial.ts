import type { createManagerManagedServiceUIBridge } from './manager-managed-service-ui.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'

/** An empty projection is optional; an enabled managed graph still requires its bridge. */
export function projectInitialManagedServiceUI(
  bridge: ReturnType<typeof createManagerManagedServiceUIBridge> | undefined,
  context: ManagerRendererChannelContext,
  owners: ReadonlyMap<string, string>,
) {
  try {
    const capabilities = bridge?.projectInitial(context, owners)
    if (owners.size > 0 && capabilities === undefined) throw new Error('renderer-bootstrap-plugin-unsupported')
    return capabilities
  } catch (error) {
    if (owners.size > 0) throw error
    return undefined
  }
}
