import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BUILTIN_ROLE_DEFINITIONS,
  evaluateEffectivePermissions,
  HOST_SYSTEM_CAPABILITIES,
  type RbacRoleDefinition,
} from '../packages/cli/src/rbac-policy.js'
import { resetManagerPermissionsClientCache } from '../packages/cli/src/renderer/manager/model/rbac-client.js'
import { resetManagerUiLayeredSyncCache } from '../packages/cli/src/renderer/manager/model/ui-preferences.js'
import type { ManagerRoute, ManagerRouter } from '../packages/cli/src/renderer/manager/model/routes.js'

function installDom(url: string) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'Element',
    'Node',
    'Event',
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
        HTMLInputElement: dom.window.HTMLInputElement,
        HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
        Event: dom.window.Event,
        MutationObserver: dom.window.MutationObserver,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: raf,
        cancelAnimationFrame: caf,
        fetch: fetchImpl,
        IS_REACT_ACT_ENVIRONMENT: true,
      })
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent: dom.window.navigator.userAgent },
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

const SAMPLE_CATALOG = {
  version: 1,
  generatedAt: '2026-12-15T00:00:00Z',
  systemCapabilities: HOST_SYSTEM_CAPABILITIES,
  plugins: [
    {
      pluginId: 'acme-studio',
      title: 'Acme Studio',
      version: '1.0.0',
      accessScope: 'plugin:acme-studio:access',
      configReadScope: 'plugin:acme-studio:config:read',
      configWriteScope: 'plugin:acme-studio:config:write',
      permissionsManageScope: 'plugin:acme-studio:permissions:manage',
      pages: [
        {
          pageId: 'workspace',
          scope: 'plugin:acme-studio:page:workspace',
          title: 'Workspace',
          placement: 'app-rail',
        },
      ],
      customScopes: [],
    },
  ],
}

