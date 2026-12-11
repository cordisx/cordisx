import { webcrypto } from 'node:crypto'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  prepareManagerDocumentWorker,
  registerManagerServiceWorker,
} from '../packages/cli/src/independent-manager/manager-document-worker.js'
import { createManagerResourceAuthClient } from '../packages/cli/src/independent-manager/resource-auth-client.js'
import {
  readSessionShellProjection,
  type ShellProjection,
} from '../packages/cli/src/independent-manager/shell-projection-contract.js'
import { startStandaloneManager } from '../packages/cli/src/independent-manager/standalone-client.js'
import {
  createStandalonePermissionSigner,
  prepareStandalonePermissionKey,
} from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import type { ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import {
  StandaloneNavigation,
  standaloneRailOnly,
} from '../packages/cli/src/renderer/manager/components/StandaloneNavigation.js'
import type { ManagerRouter } from '../packages/cli/src/renderer/manager/model/routes.js'
import {
  activation,
  deferred,
  entryToken,
  origin,
  rendererId,
  sessionToken,
} from './fixtures/standalone-manager-client.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({ BrandMark: () => <span /> }))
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

describe('StandaloneNavigation zero-flash on /manager/app/...', () => {
  it('treats manager-content as rail-only immediately even when snapshot has no settingsNavigationItems', async () => {
    const emptySnapshot = {
      localization: { locale: 'zh-CN' },
      settingsNavigationItems: [],
    } as unknown as ManagerSnapshot
    const route = {
      kind: 'manager-content' as const,
      id: 'conversations:open-web',
      reference: { id: 'web-chat' },
    }
    expect(standaloneRailOnly(emptySnapshot, route)).toBe(true)

    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'https://example.test/manager/app/conversations%3Aopen-web/web-chat',
    })
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      MutationObserver: dom.window.MutationObserver,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    const router: ManagerRouter = {
      route,
      navigate: vi.fn(),
      replace: vi.fn(),
      openDetail: vi.fn(),
      back: vi.fn(),
    }
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => {
        root.render(<StandaloneNavigation snapshot={emptySnapshot} router={router} />)
      })
      expect(dom.window.document.querySelector('.cxr-standalone-settings')).toBeNull()
      const settingsTrigger = dom.window.document.querySelector('[data-standalone-settings-trigger="true"]')
      expect(settingsTrigger?.getAttribute('aria-current')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })
})

