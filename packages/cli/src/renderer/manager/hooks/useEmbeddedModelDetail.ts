import { useSyncExternalStore } from 'react'
import type { ManagerModel } from '../../manager.js'
import type { ManagerRoute } from '../model/routes.js'

const noop = () => () => {}

/** Subscribe to provider detail presentation so full-bleed plugin consoles use embedded layout. */
export function useEmbeddedModelDetail(route: ManagerRoute, model: ManagerModel): boolean {
  const registry = route.kind === 'model-service-detail' ? model.modelProviders : undefined
  const state = useSyncExternalStore(registry?.subscribe ?? noop, () => registry?.snapshot())
  if (route.kind !== 'model-service-detail') return false
  const target = state?.providers.find(item => item.providerId === route.providerId)
  if (!target?.pluginId || !target.detailRoute) return false
  return model.modelProviderDetailPresentation?.(target.pluginId, target.detailRoute)?.contentInset === 'none'
}
