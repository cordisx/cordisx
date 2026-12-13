import type { ManagerRendererChannel, ManagerRendererChannelContext } from './manager-renderer-sessions.js'

/** The sidecar supplies graph mappings; this channel is never exposed to a plugin. */
export function createServiceRendererBootstrapChannel(input: {
  readonly profileId: string
  readonly generation: string
  readonly permissionProof: boolean
  readonly prepare: (rendererId: string) => Promise<unknown>
  readonly status: (context: ManagerRendererChannelContext) => Promise<unknown>
  readonly complete: (
    context: ManagerRendererChannelContext,
    origin: string,
    graphs: unknown,
    key?: unknown,
    knownDigest?: string,
    options?: { readonly filteredGraphs?: boolean; readonly optionalPermissionKey?: boolean },
  ) => Promise<unknown>
}): ManagerRendererChannel {
  return {
    prepare: (payload, context) => {
      if (
        payload === null || typeof payload !== 'object' || Array.isArray(payload)
        || context.profileId !== input.profileId || context.ownerGeneration !== input.generation
      ) throw new Error('renderer-bootstrap-unavailable')
      const item = payload as Record<string, unknown>
      if (item.action === 'prepare' && Object.keys(item).length === 1) {
        return { mode: 'read', dispatch: async () => await input.prepare(context.rendererId) }
      }
      if (item.action === 'status' && Object.keys(item).length === 1) {
        return { mode: 'read', dispatch: async () => await input.status(context) }
      }
      const filteredGraphs = item.filteredGraphs === true
      const optionalPermissionKey = item.optionalPermissionKey === true
      const hasPermissionKey = Object.hasOwn(item, 'permissionPublicKey')
      if (
        item.action === 'complete'
        && (item.knownDigest === undefined || item.knownDigest === ''
          || typeof item.knownDigest === 'string' && /^[a-f0-9]{64}$/u.test(item.knownDigest))
        && (item.filteredGraphs === undefined || item.filteredGraphs === true)
        && (item.optionalPermissionKey === undefined || item.optionalPermissionKey === true)
        && typeof item.managerOrigin === 'string' && Array.isArray(item.graphs)
        && Object.keys(item).every(key =>
          [
            'action',
            'managerOrigin',
            'graphs',
            'permissionPublicKey',
            'knownDigest',
            'filteredGraphs',
            'optionalPermissionKey',
          ].includes(key)
        )
        && (!input.permissionProof ? !hasPermissionKey : (hasPermissionKey || optionalPermissionKey))
      ) {
        return {
          mode: 'read',
          dispatch: async () =>
            await input.complete(
              context,
              item.managerOrigin as string,
              item.graphs,
              item.permissionPublicKey,
              item.knownDigest as string | undefined,
              ...(filteredGraphs || optionalPermissionKey ? [{ filteredGraphs, optionalPermissionKey }] : []),
            ),
        }
      }
      throw new Error('renderer-bootstrap-unavailable')
    },
  }
}
