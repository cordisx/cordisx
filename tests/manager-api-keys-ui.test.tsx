import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MaskedApiKeyRecord } from '../packages/cli/src/auth/api-key-contracts.js'
import { readManagerAddress } from '../packages/cli/src/independent-manager/manager-document-address.js'
import { evaluateEffectivePermissions, HOST_SYSTEM_CAPABILITIES } from '../packages/cli/src/rbac-policy.js'
import { managerHeaderBackRoute } from '../packages/cli/src/renderer/manager/model/header-navigation.js'
import {
  resetManagerPermissionsClientCache,
  setManagerPermissionsSnapshot,
} from '../packages/cli/src/renderer/manager/model/rbac-client.js'
import type { ManagerRoute, ManagerRouter } from '../packages/cli/src/renderer/manager/model/routes.js'

function installDom(url: string) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'Element',
    'Node',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'fetch',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const pendingRafs = new Set<ReturnType<typeof setTimeout>>()
  const raf = (cb: FrameRequestCallback) => {
    const id = dom.window.setTimeout(() => {
      pendingRafs.delete(id)
      cb(Date.now())
    }, 0)
    pendingRafs.add(id)
    return id
  }
  const caf = (id: number) => {
    pendingRafs.delete(id as unknown as ReturnType<typeof setTimeout>)
    dom.window.clearTimeout(id)
  }

  return {
    dom,
    apply(fetchImpl: typeof fetch) {
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        HTMLElement: dom.window.HTMLElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
        MutationObserver: dom.window.MutationObserver,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: raf,
        cancelAnimationFrame: caf,
        fetch: fetchImpl,
        IS_REACT_ACT_ENVIRONMENT: true,
      })
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: dom.window.navigator.userAgent,
          clipboard: { writeText: vi.fn(async () => {}) },
        },
      })
      Object.defineProperty(dom.window, 'fetch', {
        configurable: true,
        value: fetchImpl,
      })
    },
    restore() {
      for (const id of pendingRafs) dom.window.clearTimeout(id)
      pendingRafs.clear()
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
        else Object.defineProperty(globalThis, key, descriptor)
      }
      dom.window.close()
    },
  }
}

function mockRouter(initial: ManagerRoute): ManagerRouter & { readonly navigated: ManagerRoute[] } {
  const navigated: ManagerRoute[] = []
  return {
    navigated,
    route: initial,
    navigate: next => navigated.push(next),
    replace: next => navigated.push(next),
    openDetail: (_root, detail) => navigated.push(detail),
    back: () => {},
  }
}

const SAMPLE_USER_KEY: MaskedApiKeyRecord = {
  id: 'ak_user000001',
  kind: 'user',
  name: '本机 CLI 密钥',
  prefix: 'cxk_usr_Ab3d9F…',
  accountId: 'acc_member1',
  createdByAccountId: 'acc_member1',
  scopes: ['*'],
  createdAt: '2026-12-10T08:00:00Z',
  expiresAt: '2027-03-10T08:00:00Z',
  lastUsedAt: '2026-12-14T12:00:00Z',
  lastUsedIp: '127.0.0.1',
  revokedAt: null,
  enabled: true,
}

const SAMPLE_ADMIN_KEY: MaskedApiKeyRecord = {
  id: 'ak_admin00001',
  kind: 'admin',
  name: 'CI 模型部署脚本',
  prefix: 'cxk_adm_Xy7z8K…',
  accountId: 'acc_admin1',
  createdByAccountId: 'acc_admin1',
  scopes: ['host.models.manage', 'host.usage.read'],
  createdAt: '2026-12-11T08:00:00Z',
  expiresAt: null,
  lastUsedAt: null,
  lastUsedIp: null,
  revokedAt: null,
  enabled: true,
}

