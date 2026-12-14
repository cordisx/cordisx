import { webcrypto } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createManagerWebAuthController } from '../packages/cli/src/cli/manager-web-auth-controller.js'
import { readManagerAddress } from '../packages/cli/src/independent-manager/manager-document-address.js'
import { startStandaloneManager } from '../packages/cli/src/independent-manager/standalone-client.js'
import {
  publishSessionPrincipal,
  readEmbeddedSessionPrincipal,
} from '../packages/cli/src/independent-manager/standalone-session-principal.js'
import { createStandaloneStartup } from '../packages/cli/src/independent-manager/standalone-startup.js'
import type { ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { AccountMenu } from '../packages/cli/src/renderer/manager/components/AccountMenu.js'
import { useManagerRouter } from '../packages/cli/src/renderer/manager/hooks/useManagerRouter.js'
import { installStandaloneManager } from '../packages/cli/src/renderer/manager/install-standalone.js'
import { managerAddress } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import { managerModel, reactManagerFixture } from './helpers/react-manager.js'
import { activation, origin, rendererId, sessionToken } from './fixtures/standalone-manager-client.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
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
      const cookieHeader = Array.isArray(setCookie)
        ? setCookie.map(c => c.split(';')[0]).join('; ')
        : String(setCookie ?? '').split(';')[0]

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
})
