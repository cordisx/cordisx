import { resolveRouteLink } from './route-link-resolution.js'
import { registerManagedConsoleSeat } from './managed-console-seats.js'
import { pageChromeButton } from './navigation-pages.js'
import { mountPageHeaderActions } from './page-header-actions.js'
import { Context, type Disposable, Service } from '@deepseek-ai/cordis'
import { type AgentAvatarRef, cloneAgentAvatarRef } from '@cordisx/protocol/agent-avatar/v1'
import type { AgentDefinitionIdentity } from '@cordisx/protocol/agents/v1'
import type { AgentPageComposerCommandAdapter } from '@cordisx/protocol/agent-page-admission/v2'
import {
  CORDISX_MANAGER_CONTENT_NAVIGATION_SCHEMA_V1,
  CORDISX_MANAGER_CONTENT_NAVIGATION_SCHEMA_V2,
  CORDISX_MANAGER_CONTENT_NAVIGATION_SCHEMA_V3,
  CORDISX_MANAGER_CONTENT_NAVIGATION_SCHEMA_V4,
  CORDISX_MANAGER_CONTENT_NAVIGATION_SCHEMA_V5,
  CORDISX_PAGE_SCHEMA_V1,
  CORDISX_PAGE_SCHEMA_V2,
  CORDISX_PAGE_SCHEMA_V3,
  CORDISX_ROUTE_SCHEMA_V1,
  CORDISX_ROUTE_SCHEMA_V2,
} from '../contracts.js'
import type {
  CordisXIconToken,
  CordisXJsonScalar,
  CordisXLocalizedText,
  CordisXManagerContentNavigation,
  CordisXManagerContentNavigationDeclarationV1,
  CordisXManagerContentNavigationDeclarationV2,
  CordisXManagerContentNavigationDeclarationV3,
  CordisXManagerContentNavigationDeclarationV4,
  CordisXManagerContentNavigationDeclarationV5,
  CordisXManagerContentRecordTitleV1,
  CordisXMessageDefinition,
  CordisXOutletName,
  CordisXPageHeaderAction,
  CordisXPageMetadata,
  CordisXPageMount,
  CordisXPageMountContext,
  CordisXPageNavigation,
  CordisXPages,
  CordisXRouteDefinition,
  CordisXRouteReference,
  CordisXRoutes,
  ManagerContentNavigationTabV2,
  ManagerContentRecordSummaryProjectionV2,
} from '../contracts.js'
import type { ManagerContentConfigBindingHandle } from './manager-content-config.js'
import type { CordisXCommandService } from './commands.js'
import { CordisXI18nService, type LocalizationEffectOwner } from './i18n.js'
import type { ExtensionPointAccessResolver } from './extension-points.js'
import { createHostSurfaceIcon } from './icons.js'
import { ownerFromContext, qualifyOwnedId, sourceFromContext } from './ownership.js'
import {
  type GenerationVisibilityCoordinator,
  generationVisibilityFromContext,
  type PluginGenerationEffectIdentity,
  type PluginGenerationView,
} from './generation-visibility.js'
import {
  type PageAdmissionBinding,
  PageAdmissionBindingRegistry,
  type PageAdmissionRoute,
} from './page-admission-lifecycle.js'
import { CORDISX_HOST_ICON_TOKENS } from './surfaces.js'
import { dismissHostTooltips, HostTooltipController } from './tooltips.js'
import { HostPageControls } from './page-controls.js'
import { mountManagerCollectionHost } from './manager/components/ManagerCollection.js'
import type { ManagerCollectionHostCopyKey } from './manager-collection.js'
import type { PluginConsoleAspect } from './plugin-console.js'
import type {
  CodexRouteHistoryAdapter,
  CodexRouteHistoryEntry,
  CodexRouteHistorySnapshot,
} from './codex-router-history.js'
import {
  assertLocalId,
  assertLocalizedText,
  assertReference,
  assertWhenExpression,
  evaluateWhen,
  HostContextStore,
  ICON_TOKEN_PATTERN,
  immutableSnapshot,
  whenContextKeys,
} from './validation.js'