describe('API Keys Unified Settings UI (Admin vs Non-Admin, Creation/Reveal, Switch & Detail)', () => {
  beforeEach(() => {
    resetManagerPermissionsClientCache()
  })

  it('registers /manager/api-keys and /manager/api-keys/:id document routes and back navigation', () => {
    expect(readManagerAddress('/manager/api-keys')).toEqual({ kind: 'api-keys' })
    expect(readManagerAddress('/manager/api-keys/ak_admin00001')).toEqual({
      kind: 'api-key-detail',
      keyId: 'ak_admin00001',
    })
    expect(managerHeaderBackRoute({ kind: 'api-keys' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'api-key-detail', keyId: 'ak_admin00001' })).toEqual({ kind: 'api-keys' })
  })

  it('shows API 密钥 to non-admin users in Settings sidebar and hides admin-only tabs', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/api-keys')
    env.apply(vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch)
    try {
      const { createRoot } = await import('react-dom/client')
      const { StandaloneSettingsNavigation } = await import(
        '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
      )
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)
      const memberPolicy = evaluateEffectivePermissions({ isAdmin: false, roleId: 'member' })

      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'api-keys' }}
            policy={memberPolicy}
            onSelect={() => {}}
          />,
        )
      })

      const accountsGroup = container.querySelector('[data-settings-group="accounts"]')!
      expect(accountsGroup).not.toBeNull()
      const memberTabs = [...accountsGroup.querySelectorAll('[data-tab]')].map(el => el.getAttribute('data-tab'))
      expect(memberTabs).toEqual(['api-keys'])
      expect(accountsGroup.querySelector('[data-tab="api-keys"]')?.getAttribute('aria-current')).toBe('page')
      expect(accountsGroup.querySelector('[data-tab="api-keys"] [data-host-icon="host:key"]')).not.toBeNull()

      // Admin sees all 4 items in Accounts group with distinct icons
      const adminPolicy = evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'api-keys' }}
            policy={adminPolicy}
            onSelect={() => {}}
          />,
        )
      })
      const adminTabs = [...container.querySelectorAll('[data-settings-group="accounts"] [data-tab]')].map(
        el => el.getAttribute('data-tab'),
      )
      expect(adminTabs).toEqual(['accounts', 'roles', 'auth-providers', 'api-keys'])
      expect(container.querySelector('[data-tab="auth-providers"] [data-host-icon="host:log-in"]')).not.toBeNull()
      expect(container.querySelector('[data-tab="api-keys"] [data-host-icon="host:key"]')).not.toBeNull()

      await act(async () => root.unmount())
    } finally {
      env.restore()
    }
  })

  it('hides admin tab for non-admin on ApiKeysPage and shows only personal keys', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/api-keys')
    const memberPolicy = evaluateEffectivePermissions({ isAdmin: false, roleId: 'member' })
    setManagerPermissionsSnapshot(memberPolicy.toSnapshot())

    env.apply(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/auth/api-keys')) {
          return new Response(
            JSON.stringify({ keys: [SAMPLE_USER_KEY], canManageAdminKeys: false }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('{}', { status: 200 })
      }) as unknown as typeof fetch,
    )

    try {
      const { createRoot } = await import('react-dom/client')
      const { ApiKeysPage } = await import('../packages/cli/src/renderer/manager/pages/ApiKeysPage.js')
      const router = mockRouter({ kind: 'api-keys' })
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)

      await act(async () => {
        root.render(
          <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
            <ApiKeysPage locale="zh-CN" router={router} />
          </SWRConfig>,
        )
      })

      expect(container.querySelector('[role="tablist"]')).toBeNull()
      expect(container.querySelector('[data-create-api-key-btn="user"]')).not.toBeNull()
      expect(container.querySelector('[data-api-key-item="ak_user000001"]')).not.toBeNull()
      expect(container.textContent).toContain('cxk_usr_Ab3d9F…')

      await act(async () => root.unmount())
    } finally {
      env.restore()
    }
  })

  it('supports admin tabs, creation + one-time reveal dialog, and inline switch without navigating', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/api-keys')
    const adminPolicy = evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
    setManagerPermissionsSnapshot(adminPolicy.toSnapshot())

    const patchPayloads: unknown[] = []
    const createPayloads: unknown[] = []

    env.apply(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (url.endsWith('/api/auth/api-keys') && method === 'GET') {
          return new Response(
            JSON.stringify({ keys: [SAMPLE_USER_KEY, SAMPLE_ADMIN_KEY], canManageAdminKeys: true }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith('/api/rbac/catalog')) {
          return new Response(
            JSON.stringify({
              catalog: { version: 1, generatedAt: '', systemCapabilities: HOST_SYSTEM_CAPABILITIES, plugins: [] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith('/api/auth/api-keys') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          createPayloads.push(body)
          return new Response(
            JSON.stringify({
              key: {
                ...SAMPLE_ADMIN_KEY,
                id: 'ak_newadmin99',
                name: String(body.name ?? 'New Key'),
                prefix: 'cxk_adm_Fresh1…',
              },
              rawKey: 'cxk_adm_Fresh1SecretValueOnlyShownOnce1234567890',
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('/api/auth/api-keys/ak_admin00001') && method === 'PATCH') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          patchPayloads.push(body)
          return new Response(
            JSON.stringify({ key: { ...SAMPLE_ADMIN_KEY, enabled: Boolean(body.enabled) } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('{}', { status: 200 })
      }) as unknown as typeof fetch,
    )

    try {
      const { createRoot } = await import('react-dom/client')
      const { ApiKeysPage } = await import('../packages/cli/src/renderer/manager/pages/ApiKeysPage.js')
      const router = mockRouter({ kind: 'api-keys' })
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)

      await act(async () => {
        root.render(
          <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
            <ApiKeysPage locale="zh-CN" router={router} />
          </SWRConfig>,
        )
      })

      // Switch to 平台管理密钥 tab
      const adminTab = container.querySelector<HTMLButtonElement>('[data-plugin-detail-tab="admin"]')!
      expect(adminTab).not.toBeNull()
      await act(async () => {
        adminTab.click()
      })

      expect(container.querySelector('[data-api-key-item="ak_admin00001"]')).not.toBeNull()
      expect(container.querySelector('[data-api-key-item="ak_user000001"]')).toBeNull()

      // Toggle inline Switch -> PATCH sent, router.navigated stays empty!
      const switchBtn = container.querySelector<HTMLButtonElement>(
        '[data-api-key-item="ak_admin00001"] button[role="switch"]',
      )!
      expect(switchBtn).not.toBeNull()
      await act(async () => {
        switchBtn.click()
      })
      expect(patchPayloads).toEqual([{ enabled: false }])
      expect(router.navigated).toEqual([])

      // Open creation dialog, type key name, submit -> one-time reveal dialog appears
      const createBtn = container.querySelector<HTMLButtonElement>('[data-create-api-key-btn="admin"]')!
      await act(async () => {
        createBtn.click()
      })

      const dialog = env.dom.window.document.querySelector('[data-create-api-key-dialog="true"]')!
      expect(dialog).not.toBeNull()
      const nameInput = dialog.querySelector<HTMLInputElement>('input[type="text"]')!
      expect(nameInput).not.toBeNull()
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, 'value')!.set!
        setter.call(nameInput, 'Prod Ops Automation')
        nameInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }))
        await Promise.resolve()
      })

      const submitBtn = dialog.querySelector<HTMLButtonElement>('[data-create-api-key-submit="true"]')!
      expect(submitBtn.disabled).toBe(false)
      await act(async () => {
        submitBtn.click()
        await Promise.resolve()
      })

      expect(createPayloads).toHaveLength(1)
      expect(createPayloads[0]).toMatchObject({ kind: 'admin', name: 'Prod Ops Automation', scopes: ['*'] })

      const revealDialog = env.dom.window.document.querySelector('[data-reveal-api-key-dialog="true"]')!
      expect(revealDialog).not.toBeNull()
      expect(revealDialog.querySelector('[data-revealed-raw-key="true"]')?.textContent).toBe(
        'cxk_adm_Fresh1SecretValueOnlyShownOnce1234567890',
      )
      expect(revealDialog.querySelector('[data-reveal-warning="true"]')?.textContent).toContain('仅展示这一次')
      expect(revealDialog.querySelector('[data-revealed-curl="true"]')?.textContent).toContain(
        'Authorization: Bearer cxk_adm_Fresh1SecretValueOnlyShownOnce1234567890',
      )

      // Close reveal dialog and click row to navigate to detail page
      await act(async () => {
        revealDialog.querySelector<HTMLButtonElement>('[data-reveal-api-key-close="true"]')?.click()
      })
      const row = container.querySelector<HTMLElement>('[data-api-key-item="ak_admin00001"]')!
      await act(async () => {
        row.click()
      })
      expect(router.navigated).toEqual([
        { kind: 'api-key-detail', keyId: 'ak_admin00001', name: 'CI 模型部署脚本' },
      ])

      await act(async () => root.unmount())
    } finally {
      env.restore()
    }
  })

  it('renders crisp active tab icons (including host:user circle head) and clean centered empty card without duplicate create button', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/api-keys')
    const adminPolicy = evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
    setManagerPermissionsSnapshot(adminPolicy.toSnapshot())

    env.apply(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/auth/api-keys')) {
          return new Response(
            JSON.stringify({ keys: [], canManageAdminKeys: true }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('{}', { status: 200 })
      }) as unknown as typeof fetch,
    )

    try {
      const { createRoot } = await import('react-dom/client')
      const { ApiKeysPage } = await import('../packages/cli/src/renderer/manager/pages/ApiKeysPage.js')
      const router = mockRouter({ kind: 'api-keys' })
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)

      await act(async () => {
        root.render(
          <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
            <ApiKeysPage locale="zh-CN" router={router} />
          </SWRConfig>,
        )
      })

      // Active 个人密钥 tab icon must render BOTH head (compiled from <circle>) and shoulders (<path>), zero fallback
      const userTabSvg = container.querySelector('[data-plugin-detail-tab="user"] svg')!
      expect(userTabSvg).not.toBeNull()
      expect(userTabSvg.getAttribute('data-host-icon-fallback')).toBe('none')
      expect(userTabSvg.getAttribute('data-host-icon-variant')).toBe('filled')
      expect(userTabSvg.querySelectorAll('path')).toHaveLength(2)

      // No bordered callout box above toolbar; clean unboxed 1-line hint present
      expect(container.querySelector('.cxak-boundary-note')).toBeNull()
      expect(container.querySelector('.cxak-tab-hint')).not.toBeNull()

      // Centered empty card with zero redundant second create button; toolbar uses compact add IconButton (no manual refresh) + HostThemeProjection
      const pageEl = container.querySelector('[data-manager-api-keys-page="true"]')!
      expect(pageEl.getAttribute('data-cordisx-app-theme')).toMatch(/^(light|dark)$/)
      expect(container.querySelector('[data-host-icon-key="reload-plugin"]')).toBeNull()
      const emptyCard = container.querySelector('.cxak-empty-card[data-api-keys-empty="user"]')!
      expect(emptyCard).not.toBeNull()
      expect(emptyCard.querySelectorAll('button')).toHaveLength(0)
      const createButtons = container.querySelectorAll('[data-create-api-key-btn]')
      expect(createButtons).toHaveLength(1)
      expect(createButtons[0]?.classList.contains('cxr-ui-icon-action')).toBe(true)
      expect(createButtons[0]?.querySelector('[data-host-icon-key="add"]')).not.toBeNull()
      expect(createButtons[0]?.getAttribute('aria-label')).toBe('创建个人密钥')

      // Switch to 平台管理密钥 tab -> active shield-check icon renders cleanly with zero fallback
      const adminTab = container.querySelector<HTMLButtonElement>('[data-plugin-detail-tab="admin"]')!
      await act(async () => {
        adminTab.click()
      })
      const adminTabSvg = container.querySelector('[data-plugin-detail-tab="admin"] svg')!
      expect(adminTabSvg.getAttribute('data-host-icon-fallback')).toBe('none')
      expect(adminTabSvg.getAttribute('data-host-icon-variant')).toBe('filled')
      expect(adminTabSvg.querySelectorAll('path').length).toBeGreaterThanOrEqual(1)
      expect(container.querySelector('.cxak-empty-card[data-api-keys-empty="admin"]')).not.toBeNull()

      // Window focus & visibilitychange trigger automatic SWR revalidation without any manual refresh button
      const fetchMock = env.dom.window.fetch as unknown as ReturnType<typeof vi.fn>
      const callsBefore = fetchMock.mock.calls.length
      await act(async () => {
        env.dom.window.dispatchEvent(new env.dom.window.Event('focus'))
        await Promise.resolve()
      })
      expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore)

      await act(async () => root.unmount())
    } finally {
      env.restore()
    }
  })

  it('renders ApiKeyDetailPage with scopes, usage snippets, and danger revoke confirmation flow', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/api-keys/ak_admin00001')
    const deletedIds: string[] = []

    env.apply(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (url.endsWith('/api/auth/api-keys/ak_admin00001') && method === 'GET') {
          return new Response(
            JSON.stringify({ key: SAMPLE_ADMIN_KEY }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith('/api/auth/api-keys/ak_admin00001') && method === 'DELETE') {
          deletedIds.push('ak_admin00001')
          return new Response(
            JSON.stringify({ revoked: true, id: 'ak_admin00001' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('{}', { status: 200 })
      }) as unknown as typeof fetch,
    )

    try {
      const { createRoot } = await import('react-dom/client')
      const { ApiKeyDetailPage } = await import('../packages/cli/src/renderer/manager/pages/ApiKeyDetailPage.js')
      const router = mockRouter({ kind: 'api-key-detail', keyId: 'ak_admin00001', name: SAMPLE_ADMIN_KEY.name })
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)

      await act(async () => {
        root.render(<ApiKeyDetailPage keyId="ak_admin00001" locale="zh-CN" router={router} />)
      })

      expect(container.querySelector('[data-api-key-detail-page="ak_admin00001"]')).not.toBeNull()
      expect(container.querySelector('[data-api-key-scopes-section="true"]')?.textContent).toContain(
        'host.models.manage',
      )
      expect(container.querySelector('[data-api-key-usage-section="true"]')?.textContent).toContain(
        'Authorization: Bearer',
      )

      // Open danger revoke dialog and confirm
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-api-key-revoke-trigger="true"]')?.click()
      })
      const confirmDialog = env.dom.window.document.querySelector('[data-api-key-revoke-dialog="true"]')!
      expect(confirmDialog).not.toBeNull()
      await act(async () => {
        confirmDialog.querySelector<HTMLButtonElement>('[data-api-key-revoke-confirm="true"]')?.click()
      })

      expect(deletedIds).toEqual(['ak_admin00001'])
      expect(router.navigated).toEqual([{ kind: 'api-keys' }])

      await act(async () => root.unmount())
    } finally {
      env.restore()
    }
  })
})
