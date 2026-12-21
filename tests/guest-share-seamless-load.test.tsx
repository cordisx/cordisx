import { webcrypto } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { createManagerWebAuthController } from '../packages/cli/src/cli/manager-web-auth-controller.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import {
  createManagerWebCookieNames,
  deriveCookieScopeSuffix,
  sanitizeAuthNextPath,
} from '../packages/cli/src/cli/manager-web-auth-routes.js'
import { readManagerAddress } from '../packages/cli/src/independent-manager/manager-document-address.js'
import { startStandaloneManager } from '../packages/cli/src/independent-manager/standalone-client.js'
import {
  publishSessionPrincipal,
  readEmbeddedSessionPrincipal,
} from '../packages/cli/src/independent-manager/standalone-session-principal.js'
import { createStandaloneStartup } from '../packages/cli/src/independent-manager/standalone-startup.js'
import type { ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { AccountMenu } from '../packages/cli/src/renderer/manager/components/AccountMenu.js'
import { useGuestReadOnlySession } from '../packages/cli/src/renderer/manager/hooks/useGuestReadOnlySession.js'
import { useManagerRouter } from '../packages/cli/src/renderer/manager/hooks/useManagerRouter.js'
import { installStandaloneManager } from '../packages/cli/src/renderer/manager/install-standalone.js'
import { managerAddress } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import { managerModel, reactManagerFixture } from './helpers/react-manager.js'
import { activation, origin, rendererId, sessionToken } from './fixtures/standalone-manager-client.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  AnimatedBrandMark: () => <span />,
  BrandMark: () => <span />,
  createBrandMarkElement: (document: Document) => document.createElement('span'),
}))
vi.mock('../packages/cli/src/renderer/host-ui/HostIcon.js', () => ({ HostIcon: () => <span /> }))
vi.mock('../packages/cli/src/renderer/host-ui/HostBrandIcon.js', () => ({ HostBrandIcon: () => <span /> }))

const globals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}
afterEach(() => Object.assign(globalThis, globals))

const GUEST_SHARE_ID = 'bBecH_qYgPSAk2K9lRnzhA'
const GUEST_PRINCIPAL = {
  mode: 'guest-readonly' as const,
  canManageShares: false,
  shareId: GUEST_SHARE_ID,
  scope: {
    providerId: 'fm-aiden',
    remoteSessionId: 'sess-guest-1',
    allowLiveStream: true,
  },
}

function attachDomGlobals(dom: JSDOM): void {
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
}

