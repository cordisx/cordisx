import { useMemo, useRef } from 'react'
import type { ManagerModel, ManagerSnapshot } from '../../manager.js'
import { managerAddress } from '../model/browser-route.js'
import type { ManagerRoute, ManagerRouter } from '../model/routes.js'
import { ManagerContentPage } from '../pages/ManagerContentPage.js'

export type ManagerContentRoute = Extract<ManagerRoute, { readonly kind: 'manager-content' }>

function sameManagerContentRoute(left: ManagerContentRoute, right: ManagerContentRoute): boolean {
  return left.id === right.id
    && left.sourceKey === right.sourceKey
    && JSON.stringify(left.reference) === JSON.stringify(right.reference)
}

export function canKeepManagerContentWarm(route: ManagerContentRoute, snapshot: ManagerSnapshot): boolean {
  if (route.sourceKey !== undefined && !managerAddress(route, snapshot)) return false
  const item = snapshot.settingsNavigationItems?.find(candidate => candidate.id === route.id)
  return item !== undefined && item.disabled !== true && item.permissionReview === undefined
}

export function ManagerContentKeepAlive(
  {
    open,
    model,
    snapshot,
    router,
    headerActionsSeat,
  }: {
    readonly open: boolean
    readonly model: ManagerModel
    readonly snapshot: ManagerSnapshot
    readonly router: ManagerRouter
    readonly headerActionsSeat?: HTMLElement | null | undefined
  },
) {
  const retainedRef = useRef<ManagerContentRoute | undefined>(undefined)
  const routerRef = useRef(router)
  routerRef.current = router

  if (!open) {
    retainedRef.current = undefined
  } else if (router.route.kind === 'manager-content') {
    if (canKeepManagerContentWarm(router.route, snapshot)) {
      retainedRef.current = retainedRef.current && sameManagerContentRoute(retainedRef.current, router.route)
        ? retainedRef.current
        : router.route
    } else {
      retainedRef.current = undefined
    }
  } else if (retainedRef.current && !canKeepManagerContentWarm(retainedRef.current, snapshot)) {
    retainedRef.current = undefined
  }

  const retainedRoute = retainedRef.current
  const hasAddress = router.address !== undefined
  const pinnedRouter = useMemo<ManagerRouter | undefined>(() => {
    if (retainedRoute === undefined) return undefined
    return {
      route: retainedRoute,
      navigate: next => routerRef.current.navigate(next),
      replace: next => routerRef.current.replace(next),
      openDetail: (root, detail) => routerRef.current.openDetail(root, detail),
      back: () => routerRef.current.back(),
      ...(hasAddress ? { address: (next: ManagerRoute) => routerRef.current.address?.(next) } : {}),
    }
  }, [retainedRoute, hasAddress])

  if (retainedRoute === undefined || pinnedRouter === undefined) return null

  const isActive = router.route.kind === 'manager-content' && sameManagerContentRoute(retainedRoute, router.route)

  return (
    <div
      hidden={!isActive}
      data-manager-content-keepalive={isActive ? 'active' : 'hidden'}
      style={isActive ? { display: 'contents' } : { display: 'none' }}
    >
      <ManagerContentPage
        model={model}
        router={pinnedRouter}
        locale={snapshot.localization.locale}
        headerActionsSeat={headerActionsSeat}
      />
    </div>
  )
}
