import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { isManagerDocumentAddress, readManagerAddress } from '../../independent-manager/manager-document-address.js'
import type { ManagerModel } from '../manager.js'
import type { PluginManagementBinding } from '../management-binding.js'
import { HostThemeProjection } from '../host-theme.js'
import { ManagerApp } from './ManagerApp.js'
import { createManagerMarketplaceStore } from './model/marketplace-store.js'
import { installMeshDeviceSidebarFilter } from './model/mesh-sidebar-filter.js'
import type { ManagerRoute } from './model/routes.js'
import type { HostManagerNavigationController } from './navigation-controller.js'
import { standaloneStartupFor } from './standalone-startup-contract.js'
import { REACT_MANAGER_STYLES } from './styles.js'

/** Mount the same Manager and plugin-owned page seats without a native application anchor. */
export function installStandaloneManager(document: Document, model: ManagerModel, options: {
  readonly navigationController?: HostManagerNavigationController
  readonly pluginManagement?: PluginManagementBinding
  /** The fixed same-origin stylesheet published by the standalone service. */
  readonly standaloneStyleHref?: '/manager-host.css'
} = {}): () => void {
  if (options.standaloneStyleHref !== undefined && options.standaloneStyleHref !== '/manager-host.css') {
    throw new Error('Standalone Manager stylesheet must be the fixed same-origin asset')
  }
  const rootSeat = document.createElement('div')
  rootSeat.className = 'cxr-root cxh-tdesign-root'
  rootSeat.dataset.cordisxReactManager = 'true'
  rootSeat.dataset.managerSurface = 'standalone'
  const startup = options.standaloneStyleHref === undefined ? undefined : standaloneStartupFor(document)
  if (startup !== undefined && options.navigationController === undefined) {
    throw new Error('Standalone Manager navigation is unavailable')
  }
  rootSeat.hidden = startup !== undefined
  const triggerSeat = document.createElement('span')
  const existingStartupStyle = options.standaloneStyleHref === undefined
    ? null
    : document.getElementById('cordisx-manager-startup-style')
  const reuseStartupStyle = existingStartupStyle !== null
    && existingStartupStyle.tagName === 'LINK'
    && existingStartupStyle.getAttribute('rel') === 'stylesheet'
    && existingStartupStyle.getAttribute('href') === options.standaloneStyleHref
  const style = reuseStartupStyle
    ? undefined
    : options.standaloneStyleHref === undefined
    ? document.createElement('style')
    : document.createElement('link')
  if (style !== undefined) {
    style.id = 'cordisx-react-manager-style'
    if (options.standaloneStyleHref !== undefined) {
      ;(style as HTMLLinkElement).rel = 'stylesheet'
      ;(style as HTMLLinkElement).href = options.standaloneStyleHref
    } else style.textContent = REACT_MANAGER_STYLES
    ;(document.head ?? document.documentElement).append(style)
  }
  ;(document.body ?? document.documentElement).append(rootSeat)
  const theme = new HostThemeProjection(document)
  const detachTheme = theme.attach(rootSeat)
  const marketplace = createManagerMarketplaceStore(document, options.pluginManagement)
  const disposeMeshSidebarFilter = installMeshDeviceSidebarFilter({ document })
  const root = createRoot(rootSeat)
  let disposed = false
  let unstage: (() => void) | undefined
  let detachEmbeddedBridge: (() => void) | undefined
  let pendingEmbeddedRoute: ManagerRoute | undefined
  const dispose = () => {
    if (disposed) return
    disposed = true
    detachEmbeddedBridge?.()
    unstage?.()
    disposeMeshSidebarFilter()
    root.unmount()
    marketplace.dispose()
    detachTheme()
    theme.dispose()
    rootSeat.remove()
    style?.remove()
  }
  try {
    flushSync(() =>
      root.render(
        <ManagerApp
          model={model}
          marketplace={marketplace.model}
          triggerSeat={triggerSeat}
          presentationMode="standalone"
          {...(options.navigationController === undefined
            ? {}
            : { navigationController: options.navigationController })}
          {...(options.pluginManagement === undefined ? {} : { pluginManagement: options.pluginManagement })}
        />,
      )
    )
    const view = document.defaultView
    if (view !== null && view.parent !== null && view.parent !== view) {
      const onFrameKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        if (
          document.querySelector(
            '.t-dialog__ctx, .t-popup__content, [role="alertdialog"], [role="listbox"], [role="menu"]',
          )
            !== null
        ) {
          return
        }
        view.parent.postMessage({ type: 'cordisx:manager-escape' }, '*')
      }
      const onFrameMessage = (event: MessageEvent) => {
        if (event.source !== view.parent || options.navigationController === undefined) return
        const payload = event.data as { readonly type?: unknown; readonly address?: unknown } | null
        if (!payload || typeof payload !== 'object' || payload.type !== 'cordisx:manager-navigate') return
        if (typeof payload.address !== 'string' || !isManagerDocumentAddress(payload.address)) return
        const route: ManagerRoute = readManagerAddress(payload.address) ?? { kind: 'primary', page: 'plugins' }
        if (route.kind === 'unavailable') return
        try {
          if (view.location.pathname + view.location.search !== payload.address) {
            view.history.replaceState(null, '', payload.address)
          }
        } catch {
          // Synthetic test documents may restrict history updates.
        }
        if (rootSeat.hidden) {
          pendingEmbeddedRoute = route
          return
        }
        flushSync(() => options.navigationController?.openRoute(route))
      }
      view.addEventListener('keydown', onFrameKeyDown)
      view.addEventListener('message', onFrameMessage)
      detachEmbeddedBridge = () => {
        view.removeEventListener('keydown', onFrameKeyDown)
        view.removeEventListener('message', onFrameMessage)
      }
    }
    if (startup !== undefined) {
      const navigation = options.navigationController!
      unstage = startup.stage(route => {
        const focusWasInStartup = Boolean(document.activeElement?.closest('[data-cordisx-manager-startup]'))
        const resolvedRoute = pendingEmbeddedRoute ?? route
        pendingEmbeddedRoute = undefined
        flushSync(() => navigation.openRoute(resolvedRoute))
        rootSeat.hidden = false
        if (focusWasInStartup) rootSeat.querySelector<HTMLElement>('.cxr-nav-destination[aria-current=page]')?.focus()
      })
    }
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}
