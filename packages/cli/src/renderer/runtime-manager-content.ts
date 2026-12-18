import type { CordisXRouteReference } from '../contracts.js'
import type { ManagerModel } from './manager.js'
import { sourceLocator } from './manager/model/browser-route.js'
import type { RuntimeClosureScope } from './runtime-closure-scope.js'

function resolveContributionOwner(id: string, runtimeScope: RuntimeClosureScope): string | undefined {
  const controllers = runtimeScope.activeControllers()!()
  const matched = controllers.find(controller => id.startsWith(`${controller.item.id}:`))
  if (matched !== undefined) return matched.item.id
  const separator = id.indexOf(':')
  return separator > 0 ? id.slice(0, separator) : undefined
}

/** Resolve Manager contributions against their current Host-authenticated source and active registration. */
export const createManagerContentModel = (
  runtimeScope: RuntimeClosureScope,
): Required<
  Pick<
    ManagerModel,
    | 'managerContentPresentation'
    | 'mountManagerContent'
    | 'modelProviderDetailPresentation'
    | 'mountModelProviderDetail'
    | 'closeManagerContent'
  >
> => ({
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
  modelProviderDetailPresentation: (owner, reference) => {
    if (runtimeScope.routeService === undefined) return undefined
    const controller = runtimeScope.activeController()?.(owner)
    if (controller === undefined || controller.status !== 'active') return undefined
    const decision = runtimeScope.extensionPointBroker()?.decision(
      controller.item.id,
      'manager.content',
      'outlet',
      controller.generationView,
    )
    if (decision !== undefined && !decision.authorized) return undefined
    return runtimeScope.routeService.modelProviderDetailPresentationFor(owner, reference)
  },
  mountModelProviderDetail: async (owner, reference, container, navigation) => {
    if (runtimeScope.routeService === undefined) {
      throw new Error('CordisX manager content is not ready')
    }
    const controller = runtimeScope.activeController()?.(owner)
    if (controller === undefined || controller.status !== 'active') {
      throw new Error(`model provider detail plugin ${owner} is not active`)
    }
    const contentDecision = runtimeScope.extensionPointBroker()?.decision(
      controller.item.id,
      'manager.content',
      'outlet',
      controller.generationView,
    )
    if (contentDecision !== undefined && !contentDecision.authorized) {
      throw new Error(`model provider detail route for ${owner} is not authorized`)
    }
    if (controller.activationState !== 'activated') {
      await runtimeScope.ensurePluginActivated()?.(controller.item.id)
      if (runtimeScope.disposed || runtimeScope.routeService === undefined) {
        throw new Error('CordisX manager content is not ready')
      }
    }
    const liveController = runtimeScope.activeController()?.(owner)
    if (liveController === undefined || liveController.status !== 'active') {
      throw new Error(`model provider detail plugin ${owner} is not active`)
    }
    return await runtimeScope.routeService.mountModelProviderDetailFor(
      owner,
      reference,
      container,
      {
        navigate: (next: CordisXRouteReference) => navigation.navigate(next),
        back: () => navigation.back(),
        close: () => navigation.back(),
      },
      navigation.headerActions,
      navigation.link,
      liveController.item.source,
    )
  },
  mountManagerContent: async (id, reference, container, navigation) => {
    if (runtimeScope.routeService === undefined || runtimeScope.slotService === undefined) {
      throw new Error('CordisX manager content is not ready')
    }
    const findRegistration = () =>
      runtimeScope.slotService!.snapshot().find(item =>
        item.surface === 'manager.settings.navigation-items'
        && item.qualifiedId === id && item.valid && item.visible && item.authorized && !item.pending && !item.disabled
        && (item.group === 'before-settings' || item.group === 'after-settings')
      )
    let registration = findRegistration()
    if (registration === undefined) {
      const ownerId = resolveContributionOwner(id, runtimeScope)
      const controller = ownerId === undefined ? undefined : runtimeScope.activeController()!(ownerId)
      if (controller !== undefined && controller.status === 'active' && controller.activationState !== 'activated') {
        if (navigation.sourceKey !== undefined && sourceLocator(controller.item) !== navigation.sourceKey) {
          throw new Error('The registered route source changed')
        }
        const navDecision = runtimeScope.extensionPointBroker()!.decision(
          controller.item.id,
          'manager.settings.navigation-items',
          'surface',
          controller.generationView,
        )
        const contentDecision = runtimeScope.extensionPointBroker()!.decision(
          controller.item.id,
          'manager.content',
          'outlet',
          controller.generationView,
        )
        if (!navDecision.authorized || !contentDecision.authorized) {
          throw new Error(`manager content item ${id} is not activatable`)
        }
        await runtimeScope.ensurePluginActivated()!(controller.item.id)
        if (
          runtimeScope.disposed || runtimeScope.routeService === undefined || runtimeScope.slotService === undefined
        ) {
          throw new Error('CordisX manager content is not ready')
        }
        registration = findRegistration()
      }
    }
    if (registration === undefined) {
      throw new Error(`manager content item ${id} is not activatable`)
    }
    const owner = runtimeScope.activeController()?.(registration.owner)?.item
    if (navigation.sourceKey !== undefined && (!owner || sourceLocator(owner) !== navigation.sourceKey)) {
      throw new Error('The registered route source changed')
    }
    return await runtimeScope.routeService.mountManagerContentFor(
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
