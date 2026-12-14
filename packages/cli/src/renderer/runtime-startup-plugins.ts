import { manifestContributionsOf, type PluginManifestActivationV17 } from '../plugin-manifest-contributions-v17.js'
import { readManagerAddress } from './manager/model/browser-route.js'
import type { ManagerRoute } from './manager/model/routes.js'
import type { RuntimeClosureScope } from './runtime-closure-scope.js'
import { errorMessage, type PluginController } from './runtime-shared.js'

/** Only raised after the failed plugin's activation resources have been released. */
export class PluginActivationFailure extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause })
    this.name = 'PluginActivationFailure'
  }
}

export async function mountStartupPlugins(
  controllers: readonly PluginController[],
  mount: (controller: PluginController) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  for (const controller of controllers) {
    signal?.throwIfAborted()
    if (controller.status !== 'active') continue
    try {
      await mount(controller)
    } catch (error) {
      signal?.throwIfAborted()
      // Failed plugins remain visible in Manager. Host and cleanup failures stay fatal.
      if (!(error instanceof PluginActivationFailure)) throw error
    }
  }
}

/** A loaded or dormant standalone graph remains identifiable when its plugin failed, is dormant, or is blocked. */
export function configuredStartupGraphGenerations(controllers: readonly PluginController[]) {
  return controllers.flatMap(controller => {
    const item = controller.item
    const accounted = controller.status === 'active' || controller.status === 'failed'
      || controller.status === 'blocked' || controller.status === 'permission-blocked'
    const hasGraph = item.module !== undefined || typeof item.loadModule === 'function'
    return accounted && item.enabled && hasGraph && item.standaloneConfiguredGraph === true
        && item.package === undefined && typeof item.artifactGeneration === 'string'
      ? [{ pluginId: item.id, moduleGeneration: item.artifactGeneration }]
      : []
  })
}

export function effectiveActivationMode(
  controller: PluginController,
  standalone: boolean,
): PluginManifestActivationV17 {
  if (!standalone) return 'on-startup'
  const contributions = manifestContributionsOf(controller.manifest)
  if (contributions?.activation !== undefined) return contributions.activation
  if ((contributions?.managerNavigation?.length ?? 0) > 0) return 'on-route'
  return 'on-idle'
}

export function resolveInitialManagerRouteOwner(
  route: ManagerRoute | undefined,
  controllers: readonly PluginController[],
): string | undefined {
  if (route === undefined) return undefined
  if (route.kind === 'manager-content') {
    const matched = controllers.find(controller => route.id.startsWith(`${controller.item.id}:`))
    if (matched !== undefined) return matched.item.id
    const separator = route.id.indexOf(':')
    return separator > 0 ? route.id.slice(0, separator) : undefined
  }
  if (route.kind === 'route' || route.kind === 'page') {
    const separator = route.qualifiedId.indexOf(':')
    return separator > 0 ? route.qualifiedId.slice(0, separator) : undefined
  }
  return undefined
}

export function controllerHasStaticRouteCoverage(
  controller: PluginController,
  route: ManagerRoute | undefined,
): boolean {
  if (route === undefined || route.kind !== 'manager-content') return false
  const contributions = manifestContributionsOf(controller.manifest)
  if (contributions === undefined) return false
  const hasNav = contributions.managerNavigation?.some(item => `${controller.item.id}:${item.id}` === route.id) === true
  const hasRoute =
    contributions.routes?.some(item =>
      item.id === route.reference.id && (item.outlet ?? 'manager.content') === 'manager.content'
    ) === true
  return hasNav && hasRoute
}

export function collectTransitiveDependencies(
  seedIds: readonly string[],
  controllers: readonly PluginController[],
): PluginController[] {
  const byId = new Map(controllers.map(controller => [controller.item.id, controller]))
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const ordered: PluginController[] = []
  const visit = (id: string): void => {
    if (visited.has(id) || visiting.has(id)) return
    const controller = byId.get(id)
    if (controller === undefined || controller.status !== 'active') return
    visiting.add(id)
    for (const dependency of controller.item.package?.dependencies ?? []) {
      visit(dependency.id)
    }
    visiting.delete(id)
    visited.add(id)
    ordered.push(controller)
  }
  for (const id of seedIds) visit(id)
  return ordered
}

export interface StandaloneStartupActivationPlan {
  /** Mounted before `<ManagerApp>` mounts (e.g. `on-startup`, or legacy active-route owner without static nav). */
  readonly eagerControllers: readonly PluginController[]
  /** Started immediately without blocking `<ManagerApp>` mount (v17 active-route owner with static nav). */
  readonly routePrefetchControllers: readonly PluginController[]
  /** Scheduled on `requestIdleCallback` (with short fallback timer) after `<ManagerApp>` mounts. */
  readonly idleControllers: readonly PluginController[]
}

