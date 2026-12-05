import type { CordisXRouteReference } from '../contracts.js'
import type { ManagerModel } from './manager.js'
import { sourceLocator } from './manager/model/browser-route.js'
import type { RuntimeClosureScope } from './runtime-closure-scope.js'

/** Resolve Manager contributions against their current Host-authenticated source and active registration. */
export const createManagerContentModel = (
  runtimeScope: RuntimeClosureScope,
): Required<Pick<ManagerModel, 'managerContentPresentation' | 'mountManagerContent' | 'closeManagerContent'>> => ({
  managerContentPresentation: (id, reference) => {
    if (runtimeScope.routeService === undefined || runtimeScope.slotService === undefined) {
      return undefined
    }
    const registration = runtimeScope.slotService.snapshot().find(item =>
      item.surface === 'manager.settings.navigation-items'
      && item.qualifiedId === id && item.valid && item.visible && item.authorized && !item.pending && !item.disabled
    )
    if (registration === undefined) {
      return undefined
    }
    return runtimeScope.routeService.managerContentPresentationFor(registration.owner, reference)
  },
  mountManagerContent: (id, reference, container, navigation) => {
    if (runtimeScope.routeService === undefined || runtimeScope.slotService === undefined) {
      return Promise.reject(new Error('CordisX manager content is not ready'))
    }
    const registration = runtimeScope.slotService.snapshot().find(item =>
      item.surface === 'manager.settings.navigation-items'
      && item.qualifiedId === id && item.valid && item.visible && item.authorized && !item.pending && !item.disabled
      && (item.group === 'before-settings' || item.group === 'after-settings')
    )
    if (registration === undefined) {
      return Promise.reject(new Error(`manager content item ${id} is not activatable`))
    }
    const owner = runtimeScope.activeController()?.(registration.owner)?.item
    if (navigation.sourceKey !== undefined && (!owner || sourceLocator(owner) !== navigation.sourceKey)) {
      return Promise.reject(new Error('The registered route source changed'))
    }
    return runtimeScope.routeService.mountManagerContentFor(
      registration.owner,
      reference,
      registration.qualifiedId,
      container,
      {
        navigate: (next: CordisXRouteReference) => navigation.navigate(next),
        back: () => navigation.back(),
        close: () => navigation.back(),
      },
      navigation.headerActions,
      navigation.link,
      navigation.sourceKey === undefined ? undefined : owner!.source,
    )
  },
  closeManagerContent: () => runtimeScope.routeService?.closeManagerContent() ?? Promise.resolve(),
})