import type { OutletRegistry, OutletSnapshot } from './navigation-outlets.js'
import type {
  ManagedManagerPageMount,
  ManagedSettingsPageMount,
  NavigationMetadataDiagnostic,
  NavigationPageSnapshot,
  NavigationProductMetadata,
  PageComposerAdapterFactory,
  PageRegistry,
} from './navigation-pages.js'
import {
  type ManagerContentAgentDefinitionTarget,
  ManagerContentNavigationRegistry,
  type ManagerContentPresentation,
} from './manager-content-navigation.js'
import type {
  AgentRuntimeNavigationOwner,
  ManagedManagerPageMountRecord,
  ManagedSettingsPageMountRecord,
  MountedPage,
  NavigationSnapshot,
  OutletNavigationState,
  ResolvedAgentRuntimeNavigationRoute,
  RouteEntry,
  RouteProjection,
  RouteRecord,
  RouteSnapshot,
} from './navigation-model.js'
import { buildPath, matchPath, routeParameters, sameRouteParams } from './navigation-model.js'
import { assertKeys, MANAGER_COLLECTION_HOST_COPY } from './navigation-pages.js'

import { getReactPageRouteUpdates } from './react-page-route-updates.js'
import { NavigationRegistryRouting } from './navigation-registry-routing.js'

export class NavigationRegistry extends NavigationRegistryRouting {
  mountManagerContent(
    requestingOwner: string,
    reference: CordisXRouteReference,
    contributionId: string,
    container: HTMLElement,
    managerNavigation?: CordisXPageNavigation,
    headerActions?: HTMLElement,
    link?: (reference: CordisXRouteReference) => string | undefined,
    expectedSource?: string,
  ): Promise<ManagedManagerPageMount> {
    return this.mountManagerContentInternal(
      requestingOwner,
      reference,
      contributionId,
      true,
      container,
      managerNavigation,
      headerActions,
      link,
      expectedSource,
    )
  }

  /** Mount an owner-bound manager.content detail route without requiring manager.settings.navigation-items. */
  mountModelProviderDetail(
    requestingOwner: string,
    reference: CordisXRouteReference,
    container: HTMLElement,
    managerNavigation?: CordisXPageNavigation,
    headerActions?: HTMLElement,
    link?: (reference: CordisXRouteReference) => string | undefined,
    expectedSource?: string,
  ): Promise<ManagedManagerPageMount> {
    return this.mountManagerContentInternal(
      requestingOwner,
      reference,
      `model-provider:${requestingOwner}`,
      false,
      container,
      managerNavigation,
      headerActions,
      link,
      expectedSource,
    )
  }