export function planStandaloneStartupActivation(
  controllers: readonly PluginController[],
  initialRoute: ManagerRoute | undefined,
): StandaloneStartupActivationPlan {
  const active = controllers.filter(controller => controller.status === 'active')
  const hasExplicitDeferred = active.some(controller => {
    const contributions = manifestContributionsOf(controller.manifest)
    return contributions?.activation === 'on-route' || contributions?.activation === 'on-idle'
      || (contributions?.activation === undefined && (contributions?.managerNavigation?.length ?? 0) > 0)
  })
  // Bare non-Manager harness URLs (e.g. `/` or `/host`) with only legacy v1..v16 plugins
  // preserve eager startup mounting unless a plugin explicitly declares lazy activation.
  if ((initialRoute === undefined || initialRoute.kind === 'unavailable') && !hasExplicitDeferred) {
    return {
      eagerControllers: active,
      routePrefetchControllers: [],
      idleControllers: [],
    }
  }

  const routeOwnerId = resolveInitialManagerRouteOwner(initialRoute, active)
  const routeOwner = routeOwnerId === undefined
    ? undefined
    : active.find(controller => controller.item.id === routeOwnerId)
  const eagerSeeds: string[] = []
  const routePrefetchSeeds: string[] = []
  if (routeOwner !== undefined) {
    if (
      effectiveActivationMode(routeOwner, true) !== 'on-startup'
      && controllerHasStaticRouteCoverage(routeOwner, initialRoute)
    ) {
      routePrefetchSeeds.push(routeOwner.item.id)
    } else {
      eagerSeeds.push(routeOwner.item.id)
    }
  }
  for (const controller of active) {
    if (effectiveActivationMode(controller, true) === 'on-startup' && !eagerSeeds.includes(controller.item.id)) {
      eagerSeeds.push(controller.item.id)
    }
  }

  const eagerControllers = collectTransitiveDependencies(eagerSeeds, active)
  const eagerIds = new Set(eagerControllers.map(controller => controller.item.id))

  const routePrefetchControllers = collectTransitiveDependencies(routePrefetchSeeds, active)
    .filter(controller => !eagerIds.has(controller.item.id))
  const immediateIds = new Set([...eagerIds, ...routePrefetchControllers.map(controller => controller.item.id)])

  const idleSeeds = active
    .filter(controller =>
      !immediateIds.has(controller.item.id) && effectiveActivationMode(controller, true) === 'on-idle'
    )
    .map(controller => controller.item.id)
  const idleControllers = collectTransitiveDependencies(idleSeeds, active)
    .filter(controller => !immediateIds.has(controller.item.id))

  return {
    eagerControllers,
    routePrefetchControllers,
    idleControllers,
  }
}

type IdleHandle = { readonly kind: 'idle'; readonly id: number } | {
  readonly kind: 'timeout'
  readonly id: ReturnType<typeof setTimeout>
}

function scheduleIdleTurn(callback: () => void): IdleHandle {
  const host = globalThis as typeof globalThis & {
    requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number
  }
  if (typeof host.requestIdleCallback === 'function') {
    return { kind: 'idle', id: host.requestIdleCallback(callback, { timeout: 250 }) }
  }
  return { kind: 'timeout', id: setTimeout(callback, 50) }
}

function cancelIdleTurn(handle: IdleHandle | undefined): void {
  if (handle === undefined) return
  if (handle.kind === 'idle') {
    const host = globalThis as typeof globalThis & { cancelIdleCallback?: (id: number) => void }
    host.cancelIdleCallback?.(handle.id)
  } else {
    clearTimeout(handle.id)
  }
}

export function scheduleIdlePluginActivations(
  controllers: readonly PluginController[],
  activate: (controller: PluginController) => Promise<void>,
  isDisposed: () => boolean,
  signal?: AbortSignal,
): () => void {
  if (controllers.length === 0) return () => {}
  const queue = [...controllers]
  let cancelled = false
  let pending: IdleHandle | undefined

  const runNext = (): void => {
    pending = undefined
    if (cancelled || isDisposed() || signal?.aborted) return
    const next = queue.shift()
    if (next === undefined) return
    if (next.status !== 'active' || !next.principalLive || next.activationState === 'activated') {
      if (queue.length > 0) pending = scheduleIdleTurn(runNext)
      return
    }
    void activate(next)
      .catch(error => {
        if (!(error instanceof PluginActivationFailure) && !cancelled && !isDisposed() && !signal?.aborted) {
          console.error(`[cordisx] background activation failed for plugin ${next.item.id}`, error)
        }
      })
      .finally(() => {
        if (!cancelled && !isDisposed() && !signal?.aborted && queue.length > 0) {
          pending = scheduleIdleTurn(runNext)
        }
      })
  }

  pending = scheduleIdleTurn(runNext)
  return () => {
    cancelled = true
    cancelIdleTurn(pending)
    pending = undefined
  }
}