describe('guest share seamless loading & host routing', () => {
  it('renders clean guest skeleton when embedded principal is published before startup (zero settings, zero AccountMenu, zero /api/auth/me)', async () => {
    const dom = new JSDOM(
      `<!doctype html><html lang="zh-CN"><head><script id="cordisx-session-principal" type="application/json">${
        JSON.stringify(GUEST_PRINCIPAL)
      }</script></head><body></body></html>`,
      { url: `${origin}/share/${GUEST_SHARE_ID}` },
    )
    const fetchMock = vi.fn(async () => new Response('{}', { status: 403 }))
    Object.defineProperty(dom.window, 'fetch', { value: fetchMock, configurable: true })
    attachDomGlobals(dom)

    const embedded = readEmbeddedSessionPrincipal(dom.window as unknown as Window)
    expect(embedded).toEqual(GUEST_PRINCIPAL)
    publishSessionPrincipal(dom.window as unknown as Window, embedded)

    let startup: ReturnType<typeof createStandaloneStartup> | undefined
    try {
      await act(async () => {
        startup = createStandaloneStartup(dom.window.document)
      })
      const doc = dom.window.document
      expect(doc.querySelector('[data-manager-starting-guest="true"]')).not.toBeNull()
      expect(doc.querySelector('.cxr-sidebar')).toBeNull()
      expect(doc.querySelector('.cxr-standalone-settings')).toBeNull()
      expect(doc.querySelector('.cxr-header')).toBeNull()
      expect(doc.querySelector('[data-standalone-account-trigger]')).toBeNull()
      expect(doc.body.textContent ?? '').not.toContain('无法加载此页面')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      await act(async () => startup?.dispose())
      dom.window.close()
    }
  })

  it('never fetches /api/auth/me when AccountMenu mounts under guest-readonly principal', async () => {
    const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
      url: `${origin}/share/${GUEST_SHARE_ID}`,
    })
    const fetchMock = vi.fn(async () => new Response('{}', { status: 403 }))
    Object.defineProperty(dom.window, 'fetch', { value: fetchMock, configurable: true })
    publishSessionPrincipal(dom.window as unknown as Window, GUEST_PRINCIPAL)
    attachDomGlobals(dom)

    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => {
        root.render(
          <AccountMenu
            compact={false}
            surface="standalone"
            zh={true}
            railExpanded={false}
            onNavigateAccounts={() => {}}
          />,
        )
        await Promise.resolve()
      })
      expect(dom.window.document.getElementById('root')?.innerHTML).toBe('')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('recognizes /share/:shareId natively and never routes to unavailable or calls pushState(/manager/unavailable)', async () => {
    const sharePath = `/share/${GUEST_SHARE_ID}`
    const parsed = readManagerAddress(sharePath)
    expect(parsed).toEqual({ kind: 'guest-share', shareId: GUEST_SHARE_ID })

    const emptySnapshot = {
      localization: { locale: 'zh-CN' },
      plugins: [],
      navigation: { routes: [], pages: [], outlets: [] },
      settingsNavigationItems: [],
    } as unknown as ManagerSnapshot
    expect(managerAddress(parsed!, emptySnapshot)).toBe(sharePath)

    const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
      url: `${origin}${sharePath}`,
    })
    attachDomGlobals(dom)
    const pushSpy = vi.spyOn(dom.window.history, 'pushState')
    const replaceSpy = vi.spyOn(dom.window.history, 'replaceState')

    let capturedRouter: ReturnType<typeof useManagerRouter> | undefined
    function Probe() {
      const router = useManagerRouter(
        undefined,
        dom.window.sessionStorage,
        dom.window as unknown as Window,
        emptySnapshot,
      )
      capturedRouter = router
      return <span data-route-kind={router.route.kind} />
    }

    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => {
        root.render(<Probe />)
      })
      expect(capturedRouter?.route).toEqual({ kind: 'guest-share', shareId: GUEST_SHARE_ID })
      await act(async () => {
        capturedRouter?.navigate({ kind: 'guest-share', shareId: GUEST_SHARE_ID })
      })
      expect(pushSpy).not.toHaveBeenCalled()
      expect(dom.window.location.pathname).toBe(sharePath)
      for (const call of replaceSpy.mock.calls) {
        expect(call[2]).not.toBe('/manager/unavailable')
      }
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('injects modulepreload links and inline theme background into /share/:shareId HTML documents', async () => {
    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'cx-guest-share-html-'))
    const preloadUrls = [
      `/api/renderer/bundle/${'a'.repeat(64)}.js`,
      `/api/renderer/host/${'b'.repeat(64)}/host-main.js`,
    ]
    const guestSessionToken = 'c'.repeat(64)
    try {
      const htmlUrl = pathToFileURL(path.resolve('packages/cli/assets/manager/manager-standalone.html'))
      const mintedSessions = new Map<
        string,
        { readonly principal: import('../packages/cli/src/cli/manager-auth-principal.js').ManagerPrincipal }
      >()
      const controller = createManagerWebAuthController({
        homeDir: tempHome,
        profileId: 'default',
        getPublicOrigin: () => origin,
        htmlUrls: [htmlUrl],
        getModulePreloadUrls: () => preloadUrls,
        mintSessionWithPrincipal: async principal => {
          mintedSessions.set(guestSessionToken, { principal })
          return { token: guestSessionToken }
        },
        getSessionByToken: token => mintedSessions.get(token),
        retireSession: async () => true,
        retireSessionsWhere: async () => {},
      })

      const ownerPrincipal = {
        kind: 'owner' as const,
        accountId: 'local-owner',
        role: 'admin' as const,
        displayName: 'Owner',
      }
      const createShareReq = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        [Symbol.asyncIterator]: async function*() {
          yield Buffer.from(JSON.stringify({
            providerId: 'fm-aiden',
            remoteSessionId: 'sess-guest-1',
            allowLiveStream: true,
          }))
        },
      } as unknown as IncomingMessage
      let createdStatus = 0
      let createdBody = ''
      const createShareRes = {
        setHeader: () => {},
        writeHead: (status: number) => {
          createdStatus = status
        },
        end: (chunk?: string | Buffer) => {
          createdBody = chunk ? chunk.toString('utf8') : ''
        },
      } as unknown as ServerResponse
      const handledCreate = await controller.handleAuthenticatedRoutes({
        request: createShareReq,
        response: createShareRes,
        url: new URL(`${origin}/api/shares`),
        requestOrigin: origin,
        principal: ownerPrincipal,
      })
      expect(handledCreate).toBe(true)
      expect(createdStatus).toBe(201)
      const created = JSON.parse(createdBody) as { readonly share: { readonly shareId: string }; readonly url: string }
      const shareTokenUrl = new URL(created.url)

      // Exchange /s/:token -> 303 /share/:shareId + Set-Cookie
      let redirectStatus = 0
      const redirectHeaders = new Map<string, string | string[]>()
      const redirectRes = {
        getHeader: (name: string) => redirectHeaders.get(name.toLowerCase()),
        setHeader: (name: string, value: string | string[]) => redirectHeaders.set(name.toLowerCase(), value),
        writeHead: (status: number, headers?: Record<string, string | string[]>) => {
          redirectStatus = status
          if (headers) {
            for (const [k, v] of Object.entries(headers)) redirectHeaders.set(k.toLowerCase(), v)
          }
        },
        end: () => {},
      } as unknown as ServerResponse
      await controller.handlePublicRoutes({
        request: { method: 'GET', headers: {} } as unknown as IncomingMessage,
        response: redirectRes,
        url: shareTokenUrl,
        requestOrigin: origin,
      })
      expect(redirectStatus).toBe(303)
      const setCookie = redirectHeaders.get('set-cookie')
      const cookieList = Array.isArray(setCookie) ? setCookie : [String(setCookie ?? '')]
      const cookieNames = controller.getCookieNames()
      expect(cookieList.some(c => c.startsWith(`${cookieNames.shareSession}=`))).toBe(true)
      expect(cookieList.some(c => c.startsWith(`${cookieNames.authSession}=`))).toBe(false)
      expect(cookieList.some(c => c.startsWith(`${cookieNames.authKeyring}=`))).toBe(false)
      const cookieHeader = cookieList.map(c => c.split(';')[0]).join('; ')

      // Request /share/:shareId with guest cookie
      let docStatus = 0
      let docHtml = ''
      const docRes = {
        setHeader: () => {},
        writeHead: (status: number) => {
          docStatus = status
        },
        end: (chunk?: string | Buffer) => {
          docHtml = chunk ? chunk.toString('utf8') : ''
        },
      } as unknown as ServerResponse
      const handledDoc = await controller.handlePublicRoutes({
        request: { method: 'GET', headers: { cookie: cookieHeader } } as unknown as IncomingMessage,
        response: docRes,
        url: new URL(`${origin}/share/${created.share.shareId}`),
        requestOrigin: origin,
      })
      expect(handledDoc).toBe(true)
      expect(docStatus).toBe(200)
      expect(docHtml).toContain('<script id="cordisx-session-principal" type="application/json">')
      expect(docHtml).toContain(`<link rel="modulepreload" href="${preloadUrls[0]}">`)
      expect(docHtml).toContain(`<link rel="modulepreload" href="${preloadUrls[1]}">`)
      expect(docHtml).toContain('prefers-color-scheme: dark')
      expect(docHtml).toContain('#17191d')
    } finally {
      await rm(tempHome, { recursive: true, force: true })
    }
  })

  it('skips /api/dev/revision, /api/renderer/poll, and duplicate /api/renderer/session for guest-readonly tabs', async () => {
    const dom = new JSDOM(
      `<!doctype html><head><script id="cordisx-session-principal" type="application/json">${
        JSON.stringify(GUEST_PRINCIPAL)
      }</script></head><body></body>`,
      { url: `${origin}/share/${GUEST_SHARE_ID}` },
    )
    Object.defineProperty(dom.window, 'crypto', { value: webcrypto, configurable: true })
    Object.defineProperty(dom.window, 'isSecureContext', { value: false, configurable: true })
    Object.defineProperty(dom.window.navigator, 'serviceWorker', { value: undefined, configurable: true })

    const calls: string[] = []
    const fetchMock = vi.fn(async (input: string) => {
      calls.push(input)
      if (input === '/api/session') {
        return new Response(JSON.stringify({ token: sessionToken }), { status: 200 })
      }
      if (input === '/api/renderer/open') {
        return new Response(
          JSON.stringify({
            status: 'ok',
            rendererId,
            generation: 'owner-gen-1',
            profileId: 'default',
            channels: ['plugin-management'],
            commands: true,
            principal: GUEST_PRINCIPAL,
            bootstrap: {
              status: 'ok',
              bundleUrl: '/api/renderer/bundle.js',
              initialGraphs: [],
            },
          }),
          { status: 200 },
        )
      }
      if (input === '/api/renderer/session') {
        return new Response(
          JSON.stringify({ current: true, rendererId, generation: 'owner-gen-1' }),
          { status: 200 },
        )
      }
      if (input === '/api/renderer/admit') {
        return new Response(JSON.stringify({ admitted: true }), { status: 200 })
      }
      if (input === '/api/renderer/close') {
        return new Response(JSON.stringify({ closed: true }), { status: 200 })
      }
      throw new Error(`Unexpected guest request: ${input}`)
    })
    Object.defineProperty(dom.window, 'fetch', { value: fetchMock, configurable: true })

    const runtime = {
      activePluginGeneration: () => activation(),
      pluginRegistryEpoch: () => 0,
      stagePluginGeneration: vi.fn(),
      commitPluginGeneration: vi.fn(),
      rollbackPluginGeneration: vi.fn(),
      retirePluginGeneration: vi.fn(),
      dispose: vi.fn(),
    }
    const manager = startStandaloneManager({
      window: dom.window as unknown as Window,
      importBundle: async () => ({
        startStandaloneManagerComposition: async () => {
          ;(dom.window as unknown as Record<string, unknown>).__cordisxRuntime = runtime
          ;(dom.window as unknown as Record<string, unknown>).__cordisxPluginGenerationResourcesV1 = {
            stage: vi.fn(),
            publish: vi.fn(),
            retire: vi.fn(),
            dispose: vi.fn(),
          }
          return runtime as never
        },
      }),
    })
    try {
      expect(await manager.ready).toBe(true)
      expect(calls).not.toContain('/api/dev/revision')
      expect(calls).not.toContain('/api/renderer/poll')
      expect(calls.filter(path => path === '/api/renderer/session')).toHaveLength(1)
      expect(calls.filter(path => path === '/api/renderer/admit')).toHaveLength(1)
    } finally {
      await manager.close()
      dom.window.close()
    }
  })

  it('reuses existing #cordisx-manager-startup-style link without fetching /manager-host.css a second time', async () => {
    const fixture = reactManagerFixture()
    const startupLink = fixture.document.createElement('link')
    startupLink.id = 'cordisx-manager-startup-style'
    startupLink.rel = 'stylesheet'
    startupLink.href = '/manager-host.css'
    fixture.document.head.append(startupLink)
    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installStandaloneManager(fixture.document, managerModel(), {
          standaloneStyleHref: '/manager-host.css',
        })
      })
      const links = [...fixture.document.querySelectorAll('link[rel="stylesheet"]')]
      expect(links).toHaveLength(1)
      expect(links[0]?.id).toBe('cordisx-manager-startup-style')
      expect(fixture.document.getElementById('cordisx-react-manager-style')).toBeNull()
    } finally {
      await act(async () => dispose?.())
      expect(fixture.document.getElementById('cordisx-manager-startup-style')).not.toBeNull()
      startupLink.remove()
      await fixture.dispose()
    }
  })

  it('sanitizes auth next paths and handles /api/auth/continue + /login + OAuth callback next preservation', async () => {
    const safeTarget =
      '/manager/app/conversations%3Aopen-web/web-chat-session?p.providerId=%22fm-aiden%22&p.sessionId=%22sess-1%22'
    expect(sanitizeAuthNextPath(safeTarget)).toBe(safeTarget)
    expect(sanitizeAuthNextPath('https://evil.com/phish')).toBe('/')
    expect(sanitizeAuthNextPath('//evil.com/phish')).toBe('/')
    expect(sanitizeAuthNextPath('/\\evil.com')).toBe('/')
    expect(sanitizeAuthNextPath('/ok\r\nSet-Cookie: bad=1')).toBe('/')
    expect(sanitizeAuthNextPath('javascript:alert(1)')).toBe('/')
    expect(sanitizeAuthNextPath('')).toBe('/')

    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'cx-auth-continue-test-'))
    const ownerToken = 'd'.repeat(64)
    const guestToken = 'e'.repeat(64)
    const newOAuthToken = 'f'.repeat(64)
    try {
      const registry = new AuthProviderRegistry()
      registry.register({
        id: 'mock-oauth',
        label: 'Mock SSO',
        kind: 'oauth2',
        isEnabled: () => true,
        buildAuthorizeRedirect: async () => ({
          redirectUrl: 'https://sso.example.test/authorize?state=st1',
          stateCookie:
            'cordisx_oauth_state=st1; HttpOnly; SameSite=Lax; Path=/api/auth/providers/mock-oauth; Max-Age=600',
        }),
        handleCallback: async () => ({
          ok: true,
          identity: {
            providerId: 'mock-oauth',
            subject: 'sub-alice',
            displayName: 'Alice',
          },
          clearCookies: [
            'cordisx_oauth_state=; HttpOnly; SameSite=Lax; Path=/api/auth/providers/mock-oauth; Max-Age=0',
          ],
        }),
      })
      const sessions = new Map<
        string,
        { readonly principal: import('../packages/cli/src/cli/manager-auth-principal.js').ManagerPrincipal }
      >()
      sessions.set(ownerToken, {
        principal: { kind: 'owner', accountId: 'local-owner', role: 'admin', displayName: 'Owner' },
      })
      sessions.set(guestToken, {
        principal: {
          kind: 'guest',
          shareId: GUEST_SHARE_ID,
          role: 'viewer',
          scope: { kind: 'session', providerId: 'fm-aiden', remoteSessionId: 'sess-1', allowLiveStream: true },
        },
      })
      const htmlUrl = pathToFileURL(path.resolve('packages/cli/assets/manager/manager-standalone.html'))
      const controller = createManagerWebAuthController({
        homeDir: tempHome,
        profileId: 'default',
        getPublicOrigin: () => origin,
        authProviderRegistry: registry,
        htmlUrls: [htmlUrl],
        mintSessionWithPrincipal: async principal => {
          sessions.set(newOAuthToken, { principal })
          return { token: newOAuthToken }
        },
        getSessionByToken: token => sessions.get(token),
        retireSession: async () => true,
        retireSessionsWhere: async () => {},
      })
      await controller.accountStore?.upsertExternalLogin({
        providerId: 'mock-oauth',
        subject: 'sub-alice',
        displayName: 'Alice',
        bootstrapFirstAdmin: true,
      })

      const callPublic = async (pathnameWithQuery: string, cookie?: string, remoteAddress = '10.37.51.10') => {
        let status = 0
        let body = ''
        const headers = new Map<string, string | string[]>()
        const res = {
          getHeader: (name: string) => headers.get(name.toLowerCase()),
          setHeader: (name: string, value: string | string[]) => headers.set(name.toLowerCase(), value),
          writeHead: (code: number, h?: Record<string, string | string[]>) => {
            status = code
            if (h) {
              for (const [k, v] of Object.entries(h)) headers.set(k.toLowerCase(), v)
            }
          },
          end: (chunk?: string | Buffer) => {
            body = chunk ? chunk.toString('utf8') : ''
          },
        } as unknown as ServerResponse
        const req = {
          method: 'GET',
          headers: cookie ? { cookie } : {},
          socket: { remoteAddress },
        } as unknown as IncomingMessage
        const handled = await controller.handlePublicRoutes({
          request: req,
          response: res,
          url: new URL(`${origin}${pathnameWithQuery}`),
          requestOrigin: origin,
        })
        const rawSetCookie = headers.get('set-cookie')
        const setCookies = Array.isArray(rawSetCookie)
          ? rawSetCookie
          : typeof rawSetCookie === 'string'
          ? [rawSetCookie]
          : []
        return { handled, status, location: headers.get('location') as string | undefined, setCookies, body }
      }

      const cookieNames = controller.getCookieNames()
      // 1. Logged-in user clicking /api/auth/continue?next=... goes directly to next, clears renderer cookie, and preserves cordisx_share_session for Browser Back.
      const loggedInContinue = await callPublic(
        `/api/auth/continue?next=${encodeURIComponent(safeTarget)}`,
        `${cookieNames.authSession}=${ownerToken}; ${cookieNames.shareSession}=${guestToken}`,
      )
      expect(loggedInContinue.handled).toBe(true)
      expect(loggedInContinue.status).toBe(303)
      expect(loggedInContinue.location).toBe(safeTarget)
      expect(loggedInContinue.setCookies.some(c => c.startsWith(`${cookieNames.shareSession}=`))).toBe(false)
      expect(
        loggedInContinue.setCookies.some(c =>
          c.startsWith(`${cookieNames.rendererSession}=;`) && c.includes('Max-Age=0')
        ),
      ).toBe(true)
      expect(loggedInContinue.setCookies.some(c => c.startsWith(`${cookieNames.authSession}=`))).toBe(false)
      expect(loggedInContinue.setCookies.some(c => c.startsWith(`${cookieNames.authKeyring}=`))).toBe(false)

      // 2. Open-redirect rejected for logged-in user -> falls back to '/'.
      const evilLoggedIn = await callPublic(
        `/api/auth/continue?next=${encodeURIComponent('https://evil.com')}`,
        `${cookieNames.authSession}=${ownerToken}`,
      )
      expect(evilLoggedIn.status).toBe(303)
      expect(evilLoggedIn.location).toBe('/')

      // 3. Anonymous guest on LAN clicking /api/auth/continue?next=... -> /login?next=... preserving share cookie for Browser Back.
      const anonContinue = await callPublic(
        `/api/auth/continue?next=${encodeURIComponent(safeTarget)}`,
        `${cookieNames.shareSession}=${guestToken}`,
      )
      expect(anonContinue.status).toBe(303)
      expect(anonContinue.location).toBe(`/login?next=${encodeURIComponent(safeTarget)}`)
      expect(anonContinue.setCookies.some(c => c.startsWith(`${cookieNames.shareSession}=`))).toBe(false)

      // 4. Anonymous guest with open-redirect //evil.com -> /login (no next).
      const anonEvil = await callPublic(
        `/api/auth/continue?next=${encodeURIComponent('//evil.com')}`,
        `${cookieNames.shareSession}=${guestToken}`,
      )
      expect(anonEvil.status).toBe(303)
      expect(anonEvil.location).toBe('/login')

      // 5. /login?next=... forwards next into provider start link.
      const loginPage = await callPublic(anonContinue.location!)
      expect(loginPage.status).toBe(200)
      expect(loginPage.body).toContain(
        `/api/auth/providers/mock-oauth/start?next=${encodeURIComponent(safeTarget)}`,
      )

      // 6. /api/auth/providers/mock-oauth/start?next=... stores next in HttpOnly cookie.
      const startRes = await callPublic(
        `/api/auth/providers/mock-oauth/start?next=${encodeURIComponent(safeTarget)}`,
      )
      expect(startRes.status).toBe(303)
      const nextCookie = startRes.setCookies.find(c => c.startsWith(`${cookieNames.authNext}=`))
      expect(nextCookie).toBeDefined()
      expect(nextCookie).toContain('HttpOnly')

      // 7. OAuth callback with active account redirects directly to preserved safeTarget!
      const cbRes = await callPublic(
        '/api/auth/providers/mock-oauth/callback?code=ok&state=st1',
        nextCookie!.split(';')[0],
      )
      expect(cbRes.status).toBe(303)
      expect(cbRes.location).toBe(safeTarget)
      expect(cbRes.setCookies.some(c => c.startsWith(`${cookieNames.authNext}=;`) && c.includes('Max-Age=0'))).toBe(
        true,
      )
      expect(cbRes.setCookies.some(c => c.startsWith(`${cookieNames.authSession}=${newOAuthToken}`))).toBe(true)
    } finally {
      await rm(tempHome, { recursive: true, force: true })
    }
  })

  it('serves 200 SPA HTML on /manager/app/... for both logged-in skip-login and anonymous OAuth continue flows (never 404)', async () => {
    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'cx-continue-e2e-'))
    await writeFile(
      path.join(tempHome, 'config.json'),
      JSON.stringify({
        ...createDefaultHomeConfig(),
        auth: {
          providers: {
            'mock-sso': { enabled: true, bootstrapFirstAdmin: true, allowSelfRegistration: true },
          },
        },
      }),
      'utf8',
    )
    const registry = new AuthProviderRegistry()
    registry.register({
      id: 'mock-sso',
      label: 'Mock SSO',
      kind: 'oauth2',
      isEnabled: () => true,
      buildAuthorizeRedirect: async () => ({
        redirectUrl: 'https://sso.example.test/authorize?state=e2e-state',
        stateCookie:
          'cordisx_oauth_state=e2e-state; HttpOnly; SameSite=Lax; Path=/api/auth/providers/mock-sso; Max-Age=600',
      }),
      handleCallback: async (_req, url) => ({
        ok: true,
        identity: {
          providerId: 'mock-sso',
          subject: url.searchParams.get('subject') ?? 'sub-guest-login',
          displayName: 'E2E User',
        },
        clearCookies: [
          'cordisx_oauth_state=; HttpOnly; SameSite=Lax; Path=/api/auth/providers/mock-sso; Max-Age=0',
        ],
      }),
    })
    const owner = {
      appId: 'codex',
      profileId: 'continue-e2e',
      generation: 'owner-1',
      isCurrent: async () => true,
      request: async () => ({ status: 'unavailable' }),
    } as unknown as Parameters<typeof startManagerWeb>[0]
    const web = await startManagerWeb(owner, {
      homeDir: tempHome,
      authProviderRegistry: registry,
      webAccess: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: 0,
      },
    })
    const mergeCookies = (jar: Map<string, string>, setCookies: readonly string[]) => {
      for (const raw of setCookies) {
        const [pair = '', ...attrs] = raw.split(';')
        const eq = pair.indexOf('=')
        if (eq <= 0) continue
        const name = pair.slice(0, eq).trim()
        const value = pair.slice(eq + 1).trim()
        const maxAgeZero = attrs.some(a => a.trim().toLowerCase() === 'max-age=0')
        if (maxAgeZero || value === '') jar.delete(name)
        else jar.set(name, value)
      }
    }
    const formatJar = (jar: Map<string, string>) => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    const e2eCookieNames = createManagerWebCookieNames(
      deriveCookieScopeSuffix({ homeDir: tempHome, profileId: 'continue-e2e' }),
    )
    try {
      const publicBase = web.publicListenerOrigin!
      // Bootstrap first active admin account via OAuth callback on public listener
      const loggedInJar = new Map<string, string>()
      const bootStart = await fetch(`${publicBase}/api/auth/providers/mock-sso/start`, { redirect: 'manual' })
      mergeCookies(loggedInJar, bootStart.headers.getSetCookie())
      const bootCb = await fetch(`${publicBase}/api/auth/providers/mock-sso/callback?code=1&subject=sub-owner`, {
        redirect: 'manual',
        headers: { cookie: formatJar(loggedInJar) },
      })
      expect(bootCb.status).toBe(303)
      mergeCookies(loggedInJar, bootCb.headers.getSetCookie())
      expect(loggedInJar.has(e2eCookieNames.authSession)).toBe(true)

      // Create an anonymous share link as the logged-in admin
      const shareCreateRes = await fetch(`${publicBase}/api/shares`, {
        method: 'POST',
        headers: {
          origin: publicBase,
          cookie: formatJar(loggedInJar),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          providerId: 'fm-aiden',
          remoteSessionId: 'sess-e2e-1',
          allowLiveStream: true,
        }),
      })
      expect(shareCreateRes.status).toBe(201)
      const createdShare = await shareCreateRes.json() as { readonly url: string }
      const sharePath = new URL(createdShare.url).pathname
      const targetAppPath =
        '/manager/app/conversations%3Aopen-web/web-chat-session?p.providerId=%22fm-aiden%22&p.sessionId=%22sess-e2e-1%22'

      // Flow A: Logged-in user opens /s/:token -> /share/:shareId -> reloading /share/:shareId stays in guest-readonly mode -> /api/auth/continue?next=/manager/app/... -> 303 directly to /manager/app/... -> 200 HTML!
      const redeemLoggedIn = await fetch(`${publicBase}${sharePath}`, {
        redirect: 'manual',
        headers: { cookie: formatJar(loggedInJar) },
      })
      expect(redeemLoggedIn.status).toBe(303)
      const shareViewPath = redeemLoggedIn.headers.get('location')!
      expect(shareViewPath).toMatch(/^\/share\//u)
      mergeCookies(loggedInJar, redeemLoggedIn.headers.getSetCookie())
      expect(loggedInJar.has(e2eCookieNames.authSession)).toBe(true)
      expect(loggedInJar.has(e2eCookieNames.shareSession)).toBe(true)

      const reloadShareLoggedIn = await fetch(`${publicBase}${shareViewPath}`, {
        redirect: 'manual',
        headers: { cookie: formatJar(loggedInJar) },
      })
      expect(reloadShareLoggedIn.status).toBe(200)
      expect(await reloadShareLoggedIn.text()).toContain('"mode":"guest-readonly"')

      const continueLoggedIn = await fetch(
        `${publicBase}/api/auth/continue?next=${encodeURIComponent(targetAppPath)}`,
        {
          redirect: 'manual',
          headers: { cookie: formatJar(loggedInJar) },
        },
      )
      expect(continueLoggedIn.status).toBe(303)
      expect(continueLoggedIn.headers.get('location')).toBe(targetAppPath)
      mergeCookies(loggedInJar, continueLoggedIn.headers.getSetCookie())
      expect(loggedInJar.has(e2eCookieNames.shareSession)).toBe(true)
      expect(loggedInJar.has(e2eCookieNames.authSession)).toBe(true)

      // Browser Back from /manager/app/... -> /share/:shareId still returns 200 HTML (NOT 401!)
      const backToShareLoggedIn = await fetch(`${publicBase}${shareViewPath}`, {
        redirect: 'manual',
        headers: { cookie: formatJar(loggedInJar) },
      })
      expect(backToShareLoggedIn.status).toBe(200)
      expect(await backToShareLoggedIn.text()).toContain('"mode":"guest-readonly"')

      // Logged-in user visiting active /share/:shareId WITHOUT cordisx_share_session auto-rehydrates cleanly (200)
      const authOnlyHeader = `${e2eCookieNames.authSession}=${loggedInJar.get(e2eCookieNames.authSession)}`
      const rehydratedShare = await fetch(`${publicBase}${shareViewPath}`, {
        redirect: 'manual',
        headers: { cookie: authOnlyHeader },
      })
      expect(rehydratedShare.status).toBe(200)
      expect(rehydratedShare.headers.getSetCookie().some(c => c.startsWith(`${e2eCookieNames.shareSession}=`))).toBe(
        true,
      )
      expect(await rehydratedShare.text()).toContain('"mode":"guest-readonly"')

      // Unauthenticated anonymous request WITHOUT cordisx_share_session STILL gets 401
      const anonNoCookieShare = await fetch(`${publicBase}${shareViewPath}`, { redirect: 'manual' })
      expect(anonNoCookieShare.status).toBe(401)

      const appDocLoggedIn = await fetch(`${publicBase}${targetAppPath}`, {
        redirect: 'manual',
        headers: { cookie: formatJar(loggedInJar) },
      })
      expect(appDocLoggedIn.status).toBe(200)
      expect(appDocLoggedIn.headers.get('content-type')).toContain('text/html')

      // Bare /manager/app/:id/:leaf without query string also serves 200 HTML when authenticated
      const bareAppDoc = await fetch(`${publicBase}/manager/app/conversations%3Aopen-web/web-chat`, {
        redirect: 'manual',
        headers: { cookie: formatJar(loggedInJar) },
      })
      expect(bareAppDoc.status).toBe(200)
      expect(bareAppDoc.headers.get('content-type')).toContain('text/html')

      // Flow B: Anonymous guest clicks /api/auth/continue?next=/manager/app/... -> /login?next=... -> OAuth callback -> 303 /manager/app/... -> 200 HTML!
      const anonJar = new Map<string, string>()
      const redeemAnon = await fetch(`${publicBase}${sharePath}`, { redirect: 'manual' })
      expect(redeemAnon.status).toBe(303)
      mergeCookies(anonJar, redeemAnon.headers.getSetCookie())
      expect(anonJar.has(e2eCookieNames.shareSession)).toBe(true)

      const reloadShareAnon = await fetch(`${publicBase}${shareViewPath}`, {
        redirect: 'manual',
        headers: { cookie: formatJar(anonJar) },
      })
      expect(reloadShareAnon.status).toBe(200)
      expect(await reloadShareAnon.text()).toContain('"mode":"guest-readonly"')

      const continueAnon = await fetch(
        `${publicBase}/api/auth/continue?next=${encodeURIComponent(targetAppPath)}`,
        {
          redirect: 'manual',
          headers: { cookie: formatJar(anonJar) },
        },
      )
      expect(continueAnon.status).toBe(303)
      expect(continueAnon.headers.get('location')).toBe(`/login?next=${encodeURIComponent(targetAppPath)}`)
      mergeCookies(anonJar, continueAnon.headers.getSetCookie())
      expect(anonJar.has(e2eCookieNames.shareSession)).toBe(true)

      const startAnon = await fetch(
        `${publicBase}/api/auth/providers/mock-sso/start?next=${encodeURIComponent(targetAppPath)}`,
        {
          redirect: 'manual',
          headers: { cookie: formatJar(anonJar) },
        },
      )
      expect(startAnon.status).toBe(303)
      mergeCookies(anonJar, startAnon.headers.getSetCookie())

      const cbAnon = await fetch(
        `${publicBase}/api/auth/providers/mock-sso/callback?code=2&subject=sub-owner`,
        {
          redirect: 'manual',
          headers: { cookie: formatJar(anonJar) },
        },
      )
      expect(cbAnon.status).toBe(303)
      expect(cbAnon.headers.get('location')).toBe(targetAppPath)
      mergeCookies(anonJar, cbAnon.headers.getSetCookie())
      expect(anonJar.has(e2eCookieNames.authSession)).toBe(true)

      const appDocAfterOAuth = await fetch(`${publicBase}${targetAppPath}`, {
        redirect: 'manual',
        headers: { cookie: formatJar(anonJar) },
      })
      expect(appDocAfterOAuth.status).toBe(200)
      expect(appDocAfterOAuth.headers.get('content-type')).toContain('text/html')

      // Revoked share STILL returns 410 even for logged-in owner
      const shareId = shareViewPath.slice('/share/'.length)
      const revokeRes = await fetch(`${publicBase}/api/shares/${shareId}`, {
        method: 'DELETE',
        headers: { origin: publicBase, cookie: formatJar(loggedInJar) },
      })
      expect(revokeRes.status).toBe(200)
      const revokedShareView = await fetch(`${publicBase}${shareViewPath}`, {
        redirect: 'manual',
        headers: { cookie: authOnlyHeader },
      })
      expect(revokedShareView.status).toBe(410)

      // Loopback owner listener skips /login while public listener requires auth
      const loopbackContinue = await fetch(
        `${web.localOrigin}/api/auth/continue?next=${encodeURIComponent(targetAppPath)}`,
        { redirect: 'manual' },
      )
      expect(loopbackContinue.status).toBe(303)
      expect(loopbackContinue.headers.get('location')).toBe(targetAppPath)
    } finally {
      await web.close()
      await rm(tempHome, { recursive: true, force: true })
    }

    // Even when webAccess.publicOrigin is configured for a separate LAN port,
    // the private loopback owner listener (!isPublicListener) still skips /login.
    const lanConfiguredHome = await mkdtemp(path.join(os.tmpdir(), 'cx-loopback-public-origin-'))
    try {
      const controller = createManagerWebAuthController({
        homeDir: lanConfiguredHome,
        profileId: 'default',
        webAccess: { enabled: true, bindHost: '0.0.0.0', port: 19646, publicOrigin: 'http://10.37.51.228:19646' },
        getPublicOrigin: () => 'http://10.37.51.228:19646',
        htmlUrls: [pathToFileURL(path.resolve('packages/cli/assets/manager/manager-standalone.html'))],
        mintSessionWithPrincipal: async () => ({ token: 'a'.repeat(64) }),
        getSessionByToken: () => undefined,
        retireSession: async () => true,
        retireSessionsWhere: async () => {},
      })
      const nextPath = '/manager/app/conversations%3Aopen-web/web-chat'
      const runContinue = async (isPublicListener: boolean) => {
        let status = 0
        let location: string | undefined
        const res = {
          setHeader: () => {},
          writeHead: (code: number, h?: Record<string, string | string[]>) => {
            status = code
            if (typeof h?.location === 'string') location = h.location
          },
          end: () => {},
        } as unknown as ServerResponse
        await controller.handlePublicRoutes({
          request: { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage,
          response: res,
          url: new URL(`http://127.0.0.1:19645/api/auth/continue?next=${encodeURIComponent(nextPath)}`),
          requestOrigin: 'http://127.0.0.1:19645',
          isPublicListener,
        })
        return { status, location }
      }
      expect(await runContinue(false)).toEqual({ status: 303, location: nextPath })
      expect(await runContinue(true)).toEqual({ status: 303, location: `/login?next=${encodeURIComponent(nextPath)}` })
    } finally {
      await rm(lanConfiguredHome, { recursive: true, force: true })
    }
  })

  it('keeps window.location.pathname pinned to /share/:shareId in guest-readonly mode without rewriting URL to /manager/app/...', async () => {
    const sharePath = `/share/${GUEST_SHARE_ID}`
    const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
      url: `${origin}${sharePath}`,
    })
    publishSessionPrincipal(dom.window as unknown as Window, GUEST_PRINCIPAL)
    attachDomGlobals(dom)
    const pushSpy = vi.spyOn(dom.window.history, 'pushState')
    const replaceSpy = vi.spyOn(dom.window.history, 'replaceState')

    const snapshotWithConv = {
      localization: { locale: 'zh-CN' },
      plugins: [{ id: 'conversations', source: 'https://example.test/conversations' }],
      navigation: {
        routes: [{
          owner: 'conversations',
          id: 'web-chat-session',
          valid: true,
          authorized: true,
          definition: { outlet: 'manager.content', path: '/manager/extensions/conversations/:providerId/:sessionId' },
        }],
        pages: [],
        outlets: [],
      },
      settingsNavigationItems: [{ id: 'conversations:open-web', owner: 'conversations', disabled: false }],
    } as unknown as ManagerSnapshot

    let capturedRoute: unknown
    function Probe() {
      const router = useManagerRouter(
        undefined,
        dom.window.sessionStorage,
        dom.window as unknown as Window,
        snapshotWithConv,
      )
      useGuestReadOnlySession(dom.window as unknown as Window, snapshotWithConv, router)
      capturedRoute = router.route
      return <span data-route-kind={router.route.kind} />
    }

    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => {
        root.render(<Probe />)
      })
      expect(capturedRoute).toEqual({
        kind: 'manager-content',
        id: 'conversations:open-web',
        reference: {
          id: 'web-chat-session',
          params: {
            providerId: 'fm-aiden',
            sessionId: 'sess-guest-1',
          },
        },
      })
      expect(dom.window.location.pathname).toBe(sharePath)
      expect(dom.window.location.search).toBe('')
      expect(pushSpy).not.toHaveBeenCalled()
      expect(replaceSpy).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })
})