  private mountManagerContentInternal(
    requestingOwner: string,
    reference: CordisXRouteReference,
    contributionId: string,
    requireNavigationSurface: boolean,
    container: HTMLElement,
    managerNavigation?: CordisXPageNavigation,
    headerActions?: HTMLElement,
    link?: (reference: CordisXRouteReference) => string | undefined,
    expectedSource?: string,
  ): Promise<ManagedManagerPageMount> {
    let result: ManagedManagerPageMount | undefined
    return this.enqueue(async () => {
      assertKeys(reference, ['id', 'params'], 'manager content route reference')
      assertLocalId(reference.id, 'manager content route reference')
      const record = this.findRecord(requestingOwner, reference.id)
      if (
        record === undefined || record.owner !== requestingOwner
        || (expectedSource !== undefined && record.source !== expectedSource)
      ) {
        throw new Error(`route ${reference.id} is not available to plugin ${requestingOwner}`)
      }
      const resolution = this.managerContentRoute(requestingOwner, reference)
      if (resolution.state !== 'available') {
        throw new Error(resolution.detail ?? `route ${record.qualifiedId} is not available`)
      }
      const managerDeclaration = this.managerContent.resolve(requestingOwner, reference, record.candidateView)
      const page = this.pages.get(record.owner, record.definition.page, record.candidateView)!
      if (requireNavigationSurface) {
        const surfaceAccess = this.access?.authorizeSurfaceRoute(
          requestingOwner,
          'manager.settings.navigation-items',
          contributionId,
          record.qualifiedId,
        )
        if (surfaceAccess !== undefined && !surfaceAccess.authorized) {
          throw new Error(surfaceAccess.reason ?? 'manager.settings.navigation-items is denied')
        }
      }
      const routeAccess = this.access?.authorizeOutletRoute(
        requestingOwner,
        'manager.content',
        record.qualifiedId,
        page.qualifiedId,
      )
      if (routeAccess !== undefined && !routeAccess.authorized) {
        throw new Error(routeAccess.reason ?? 'manager.content is denied')
      }
      const pageAccess = this.access?.authorizeOutletPage(
        requestingOwner,
        'manager.content',
        record.qualifiedId,
        page.qualifiedId,
      )
      if (pageAccess !== undefined && !pageAccess.authorized) {
        throw new Error(pageAccess.reason ?? 'manager.content is denied')
      }
      const params = immutableSnapshot(reference.params ?? {})
      buildPath(record, params)
      const current = this.managerContentMount
      const update = getReactPageRouteUpdates(current?.pageDispose)
      if (
        current?.ready && update && current.retainsRoute && !managerDeclaration && !current.signal.aborted
        && current.page === page && current.owner === requestingOwner && current.contributionId === contributionId
        && current.content.parentElement === container && current.headerActions === headerActions
        && this.findRecord(current.owner, current.route.definition.id) === current.route
        && current.route.source === record.source
        && current.route.generation.moduleGeneration === record.generation.moduleGeneration
        && current.route.generation.transactionId === record.generation.transactionId
        && current.route.generation.transactionEpoch === record.generation.transactionEpoch
      ) {
        current.updateNavigation?.(managerNavigation, link)
        current.route = record
        current.reference = structuredClone(reference)
        current.content.dataset.cordisxRoute = record.qualifiedId
        update({ routeId: record.qualifiedId, routeDefinitionId: record.definition.id, params })
        result = current
        this.notify()
        return
      }
      await this.unmountManagerContent()

      const content = container.ownerDocument.createElement('div')
      content.dataset.cordisxManagerPage = page.qualifiedId
      content.dataset.cordisxRoute = record.qualifiedId
      content.dataset.cxmSettingsPlacement = 'page'
      content.dataset.cordisxNoDrag = 'true'
      content.style.cssText = page.metadata.contentInset === 'none'
        ? 'min-width:0;min-height:0;width:100%;height:100%;box-sizing:border-box;display:flex;flex-direction:column;flex:1'
        : 'min-width:0;min-height:100%;box-sizing:border-box'
      content.style.setProperty('-webkit-app-region', 'no-drag')
      container.append(content)
      const abortController = new AbortController()
      const mount = { route: record } as ManagedManagerPageMountRecord
      const effects: Disposable<void>[] = []
      const own: LocalizationEffectOwner = (setup) => {
        const cleanup = setup()
        let active = true
        const dispose = (() => {
          if (!active) return
          active = false
          const index = effects.indexOf(dispose)
          if (index >= 0) effects.splice(index, 1)
          cleanup()
        }) as Disposable<void>
        effects.push(dispose)
        return dispose
      }
      const localization = this.i18n.seatFor(page.owner, page.metadata.localeNamespace ?? page.owner, own)
      let updateHeaderLabel:
        | ((id: string, label: CordisXLocalizedText, ariaLabel?: CordisXLocalizedText) => boolean)
        | undefined
      if (headerActions !== undefined && page.metadata.chrome !== 'body-only') {
        const headerSites = new Set<string>()
        effects.push(() => {
          for (const site of headerSites) this.i18n.clearDiagnosticSite(page.owner, site)
        })
        effects.push(mountPageHeaderActions({
          registerLabelUpdater: update => updateHeaderLabel = update,
          chrome: headerActions,
          actions: page.metadata.headerActions ?? [],
          button: (label, icon) => pageChromeButton(content.ownerDocument, label, icon),
          resolve: (text, suffix) => {
            const site = `manager:${page.qualifiedId}:actions.${suffix}`
            headerSites.add(site)
            return this.i18n.resolveFor(page.owner, text, site).text
          },
          localize: refresh => {
            localization.effect(() => {
              refresh()
              return () => {}
            })
          },
          visible: action => evaluateWhen(action.when, this.contexts.getSnapshot()),
          available: action => this.commands?.hasFor(page.owner, action.command) ?? false,
          subscribe: refresh => {
            const context = this.contexts.subscribe(refresh)
            const commands = this.commands?.subscribeInternal(refresh)
            return () => {
              context()
              commands?.()
            }
          },
          execute: async (action, actionId) => {
            const decision = this.access?.authorizeOutletPageCommand(
              page.owner,
              'manager.content',
              mount.route.qualifiedId,
              page.qualifiedId,
              actionId,
              qualifyOwnedId(page.owner, action.command.id),
            )
            if (decision !== undefined && !decision.authorized) {
              throw new Error(decision.reason ?? 'Page command denied')
            }
            await this.commands?.executeFor(page.owner, action.command, `page:${page.qualifiedId}:header:${actionId}`)
          },
        }))
      }
      const collectionRoot = content.ownerDocument.createElement('div')
      collectionRoot.dataset.cordisxManagerCollectionRoot = 'true'
      const pageBody = content.ownerDocument.createElement('div')
      pageBody.dataset.cordisxManagerPageBody = 'true'
      registerManagedConsoleSeat(pageBody, page.owner, abortController.signal)
      pageBody.dataset.cordisxPageContentInset = page.metadata.contentInset ?? 'standard'
      content.append(collectionRoot, pageBody)
      const controls = new HostPageControls(content.ownerDocument, pageBody, undefined, undefined, updateHeaderLabel)
      effects.push(() => controls.dispose())
      const active = () =>
        !this.disposed && !abortController.signal.aborted
        && (this.pages.visibility?.visible(mount.route.generation) ?? true)
      const authorize = (next: CordisXRouteReference) => {
        if (!active()) throw new Error('inactive page')
        assertKeys(next, ['id', 'params'], 'manager collection route reference')
        assertLocalId(next.id, 'manager collection route reference')
        const target = this.findRecord(page.owner, next.id)
        if (target === undefined || target.owner !== page.owner) {
          throw new Error(`route ${next.id} is not available to plugin ${page.owner}`)
        }
        const targetResolution = this.managerContentRoute(page.owner, next)
        if (targetResolution.state !== 'available' || targetResolution.resolved === undefined) {
          throw new Error(targetResolution.detail ?? `route ${target.qualifiedId} is not available`)
        }
        const routeDecision = this.access?.authorizeOutletRoute(
          page.owner,
          'manager.content',
          target.qualifiedId,
          targetResolution.resolved.page.qualifiedId,
        )
        const pageDecision = this.access?.authorizeOutletPage(
          page.owner,
          'manager.content',
          target.qualifiedId,
          targetResolution.resolved.page.qualifiedId,
        )
        if (routeDecision !== undefined && !routeDecision.authorized) {
          throw new Error(routeDecision.reason ?? `route ${target.qualifiedId} is denied`)
        }
        if (pageDecision !== undefined && !pageDecision.authorized) {
          throw new Error(pageDecision.reason ?? `page ${targetResolution.resolved.page.qualifiedId} is denied`)
        }
        if (requireNavigationSurface) {
          const surface = this.access?.authorizeSurfaceRoute(
            page.owner,
            'manager.settings.navigation-items',
            contributionId,
            target.qualifiedId,
          )
          if (surface && !surface.authorized) throw new Error('route no longer available')
        }
        buildPath(target, next.params ?? {})
        return target
      }
      const defaultNavigation: CordisXPageNavigation = {
        navigate: (next: CordisXRouteReference) => this.navigate(page.owner, next),
        back: (outlet?: CordisXOutletName) => this.back(page.owner, outlet),
        close: (outlet?: CordisXOutletName) => this.close(page.owner, outlet),
      }
      let navigation = managerNavigation ?? defaultNavigation
      let resolveLink = link
      const navigate = async (next: CordisXRouteReference) => {
        authorize(next)
        await navigation.navigate(next)
      }
      const deepLink = (next: CordisXRouteReference) => {
        const target = authorize(next)
        if (resolveLink) {
          const url = resolveLink(next)
          if (url === undefined) throw new Error('route unavailable')
          return url
        }
        return new URL(buildPath(target, next.params ?? {}), content.ownerDocument.location.href).href
      }
      const collection = mountManagerCollectionHost(collectionRoot, {
        document: content.ownerDocument,
        owner: page.owner,
        get routeId() {
          return mount.route.qualifiedId
        },
        pageId: page.qualifiedId,
        resolveText: (value, site) => this.i18n.resolveFor(page.owner, value, site).text,
        clearTextSite: site => this.i18n.clearDiagnosticSite(page.owner, site),
        navigate,
        deepLink,
        executeCommand: async (actionId, command, invocationKey) => {
          if (this.commands === undefined || !this.commands.hasFor(page.owner, command, mount.route.candidateView)) {
            throw new Error(`manager collection command ${command.id} is unavailable`)
          }
          const decision = this.access?.authorizeOutletPageCommand(
            page.owner,
            'manager.content',
            mount.route.qualifiedId,
            page.qualifiedId,
            actionId,
            qualifyOwnedId(page.owner, command.id),
          )
          if (decision !== undefined && !decision.authorized) {
            throw new Error(decision.reason ?? `manager collection command ${command.id} is denied`)
          }
          return this.commands.executeFor(page.owner, command, invocationKey)
        },
        writeClipboard: async value => {
          const clipboard = content.ownerDocument.defaultView?.navigator.clipboard
          if (clipboard === undefined) throw new Error('clipboard is unavailable')
          await clipboard.writeText(value)
        },
        hostCopy: key => {
          const locale = this.i18n.getSnapshot().locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
          return MANAGER_COLLECTION_HOST_COPY[locale][key]
        },
      })
      effects.push(() => collection.dispose())
      effects.push(this.i18n.subscribeInternal(() => collection.registry.localeChanged()))
      Object.assign(mount, {
        reference: structuredClone(reference),
        headerActions,
        retainsRoute: !managerDeclaration,
        updateNavigation: (next: typeof managerNavigation, nextLink: typeof link) => {
          navigation = next ?? defaultNavigation
          resolveLink = nextLink
        },
        ready: false,
        owner: page.owner,
        contributionId,
        pageId: page.qualifiedId,
        signal: abortController.signal,
        route: record,
        page,
        content,
        effects,
        abortController,
        disposed: false,
        abort: () => abortController.abort(),
        dispose: () => this.disposeManagedManagerMount(mount),
      })
      Object.defineProperty(mount, 'routeId', { get: () => mount.route.qualifiedId })
      this.managerContentMount = mount
      try {
        const pageDispose = managerDeclaration?.config === undefined
          ? page.mount({
            container: pageBody,
            document: content.ownerDocument,
            signal: abortController.signal,
            routeId: record.qualifiedId,
            routeDefinitionId: record.definition.id,
            outlet: 'manager.content',
            params,
            navigation: {
              navigate,
              back: async outlet => {
                if (active()) await navigation.back(outlet)
              },
              close: async outlet => {
                if (active()) await navigation.close(outlet)
              },
              ...(link
                ? {
                  resolveLink: async (next: CordisXRouteReference) =>
                    resolveRouteLink(next, { disposed: this.disposed, active, deepLink: () => deepLink(next) }),
                }
                : {}),
            },
            controls,
            managerCollection: collection.registry,
            localeNamespace: localization.namespace,
            t: localization.t,
            localization,
          })
          : (await import('./manager-content-config-form.js')).mountManagerContentConfigForm(
            pageBody,
            managerDeclaration.config,
            () => this.i18n.getSnapshot().locale,
            listener => this.i18n.subscribeInternal(listener),
          )
        if (typeof pageDispose === 'function') mount.pageDispose = pageDispose
        mount.ready = true
        result = mount
        this.notify()
      } catch (error) {
        await this.disposeManagedManagerMount(mount)
        throw error
      }
    }).then(() => result!)
  }

