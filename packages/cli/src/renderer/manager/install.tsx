import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { createBrowserDesktopWebManagerBinding, type DesktopWebManagerBinding } from '../desktop-web-manager-binding.js'
import { resolveManagerRailSeat, resolveManagerTriggerTarget } from '../host-probes.js'
import { HostThemeProjection } from '../host-theme.js'
import type { PluginManagementBinding } from '../management-binding.js'
import type { ManagerModel } from '../manager.js'
import { DesktopWebManagerModal } from './DesktopWebManagerModal.js'
import { installStandaloneManager } from './install-standalone.js'
import { ManagerApp } from './ManagerApp.js'
import { createManagerMarketplaceStore } from './model/marketplace-store.js'
import type { NativeRouteSource } from './native-route-transition.js'
import type { HostManagerNavigationController } from './navigation-controller.js'
import { REACT_MANAGER_STYLES } from './styles.js'

export interface ReactManagerInstallOptions {
  readonly triggerTarget?: () => HTMLElement | undefined
  readonly navigationController?: HostManagerNavigationController
  readonly pluginManagement?: PluginManagementBinding
  readonly webManager?: DesktopWebManagerBinding
  readonly nativeRouteHistory?: NativeRouteSource
  readonly nativeAppVersion?: string
  /** Opt-in Host presentation; Desktop mounts CordisX inside a fixed viewport modal on document.body. */
  readonly presentationMode?: 'overlay' | 'workspace' | 'standalone'
  /** Used by the standalone service when inline styles are restricted. */
  readonly standaloneStyleHref?: '/manager-host.css'
  /** Retained for backwards compatibility with legacy Host fixtures; modal presentation is now universal. */
  readonly legacyModal?: boolean
}

declare const __CX_STANDALONE__: boolean | undefined

