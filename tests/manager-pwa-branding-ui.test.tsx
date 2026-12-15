// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import {
  applyDocumentBranding,
  resetManagerBrandingClientCache,
} from '../packages/cli/src/renderer/manager/model/branding.js'
import { resetManagerUiLayeredSyncCache } from '../packages/cli/src/renderer/manager/model/ui-preferences.js'

function setupDomDocument() {
  document.head.innerHTML =
    '<title>CordisX</title><meta name="apple-mobile-web-app-title" content="CordisX"><link rel="icon" type="image/png" sizes="192x192" href="/pwa-icon-192.png"><link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">'
  document.body.innerHTML = '<div id="root"></div>'
  const savedFetch = globalThis.fetch
  const savedAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })
  const apply = (fetchMock: typeof fetch) => {
    Object.defineProperty(window, 'fetch', { configurable: true, value: fetchMock })
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchMock })
  }
  const restore = () => {
    resetManagerBrandingClientCache()
    resetManagerUiLayeredSyncCache()
    Object.defineProperty(window, 'fetch', { configurable: true, value: savedFetch })
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: savedFetch })
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: savedAct })
  }
  return { dom: { window }, apply, restore }
}

function makeSnapshot() {
  return {
    localization: { locale: 'zh-CN', fallbackLocale: 'en', availableLocales: ['zh-CN', 'en'] },
    settingsNavigationItems: [],
  } as unknown as import('../packages/cli/src/renderer/manager.js').ManagerSnapshot
}