  closeManagerSettings(): Promise<void> {
    return this.enqueue(async () => {
      await this.unmountManagerSettings()
      this.notify()
    })
  }

  closeManagerContent(): Promise<void> {
    return this.enqueue(async () => {
      await this.unmountManagerContent()
      this.notify()
    })
  }

  private managerNavigator: ((owner: string, reference: CordisXRouteReference) => void) | undefined
  setManagerNavigator(navigate: (owner: string, reference: CordisXRouteReference) => void): void {
    this.managerNavigator = navigate
  }
  navigate(requestingOwner: string, reference: CordisXRouteReference): Promise<void> {
    try {
      if (this.disposed) throw new Error('Navigation registry is disposed')
      assertKeys(reference, ['id', 'params'], 'route reference')
      assertReference(reference.id, 'route reference')
    } catch (error) {
      return Promise.reject(error)
    }
    const record = this.findRecord(requestingOwner, reference.id)
    if (record?.owner === requestingOwner && record.definition.outlet === 'manager.content' && this.managerNavigator) {
      const resolution = this.managerContentRoute(requestingOwner, reference)
      if (resolution.state !== 'available') {
        return Promise.reject(new Error(resolution.detail ?? 'Manager route unavailable'))
      }
      // Manager mounting uses the registry queue; wait outside it to avoid deadlock.
      return new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer)
          unsubscribe()
          error ? reject(error) : resolve()
        }
        const check = () => {
          const mount = this.managerContentMount
          if (
            mount?.ready && !mount.disposed && mount.route === record && mount.content.isConnected
            && sameRouteParams(mount.reference.params ?? {}, reference.params ?? {})
          ) finish()
          else if (this.disposed || this.findRecord(requestingOwner, reference.id) !== record) {
            finish(new Error('Manager navigation was retired'))
          }
        }
        const unsubscribe = this.subscribe(check)
        const timer = setTimeout(() => finish(new Error('Manager content did not become ready')), 5_000)
        try {
          this.managerNavigator!(requestingOwner, reference)
          check()
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)))
        }
      })
    }

    return this.enqueue(() => this.navigateNow(requestingOwner, reference))
  }

  deepLink(requestingOwner: string, reference: CordisXRouteReference): string {
    assertKeys(reference, ['id', 'params'], 'route reference')
    assertReference(reference.id, 'route reference')
    const record = this.findRecord(requestingOwner, reference.id)
    if (record === undefined || record.owner !== requestingOwner) {
      throw new Error(`route ${reference.id} is not available to plugin ${requestingOwner}`)
    }
    const error = this.routeError(record)
    if (error !== undefined) throw new Error(`route ${record.qualifiedId} is invalid: ${error}`)
    const routeAccess = this.access?.authorizeOutletRoute(
      requestingOwner,
      record.definition.outlet,
      record.qualifiedId,
      qualifyOwnedId(record.owner, record.definition.page),
      record.candidateView,
    )
    if (routeAccess !== undefined && !routeAccess.authorized) {
      throw new Error(
        routeAccess.reason ?? `extension point ${record.definition.outlet} is denied for plugin ${requestingOwner}`,
      )
    }
    const params = immutableSnapshot(reference.params ?? {})
    const path = buildPath(record, params)
    return this.history.deepLink(Object.freeze({
      schemaVersion: 1,
      owner: record.owner,
      routeId: record.qualifiedId,
      outlet: record.definition.outlet,
      path,
      params,
    }))
  }

  navigateFromSurface(
    requestingOwner: string,
    reference: CordisXRouteReference,
    pointId: string,
    contributionId: string,
    returnFocus?: HTMLElement,
  ): Promise<void> {
    const routeId = qualifyOwnedId(requestingOwner, reference.id)
    const decision = this.access?.authorizeSurfaceRoute(requestingOwner, pointId, contributionId, routeId)
    if (decision !== undefined && !decision.authorized) {
      return Promise.reject(
        new Error(decision.reason ?? `extension point ${pointId} is denied for plugin ${requestingOwner}`),
      )
    }
    if (this.findRecord(requestingOwner, reference.id)?.definition.outlet === 'manager.content') {
      return this.navigate(requestingOwner, reference)
    }
    return this.enqueue(() => this.navigateNow(requestingOwner, reference, returnFocus))
  }

  routeProjection(requestingOwner: string, reference: CordisXRouteReference): RouteProjection {
    const record = this.findRecord(requestingOwner, reference.id)
    if (record === undefined || record.owner !== requestingOwner || this.routeError(record) !== undefined) {
      return { active: false, presented: false }
    }
    const params = reference.params ?? {}
    try {
      buildPath(record, params)
    } catch {
      return { active: false, presented: false, outlet: record.definition.outlet }
    }
    const state = this.states.get(record.definition.outlet)
    const current = state?.current
    const active = current?.record === record && sameRouteParams(current.params, params) && state?.mount !== undefined
    return {
      active,
      presented: active && state?.presentation === 'presented',
      outlet: record.definition.outlet,
    }
  }

  toggleFromSurface(
    requestingOwner: string,
    reference: CordisXRouteReference,
    pointId: string,
    contributionId: string,
    returnFocus?: HTMLElement,
  ): Promise<void> {
    return this.enqueue(async () => {
      const routeId = qualifyOwnedId(requestingOwner, reference.id)
      const decision = this.access?.authorizeSurfaceRoute(requestingOwner, pointId, contributionId, routeId)
      if (decision !== undefined && !decision.authorized) {
        throw new Error(decision.reason ?? `extension point ${pointId} is denied for plugin ${requestingOwner}`)
      }
      if (this.routeProjection(requestingOwner, reference).active) {
        const record = this.visibleRecords().find(item => item.qualifiedId === routeId)
        if (record !== undefined) await this.goBackOrClear(record.definition.outlet, true)
        this.notify()
        return
      }
      await this.navigateNow(requestingOwner, reference, returnFocus)
    })
  }

  back(requestingOwner: string, outlet?: CordisXOutletName): Promise<void> {
    return this.enqueue(async () => {
      const name = outlet ?? this.currentOutletFor(requestingOwner)
      if (name === undefined) throw new Error(`plugin ${requestingOwner} has no open route`)
      const state = this.states.get(name)
      if (state?.current?.record.owner !== requestingOwner) {
        throw new Error(`plugin ${requestingOwner} has no open route`)
      }
      await this.goBackOrClear(name, true)
      this.notify()
    })
  }

  close(requestingOwner: string, outlet?: CordisXOutletName): Promise<void> {
    return this.enqueue(async () => {
      const name = outlet ?? this.currentOutletFor(requestingOwner)
      if (name === undefined) return
      const state = this.states.get(name)
      if (state?.current?.record.owner !== requestingOwner) return
      await this.goBackOrClear(name, true)
      this.notify()
    })
  }

  match(
    outlet: string,
    path: string,
  ): { readonly routeId: string; readonly params: Readonly<Record<string, string>> } | undefined {
    const matches = this.visibleRecords()
      .filter(record =>
        record.definition.outlet === outlet
        && this.routeError(record) === undefined
        && (this.access?.decision(record.owner, outlet, 'outlet').authorized ?? true)
      )
      .map(record => ({ record, params: matchPath(record, path) }))
      .filter((item): item is { record: RouteRecord; params: Readonly<Record<string, string>> } =>
        item.params !== undefined
      )
    if (matches.length !== 1) return undefined
    return { routeId: matches[0]!.record.qualifiedId, params: matches[0]!.params }
  }

  snapshot(view?: PluginGenerationView): NavigationSnapshot {
    const nextMetadataProjectionSites = new Map<string, string>()
    const routes = this.visibleRecords(view).map((record): RouteSnapshot => {
      const error = record.definition.outlet === 'manager.content'
        ? this.routeDeclarationError(record)
        : this.routeError(record)
      const pointAccess =
        this.access?.decision(record.owner, record.definition.outlet, 'outlet', view ?? record.candidateView)
          ?? { policy: 'inherit' as const, effectivePolicy: 'allow' as const, authorized: true }
      return {
        owner: record.owner,
        id: record.definition.id,
        qualifiedId: record.qualifiedId,
        definition: record.definition,
        productMetadata: this.projectProductMetadata(
          'route',
          record.owner,
          record.qualifiedId,
          record.definition.title,
          record.definition.description,
          nextMetadataProjectionSites,
        ),
        valid: error === undefined,
        authorized: pointAccess.authorized,
        pointPolicy: pointAccess.policy,
        effectivePointPolicy: pointAccess.effectivePolicy,
        ...(pointAccess.reason === undefined ? {} : { pointPolicyReason: pointAccess.reason }),
        ...(error === undefined ? {} : { error }),
      }
    }).sort((left, right) => left.qualifiedId.localeCompare(right.qualifiedId))
    const pages = this.pages.snapshot(view).map((page): NavigationPageSnapshot => ({
      ...page,
      productMetadata: this.projectProductMetadata(
        'page',
        page.owner,
        page.qualifiedId,
        page.metadata.title,
        page.metadata.description,
        nextMetadataProjectionSites,
      ),
    }))
    for (const [site, owner] of this.metadataProjectionSites) {
      if (!nextMetadataProjectionSites.has(site)) this.i18n.clearDiagnosticSite(owner, site)
    }
    this.metadataProjectionSites = nextMetadataProjectionSites
    const outlets = this.outlets.descriptors().map((descriptor): OutletSnapshot => {
      const host = this.outlets.get(descriptor.id)!.controller.getSnapshot()
      const state = this.states.get(descriptor.id)
      const managerMount = descriptor.id === 'manager.settings.content'
        ? this.managerSettingsMount
        : descriptor.id === 'manager.content'
        ? this.managerContentMount
        : undefined
      return {
        ...descriptor,
        ...host,
        ...(managerMount === undefined ? {} : { available: true }),
        mounted: state?.mount !== undefined || managerMount !== undefined,
        presentation: state?.mount === undefined && managerMount === undefined
          ? 'inactive'
          : state?.presentation ?? 'presented',
        ...(state?.suspendedBy === undefined ? {} : { suspendedBy: state.suspendedBy }),
        ...(managerMount !== undefined
          ? { activeRoute: managerMount.routeId }
          : state?.current === undefined
          ? {}
          : { activeRoute: state.current.record.qualifiedId }),
        ...(state?.error === undefined ? {} : { error: state.error }),
      }
    })
    return { routes, pages, outlets }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  settled(): Promise<void> {
    return this.operation
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribePages()
    this.unsubscribeOutlets()
    this.unsubscribeManagerContent()
    this.unsubscribeHistory()
    await this.operation.catch(() => {})
    await this.unmountManagerSettings()
    await this.unmountManagerContent()
    for (const [name] of this.states) await this.closeNow(name)
    this.records.clear()
    this.managerContent.dispose()
    this.pageAdmissionBindings.dispose()
    this.states.clear()
    this.presentationOrder = []
    this.listeners.clear()
    this.disconnectVisibility?.()
    this.history.dispose()
    for (const [site, owner] of this.metadataProjectionSites) this.i18n.clearDiagnosticSite(owner, site)
    this.metadataProjectionSites.clear()
  }
}