describe('RBAC Secondary Detail Pages, Role Groups, Navigation Filtering & Layered Appearance UI', () => {
  beforeEach(() => {
    resetManagerPermissionsClientCache()
    resetManagerUiLayeredSyncCache()
  })

  it('navigates from AccountsPage row into AccountDetailPage and real-time auto-saves SchemaForm permission overrides', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/accounts')
    const policyUpdates: unknown[] = []
    let storedAccount = {
      accountId: 'acc_member_0001',
      role: 'member',
      status: 'active',
      displayName: 'Alice Member',
      identities: [{ providerId: 'feishu', subject: 'ou_alice' }],
      createdAt: '2026-12-15T00:00:00Z',
    } as Record<string, unknown>

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/accounts') {
        return new Response(JSON.stringify({ accounts: [storedAccount] }), { status: 200 })
      }
      if (url === '/api/rbac/roles') {
        return new Response(JSON.stringify({ roles: BUILTIN_ROLE_DEFINITIONS }), { status: 200 })
      }
      if (url === '/api/rbac/catalog') {
        return new Response(JSON.stringify({ catalog: SAMPLE_CATALOG, roles: BUILTIN_ROLE_DEFINITIONS }), {
          status: 200,
        })
      }
      if (url === '/api/accounts/acc_member_0001/policy' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          role?: string
          policy?: { allow?: string[]; deny?: string[] } | null
        }
        policyUpdates.push(body)
        storedAccount = {
          ...storedAccount,
          role: body.role ?? 'member',
          ...(body.policy ? { policy: body.policy } : { policy: undefined }),
        }
        return new Response(JSON.stringify({ account: storedAccount }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    env.apply(fetchMock as unknown as typeof fetch)

    try {
      const { createRoot } = await import('react-dom/client')
      const { AccountsPage } = await import('../packages/cli/src/renderer/manager/pages/AccountsPage.js')
      const { AccountDetailPage } = await import('../packages/cli/src/renderer/manager/pages/AccountDetailPage.js')
      const { scopeToSchemaKey } = await import(
        '../packages/cli/src/renderer/manager/components/PermissionPolicySchemaForm.js'
      )
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)
      const router = mockRouter({ kind: 'accounts' })

      await act(async () => {
        root.render(<AccountsPage locale="zh-CN" router={router} />)
        await new Promise(resolve => setTimeout(resolve, 20))
      })

      // Clean browse row with zero inline button pile; clicking navigates to AccountDetailPage
      const row = container.querySelector<HTMLElement>('[data-account-row-link="acc_member_0001"]')
      expect(row).not.toBeNull()
      expect(row?.querySelector('select')).toBeNull()
      await act(async () => {
        row!.click()
      })
      expect(router.navigated).toEqual([
        { kind: 'account-detail', accountId: 'acc_member_0001', tab: 'overview', displayName: 'Alice Member' },
      ])

      // Render AccountDetailPage directly on the permissions tab
      await act(async () => {
        root.render(
          <AccountDetailPage
            accountId="acc_member_0001"
            initialTab="permissions"
            locale="zh-CN"
            router={router}
          />,
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      })

      // No modal Save/Cancel footer bar
      expect(container.querySelector('[data-rbac-save-policy="true"]')).toBeNull()
      expect(container.querySelector('[data-schema-form-submit="true"]')).toBeNull()

      // Deny `plugin:acme-studio:page:workspace` and allow `plugin:acme-studio:config:write` via SchemaForm
      const pagePath = scopeToSchemaKey('plugin:acme-studio:page:workspace')
      const cfgPath = scopeToSchemaKey('plugin:acme-studio:config:write')
      const denyPageBtn = container.querySelector<HTMLElement>(
        `[data-config-path="${pagePath}"] [data-choice-value="deny"]`,
      )
      const allowCfgBtn = container.querySelector<HTMLElement>(
        `[data-config-path="${cfgPath}"] [data-choice-value="allow"]`,
      )
      expect(denyPageBtn).not.toBeNull()
      expect(allowCfgBtn).not.toBeNull()

      await act(async () => {
        denyPageBtn!.click()
        await new Promise(resolve => setTimeout(resolve, 15))
      })
      await act(async () => {
        allowCfgBtn!.click()
        await new Promise(resolve => setTimeout(resolve, 15))
      })

      // Real-time auto-saved on each change without needing a Save button
      expect(policyUpdates).toEqual([
        { role: 'member', policy: { allow: [], deny: ['plugin:acme-studio:page:workspace'] } },
        {
          role: 'member',
          policy: {
            allow: ['plugin:acme-studio:config:write'],
            deny: ['plugin:acme-studio:page:workspace'],
          },
        },
      ])

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.restore()
    }
  })

  it('lists role groups, navigates into RoleGroupDetailPage, and real-time auto-saves custom role permissions', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/roles')
    const roleUpdates: unknown[] = []
    let customRole: RbacRoleDefinition = {
      id: 'ops-editor',
      label: '运维配置员',
      description: '管理插件与配置',
      builtin: false,
      allow: ['plugin:acme-studio:access'],
      deny: [],
    }
    const rolesList = [...BUILTIN_ROLE_DEFINITIONS, customRole]

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/rbac/roles') {
        return new Response(JSON.stringify({ roles: rolesList }), { status: 200 })
      }
      if (url === '/api/accounts') {
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 })
      }
      if (url === '/api/rbac/catalog') {
        return new Response(
          JSON.stringify({ catalog: SAMPLE_CATALOG, roles: [...BUILTIN_ROLE_DEFINITIONS, customRole] }),
          {
            status: 200,
          },
        )
      }
      if (url === '/api/rbac/roles/ops-editor' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as Partial<RbacRoleDefinition>
        roleUpdates.push(body)
        customRole = {
          ...customRole,
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.allow !== undefined ? { allow: body.allow } : {}),
          ...(body.deny !== undefined ? { deny: body.deny } : {}),
        }
        return new Response(JSON.stringify({ role: customRole }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    env.apply(fetchMock as unknown as typeof fetch)

    try {
      const { createRoot } = await import('react-dom/client')
      const { RoleGroupsPage } = await import('../packages/cli/src/renderer/manager/pages/RoleGroupsPage.js')
      const { RoleGroupDetailPage } = await import('../packages/cli/src/renderer/manager/pages/RoleGroupDetailPage.js')
      const { scopeToSchemaKey } = await import(
        '../packages/cli/src/renderer/manager/components/PermissionPolicySchemaForm.js'
      )
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)
      const router = mockRouter({ kind: 'roles' })

      await act(async () => {
        root.render(<RoleGroupsPage locale="zh-CN" router={router} />)
        await new Promise(resolve => setTimeout(resolve, 20))
      })

      const createRoleBtn = container.querySelector<HTMLElement>('[data-create-role-group-btn="true"]')
      expect(createRoleBtn).not.toBeNull()
      expect(createRoleBtn?.classList.contains('cxr-ui-icon-action')).toBe(true)
      expect(createRoleBtn?.getAttribute('aria-label')).toBe('新建角色组')
      expect(container.querySelector('[aria-label="刷新角色组列表"]')).toBeNull()
      expect(container.querySelector('[data-manager-roles-page="true"]')?.hasAttribute('data-cordisx-app-theme')).toBe(
        true,
      )

      // SWR automatic background revalidation on window focus (zero flicker)
      const callsBeforeFocus = fetchMock.mock.calls.length
      await act(async () => {
        env.dom.window.dispatchEvent(new env.dom.window.Event('focus'))
        await new Promise(resolve => setTimeout(resolve, 15))
      })
      expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBeforeFocus)

      const roleCard = container.querySelector<HTMLElement>('[data-role-group-item="ops-editor"]')
      expect(roleCard).not.toBeNull()
      await act(async () => {
        roleCard!.click()
      })
      expect(router.navigated).toEqual([{ kind: 'role-detail', roleId: 'ops-editor', label: '运维配置员' }])

      await act(async () => {
        root.render(<RoleGroupDetailPage roleId="ops-editor" locale="zh-CN" router={router} />)
        await new Promise(resolve => setTimeout(resolve, 25))
      })

      const usagePath = scopeToSchemaKey('host.usage.read')
      const allowUsage = container.querySelector<HTMLElement>(
        `[data-config-path="${usagePath}"] [data-choice-value="allow"]`,
      )
      expect(allowUsage).not.toBeNull()
      await act(async () => {
        allowUsage!.click()
        await new Promise(resolve => setTimeout(resolve, 15))
      })

      expect(roleUpdates).toEqual([
        { allow: ['host.usage.read', 'plugin:acme-studio:access'], deny: [] },
      ])

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.restore()
    }
  })

  it('filters StandaloneSettingsNavigation cleanly for restricted non-admin accounts and exposes roles for admins', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/appearance')
    env.apply(vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch)

    try {
      const { createRoot } = await import('react-dom/client')
      const { StandaloneSettingsNavigation } = await import(
        '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
      )
      const restrictedPolicy = evaluateEffectivePermissions({
        roleId: 'member',
        accountPolicy: {
          deny: ['plugin:secret-app:access'],
        },
      })
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'appearance' }}
            policy={restrictedPolicy}
            settingsItems={[
              {
                id: 'allowed-app:prefs',
                owner: 'allowed-app',
                group: 'after-settings',
                navigationGroup: 'other',
                placement: 'settings',
                order: 0,
                disabled: false,
                title: 'Allowed Prefs',
                description: '',
                pageTitle: 'Allowed Prefs',
                pageDescription: '',
                icon: 'host:plugins',
                route: { id: 'prefs' },
              },
              {
                id: 'secret-app:prefs',
                owner: 'secret-app',
                group: 'after-settings',
                navigationGroup: 'other',
                placement: 'settings',
                order: 1,
                disabled: false,
                title: 'Secret Prefs',
                description: '',
                pageTitle: 'Secret Prefs',
                pageDescription: '',
                icon: 'host:plugins',
                route: { id: 'prefs' },
              },
            ]}
            onSelect={() => {}}
          />,
        )
      })

      expect(container.querySelector('[data-tab="appearance"]')).not.toBeNull()
      expect(container.querySelector('[data-tab="model-services"]')).toBeNull()
      expect(container.querySelector('[data-tab="plugins"]')).toBeNull()
      expect(container.querySelector('[data-tab="accounts"]')).toBeNull()
      expect(container.querySelector('[data-tab="roles"]')).toBeNull()
      expect(container.querySelector('[data-tab="routes"]')).toBeNull()
      expect(container.querySelector('[data-settings-plugin-item="allowed-app:prefs"]')).not.toBeNull()
      expect(container.querySelector('[data-settings-plugin-item="secret-app:prefs"]')).toBeNull()

      // Admin sees `角色组` right under `账号` group
      const adminPolicy = evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'roles' }}
            policy={adminPolicy}
            onSelect={() => {}}
          />,
        )
      })
      const accountsGroup = container.querySelector('[data-settings-group="accounts"]')!
      const tabsInAccounts = [...accountsGroup.querySelectorAll('[data-tab]')].map(el => el.getAttribute('data-tab'))
      expect(tabsInAccounts).toEqual(['accounts', 'roles', 'auth-providers', 'api-keys'])

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.restore()
    }
  })

  it('renders single-pass AppearancePage via first-class SchemaForm extensions and LayeredScopeSwitch', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/appearance')
    const deletedKeys: string[] = []
    const platformMutations: unknown[] = []
    let currentState = {
      namespace: 'host.ui',
      effective: {
        theme: 'dark',
        defaultLanding: 'settings',
        compactSidebarDefault: true,
        appRailOrder: [],
        appRailFolded: [],
      },
      layers: {
        default: {
          theme: 'system',
          defaultLanding: 'last-visited',
          compactSidebarDefault: false,
          appRailOrder: [],
          appRailFolded: [],
        },
        platform: {
          theme: 'dark',
          defaultLanding: 'last-visited',
        },
        team: {},
        user: {
          defaultLanding: 'settings',
        },
      },
      provenance: {
        theme: 'platform',
        defaultLanding: 'user',
        compactSidebarDefault: 'default',
        appRailOrder: 'default',
        appRailFolded: 'default',
      },
      locked: {
        theme: true,
        defaultLanding: false,
        compactSidebarDefault: false,
        appRailOrder: false,
        appRailFolded: false,
      },
      lockedKeys: ['theme'],
      canManagePlatform: true,
    }
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/config/layers/host.ui') {
        return new Response(JSON.stringify(currentState), { status: 200 })
      }
      if (url === '/api/config/user/host.ui/defaultLanding' && init?.method === 'DELETE') {
        deletedKeys.push('defaultLanding')
        currentState = {
          ...currentState,
          effective: { ...currentState.effective, defaultLanding: 'last-visited' },
          layers: { ...currentState.layers, user: {} as { defaultLanding: string } },
          provenance: { ...currentState.provenance, defaultLanding: 'platform' },
        }
        return new Response(JSON.stringify(currentState), { status: 200 })
      }
      if (url === '/api/config/platform/host.ui' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          values?: Partial<typeof currentState.effective>
          lockedKeys?: string[]
        }
        platformMutations.push(body)
        const nextLockedKeys = body.lockedKeys ?? currentState.lockedKeys
        const nextPlatform = { ...currentState.layers.platform, ...(body.values ?? {}) }
        currentState = {
          ...currentState,
          effective: { ...currentState.effective, ...(body.values ?? {}) },
          layers: { ...currentState.layers, platform: nextPlatform },
          lockedKeys: nextLockedKeys,
          locked: {
            ...currentState.locked,
            theme: nextLockedKeys.includes('theme'),
            defaultLanding: nextLockedKeys.includes('defaultLanding'),
            compactSidebarDefault: nextLockedKeys.includes('compactSidebarDefault'),
          },
        }
        return new Response(JSON.stringify(currentState), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    env.apply(fetchMock as unknown as typeof fetch)

    try {
      const { createRoot } = await import('react-dom/client')
      const { AppearancePage } = await import('../packages/cli/src/renderer/manager/pages/AppearancePage.js')
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)
      await act(async () => {
        root.render(
          <AppearancePage
            snapshot={{
              localization: { locale: 'zh-CN', fallbackLocale: 'en', availableLocales: ['zh-CN', 'en'] },
              settingsNavigationItems: [],
            } as unknown as import('../packages/cli/src/renderer/manager.js').ManagerSnapshot}
          />,
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      })

      // Duplicate "配置层级与来源" card must NOT exist.
      expect(container.querySelector('[data-layered-config-panel="host.ui"]')).toBeNull()
      expect(container.textContent).not.toContain('配置层级与来源')

      // Exactly 4 appearance rows inside the single unified SchemaForm card (including 3-way appRailPosition).
      const appearanceGroup = container.querySelector('[data-schema-form-group="appearance"]')!
      expect(appearanceGroup).not.toBeNull()
      expect(appearanceGroup.querySelectorAll('.cxf-item')).toHaveLength(4)
      const navPosItem = appearanceGroup.querySelector('[data-config-path="appRailPosition"]')!
      expect(navPosItem.querySelector('[data-choice-value="left"]')).not.toBeNull()
      expect(navPosItem.querySelector('[data-choice-value="top"]')).not.toBeNull()
      expect(navPosItem.querySelector('[data-choice-value="bottom"]')).not.toBeNull()

      // Locked field ("theme") shows SchemaForm warning fieldBadge in personal mode.
      const themeItem = appearanceGroup.querySelector('[data-config-path="theme"]')!
      expect(themeItem.querySelector('.cxf-field-badge[data-tone="warning"]')?.textContent).toContain('平台已锁定')

      // Overridden field ("defaultLanding") shows SchemaForm accent fieldBadge + fieldLabelAction reset button.
      const landingItem = appearanceGroup.querySelector('[data-config-path="defaultLanding"]')!
      expect(landingItem.querySelector('.cxf-field-badge[data-tone="accent"]')?.textContent).toContain('个人覆盖')
      const resetBtn = landingItem.querySelector<HTMLButtonElement>('[data-layered-reset-key="defaultLanding"]')
      expect(resetBtn).not.toBeNull()
      expect(resetBtn?.getAttribute('aria-label')).toBe('恢复平台默认')

      // Default field ("compactSidebarDefault") has ZERO extra badges in personal mode.
      const sidebarItem = appearanceGroup.querySelector('[data-config-path="compactSidebarDefault"]')!
      expect(sidebarItem.querySelector('.cxf-field-badge')).toBeNull()

      // Clicking compact reset button clears personal override and removes the badge.
      await act(async () => {
        resetBtn!.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(deletedKeys).toEqual(['defaultLanding'])
      expect(landingItem.querySelector('[data-layered-reset-key="defaultLanding"]')).toBeNull()

      // Shared LayeredScopeSwitch toggles the exact same 4 rows into "平台默认" mode with fieldControlTrailers lock switches.
      const platformTab = appearanceGroup.querySelector<HTMLElement>(
        '[data-appearance-scope-switch="true"] [data-appearance-scope="platform"]',
      )
      expect(platformTab).not.toBeNull()
      await act(async () => {
        platformTab!.click()
      })
      expect(appearanceGroup.querySelectorAll('.cxf-item')).toHaveLength(4)
      const lockWrap = appearanceGroup.querySelector<HTMLElement>(
        '[data-layered-lock-toggle="defaultLanding"]',
      )
      expect(lockWrap?.getAttribute('data-locked')).toBe('false')
      const lockSwitch = lockWrap?.querySelector<HTMLElement>('.t-switch')
      expect(lockSwitch).not.toBeNull()

      await act(async () => {
        lockSwitch!.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(platformMutations).toEqual([{ lockedKeys: ['theme', 'defaultLanding'] }])
      expect(
        appearanceGroup.querySelector('[data-layered-lock-toggle="defaultLanding"]')?.getAttribute('data-locked'),
      ).toBe('true')

      // Platform mode can also set appRailPosition to 'bottom'
      const platformBottomChoice = appearanceGroup.querySelector<HTMLElement>(
        '[data-config-path="appRailPosition"] [data-choice-value="bottom"]',
      )
      expect(platformBottomChoice).not.toBeNull()
      await act(async () => {
        platformBottomChoice!.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(platformMutations).toEqual([
        { lockedKeys: ['theme', 'defaultLanding'] },
        { values: { appRailPosition: 'bottom' } },
      ])

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.restore()
    }
  })

  it('renders branded AccessRequestPage across unsubmitted, pending, rejected, and auto-activated states', async () => {
    const env = installDom('http://127.0.0.1:19646/access-request')
    const navigated: string[] = []
    const submittedBodies: Array<Record<string, unknown>> = []
    let serverState: Record<string, unknown> = {
      authenticated: true,
      accountId: 'acc_pending_ui',
      displayName: '林晓明',
      role: 'viewer',
      status: 'pending',
      identities: [{ providerId: 'feishu', providerLabel: '飞书', subject: 'ou_lin_001' }],
      branding: { appName: 'CordisX Lab', iconUrl: '/pwa-icon-192.png' },
      onboardingPolicy: { mode: 'approval', defaultRoleId: 'member', requireApplicationNote: true },
      availableRoles: [
        { id: 'member', label: '成员', labelEn: 'Member' },
        { id: 'viewer', label: '只读访客', labelEn: 'Viewer' },
      ],
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/api/auth/access-request' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(serverState), { status: 200 })
      }
      if (url === '/api/auth/access-request' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        submittedBodies.push(body)
        serverState = {
          ...serverState,
          status: 'pending',
          accessRequest: {
            note: String(body.note ?? ''),
            ...(body.requestedRoleId ? { requestedRoleId: String(body.requestedRoleId) } : {}),
            requestedAt: '2026-12-15T12:00:00.000Z',
          },
        }
        return new Response(
          JSON.stringify({ ok: true, status: 'pending', accessRequest: serverState.accessRequest }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })
    env.apply(fetchMock as unknown as typeof fetch)

    try {
      const { createRoot } = await import('react-dom/client')
      const { AccessRequestPage } = await import(
        '../packages/cli/src/renderer/access-request/AccessRequestPage.js'
      )
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)

      await act(async () => {
        root.render(
          <AccessRequestPage
            locale="zh-CN"
            pollIntervalMs={0}
            onNavigate={target => navigated.push(target)}
            fetchImpl={fetchMock as unknown as typeof fetch}
          />,
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      })

      // Branded title, user badge, and TDesign Textarea/Button present; no raw <select>
      expect(container.textContent).toContain('CordisX Lab')
      expect(container.textContent).toContain('林晓明')
      expect(container.querySelector('select')).toBeNull()
      expect(container.querySelector('.t-textarea')).not.toBeNull()

      // Submitting empty note when requireApplicationNote=true shows client validation error
      const submitBtn = container.querySelector<HTMLButtonElement>('[data-access-request-submit="true"]')!
      expect(submitBtn).not.toBeNull()
      await act(async () => {
        submitBtn.click()
        await new Promise(resolve => setTimeout(resolve, 15))
      })
      expect(container.querySelector('[data-access-request-error="true"]')?.textContent).toContain('请填写申请说明')
      expect(submittedBodies).toHaveLength(0)

      // Fill note via TDesign textarea and submit
      const textarea = container.querySelector<HTMLTextAreaElement>('.t-textarea textarea')!
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(textarea, '需要接入研发协作工作台')
        textarea.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }))
      })
      expect(container.querySelector('.t-textarea__limit')?.textContent).toBe('11/500')
      await act(async () => {
        submitBtn.click()
        await new Promise(resolve => setTimeout(resolve, 25))
      })
      expect(container.querySelector('[data-access-request-error="true"]')?.textContent ?? null).toBeNull()

      expect(submittedBodies).toEqual([{ note: '需要接入研发协作工作台', requestedRoleId: 'member' }])
      expect(container.querySelector('[data-access-request-state="pending-submitted"]')).not.toBeNull()
      expect(container.querySelector('[data-access-request-submitted-note="true"]')?.textContent).toContain(
        '需要接入研发协作工作台',
      )

      // Simulate admin rejection, refresh -> displays rejectionReason and Re-apply CTA
      serverState = {
        ...serverState,
        status: 'rejected',
        accessRequest: {
          note: '需要接入研发协作工作台',
          requestedRoleId: 'member',
          requestedAt: '2026-12-15T12:00:00.000Z',
          reviewedAt: '2026-12-15T12:05:00.000Z',
          rejectionReason: '请注明所在项目组名称',
        },
      }
      const refreshBtn = container.querySelector<HTMLButtonElement>('[data-access-request-refresh="true"]')!
      await act(async () => {
        refreshBtn.click()
        await new Promise(resolve => setTimeout(resolve, 25))
      })
      expect(container.querySelector('[data-access-request-state="rejected"]')).not.toBeNull()
      expect(container.querySelector('[data-access-request-rejection-reason="true"]')?.textContent).toContain(
        '请注明所在项目组名称',
      )

      // Simulate admin approval -> refresh triggers seamless navigation into Web Manager (`/`)
      const reapplyBtn = container.querySelector<HTMLButtonElement>('[data-access-request-reapply="true"]')!
      await act(async () => {
        reapplyBtn.click()
      })
      expect(container.querySelector('[data-access-request-form="true"]')).not.toBeNull()
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-access-request-submit="true"]')!.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      serverState = { ...serverState, status: 'active', activated: true, redirectUrl: '/' }
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-access-request-refresh="true"]')!.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(navigated).toContain('/')

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.restore()
    }
  })

  it('shows pending filter badge on AccountsPage and approve/reject review card on AccountDetailPage', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/accounts')
    let pendingAccount: ManagerAccountRecord = {
      accountId: 'acc_review_01',
      role: 'viewer',
      status: 'pending',
      displayName: '周新宇',
      identities: [{ providerId: 'github', subject: 'gh_8899' }],
      createdAt: '2026-12-15T10:00:00.000Z',
      accessRequest: {
        note: '参与开源插件联调与测试',
        requestedRoleId: 'member',
        requestedAt: '2026-12-15T10:02:00.000Z',
      },
    }
    const reviewCalls: Array<{ url: string; body: Record<string, unknown> }> = []

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/api/accounts' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ accounts: [pendingAccount] }), { status: 200 })
      }
      if (url === '/api/rbac/roles' || url === '/api/rbac/catalog') {
        return new Response(
          JSON.stringify({
            catalog: {
              version: 1,
              generatedAt: '2026-12-15T00:00:00.000Z',
              systemCapabilities: [],
              plugins: [],
            },
            roles: BUILTIN_ROLE_DEFINITIONS,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/accounts/acc_review_01/approve' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        reviewCalls.push({ url, body })
        pendingAccount = {
          ...pendingAccount,
          status: 'active',
          role: String(body.roleId ?? 'member'),
        }
        return new Response(JSON.stringify({ account: pendingAccount }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    env.apply(fetchMock as unknown as typeof fetch)

    try {
      const { createRoot } = await import('react-dom/client')
      const { AccountsPage } = await import('../packages/cli/src/renderer/manager/pages/AccountsPage.js')
      const { AccountDetailPage } = await import('../packages/cli/src/renderer/manager/pages/AccountDetailPage.js')
      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)
      const router = mockRouter({ kind: 'accounts' })

      await act(async () => {
        root.render(<AccountsPage locale="zh-CN" router={router} />)
        await new Promise(resolve => setTimeout(resolve, 25))
      })

      expect(container.querySelector('[data-accounts-pending-count="1"]')).not.toBeNull()
      expect(container.querySelector('[aria-label="刷新账号列表"]')).toBeNull()
      expect(container.textContent).toContain('参与开源插件联调与测试')

      await act(async () => {
        root.render(
          <AccountDetailPage accountId="acc_review_01" initialTab="overview" locale="zh-CN" router={router} />,
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      })

      expect(container.querySelector('[data-account-access-request-card="true"]')).not.toBeNull()
      expect(container.querySelector('[data-account-access-request-note="true"]')?.textContent).toContain(
        '参与开源插件联调与测试',
      )

      const approveBtn = container.querySelector<HTMLButtonElement>('[data-account-review-approve="true"]')!
      expect(approveBtn).not.toBeNull()
      await act(async () => {
        approveBtn.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(reviewCalls).toEqual([{ url: '/api/accounts/acc_review_01/approve', body: { roleId: 'member' } }])

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.restore()
    }
  })
})