/** Single-flight lazy/on-demand plugin activator with transitive dependency ordering. */
export function createEnsurePluginActivated(
  runtimeScope: RuntimeClosureScope,
  signal?: AbortSignal,
): (pluginId: string) => Promise<void> {
  const activate = async (pluginId: string, visiting: Set<string>): Promise<void> => {
    if (runtimeScope.disposed || signal?.aborted) return
    const controller = runtimeScope.activeController()!(pluginId)
    if (controller === undefined || controller.status !== 'active' || !controller.principalLive) return
    if (controller.activationState === 'activated') return
    if (controller.activationPromise !== undefined) {
      await controller.activationPromise
      return
    }
    if (visiting.has(pluginId)) return
    visiting.add(pluginId)
    let task!: Promise<void>
    task = (async () => {
      try {
        for (const dependency of controller.item.package?.dependencies ?? []) {
          await activate(dependency.id, visiting)
        }
        if (runtimeScope.disposed || signal?.aborted || !controller.principalLive) return
        if (!runtimeScope.controllers()!.includes(controller)) return
        if (controller.status !== 'active') return
        await runtimeScope.mountPlugin()!(controller)
        if (controller.status === 'active') {
          controller.activationState = 'activated'
        }
      } catch (error) {
        if (controller.status === 'failed' || controller.status === 'permission-blocked') {
          controller.activationState = 'activated'
        }
        throw error
      } finally {
        if (controller.activationPromise === task) delete controller.activationPromise
        if (!runtimeScope.disposed) runtimeScope.notify()!('plugin-activation')
      }
    })()
    controller.activationState = 'activating'
    controller.activationPromise = task
    await task
  }
  return async (pluginId: string) => {
    await activate(pluginId, new Set())
  }
}

const ROUTE_PRIORITY_SAFETY_TIMEOUT_MS = 10_000

function scheduleAfterNextPaint(callback: () => void): () => void {
  const host = globalThis as typeof globalThis & {
    requestAnimationFrame?: (cb: () => void) => number
    cancelAnimationFrame?: (id: number) => void
  }
  let fired = false
  let rafId: number | undefined
  const run = (): void => {
    if (fired) return
    fired = true
    clearTimeout(fallbackTimer)
    if (rafId !== undefined) host.cancelAnimationFrame?.(rafId)
    callback()
  }
  const fallbackTimer = setTimeout(run, 64)
  if (typeof host.requestAnimationFrame === 'function') {
    rafId = host.requestAnimationFrame(run)
  }
  return () => {
    fired = true
    clearTimeout(fallbackTimer)
    if (rafId !== undefined) host.cancelAnimationFrame?.(rafId)
  }
}

export async function runStartupPluginActivation(
  runtimeScope: RuntimeClosureScope,
  mountManagerUi: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const isStandalone = runtimeScope.metadata()!.hostKind === 'standalone'
    || runtimeScope.metadata()!.managerPresentationMode === 'standalone'
  const ensure = runtimeScope.ensurePluginActivated()!
  if (!isStandalone) {
    await mountStartupPlugins(runtimeScope.controllers()!, controller => ensure(controller.item.id), signal)
    await mountManagerUi()
    return
  }
  const initialRoute = typeof window === 'undefined'
    ? undefined
    : readManagerAddress(`${window.location.pathname}${window.location.search}`)
  const plan = planStandaloneStartupActivation(runtimeScope.controllers()!, initialRoute)
  await mountStartupPlugins(plan.eagerControllers, controller => ensure(controller.item.id), signal)
  const routePrefetchSettled = plan.routePrefetchControllers.length === 0
    ? undefined
    : Promise.allSettled(
      plan.routePrefetchControllers.map(controller =>
        ensure(controller.item.id).catch(error => {
          if (!(error instanceof PluginActivationFailure) && !runtimeScope.disposed && !signal?.aborted) {
            console.error(`[cordisx] route-first activation failed for plugin ${controller.item.id}`, error)
          }
        })
      ),
    )
  await mountManagerUi()
  if (!runtimeScope.disposed && !signal?.aborted && plan.idleControllers.length > 0) {
    let cancelled = false
    let cancelPaint: (() => void) | undefined
    let cancelQueue: (() => void) | undefined
    let safetyTimer: ReturnType<typeof setTimeout> | undefined

    const startBackgroundQueue = (): void => {
      if (cancelled || runtimeScope.disposed || signal?.aborted) return
      cancelPaint = scheduleAfterNextPaint(() => {
        cancelPaint = undefined
        if (cancelled || runtimeScope.disposed || signal?.aborted) return
        cancelQueue = scheduleIdlePluginActivations(
          plan.idleControllers,
          controller => ensure(controller.item.id),
          () => cancelled || runtimeScope.disposed,
          signal,
        )
      })
    }

    if (routePrefetchSettled === undefined) {
      startBackgroundQueue()
    } else {
      let gateResolved = false
      const releaseGate = (): void => {
        if (gateResolved) return
        gateResolved = true
        if (safetyTimer !== undefined) {
          clearTimeout(safetyTimer)
          safetyTimer = undefined
        }
        startBackgroundQueue()
      }
      safetyTimer = setTimeout(releaseGate, ROUTE_PRIORITY_SAFETY_TIMEOUT_MS)
      void routePrefetchSettled.then(releaseGate)
    }

    runtimeScope.cancelIdleActivations = () => {
      cancelled = true
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer)
        safetyTimer = undefined
      }
      cancelPaint?.()
      cancelPaint = undefined
      cancelQueue?.()
      cancelQueue = undefined
    }
  }
}
