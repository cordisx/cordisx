import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'

function setupDom(url: string) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url })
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
  let copiedText = ''
  const execCommand = vi.fn((command: string) => {
    if (command === 'copy') {
      const active = dom.window.document.activeElement as HTMLTextAreaElement | null
      copiedText = active?.value ?? ''
      return true
    }
    return false
  })
  Object.defineProperty(dom.window.document, 'execCommand', {
    configurable: true,
    value: execCommand,
  })
  const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0)
  const caf = (id: number) => dom.window.clearTimeout(id)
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
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: undefined, userAgent: dom.window.navigator.userAgent },
  })
  return {
    dom,
    execCommand,
    getCopiedText: () => copiedText,
    cleanup: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
        else Object.defineProperty(globalThis, key, descriptor)
      }
      dom.window.close()
    },
  }
}

describe('Focused Account Settings pages (Accounts, AuthProviders, AccessSharing)', () => {
  it('renders AuthProvidersPage with status badge, conditional disclosure, icon-only copy, and partial provider save', async () => {
    const env = setupDom('http://10.37.51.228:19646/manager/auth-providers')
    const savedPayloads: unknown[] = []
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/auth/settings' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body ?? '{}'))
        savedPayloads.push(parsed)
        return new Response(
          JSON.stringify({
            webAccess: { enabled: true },
            providers: [
              {
                id: 'feishu',
                label: '飞书',
                labelEn: 'Feishu',
                kind: 'oauth2',
                enabled: Boolean(parsed.providers?.feishu?.enabled),
                configured: true,
                callbackUrl: 'http://10.37.51.228:19646/api/auth/providers/feishu/callback',
                summary: '已检测到飞书应用 cli_abc（密钥仅在服务端读取）',
                fields: [
                  {
                    key: 'useChannelFeishuApp',
                    label: '复用已配置的飞书渠道应用',
                    type: 'boolean',
                    defaultValue: true,
                  },
                  {
                    key: 'appId',
                    label: '自定义 App ID',
                    type: 'string',
                    placeholder: 'cli_xxxxxxxx',
                    visibleWhen: { field: 'useChannelFeishuApp', equals: false },
                  },
                  {
                    key: 'appSecretEnv',
                    label: 'App Secret 环境变量名',
                    type: 'string',
                    placeholder: 'FEISHU_OAUTH_APP_SECRET',
                    visibleWhen: { field: 'useChannelFeishuApp', equals: false },
                  },
                ],
                config: parsed.providers?.feishu ?? { enabled: false },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (input === '/api/auth/settings') {
        return new Response(
          JSON.stringify({
            webAccess: { enabled: true },
            providers: [
              {
                id: 'feishu',
                label: '飞书',
                labelEn: 'Feishu',
                kind: 'oauth2',
                enabled: true,
                configured: true,
                callbackUrl: 'http://10.37.51.228:19646/api/auth/providers/feishu/callback',
                summary: '已检测到飞书应用 cli_abc（密钥仅在服务端读取）',
                fields: [
                  {
                    key: 'useChannelFeishuApp',
                    label: '复用已配置的飞书渠道应用',
                    type: 'boolean',
                    defaultValue: true,
                  },
                  {
                    key: 'appId',
                    label: '自定义 App ID',
                    type: 'string',
                    placeholder: 'cli_xxxxxxxx',
                    visibleWhen: { field: 'useChannelFeishuApp', equals: false },
                  },
                  {
                    key: 'appSecretEnv',
                    label: 'App Secret 环境变量名',
                    type: 'string',
                    placeholder: 'FEISHU_OAUTH_APP_SECRET',
                    visibleWhen: { field: 'useChannelFeishuApp', equals: false },
                  },
                ],
                config: { enabled: true, useChannelFeishuApp: true, appId: '', appSecretEnv: '' },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })
    Object.assign(globalThis, { fetch: fetchMock })

    const { AuthProvidersPage } = await import('../packages/cli/src/renderer/manager/pages/AuthProvidersPage.js')
    const container = env.dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<AuthProvidersPage locale="zh-CN" />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      // Primary entity list renders pure provider card + inline switch + chevron-right + toolbar policy entry (zero inline policy/dashed footer)
      const card = container.querySelector('[data-auth-provider-id="feishu"]')!
      expect(card).not.toBeNull()
      expect(card.textContent).toContain('飞书')
      expect(card.textContent).toContain('已启用')
      expect(card.textContent).not.toContain('Profile')
      expect(card.querySelector('[data-auth-provider-toggle="feishu"]')).not.toBeNull()
      expect(card.querySelector('[data-host-icon="host:chevron-right"]')).not.toBeNull()
      expect(container.querySelector('[data-auth-global-policy-entry="true"]')).not.toBeNull()
      expect(container.querySelector('[data-accounts-section="onboarding-policy"]')).toBeNull()
      expect(container.querySelector('.cxacc-provider-footer')).toBeNull()

      // Click row -> enters secondary detail page (inline fallback when no router passed)
      await act(async () => {
        card.querySelector<HTMLButtonElement>('[data-auth-provider-open="feishu"]')!.click()
        await Promise.resolve()
      })

      const detailPage = container.querySelector('[data-manager-auth-provider-detail-page="feishu"]')!
      expect(detailPage).not.toBeNull()
      expect(detailPage.querySelector('[data-auth-provider-summary="feishu"]')?.textContent).toContain('飞书')
      expect(detailPage.querySelectorAll('.cxf-field-icon').length).toBeGreaterThan(0)

      // Callback URL has compact icon-only copy button
      const callbackCopyBtn = container.querySelector<HTMLButtonElement>(
        '[data-config-path="__callbackUrl"] .cxf-copyable-input-btn',
      )!
      expect(callbackCopyBtn).not.toBeNull()
      expect(callbackCopyBtn.textContent?.trim()).toBe('')
      expect(callbackCopyBtn.getAttribute('aria-label')).toBe('复制')
      await act(async () => {
        callbackCopyBtn.click()
        await Promise.resolve()
      })
      expect(env.getCopiedText()).toBe('http://10.37.51.228:19646/api/auth/providers/feishu/callback')

      // Conditional disclosure: reuseChannelApp ON -> custom appId & appSecretEnv collapsed
      expect(container.querySelector('[data-config-path="appId"]')).toBeNull()
      expect(container.querySelector('[data-config-path="appSecretEnv"]')).toBeNull()

      // Real-time auto-save by default: no manual Save/Reset confirmation footer bar!
      expect(container.querySelector('[data-schema-form-submit="true"]')).toBeNull()
      expect(container.querySelector('[data-schema-form-reset="true"]')).toBeNull()

      // Toggle reuseChannelApp OFF -> custom fields appear AND discrete toggle auto-saves immediately
      await act(async () => {
        container.querySelector<HTMLElement>('[data-config-path="useChannelFeishuApp"] .t-switch')!.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-config-path="appId"]')).not.toBeNull()
      expect(container.querySelector('[data-config-path="appSecretEnv"]')).not.toBeNull()
      expect(savedPayloads).toEqual([
        { providers: { feishu: { enabled: true, useChannelFeishuApp: false, appId: '', appSecretEnv: '' } } },
      ])

      // Toggle enabled OFF -> all sub-fields & callback collapse AND auto-saves immediately
      await act(async () => {
        container.querySelector<HTMLElement>('[data-config-path="enabled"] .t-switch')!.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-config-path="__callbackUrl"]')).toBeNull()
      expect(container.querySelector('[data-config-path="useChannelFeishuApp"]')).toBeNull()
      expect(container.querySelector('[data-config-path="appId"]')).toBeNull()
      expect(savedPayloads).toEqual([
        { providers: { feishu: { enabled: true, useChannelFeishuApp: false, appId: '', appSecretEnv: '' } } },
        { providers: { feishu: { enabled: false, useChannelFeishuApp: false, appId: '', appSecretEnv: '' } } },
      ])
    } finally {
      await act(async () => root.unmount())
      env.cleanup()
    }
  })

  it('supports multi-instance auth providers CRUD, login vs registration controls, last-active guard, and global policy SchemaForm', async () => {
    const env = setupDom()
    const calls: { method: string; url: string; body?: unknown }[] = []
    const navigated: unknown[] = []
    let instances = [
      {
        id: 'feishu-corp',
        type: 'feishu',
        typeLabel: '飞书',
        protocol: 'oauth2',
        displayName: '公司飞书',
        enabled: true,
        allowRegistration: false,
        defaultRoleId: 'member',
        ready: true,
        callbackUrl: 'https://cordisx.example/api/auth/providers/feishu-corp/callback',
        config: { reuseChannelApp: true },
      },
      {
        id: 'github-personal',
        type: 'github',
        typeLabel: 'GitHub',
        protocol: 'oauth2',
        displayName: '个人 GitHub',
        enabled: false,
        allowRegistration: true,
        ready: true,
        callbackUrl: 'https://cordisx.example/api/auth/providers/github-personal/callback',
        config: { clientId: 'gh_123' },
      },
    ]
    const providerTypes = [
      { type: 'feishu', label: '飞书', protocol: 'oauth2', defaultDisplayName: '飞书' },
      { type: 'github', label: 'GitHub', protocol: 'oauth2', defaultDisplayName: 'GitHub' },
      { type: 'google', label: 'Google', protocol: 'oidc', defaultDisplayName: 'Google' },
    ]
    let onboardingPolicy: Record<string, unknown> = {
      allowLogin: true,
      allowRegistration: true,
      approvalMode: 'approval',
      defaultRoleId: 'member',
      requireApplicationNote: false,
    }

    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ method, url: input, ...(body === undefined ? {} : { body }) })
      if (input === '/api/auth/settings' && method === 'GET') {
        return new Response(JSON.stringify({ providerTypes, instances, onboardingPolicy }), { status: 200 })
      }
      if (input === '/api/auth/settings' && method === 'PUT') {
        if (body?.onboardingPolicy) onboardingPolicy = body.onboardingPolicy
        return new Response(JSON.stringify({ providerTypes, instances, onboardingPolicy }), { status: 200 })
      }
      if (input === '/api/auth/providers/instances' && method === 'POST') {
        const created = {
          id: body.id || `${body.type}-2`,
          type: body.type,
          typeLabel: body.type,
          protocol: 'oauth2',
          displayName: body.displayName,
          enabled: false,
          allowRegistration: true,
          ready: false,
          callbackUrl: `https://cordisx.example/api/auth/providers/${body.id || `${body.type}-2`}/callback`,
          config: {},
        }
        instances = [...instances, created]
        return new Response(JSON.stringify({ instance: created }), { status: 201 })
      }
      if (input.startsWith('/api/auth/providers/instances/') && method === 'PATCH') {
        const id = decodeURIComponent(input.slice('/api/auth/providers/instances/'.length))
        instances = instances.map(item => (item.id === id ? { ...item, ...body } : item))
        return new Response(JSON.stringify({ instances }), { status: 200 })
      }
      if (input.startsWith('/api/auth/providers/instances/') && method === 'DELETE') {
        const id = decodeURIComponent(input.slice('/api/auth/providers/instances/'.length))
        instances = instances.filter(item => item.id !== id)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    Object.assign(globalThis, { fetch: fetchMock })

    const { AuthProvidersPage } = await import('../packages/cli/src/renderer/manager/pages/AuthProvidersPage.js')
    const { AuthProviderDetailPage } = await import(
      '../packages/cli/src/renderer/manager/pages/AuthProviderDetailPage.js'
    )
    const { AuthGlobalPolicyPage } = await import('../packages/cli/src/renderer/manager/pages/AuthGlobalPolicyPage.js')
    const container = env.dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const router = {
      navigate: (route: unknown) => {
        navigated.push(route)
      },
      back: () => {},
    }
    try {
      await act(async () => {
        root.render(<AuthProvidersPage locale="zh-CN" router={router} />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(container.querySelectorAll('[data-auth-provider-id]')).toHaveLength(2)
      expect(container.querySelector('[data-auth-providers-add="true"]')).not.toBeNull()
      // Instance with enabled=true && allowRegistration=false displays compact "仅限已有账号" pill
      expect(container.querySelector('[data-auth-provider-reg-closed="feishu-corp"]')?.textContent).toBe('仅限已有账号')
      expect(container.querySelector('[data-auth-provider-reg-closed="github-personal"]')).toBeNull()

      // Disabling the LAST active login instance prompts confirmation dialog before PATCH
      await act(async () => {
        container.querySelector<HTMLElement>('[data-auth-provider-toggle="feishu-corp"]')!.click()
        await Promise.resolve()
      })
      expect(
        calls.some(c => c.method === 'PATCH' && c.url === '/api/auth/providers/instances/feishu-corp'),
      ).toBe(false)
      expect(env.dom.window.document.querySelector('[data-auth-providers-confirm-last-disable="true"]')).not.toBeNull()
      // Cancel last-disable dialog
      await act(async () => {
        const cancelBtn = [...env.dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(
          el => el.textContent?.trim() === '取消',
        )!
        cancelBtn.click()
      })

      // Inline Switch toggles github-personal ON directly via PATCH without navigating!
      await act(async () => {
        container.querySelector<HTMLElement>('[data-auth-provider-toggle="github-personal"]')!.click()
        await Promise.resolve()
      })
      expect(navigated).toHaveLength(0)
      expect(calls).toContainEqual({
        method: 'PATCH',
        url: '/api/auth/providers/instances/github-personal',
        body: { enabled: true },
      })

      // Clicking row navigates to secondary detail route
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-auth-provider-open="feishu-corp"]')!.click()
      })
      expect(navigated).toContainEqual({
        kind: 'auth-provider',
        providerId: 'feishu-corp',
        providerLabel: '公司飞书',
      })

      // Clicking toolbar policy icon button navigates to dedicated secondary page (zero inline policy form on list!)
      expect(container.querySelector('[data-accounts-section="onboarding-policy"]')).toBeNull()
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-auth-global-policy-entry="true"]')!.click()
      })
      expect(navigated).toContainEqual({ kind: 'auth-global-policy' })

      // Render AuthGlobalPolicyPage -> independent allowLogin vs allowRegistration switches + progressive visibleWhen
      await act(async () => {
        root.render(<AuthGlobalPolicyPage locale="zh-CN" router={router} />)
      })
      await act(async () => {
        await Promise.resolve()
      })
      const policySection = container.querySelector('[data-accounts-section="onboarding-policy"]')!
      expect(policySection).not.toBeNull()
      expect(policySection.querySelector('[data-config-path="allowLogin"]')).not.toBeNull()
      expect(policySection.querySelector('[data-config-path="allowRegistration"]')).not.toBeNull()
      expect(policySection.querySelector('[data-config-path="approvalMode"]')).not.toBeNull()
      expect(policySection.querySelector('[data-config-path="defaultRoleId"]')).not.toBeNull()
      expect(policySection.querySelector('[data-config-path="requireApplicationNote"]')).not.toBeNull()

      // Toggle allowRegistration OFF -> collapses registration sub-fields while allowLogin stays ON!
      await act(async () => {
        policySection.querySelector<HTMLElement>('[data-config-path="allowRegistration"] .t-switch')!.click()
        await Promise.resolve()
      })
      expect(policySection.querySelector('[data-config-path="approvalMode"]')).toBeNull()
      expect(policySection.querySelector('[data-config-path="defaultRoleId"]')).toBeNull()
      expect(policySection.querySelector('[data-config-path="requireApplicationNote"]')).toBeNull()
      expect(calls).toContainEqual({
        method: 'PUT',
        url: '/api/auth/settings',
        body: {
          onboardingPolicy: {
            allowLogin: true,
            allowRegistration: false,
            approvalMode: 'approval',
            mode: 'invite-only',
            defaultRoleId: 'member',
            requireApplicationNote: false,
          },
        },
      })

      // Toggle allowLogin OFF independently -> pauses external sign-in globally
      await act(async () => {
        policySection.querySelector<HTMLElement>('[data-config-path="allowLogin"] .t-switch')!.click()
        await Promise.resolve()
      })
      expect(calls).toContainEqual({
        method: 'PUT',
        url: '/api/auth/settings',
        body: {
          onboardingPolicy: {
            allowLogin: false,
            allowRegistration: false,
            approvalMode: 'approval',
            mode: 'invite-only',
            defaultRoleId: 'member',
            requireApplicationNote: false,
          },
        },
      })

      // Render AuthProviderDetailPage -> supports displayName, allowRegistration, defaultRoleId conditional visibility, and DELETE
      await act(async () => {
        root.render(<AuthProviderDetailPage providerId="feishu-corp" locale="zh-CN" router={router} />)
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(container.querySelector('[data-config-path="displayName"]')).not.toBeNull()
      expect(container.querySelector('[data-config-path="allowRegistration"]')).not.toBeNull()
      // Since feishu-corp has allowRegistration=false, defaultRoleId is collapsed until toggled ON
      expect(container.querySelector('[data-config-path="defaultRoleId"]')).toBeNull()
      await act(async () => {
        container.querySelector<HTMLElement>('[data-config-path="allowRegistration"] .t-switch')!.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-config-path="defaultRoleId"]')).not.toBeNull()
      expect(calls).toContainEqual({
        method: 'PATCH',
        url: '/api/auth/providers/instances/feishu-corp',
        body: {
          displayName: '公司飞书',
          enabled: true,
          allowRegistration: true,
          defaultRoleId: 'member',
          config: { reuseChannelApp: true },
        },
      })

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-auth-provider-delete="true"]')!.click()
      })
      await act(async () => {
        env.dom.window.document.querySelector<HTMLButtonElement>('[data-auth-provider-confirm-delete="true"]')!.click()
        await Promise.resolve()
      })
      expect(calls).toContainEqual({
        method: 'DELETE',
        url: '/api/auth/providers/instances/feishu-corp',
      })
    } finally {
      await act(async () => root.unmount())
      env.cleanup()
    }
  })

  it('renders WebAccessPage with auto-save, zero footer bar, and conditional disclosure', async () => {
    const env = setupDom('http://10.37.51.228:19646/manager/web-access')
    const savedPayloads: unknown[] = []
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/auth/settings' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body ?? '{}'))
        savedPayloads.push(parsed)
        return new Response(JSON.stringify({ webAccess: parsed.webAccess, providers: [] }), { status: 200 })
      }
      if (input === '/api/auth/settings') {
        return new Response(
          JSON.stringify({
            webAccess: { enabled: true, bindHost: '0.0.0.0', port: 19646, publicOrigin: 'http://10.37.51.228:19646' },
            providers: [],
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })
    Object.assign(globalThis, { fetch: fetchMock })

    const { WebAccessPage } = await import('../packages/cli/src/renderer/manager/pages/WebAccessPage.js')
    const container = env.dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<WebAccessPage locale="zh-CN" />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(container.querySelector('[data-manager-web-access-page="true"]')?.getAttribute('data-settings-layout'))
        .toBe('form')
      expect(container.querySelector('[data-schema-form-group="web-access"] h3')).toBeNull()
      expect(container.querySelector('[data-schema-form-group="web-access"] .cxf-form-grid')).not.toBeNull()
      expect(container.querySelector('[data-config-path="webAccess.bindHost"]')).not.toBeNull()
      expect(container.querySelector('[data-config-path="webAccess.port"]')).not.toBeNull()
      expect(container.querySelector('[data-config-path="webAccess.publicOrigin"]')).not.toBeNull()
      expect(container.querySelector('[data-schema-form-submit="true"]')).toBeNull()
      expect(container.querySelector('[data-schema-form-reset="true"]')).toBeNull()

      // Toggle webAccess.enabled OFF -> network sub-fields collapse cleanly AND auto-saves immediately
      await act(async () => {
        container.querySelector<HTMLElement>('[data-config-path="webAccess.enabled"] .t-switch')!.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-config-path="webAccess.bindHost"]')).toBeNull()
      expect(container.querySelector('[data-config-path="webAccess.port"]')).toBeNull()
      expect(container.querySelector('[data-config-path="webAccess.publicOrigin"]')).toBeNull()
      expect(savedPayloads).toEqual([
        {
          webAccess: { enabled: false, bindHost: '0.0.0.0', port: 19646, publicOrigin: 'http://10.37.51.228:19646' },
        },
      ])
    } finally {
      await act(async () => root.unmount())
      env.cleanup()
    }
  })

  it('renders ShareLinksPage as a dedicated browse-mode collection with icon actions, fallback copy, and revoke', async () => {
    const env = setupDom('http://10.37.51.228:19646/manager/share-links')
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/shares') {
        return new Response(
          JSON.stringify({
            shares: [
              {
                shareId: 'share_active_1234567890',
                providerId: 'codex',
                remoteSessionId: 'sess-1',
                title: 'Active Share',
                createdAt: '2026-12-14T10:00:00Z',
                expiresAt: null,
                revokedAt: null,
                allowLiveStream: true,
                createdByAccountId: 'local-owner',
                url: 'http://10.37.51.228:19646/s/token_active_123456789012345678901234567890',
                jsonUrl: 'http://10.37.51.228:19646/s/token_active_123456789012345678901234567890.json',
              },
              {
                shareId: 'share_legacy_1234567890',
                providerId: 'codex',
                remoteSessionId: 'sess-2',
                title: 'Legacy Share',
                createdAt: '2026-12-14T09:00:00Z',
                expiresAt: null,
                revokedAt: null,
                allowLiveStream: false,
                createdByAccountId: 'local-owner',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (input === '/api/shares/share_active_1234567890' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ revoked: true, shareId: 'share_active_1234567890' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    Object.assign(globalThis, { fetch: fetchMock })

    const { ShareLinksPage } = await import('../packages/cli/src/renderer/manager/pages/ShareLinksPage.js')
    const container = env.dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<ShareLinksPage locale="zh-CN" />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(container.querySelector('[data-manager-share-links-page="true"]')?.getAttribute('data-settings-layout'))
        .toBe('browse')
      expect(container.querySelector('.cxh-search-toolbar')).not.toBeNull()
      expect(container.querySelector('.cxh-search-toolbar [aria-label*="刷新"]')).toBeNull()
      expect(container.querySelectorAll('.cxacc-collection-card')).toHaveLength(2)
      expect(container.querySelectorAll('[data-row-actions="true"]')).toHaveLength(2)

      const activeCopyBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-copy-btn="share_active_1234567890"]',
      )!
      const activeJsonBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-copy-json-btn="share_active_1234567890"]',
      )!
      const activeRevokeBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-revoke-btn="share_active_1234567890"]',
      )!
      const legacyCopyBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-copy-btn="share_legacy_1234567890"]',
      )!
      const legacyJsonBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-copy-json-btn="share_legacy_1234567890"]',
      )!

      expect(activeCopyBtn.disabled).toBe(false)
      expect(activeCopyBtn.getAttribute('aria-label')).toBe('复制分享链接')
      expect(activeJsonBtn.disabled).toBe(false)
      expect(activeJsonBtn.getAttribute('aria-label')).toBe('复制 JSON 链接')
      expect(activeRevokeBtn.getAttribute('aria-label')).toBe('撤销分享链接')
      expect(activeRevokeBtn.textContent?.trim()).toBe('')
      expect(legacyCopyBtn.disabled).toBe(true)
      expect(legacyJsonBtn.disabled).toBe(true)

      await act(async () => {
        activeCopyBtn.click()
        await Promise.resolve()
      })
      expect(env.execCommand).toHaveBeenCalledWith('copy')
      expect(env.getCopiedText()).toBe('http://10.37.51.228:19646/s/token_active_123456789012345678901234567890')
      expect(activeCopyBtn.dataset.copied).toBe('true')

      await act(async () => {
        activeJsonBtn.click()
        await Promise.resolve()
      })
      expect(env.getCopiedText()).toBe('http://10.37.51.228:19646/s/token_active_123456789012345678901234567890.json')
      expect(activeJsonBtn.dataset.copied).toBe('true')

      await act(async () => {
        activeRevokeBtn.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-share-id="share_active_1234567890"]')).toBeNull()
      expect(container.querySelector('[data-share-id="share_legacy_1234567890"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      env.cleanup()
    }
  })

  it('keeps AccountsPage focused purely on account list, roles, and channel identity bindings', async () => {
    const env = setupDom('http://10.37.51.228:19646/manager/accounts')
    const fetchMock = vi.fn(async (input: string) => {
      if (input === '/api/accounts') {
        return new Response(
          JSON.stringify({
            accounts: [
              {
                accountId: 'acc_owner_1',
                displayName: '奉自利',
                role: 'admin',
                status: 'active',
                identities: [{ providerId: 'feishu', subject: 'ou_12345', displayName: 'Feishu' }],
                createdAt: '2026-12-14T10:00:00Z',
                updatedAt: '2026-12-14T10:00:00Z',
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })
    Object.assign(globalThis, { fetch: fetchMock })

    const { AccountsPage } = await import('../packages/cli/src/renderer/manager/pages/AccountsPage.js')
    const container = env.dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<AccountsPage locale="zh-CN" />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(container.querySelector('[data-manager-accounts-page="true"]')?.getAttribute('data-settings-layout'))
        .toBe('browse')
      expect(container.querySelector('.cxh-search-toolbar')).not.toBeNull()
      expect(container.querySelector('.cxacc-collection-card[data-account-id="acc_owner_1"]')).not.toBeNull()
      expect(container.querySelector('[data-accounts-section="web-access"]')).toBeNull()
      expect(container.querySelector('[data-accounts-section="auth-providers"]')).toBeNull()
      expect(container.querySelector('[data-accounts-section="shares-list"]')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      env.cleanup()
    }
  })
})