/** One React root owns the Desktop CordisX rail trigger and fixed-viewport modal shell. */
export function installReactCordisXManager(
  document: Document,
  model: ManagerModel,
  options: ReactManagerInstallOptions = {},
): () => void {
  if (typeof __CX_STANDALONE__ !== 'undefined' && __CX_STANDALONE__) {
    return installStandaloneManager(document, model, options)
  } else {
    if (options.presentationMode === 'standalone') {
      return installStandaloneManager(document, model, options)
    }
    const view = document.defaultView
    const installedAnimationFrameFallback = view !== null && typeof view.requestAnimationFrame !== 'function'
    if (installedAnimationFrameFallback) {
      view.requestAnimationFrame = callback => view.setTimeout(() => callback(view.performance.now()), 16)
      view.cancelAnimationFrame = handle => view.clearTimeout(handle)
    }
    const isPlayground = options.triggerTarget !== undefined
      || document.querySelector('[data-cordisx-playground-manager-trigger]') !== null
    const ownedWebManager = options.webManager === undefined && !isPlayground
      ? createBrowserDesktopWebManagerBinding(view, options.pluginManagement)
      : undefined
    const webManager = options.webManager ?? ownedWebManager

    const style = document.createElement('style')
    style.id = 'cordisx-react-manager-style'
    style.textContent = REACT_MANAGER_STYLES
    ;(document.head ?? document.documentElement).append(style)

    const rootSeat = document.createElement('div')
    rootSeat.className = 'cxr-root cxh-tdesign-root'
    rootSeat.dataset.cordisxReactManager = 'true'
    rootSeat.dataset.managerSurface = 'modal'

    const triggerSeat = document.createElement('span')
    triggerSeat.className = 'cxr-trigger-seat'

    const railItem = document.createElement('div')
    railItem.className = 'contents'
    railItem.dataset.cordisxManagerRailItem = 'true'
    ;(document.body ?? document.documentElement).append(rootSeat)

    const theme = new HostThemeProjection(document)
    const detachRootTheme = theme.attach(rootSeat)
    const detachTriggerTheme = theme.attach(triggerSeat)
    const marketplace = webManager === undefined
      ? createManagerMarketplaceStore(document, options.pluginManagement)
      : undefined

    const root = createRoot(rootSeat)
    // Commit the initial trigger and modal shell synchronously so callers never observe a half-installed renderer.
    flushSync(() =>
      root.render(
        webManager !== undefined
          ? (
            <DesktopWebManagerModal
              model={model}
              triggerSeat={triggerSeat}
              webManager={webManager}
              {...(options.navigationController === undefined
                ? {}
                : { navigationController: options.navigationController })}
            />
          )
          : (
            <ManagerApp
              model={model}
              marketplace={marketplace!.model}
              triggerSeat={triggerSeat}
              presentationMode="overlay"
              {...(options.pluginManagement === undefined ? {} : { pluginManagement: options.pluginManagement })}
              {...(options.nativeRouteHistory === undefined ? {} : { nativeRouteHistory: options.nativeRouteHistory })}
              {...(options.navigationController === undefined
                ? {}
                : { navigationController: options.navigationController })}
            />
          ),
      )
    )

    let currentTarget: HTMLElement | undefined
    let disposed = false
    let scheduled = false

    const stampRailTriggerAttributes = (inRail: boolean) => {
      const button = triggerSeat.querySelector<HTMLElement>('[data-cordisx-manager-trigger]')
      if (!button) return
      if (inRail) {
        if (button.getAttribute('title') !== 'CordisX') button.setAttribute('title', 'CordisX')
        if (button.dataset.cordisxRailTooltip !== 'CordisX') button.dataset.cordisxRailTooltip = 'CordisX'
      } else if (button.dataset.cordisxRailTooltip !== undefined) {
        delete button.dataset.cordisxRailTooltip
      }
    }

    const reconcile = () => {
      scheduled = false
      if (disposed) return
      for (const duplicate of document.querySelectorAll<HTMLElement>('[data-cordisx-manager-rail-item]')) {
        if (duplicate !== railItem) duplicate.remove()
      }
      const rail = resolveManagerRailSeat(document)
      if (rail !== undefined) {
        if (railItem.dataset.cordisxRailAnchor !== rail.anchorKind) {
          railItem.dataset.cordisxRailAnchor = rail.anchorKind
        }
        if (railItem.parentElement !== rail.container || railItem.nextElementSibling !== rail.before) {
          rail.container.insertBefore(railItem, rail.before)
        }
        if (triggerSeat.parentElement !== railItem) {
          railItem.append(triggerSeat)
        }
        stampRailTriggerAttributes(true)
        currentTarget = undefined
        return
      }
      railItem.remove()
      delete railItem.dataset.cordisxRailAnchor
      stampRailTriggerAttributes(false)
      const target = options.triggerTarget?.() ?? resolveManagerTriggerTarget(document)
      if (target === undefined) {
        triggerSeat.remove()
        currentTarget = undefined
        return
      }
      if (target === currentTarget && triggerSeat.isConnected && triggerSeat.previousElementSibling === target) return
      target.after(triggerSeat)
      currentTarget = target
    }

    const schedule = () => {
      if (disposed || scheduled) return
      scheduled = true
      queueMicrotask(reconcile)
    }

    const Observer = view?.MutationObserver
    const observer = Observer === undefined ? undefined : new Observer(schedule)
    observer?.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'data-app-navigation-rail',
        'data-sidebar-destination',
        'data-ambient-usage-label',
        'data-sidebar-usage',
        'data-testid',
        'aria-label',
        'aria-description',
        'aria-hidden',
        'disabled',
        'class',
        'role',
        'title',
      ],
    })
    view?.addEventListener('resize', schedule)
    const unsubscribeNativeRoute = options.nativeRouteHistory?.subscribe(schedule)
    reconcile()

    return () => {
      disposed = true
      unsubscribeNativeRoute?.()
      view?.removeEventListener('resize', schedule)
      observer?.disconnect()
      root.unmount()
      ownedWebManager?.dispose?.()
      marketplace?.dispose()
      detachTriggerTheme()
      detachRootTheme()
      theme.dispose()
      triggerSeat.remove()
      railItem.remove()
      rootSeat.remove()
      style.remove()
      if (installedAnimationFrameFallback && view !== null) {
        Reflect.deleteProperty(view, 'requestAnimationFrame')
        Reflect.deleteProperty(view, 'cancelAnimationFrame')
      }
    }
  }
}
