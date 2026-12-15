import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type AuthProviderPluginV1,
  CORDISX_AUTH_PROVIDER_CONTRACT_V1,
  isAuthProviderPluginV1,
} from '../packages/cli/src/auth-provider-contract.js'
import {
  discoverAndRegisterAuthProviders,
  loadAuthProviderPluginFromPath,
} from '../packages/cli/src/cli/manager-auth-plugin-loader.js'
import { ManagerAuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import {
  createDefaultHomeConfig,
  parseHomeConfig,
  updateHomeConfigAtomic,
} from '../packages/cli/src/config/home-config.js'
import { cordisxAuthProvider as feishuPlugin } from '../packages/plugin-auth-feishu/src/index.js'

function createFakeOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-1',
    pid: process.pid,
    processStartedAt: '2026-12-15T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', items: [] }),
  }
}

function extractCookieValue(setCookieHeaders: readonly string[], name: string): string | undefined {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0]?.trim() ?? ''
    if (first.startsWith(`${name}=`)) return first.slice(name.length + 1)
  }
  return undefined
}

async function writeMockOidcAuthPlugin(rootDir: string): Promise<string> {
  const pluginDir = path.join(rootDir, 'plugin-auth-oidc-test')
  await mkdir(path.join(pluginDir, 'dist'), { recursive: true })
  await writeFile(
    path.join(pluginDir, 'package.json'),
    JSON.stringify(
      {
        name: 'plugin-auth-oidc-test',
        version: '0.1.0',
        type: 'module',
        main: './dist/index.js',
      },
      null,
      2,
    ),
    'utf8',
  )
  await writeFile(
    path.join(pluginDir, 'cordisx.plugin.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        id: 'auth-oidc-test',
        name: 'plugin-auth-oidc-test',
        kind: 'auth-provider',
        authProvider: {
          contract: 'cordisx.auth-provider/v1',
          providerId: 'oidc-test',
          entry: './dist/index.js',
        },
      },
      null,
      2,
    ),
    'utf8',
  )
  await writeFile(
    path.join(pluginDir, 'dist', 'index.js'),
    `
export const cordisxAuthProvider = {
  contract: 'cordisx.auth-provider/v1',
  id: 'oidc-test',
  displayName: 'Acme OIDC',
  displayNameEn: 'Acme OIDC',
  protocol: 'oidc',
  badgeColor: '#0f766e',
  configFields: [
    {
      key: 'discoveryMode',
      label: '配置方式',
      labelEn: 'Discovery mode',
      type: 'select',
      defaultValue: 'issuer',
      options: [
        { value: 'issuer', label: '自动发现 (Issuer)', labelEn: 'Issuer discovery' },
        { value: 'manual', label: '手动端点', labelEn: 'Manual endpoints' },
      ],
    },
    {
      key: 'issuerUrl',
      label: 'Issuer URL',
      labelEn: 'Issuer URL',
      type: 'string',
      placeholder: 'https://id.acme.test',
      visibleWhen: { field: 'discoveryMode', equals: 'issuer' },
    },
    {
      key: 'tokenEndpoint',
      label: 'Token Endpoint',
      labelEn: 'Token Endpoint',
      type: 'string',
      placeholder: 'https://id.acme.test/oauth/token',
      visibleWhen: { field: 'discoveryMode', equals: 'manual' },
    },
    {
      key: 'clientSecret',
      label: 'Client Secret',
      labelEn: 'Client Secret',
      type: 'string',
      secret: true,
    },
    {
      key: 'jwksHint',
      label: 'JWKS 指纹提示',
      labelEn: 'JWKS Hint',
      type: 'string',
      readOnly: true,
      copyable: true,
      defaultValue: 'sha256:acme-oidc-v1',
    },
  ],
  isEnabled(config) {
    return config?.enabled === true
  },
  getStatus(config, hostCtx) {
    const ready = typeof config?.issuerUrl === 'string' && config.issuerUrl.trim().length > 0
    return {
      configured: ready,
      callbackUrl: hostCtx.callbackUrl,
      summary: ready ? 'Acme OIDC 已配置就绪' : '请填写 Issuer URL',
      summaryEn: ready ? 'Acme OIDC is ready' : 'Provide an Issuer URL',
    }
  },
  async createAuthorizationRequest({ config, hostCtx }) {
    const issuer = typeof config?.issuerUrl === 'string' ? config.issuerUrl.replace(/\\/+$/, '') : ''
    if (!issuer) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
    const url = new URL(issuer + '/authorize')
    url.searchParams.set('redirect_uri', hostCtx.callbackUrl)
    url.searchParams.set('state', 'oidc-state-123')
    return {
      redirectUrl: url.toString(),
      stateCookie: 'cordisx_auth_state_oidc_test=oidc-state-123; HttpOnly; SameSite=Lax; Path=/api/auth/providers/oidc-test; Max-Age=600',
    }
  },
  async handleCallback({ url }) {
    if (url.searchParams.get('state') !== 'oidc-state-123' || !url.searchParams.get('code')) {
      return { ok: false, errorCode: 'invalid_state' }
    }
    return {
      ok: true,
      identity: {
        providerId: 'oidc-test',
        subject: 'oidc-sub-42',
        displayName: 'OIDC Pilot',
        meta: { issuer: 'https://id.acme.test' },
      },
      clearCookies: ['cordisx_auth_state_oidc_test=; HttpOnly; SameSite=Lax; Path=/api/auth/providers/oidc-test; Max-Age=0'],
    }
  },
}
export default cordisxAuthProvider
`,
    'utf8',
  )
  return pluginDir
}

