import { createElement, type ReactElement, type ReactNode } from 'react'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'
import { BrowserProfilesPage } from './BrowserProfilesPage.js'
import { registerBrowserCdpPaneProvider } from './conversation-pane-register.js'

export const name = 'browser-cdp'
export const inject = ['slots', 'pages', 'routes'] as const

export const BROWSER_CDP_SETTINGS_PAGE_ID = 'browser-profiles'
export const BROWSER_CDP_SETTINGS_ROUTE_PATH = '/manager/extensions/browser-cdp'

const PAGE_SCHEMA_V3 = 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/page.v3.schema.json'
const ROUTE_SCHEMA_V2 = 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/route.v2.schema.json'
const SURFACE_CONTRIBUTION_SCHEMA_V11 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/surface-contribution.v11.schema.json'

interface SharedReactRuntimeLike {
  readonly defineReactPage?: (
    component: (props: { readonly localization?: { readonly locale?: string } }) => ReactElement,
  ) => (context: BrowserCdpPageMountContext) => unknown
}

declare global {
  var __cordisxSharedReactRuntime: SharedReactRuntimeLike | undefined
}

export interface BrowserCdpPageMountContext {
  readonly container: HTMLElement
  readonly signal?: AbortSignal | undefined
  readonly localization?: { readonly locale?: string } | undefined
}

export interface BrowserCdpReactRootLike {
  render(node: ReactNode): void
  unmount(): void
}

export interface BrowserCdpRendererPluginContext {
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
  readonly pages?: {
    register(
      metadata: Readonly<Record<string, unknown>>,
      mount: (context: BrowserCdpPageMountContext) => unknown,
    ): (() => void) | void
  }
  readonly routes?: {
    register(definition: Readonly<Record<string, unknown>>): (() => void) | void
  }
  readonly slots?: {
    register(
      options: Readonly<Record<string, unknown>>,
      contribution: Readonly<Record<string, unknown>>,
    ): (() => void) | void
  }
}

export interface BrowserCdpPluginApplyOptions {
  readonly apiClient?: BrowserCdpApiClient | undefined
  readonly createRoot?: ((container: HTMLElement) => BrowserCdpReactRootLike) | undefined
}

function createSettingsPageMount(options: BrowserCdpPluginApplyOptions) {
  const sharedDefineReactPage = globalThis.__cordisxSharedReactRuntime?.defineReactPage
  if (typeof sharedDefineReactPage === 'function' && !options.createRoot) {
    return sharedDefineReactPage(({ localization }) =>
      createElement(BrowserProfilesPage, {
        locale: localization?.locale ?? 'zh-CN',
        apiClient: options.apiClient,
      })
    )
  }

  return (context: BrowserCdpPageMountContext) => {
    const locale = context.localization?.locale ?? 'zh-CN'
    let mountedRoot: BrowserCdpReactRootLike | undefined
    let disposed = false

    const renderWithRoot = (root: BrowserCdpReactRootLike) => {
      if (disposed || context.signal?.aborted) {
        root.unmount()
        return
      }
      mountedRoot = root
      root.render(
        createElement(BrowserProfilesPage, {
          locale,
          apiClient: options.apiClient,
        }),
      )
    }

    if (options.createRoot) {
      renderWithRoot(options.createRoot(context.container))
    } else {
      void import('react-dom/client').then(mod => {
        renderWithRoot(mod.createRoot(context.container))
      })
    }

    const cleanup = () => {
      if (disposed) return
      disposed = true
      mountedRoot?.unmount()
      mountedRoot = undefined
    }
    context.signal?.addEventListener('abort', cleanup, { once: true })
    return cleanup
  }
}

/**
 * CordisX Web Manager UI entry for `@cordisx/plugin-browser-cdp`.
 *
 * Registers:
 * 1. `BrowserCdpPane` into `cordisx.conversation-pane/v1` (with startup queue fallback).
 * 2. `浏览器配置` (`BrowserProfilesPage`) Settings page under the `connections` group.
 *
 * All contributions are strictly reversible on fiber disposal.
 */
export function apply(
  ctx?: BrowserCdpRendererPluginContext,
  options: BrowserCdpPluginApplyOptions = {},
): () => void {
  const disposers: Array<() => void> = []
  const track = (disposer: unknown) => {
    if (typeof disposer === 'function') {
      disposers.push(disposer as () => void)
    }
  }

  track(registerBrowserCdpPaneProvider({ apiClient: options.apiClient }))

  const title = { key: 'browser-cdp.settings.title', fallback: '浏览器配置' }
  const description = {
    key: 'browser-cdp.settings.description',
    fallback: '管理本机与远端 CDP 浏览器配置、自动发现与 Mesh 抽象设备策略。',
  }

  if (ctx?.pages) {
    track(
      ctx.pages.register(
        {
          $schema: PAGE_SCHEMA_V3,
          schemaVersion: 3,
          id: BROWSER_CDP_SETTINGS_PAGE_ID,
          title,
          description,
          icon: 'host:open',
          chrome: 'standard',
        },
        createSettingsPageMount(options),
      ),
    )
  }

  if (ctx?.routes) {
    track(
      ctx.routes.register({
        $schema: ROUTE_SCHEMA_V2,
        schemaVersion: 2,
        id: BROWSER_CDP_SETTINGS_PAGE_ID,
        path: BROWSER_CDP_SETTINGS_ROUTE_PATH,
        outlet: 'manager.content',
        page: BROWSER_CDP_SETTINGS_PAGE_ID,
        title,
        description,
      }),
    )
  }

  if (ctx?.slots) {
    track(
      ctx.slots.register(
        {
          $schema: SURFACE_CONTRIBUTION_SCHEMA_V11,
          schemaVersion: 11,
          name: 'manager.settings.navigation-items',
          id: 'browser-profiles-nav',
          group: 'after-settings',
          order: 140,
        },
        {
          route: { id: BROWSER_CDP_SETTINGS_PAGE_ID },
          placement: 'settings',
          settingsGroup: 'connections',
        },
      ),
    )
  }

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) {
      const fn = disposers.pop()!
      try {
        fn()
      } catch {
        // Best-effort reversible cleanup.
      }
    }
  }

  ctx?.effect?.(() => dispose, 'cordisx: plugin-browser-cdp')
  return dispose
}