describe('boot handshake deduplication and parallelization', () => {
  it('deduplicates serviceWorker.register() between prepareManagerDocumentWorker and resource-auth-client', async () => {
    const base = 'http://127.0.0.1:49373'
    const scriptURL = `${base}/manager/manager-resource-worker.js`
    const worker = {
      state: 'activated',
      scriptURL,
      postMessage(_message: Record<string, unknown>, ports?: MessagePort[]) {
        ports?.[0]?.postMessage({ version: 1, ok: true, bundleGeneration: true, hostChunks: true })
        ports?.[0]?.close()
      },
    }
    const registration = { scope: `${base}/manager/`, active: worker, waiting: null }
    const register = vi.fn(async () => registration)
    const stored = new Map<string, string>()
    const browser = {
      location: { origin: base, href: `${base}/manager/app/conversations%3Aopen-web/web-chat`, reload: vi.fn() },
      navigator: {
        serviceWorker: {
          controller: worker,
          register,
          ready: Promise.resolve(registration),
        },
      },
      sessionStorage: {
        getItem: (k: string) => stored.get(k) ?? null,
        setItem: (k: string, v: string) => stored.set(k, v),
        removeItem: (k: string) => stored.delete(k),
      },
    } as unknown as Window

    expect(await prepareManagerDocumentWorker(browser)).toBe('ready')
    const client = createManagerResourceAuthClient({
      window: browser,
      sessionToken: 'a'.repeat(64),
      isSessionCurrent: () => true,
    })
    expect(await client.start()).toBe(true)
    expect(register).toHaveBeenCalledTimes(1)
  })

  it('deduplicates root serviceWorker.register() between standalone-entry pre-registration and resource-auth-client', async () => {
    const base = 'http://127.0.0.1:49374'
    const scriptURL = `${base}/manager-resource-worker.js`
    const worker = {
      state: 'activated',
      scriptURL,
      postMessage(_message: Record<string, unknown>, ports?: MessagePort[]) {
        ports?.[0]?.postMessage({ version: 1, ok: true })
        ports?.[0]?.close()
      },
    }
    const registration = { scope: `${base}/`, active: worker }
    const register = vi.fn(async () => registration)
    const browser = {
      location: { origin: base, href: `${base}/` },
      navigator: {
        serviceWorker: {
          controller: worker,
          register,
          ready: Promise.resolve(registration),
        },
      },
    } as unknown as Window

    await registerManagerServiceWorker(browser, '/manager-resource-worker.js', '/')
    const client = createManagerResourceAuthClient({
      window: browser,
      sessionToken: 'b'.repeat(64),
      isSessionCurrent: () => true,
    })
    expect(await client.start()).toBe(true)
    expect(register).toHaveBeenCalledTimes(1)
  })

  it('overlaps WebCrypto permission keygen with /api/renderer/open and hydrates ShellProjection immediately on open', async () => {
    const openGate = deferred<void>()
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: `${origin}/?host=1#${entryToken}`,
    })
    const win = dom.window
    const generateKeySpy = vi.spyOn(webcrypto.subtle, 'generateKey')
    Object.defineProperty(win.crypto, 'subtle', { value: webcrypto.subtle })
    Object.defineProperty(win.navigator, 'serviceWorker', { value: new win.EventTarget() })

    const shellProjection: ShellProjection = {
      version: 1,
      profileId: 'work',
      settingsNavigationItems: [{
        id: 'conversations:open-web',
        owner: 'conversations',
        group: 'after-settings',
        navigationGroup: 'collaboration',
        order: 10,
        disabled: false,
        title: '对话',
        description: '',
        pageTitle: '对话',
        pageDescription: '',
        icon: 'host:chat',
        route: { id: 'web-chat' },
      }],
      routes: [],
      pages: [],
    }
    const onShellProjection = vi.fn()
    let openCalled = false
    const runtime = {
      activePluginGeneration: vi.fn(() => activation),
      configuredPluginGraphGenerations: vi.fn(() => []),
      pluginRegistryEpoch: vi.fn(() => 1),
      settleRegistryProjection: vi.fn(async () => {}),
      adoptRecoveredActivation: vi.fn(),
      stagePluginMutation: vi.fn(),
      publishPluginMutation: vi.fn(),
      completePluginMutation: vi.fn(),
      finalizePluginMutation: vi.fn(),
      rollbackPluginMutation: vi.fn(),
      dispose: vi.fn(async () => {}),
    }
    const fetchMock = vi.fn(async (path: string) => {
      if (path === '/api/session') {
        return new Response(JSON.stringify({ token: sessionToken }), { status: 200 })
      }
      if (path === '/api/renderer/open') {
        openCalled = true
        await openGate.promise
        return new Response(
          JSON.stringify({
            status: 'ok',
            rendererId,
            generation: 'owner-1',
            profileId: 'work',
            channels: ['permission-policy'],
            commands: true,
            shellProjection,
          }),
          { status: 200 },
        )
      }
      if (path === '/api/renderer/session') {
        return new Response(JSON.stringify({ current: true, rendererId, generation: 'owner-1' }), { status: 200 })
      }
      if (path === '/api/renderer/bootstrap') {
        return new Response(
          JSON.stringify({ status: 'ok', bundleUrl: '/api/renderer/bundle.js', initialGraphs: [] }),
          { status: 200 },
        )
      }
      if (path === '/api/renderer/admit') {
        return new Response(JSON.stringify({ admitted: true }), { status: 200 })
      }
      if (path === '/api/renderer/poll') {
        return await new Promise<Response>(() => {})
      }
      return new Response(JSON.stringify({ closed: true }), { status: 200 })
    })
    Object.defineProperty(win, 'fetch', { value: fetchMock })
    const registry = { stage: vi.fn(), publish: vi.fn(), retire: vi.fn(), dispose: vi.fn() }
    const manager = startStandaloneManager({
      window: win as unknown as Window,
      onShellProjection,
      createResourceAuth: () => ({
        start: async () => true,
        isBound: async () => true,
        supportsHostChunks: () => true,
        recover: async () => true,
        revokeLocal: async () => true,
      }),
      importBundle: async () => ({
        startStandaloneManagerComposition: async () => {
          ;(win as unknown as Record<string, unknown>).__cordisxRuntime = runtime
          ;(win as unknown as Record<string, unknown>).__cordisxPluginGenerationResourcesV1 = registry
          return runtime as never
        },
      }),
    })
    try {
      await vi.waitFor(() => expect(openCalled).toBe(true))
      // Keygen started in parallel BEFORE /api/renderer/open even resolved!
      await vi.waitFor(() => expect(generateKeySpy).toHaveBeenCalledTimes(1))
      openGate.resolve()
      expect(await manager.ready).toBe(true)
      // Pre-generated key was consumed (no second generateKey call!).
      expect(generateKeySpy).toHaveBeenCalledTimes(1)
      expect(onShellProjection).toHaveBeenCalledOnce()
      expect(onShellProjection.mock.calls[0]?.[0]?.settingsNavigationItems[0]?.id).toBe('conversations:open-web')
      const cached = readSessionShellProjection(win.sessionStorage, origin, 'work')
      expect(cached?.settingsNavigationItems[0]?.title).toBe('对话')
    } finally {
      generateKeySpy.mockRestore()
      openGate.resolve()
      await manager.close()
      dom.window.close()
    }
  })

  it('keeps prepared permission keys strictly single-use', async () => {
    const prepared = prepareStandalonePermissionKey(webcrypto as unknown as Crypto)
    const scope = { rendererId, profileId: 'work', generation: 'owner-1' }
    const first = await createStandalonePermissionSigner(scope, {
      crypto: webcrypto as unknown as Crypto,
      preparedKey: prepared,
    })
    const second = await createStandalonePermissionSigner(scope, {
      crypto: webcrypto as unknown as Crypto,
      preparedKey: prepared,
    })
    expect(first.publicKey.x).not.toBe(second.publicKey.x)
    first.close()
    second.close()
  })
})