describe('AppearancePage PWA Branding UI & Document Head Sync', () => {
  it('synchronizes document title, favicon, and apple-touch-icon immediately via applyDocumentBranding', () => {
    const env = setupDomDocument()
    try {
      applyDocumentBranding(env.dom.window.document, {
        effective: { appName: 'Acme AI', iconId: '0123456789abcdef0123456789abcdef.svg' },
        iconUrl: '/api/branding/icon?scope=effective&v=0123456789abcdef0123456789abcdef.svg',
        appleTouchIconUrl: '/api/branding/icon?scope=effective&size=180&v=0123456789abcdef0123456789abcdef.svg',
      })
      expect(env.dom.window.document.title).toBe('Acme AI')
      expect(
        env.dom.window.document.querySelector('meta[name="apple-mobile-web-app-title"]')?.getAttribute('content'),
      ).toBe('Acme AI')
      const favicon = env.dom.window.document.querySelector('link[rel="icon"]')
      expect(favicon?.getAttribute('href')).toBe(
        '/api/branding/icon?scope=effective&v=0123456789abcdef0123456789abcdef.svg',
      )
      expect(favicon?.getAttribute('type')).toBe('image/svg+xml')
      expect(favicon?.hasAttribute('sizes')).toBe(false)
      expect(
        env.dom.window.document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href'),
      ).toBe('/api/branding/icon?scope=effective&size=180&v=0123456789abcdef0123456789abcdef.svg')
    } finally {
      env.restore()
    }
  })

  it('renders branding 100% via SchemaForm under AppearancePage single LayeredScopeSwitch, auto-saves app name, uploads/resets icon, and toggles platform locks', async () => {
    const env = setupDomDocument()
    const userIconId = '0123456789abcdef0123456789abcdef.png'
    const platformIconId = 'fedcba9876543210fedcba9876543210.png'
    const recordedCalls: { readonly method: string; readonly url: string; readonly body?: unknown }[] = []

    const state = {
      platform: { appName: 'Platform CordisX', iconId: platformIconId } as Record<string, unknown>,
      user: {} as Record<string, unknown>,
      lockedKeys: [] as string[],
      canManagePlatform: true,
    }

    const buildBrandingPayload = () => {
      const appNameLocked = state.lockedKeys.includes('appName')
      const iconLocked = state.lockedKeys.includes('iconId')
      const effectiveAppName = !appNameLocked && typeof state.user.appName === 'string'
        ? state.user.appName
        : typeof state.platform.appName === 'string'
        ? state.platform.appName
        : 'CordisX'
      const effectiveIconId = !iconLocked && typeof state.user.iconId === 'string'
        ? state.user.iconId
        : typeof state.platform.iconId === 'string'
        ? state.platform.iconId
        : null
      const appNameProv = !appNameLocked && typeof state.user.appName === 'string'
        ? 'user'
        : typeof state.platform.appName === 'string'
        ? 'platform'
        : 'default'
      const iconProv = !iconLocked && typeof state.user.iconId === 'string'
        ? 'user'
        : typeof state.platform.iconId === 'string'
        ? 'platform'
        : 'default'

      return {
        namespace: 'host.branding',
        effective: { appName: effectiveAppName, iconId: effectiveIconId },
        provenance: { appName: appNameProv, iconId: iconProv },
        locked: { appName: appNameLocked, iconId: iconLocked },
        lockedKeys: [...state.lockedKeys],
        layers: {
          default: { appName: 'CordisX', iconId: null },
          platform: { ...state.platform },
          team: {},
          user: { ...state.user },
        },
        iconUrl: effectiveIconId ? `/api/branding/icon?scope=effective&v=${effectiveIconId}` : '/pwa-icon-192.png',
        appleTouchIconUrl: effectiveIconId
          ? `/api/branding/icon?scope=effective&size=180&v=${effectiveIconId}`
          : '/apple-touch-icon.png',
        builtInFallback: effectiveIconId === null,
        canManagePlatform: state.canManagePlatform,
      }
    }

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === '/api/config/layers/host.ui' && method === 'GET') {
        return new Response(
          JSON.stringify({
            namespace: 'host.ui',
            effective: {
              theme: 'system',
              defaultLanding: 'last-visited',
              compactSidebarDefault: false,
              appRailOrder: [],
              appRailFolded: [],
            },
            provenance: {
              theme: 'default',
              defaultLanding: 'default',
              compactSidebarDefault: 'default',
              appRailOrder: 'default',
              appRailFolded: 'default',
            },
            locked: {
              theme: false,
              defaultLanding: false,
              compactSidebarDefault: false,
              appRailOrder: false,
              appRailFolded: false,
            },
            layers: { default: {}, platform: {}, team: {}, user: {} },
            lockedKeys: [],
            canManagePlatform: true,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/branding' && method === 'GET') {
        return new Response(JSON.stringify(buildBrandingPayload()), { status: 200 })
      }
      if (url === '/api/config/user/host.branding' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { values?: Record<string, unknown> }
        recordedCalls.push({ method, url, body })
        Object.assign(state.user, body.values ?? {})
        return new Response(JSON.stringify(buildBrandingPayload()), { status: 200 })
      }
      if (url === '/api/config/platform/host.branding' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          values?: Record<string, unknown>
          lockedKeys?: string[]
        }
        recordedCalls.push({ method, url, body })
        if (body.values) Object.assign(state.platform, body.values)
        if (body.lockedKeys) state.lockedKeys = [...body.lockedKeys]
        return new Response(JSON.stringify(buildBrandingPayload()), { status: 200 })
      }
      if (url.startsWith('/api/branding/icon') && method === 'POST') {
        recordedCalls.push({ method, url })
        if (url.includes('scope=platform')) state.platform.iconId = platformIconId
        else state.user.iconId = userIconId
        return new Response(JSON.stringify(buildBrandingPayload()), { status: 200 })
      }
      if (url.startsWith('/api/branding/icon') && method === 'DELETE') {
        recordedCalls.push({ method, url })
        if (url.includes('scope=platform')) delete state.platform.iconId
        else delete state.user.iconId
        return new Response(JSON.stringify(buildBrandingPayload()), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    env.apply(fetchMock as unknown as typeof fetch)

    try {
      const { AppearancePage } = await import('../packages/cli/src/renderer/manager/pages/AppearancePage.js')
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)
      await act(async () => {
        root.render(<AppearancePage snapshot={makeSnapshot()} />)
        await new Promise(resolve => setTimeout(resolve, 30))
      })

      // Single unified page-level LayeredScopeSwitch (`个人偏好` | `平台默认`, zero duplicate switchers!)
      const scopeSwitches = container.querySelectorAll('[data-layered-scope-switch="true"]')
      expect(scopeSwitches.length).toBe(1)
      expect(scopeSwitches[0]!.textContent).toContain('个人偏好')
      expect(scopeSwitches[0]!.textContent).toContain('平台默认')

      const section = container.querySelector('[data-manager-branding-section="true"]')
      expect(section).not.toBeNull()
      // Rendered 100% through SchemaForm with group lead banner and zero manual Save footer
      expect(section!.querySelector('[data-schema-form-group="branding"]')).not.toBeNull()
      expect(section!.querySelector('[data-schema-form-group-lead="branding"]')).not.toBeNull()
      expect(section!.textContent).not.toContain('保存配置')
      expect(section!.querySelector('[data-branding-preview-name="true"]')?.textContent).toBe('Platform CordisX')
      expect(section!.querySelector('[data-branding-provenance-pill="true"]')?.textContent).toBe('平台默认')

      // Semantic left-side field icons rendered with zero fallback
      const brandingIcons = section!.querySelectorAll('.cxf-field-icon svg')
      expect(brandingIcons.length).toBeGreaterThanOrEqual(2)
      for (const icon of section!.querySelectorAll('[data-host-icon-fallback]')) {
        expect(icon.getAttribute('data-host-icon-fallback')).toBe('none')
      }

      // Strictly shared TDesign controls: zero hand-rolled non-TDesign buttons
      const nonTDesignButtons = [...section!.querySelectorAll('button')].filter(
        btn => !btn.classList.contains('t-button'),
      )
      expect(nonTDesignButtons).toEqual([])

      // Update app name via SchemaForm blur auto-save
      const nameInput = section!.querySelector<HTMLInputElement>('[data-config-path="appName"] input')!
      expect(nameInput).not.toBeNull()
      const nativeSetter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        nameInput.focus()
        nativeSetter.call(nameInput, 'My Personal App')
        nameInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }))
      })
      await act(async () => {
        nameInput.blur()
        nameInput.dispatchEvent(new env.dom.window.FocusEvent('focusout', { bubbles: true }))
        await new Promise(resolve => setTimeout(resolve, 30))
      })

      expect(recordedCalls).toContainEqual({
        method: 'PUT',
        url: '/api/config/user/host.branding',
        body: { values: { appName: 'My Personal App' } },
      })
      expect(section!.querySelector('[data-branding-preview-name="true"]')?.textContent).toBe('My Personal App')
      expect(env.dom.window.document.title).toBe('My Personal App')

      // Upload a personal icon -> immediately updates preview & document head favicon
      const fileInput = section!.querySelector<HTMLInputElement>('[data-branding-icon-input="true"]')!
      const fakePng = new env.dom.window.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'custom.png', {
        type: 'image/png',
      })
      Object.defineProperty(fakePng, 'arrayBuffer', {
        value: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer,
      })
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [fakePng] })
      await act(async () => {
        fileInput.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }))
        await new Promise(resolve => setTimeout(resolve, 30))
      })

      expect(recordedCalls.some(c => c.method === 'POST' && c.url === '/api/branding/icon?scope=user')).toBe(true)
      expect(section!.querySelector<HTMLImageElement>('[data-branding-preview-icon="true"]')?.src).toContain(userIconId)
      expect(env.dom.window.document.querySelector('link[rel="icon"]')?.getAttribute('href')).toContain(userIconId)

      // Reset personal icon back to platform default
      const resetIconBtn = section!.querySelector<HTMLButtonElement>('[data-branding-reset-icon="true"]')!
      expect(resetIconBtn.textContent).toContain('恢复平台默认')
      await act(async () => {
        resetIconBtn.click()
        await new Promise(resolve => setTimeout(resolve, 30))
      })
      expect(recordedCalls.some(c => c.method === 'DELETE' && c.url === '/api/branding/icon?scope=user')).toBe(true)
      expect(section!.querySelector<HTMLImageElement>('[data-branding-preview-icon="true"]')?.src).toContain(
        platformIconId,
      )

      // Switching AppearancePage's single top LayeredScopeSwitch to Platform Default updates branding section too!
      const platformScopeOption = container.querySelector<HTMLElement>('[data-appearance-scope="platform"] input')
        ?? container.querySelector<HTMLElement>('[data-appearance-scope="platform"]')!
      await act(async () => {
        platformScopeOption.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(section!.getAttribute('data-branding-scope')).toBe('platform')

      const iconLockSwitch = section!.querySelector<HTMLElement>('[data-branding-lock-toggle="iconId"] .t-switch')!
      expect(iconLockSwitch).not.toBeNull()
      await act(async () => {
        iconLockSwitch.click()
        await new Promise(resolve => setTimeout(resolve, 30))
      })

      expect(recordedCalls).toContainEqual({
        method: 'PUT',
        url: '/api/config/platform/host.branding',
        body: { lockedKeys: ['iconId'] },
      })
      expect(section!.querySelector('[data-branding-locked-pill="true"]')?.textContent).toBe('平台已锁定')

      // Switching back to Personal scope disables icon upload when platform-locked
      const userScopeOption = container.querySelector<HTMLElement>('[data-appearance-scope="user"] input')
        ?? container.querySelector<HTMLElement>('[data-appearance-scope="user"]')!
      await act(async () => {
        userScopeOption.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(section!.getAttribute('data-branding-scope')).toBe('user')
      expect(section!.querySelector<HTMLButtonElement>('[data-branding-upload-btn="true"]')?.disabled).toBe(true)

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.restore()
    }
  })
})