describe('Extensible Auth Provider Plugin Contract (cordisx.auth-provider/v1) & @cordisx/plugin-auth-feishu', () => {
  let homeDir: string
  let pluginTmpDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-auth-plugin-home-'))
    pluginTmpDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-auth-plugin-ext-'))
    await updateHomeConfigAtomic(() => createDefaultHomeConfig(), {
      env: { ...process.env, CORDISX_HOME: homeDir },
    })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
    await rm(pluginTmpDir, { recursive: true, force: true })
  })

  it('satisfies cordisx.auth-provider/v1 contract and discovers @cordisx/plugin-auth-feishu seamlessly with zero manual migration', async () => {
    const typedPlugin: AuthProviderPluginV1 = feishuPlugin
    expect(isAuthProviderPluginV1(typedPlugin)).toBe(true)
    expect(typedPlugin.contract).toBe(CORDISX_AUTH_PROVIDER_CONTRACT_V1)

    const loadedDirect = await loadAuthProviderPluginFromPath(
      path.resolve(import.meta.dirname, '../packages/plugin-auth-feishu'),
    )
    expect(loadedDirect.id).toBe('feishu')
    expect(loadedDirect.protocol).toBe('oauth2')

    // Existing 1.2.0 / gear dev config (no explicit plugin entry needed; discovered via bundled auth plugin loader)
    const config = parseHomeConfig({
      ...createDefaultHomeConfig(),
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      auth: {
        providers: {
          feishu: {
            enabled: true,
            useChannelFeishuApp: false,
            appId: 'cli_auto_discovered',
            appSecretEnv: 'AUTO_FEISHU_SECRET',
            bootstrapFirstAdmin: true,
          },
        },
      },
    })
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })

    const authProviderFetch = async (url: string): Promise<Response> => {
      if (url.endsWith('/open-apis/auth/v3/app_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, app_access_token: 'app-tok' }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/oidc/access_token')) {
        return new Response(JSON.stringify({ code: 0, data: { access_token: 'user-tok' } }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { open_id: 'ou_auto_1', name: 'Auto Feishu Admin', avatar_url: 'https://cdn.test/a.png' },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    // Notice: NO authProviderRegistry passed — Host dynamically discovers @cordisx/plugin-auth-feishu!
    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      ...(config.webAccess ? { webAccess: config.webAccess } : {}),
      authProviderFetch,
      env: { ...process.env, CORDISX_HOME: homeDir, AUTO_FEISHU_SECRET: 'secret-auto' },
    })

    try {
      const providersRes = await fetch(`${web.localOrigin}/api/auth/providers`)
      expect(providersRes.status).toBe(200)
      const body = await providersRes.json() as {
        providers: Array<{
          id: string
          displayName: string
          protocol: string
          badgeColor?: string
          enabled: boolean
          configured: boolean
          configFields?: Array<{ key: string; visibleWhen?: unknown }>
        }>
      }
      const feishu = body.providers.find(p => p.id === 'feishu')
      expect(feishu).toBeDefined()
      expect(feishu?.displayName).toBe('飞书')
      expect(feishu?.protocol).toBe('oauth2')
      expect(feishu?.badgeColor).toBe('#3370ff')
      expect(feishu?.enabled).toBe(true)
      expect(feishu?.configured).toBe(true)
      expect(feishu?.configFields?.find(f => f.key === 'appId')?.visibleWhen).toEqual({
        field: 'useChannelFeishuApp',
        equals: false,
      })

      // Complete full Feishu OAuth flow through discovered plugin
      const startRes = await fetch(`${web.localOrigin}/api/auth/providers/feishu/start`, { redirect: 'manual' })
      expect(startRes.status).toBe(303)
      const authorizeUrl = new URL(startRes.headers.get('location')!)
      expect(authorizeUrl.searchParams.get('app_id')).toBe('cli_auto_discovered')
      const state = authorizeUrl.searchParams.get('state')!
      const stateCookie = extractCookieValue(startRes.headers.getSetCookie(), 'cordisx_auth_state_feishu')!

      const cbRes = await fetch(`${web.localOrigin}/api/auth/providers/feishu/callback?code=c1&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: `cordisx_auth_state_feishu=${stateCookie}` },
      })
      expect(cbRes.status).toBe(303)
      expect(cbRes.headers.get('location')).toBe('/')
      expect(extractCookieValue(cbRes.headers.getSetCookie(), 'cordisx_auth_session')).toMatch(/^[a-f0-9]{64}$/u)
    } finally {
      await web.close()
    }
  })

  it('allows disabling bundled auth-feishu via HomeConfig.plugins without Host edits', async () => {
    await updateHomeConfigAtomic(
      current => ({
        ...current,
        plugins: [
          ...current.plugins,
          { id: 'auth-feishu', entry: 'cordisx:auth-feishu', enabled: false },
        ],
      }),
      { env: { ...process.env, CORDISX_HOME: homeDir } },
    )
    const registry = new ManagerAuthProviderRegistry()
    const loaded = await discoverAndRegisterAuthProviders({
      registry,
      homeDir,
      includeBundled: true,
    })
    expect(loaded.some(item => item.providerId === 'feishu')).toBe(false)
    expect(registry.get('feishu')).toBeUndefined()
  })

  it('dynamically loads a third-party OIDC plugin, renders its /login button, completes callback, and renders SchemaForm fields with visibleWhen', async () => {
    await writeMockOidcAuthPlugin(pluginTmpDir)
    const config = parseHomeConfig({
      ...createDefaultHomeConfig(),
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      auth: {
        providers: {
          'oidc-test': {
            enabled: true,
            discoveryMode: 'issuer',
            issuerUrl: 'https://id.acme.test',
            clientSecret: 'top-secret',
            bootstrapFirstAdmin: true,
          },
        },
      },
    })
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })

    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      ...(config.webAccess ? { webAccess: config.webAccess } : {}),
      authProviderPluginDirs: [pluginTmpDir],
      env: { ...process.env, CORDISX_HOME: homeDir },
    })

    try {
      // 1. /api/auth/providers dynamically includes BOTH bundled Feishu and third-party oidc-test
      const providersRes = await fetch(`${web.localOrigin}/api/auth/providers`)
      expect(providersRes.status).toBe(200)
      const providersPayload = await providersRes.json() as {
        providers: Array<{
          id: string
          displayName: string
          protocol: string
          badgeColor?: string
          enabled: boolean
          configured: boolean
          callbackUrl?: string
          configFields?: unknown[]
        }>
      }
      const oidc = providersPayload.providers.find(p => p.id === 'oidc-test')
      expect(oidc).toBeDefined()
      expect(oidc?.displayName).toBe('Acme OIDC')
      expect(oidc?.protocol).toBe('oidc')
      expect(oidc?.badgeColor).toBe('#0f766e')
      expect(oidc?.configured).toBe(true)

      // 2. /login dynamically renders Acme OIDC button with zero Host code edits
      const loginRes = await fetch(`${web.localOrigin}/login`)
      expect(loginRes.status).toBe(200)
      const loginHtml = await loginRes.text()
      expect(loginHtml).toContain('data-auth-provider-button="oidc-test"')
      expect(loginHtml).toContain('data-auth-provider-color="#0f766e"')
      expect(loginHtml).toContain('使用 Acme OIDC 登录 / 注册')

      // 3. Complete OIDC start + callback flow
      const startRes = await fetch(`${web.localOrigin}/api/auth/providers/oidc-test/start`, { redirect: 'manual' })
      expect(startRes.status).toBe(303)
      const authorizeLoc = new URL(startRes.headers.get('location')!)
      expect(authorizeLoc.origin).toBe('https://id.acme.test')
      expect(authorizeLoc.pathname).toBe('/authorize')

      const cbRes = await fetch(
        `${web.localOrigin}/api/auth/providers/oidc-test/callback?code=ok&state=oidc-state-123`,
        { redirect: 'manual' },
      )
      expect(cbRes.status).toBe(303)
      expect(cbRes.headers.get('location')).toBe('/')
      const adminToken = extractCookieValue(cbRes.headers.getSetCookie(), 'cordisx_auth_session')!
      expect(adminToken).toMatch(/^[a-f0-9]{64}$/u)

      // 4. Fetch /api/auth/settings as authenticated admin and verify AccountsPage SchemaForm renders oidc-test + visibleWhen!
      const settingsRes = await fetch(`${web.localOrigin}/api/auth/settings`, {
        headers: { cookie: `cordisx_auth_session=${adminToken}` },
      })
      expect(settingsRes.status).toBe(200)
      const settingsJson = await settingsRes.json()

      const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
        url: `${web.localOrigin}/manager/accounts`,
      })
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
      const fetchMock = vi.fn(async (input: string) => {
        if (input === '/api/auth/settings') return new Response(JSON.stringify(settingsJson), { status: 200 })
        if (input === '/api/accounts') return new Response(JSON.stringify({ accounts: [] }), { status: 200 })
        if (input === '/api/shares') return new Response(JSON.stringify({ shares: [] }), { status: 200 })
        return new Response('{}', { status: 404 })
      })
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        HTMLElement: dom.window.HTMLElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
        MutationObserver: dom.window.MutationObserver,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0),
        cancelAnimationFrame: (id: number) => dom.window.clearTimeout(id),
        fetch: fetchMock,
        IS_REACT_ACT_ENVIRONMENT: true,
      })
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { clipboard: undefined, userAgent: dom.window.navigator.userAgent },
      })

      const { AccountsPage } = await import('../packages/cli/src/renderer/manager/pages/AccountsPage.js')
      const container = dom.window.document.getElementById('root')!
      const root = createRoot(container)
      try {
        await act(async () => {
          root.render(<AccountsPage locale="zh-CN" />)
        })
        await act(async () => {
          await Promise.resolve()
        })

        // Acme OIDC provider group renders automatically in SchemaForm
        expect(container.querySelector('[data-schema-form-group="provider-oidc-test"]')).not.toBeNull()
        // visibleWhen: discoveryMode === 'issuer' -> issuerUrl visible, tokenEndpoint hidden!
        expect(container.querySelector('[data-config-path="providers.oidc-test.issuerUrl"]')).not.toBeNull()
        expect(container.querySelector('[data-config-path="providers.oidc-test.tokenEndpoint"]')).toBeNull()
        // secret field renders password input, copyable readOnly field renders copy button
        const secretInput = container.querySelector<HTMLInputElement>(
          '[data-config-path="providers.oidc-test.clientSecret"] input',
        )
        expect(secretInput?.type).toBe('password')
        expect(
          container.querySelector('[data-config-path="providers.oidc-test.jwksHint"] .cxf-copyable-input-btn'),
        ).not.toBeNull()
      } finally {
        await act(async () => root.unmount())
        for (const [key, descriptor] of saved) {
          if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
          else Object.defineProperty(globalThis, key, descriptor)
        }
        dom.window.close()
      }
    } finally {
      await web.close()
    }
  })

  it('contains zero hardcoded Feishu-specific logic in Host auth controller, routes, loader, or host context', async () => {
    const hostAuthFiles = [
      'packages/cli/src/auth-provider-contract.ts',
      'packages/cli/src/cli/manager-auth-providers.ts',
      'packages/cli/src/cli/manager-auth-plugin-loader.ts',
      'packages/cli/src/cli/manager-auth-host-context.ts',
      'packages/cli/src/cli/manager-web-auth-controller.ts',
      'packages/cli/src/cli/manager-web-auth-routes.ts',
      'packages/cli/src/cli/manager-web-login-page.ts',
    ]
    const repoRoot = path.resolve(import.meta.dirname, '..')
    for (const rel of hostAuthFiles) {
      const content = await readFile(path.join(repoRoot, rel), 'utf8')
      expect(content, `${rel} must not contain hardcoded Feishu/Lark references`).not.toMatch(/feishu|lark/iu)
    }
  })
})
