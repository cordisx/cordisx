import { useSyncExternalStore } from 'react'
import type { ManagerModel } from '../../manager.js'
import type { ManagerRoute } from '../model/routes.js'

const noop = () => () => {}

/** Subscribe to provider detail presentation so full-bleed plugin consoles use embedded layout. */
export function useEmbeddedModelDetail(route: ManagerRoute, model: ManagerModel): boolean {
  const registry = route.kind === 'model-service-detail' ? model.modelProviders : undefined
  const state = useSyncExternalStore(registry?.subscribe ?? noop, () => registry?.snapshot())
  const target = route.kind === 'model-service-detail'
    ? state?.providers.find(item => item.providerId === route.providerId)
    : undefined
  const owner = target?.pluginId
  const detailRoute = target?.detailRoute
  return useSyncExternalStore(
    owner && detailRoute && typeof model.subscribe === 'function' ? model.subscribe : noop,
    () =>
      Boolean(
        owner && detailRoute
          && model.modelProviderDetailPresentation?.(owner, detailRoute)?.contentInset === 'none',
      ),
  )
}
