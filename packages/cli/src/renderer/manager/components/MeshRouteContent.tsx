import type { NotificationCenter } from '../../notifications/model.js'
import { MANAGER_LAZY_PAGES } from '../lazy-pages-registry.js'
import type { ManagerRoute, ManagerRouter } from '../model/routes.js'

export type MeshManagerRoute = Extract<
  ManagerRoute,
  { readonly kind: 'mesh' | 'mesh-topology' | 'mesh-add' | 'mesh-discovery-settings' | 'mesh-node' }
>

export function isMeshManagerRoute(route: ManagerRoute): route is MeshManagerRoute {
  return route.kind === 'mesh' || route.kind === 'mesh-topology' || route.kind === 'mesh-add'
    || route.kind === 'mesh-discovery-settings' || route.kind === 'mesh-node'
}

export function MeshRouteContent({
  current,
  locale,
  router,
  notifications,
}: {
  readonly current: MeshManagerRoute
  readonly locale: string
  readonly router: Pick<ManagerRouter, 'navigate'>
  readonly notifications?: NotificationCenter | undefined
}) {
  const {
    MeshAddNodePage,
    MeshClusterPage,
    MeshDiscoverySettingsPage,
    MeshTopologyPage,
    MeshNodeDetailPage,
  } = MANAGER_LAZY_PAGES
  const notifProps = notifications === undefined ? {} : { notifications }
  const openMeshNode =
    (from: 'mesh' | 'mesh-topology') =>
    (nodeId: string, displayName?: string, tab?: 'overview' | 'capabilities' | 'models' | 'sync') =>
      router.navigate({
        kind: 'mesh-node',
        nodeId,
        from,
        ...(displayName ? { displayName } : {}),
        ...(tab ? { tab } : {}),
      })
  const addMeshNode = (from: 'mesh' | 'mesh-topology') => () => router.navigate({ kind: 'mesh-add', from })

  if (current.kind === 'mesh') {
    return (
      <MeshClusterPage
        locale={locale}
        onOpenNode={openMeshNode('mesh')}
        onAddNode={addMeshNode('mesh')}
        {...notifProps}
      />
    )
  }
  if (current.kind === 'mesh-topology') {
    return (
      <MeshTopologyPage
        locale={locale}
        onOpenNode={openMeshNode('mesh-topology')}
        onAddNode={addMeshNode('mesh-topology')}
        {...notifProps}
      />
    )
  }
  if (current.kind === 'mesh-add') {
    const parent = current.from === 'mesh-topology' ? 'mesh-topology' : 'mesh'
    return (
      <MeshAddNodePage
        locale={locale}
        {...(current.from ? { from: current.from } : {})}
        onBack={() => router.navigate({ kind: parent })}
        onOpenNode={openMeshNode(parent)}
        {...notifProps}
      />
    )
  }
  if (current.kind === 'mesh-discovery-settings') {
    const parentFrom = current.from === 'mesh' ? 'mesh' : 'mesh-topology'
    return (
      <MeshDiscoverySettingsPage
        locale={locale}
        from={parentFrom}
        onBack={() => router.navigate({ kind: 'mesh-add', from: parentFrom })}
        {...notifProps}
      />
    )
  }
  const parent = current.from === 'mesh-topology' ? 'mesh-topology' : 'mesh'
  return (
    <MeshNodeDetailPage
      nodeId={current.nodeId}
      {...(current.displayName ? { initialDisplayName: current.displayName } : {})}
      {...(current.tab ? { initialTab: current.tab } : {})}
      {...(current.from ? { from: current.from } : {})}
      locale={locale}
      onBack={() => router.navigate({ kind: parent })}
      {...notifProps}
    />
  )
}
