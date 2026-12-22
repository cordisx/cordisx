import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { buildRendererBundle } from '../packages/cli/src/launcher/bundle.js'
import type { CordisXConfig } from '../packages/cli/src/launcher/config.js'
import { CdpPluginLifecycleRuntime } from '../packages/cli/src/launcher/cdp-plugin-lifecycle-runtime.js'
import { ensureHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import { HostServiceConfigNarrowApi } from '../packages/cli/src/launcher/service-config.js'
import {
  createServiceConfigBridgeHandler,
  parseServiceConfigBindingRequest,
  type ServiceConfigBridgeHandler,
} from '../packages/cli/src/launcher/service-config-rpc.js'
import { CLI_PROXY_PROVIDER_RUNTIME_CONFIG_CONTRACT } from '../packages/cli/src/providers/cli-proxy-service-config.js'
import { ProviderFleet } from '../packages/cli/src/providers/fleet.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

interface RuntimeHandle {
  snapshot(): {
    plugins: readonly {
      id: string
      status: string
      configuration: {
        revision: number
        lastGoodRevision: number
        applies: string
        writable: boolean
        value: unknown
        fields: readonly { path: readonly string[]; role?: string }[]
      }
    }[]
  }
  updatePluginConfig(
    id: string,
    expectedRevision: number,
    operations: readonly {
      op: 'set' | 'unset'
      path: readonly string[]
      value?: unknown
    }[],
  ): Promise<void>
  setPluginBlocked(id: string, blocked: boolean): Promise<void>
  dispose(): Promise<void>
}

interface BridgeState {
  revision: number
  config: unknown
  candidate?: { revision: number; config: unknown }
}

async function boot(options: { serviceHandler?: ServiceConfigBridgeHandler } = {}): Promise<{
  dom: JSDOM
  runtime: RuntimeHandle
  bridge: Map<string, BridgeState>
  failCommit: Set<string>
}> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const config: CordisXConfig = {
    version: 1,
    rootDir: root,
    codex: { debugPort: 9229 },
    providers: [],
    plugins: [
      {
        id: 'live-config',
        entry: path.join(root, 'tests/fixtures/live-config-plugin.ts'),
        enabled: true,
        config: { timeout: 30 },
        revision: 0,
      },
      {
        id: 'restart-config',
        entry: path.join(root, 'tests/fixtures/restart-config-plugin.ts'),
        enabled: true,
        config: { label: 'good' },
        revision: 0,
      },
      {
        id: 'app-restart-config',
        entry: path.join(root, 'tests/fixtures/app-restart-config-plugin.ts'),
        enabled: true,
        config: { label: 'active' },
        revision: 0,
      },
      {
        id: 'service-restart-config',
        entry: path.join(root, 'tests/fixtures/service-restart-config-plugin.ts'),
        enabled: true,
        config: { endpoint: 'local' },
        revision: 0,
      },
    ],
  }
  const token = 'a'.repeat(64)
  const bundle = await buildRendererBundle(config, {
    profileId: 'work',
    configBridgeToken: token,
    ...(options.serviceHandler === undefined ? {} : {
      serviceConfigBridgeToken: options.serviceHandler.token,
      generation: options.serviceHandler.generation,
    }),
  })
  const dom = new JSDOM(
    `<!doctype html><html lang="en"><head></head><body>
    <div id="root"></div>
    <aside data-app-shell-left-panel-appearance="default">
    <nav data-app-navigation-rail="true"><div>
      <div><button data-sidebar-destination="builtin:home" aria-current="page" data-selected="">Home</button></div>
      <div><button data-sidebar-destination="builtin:automations">Automations</button></div>
    </div></nav>
    <nav role="navigation" aria-label="Home"><div class="sidebar-header">Native sidebar</div></nav>
    <div id="native-resizer"><div role="separator" aria-orientation="vertical"></div></div>
    </aside>
    <header data-app-shell-titlebar="true" style="position:fixed;pointer-events:none">
      <div data-app-shell-header-slot="start"><button id="native-back" style="pointer-events:auto">Back</button><button id="native-forward" style="pointer-events:auto">Forward</button></div>
      <div data-app-shell-main-titlebar="true" data-testid="app-shell-header-context-menu-surface" style="pointer-events:none">
        <div data-app-shell-titlebar-slot="main" data-app-shell-focus-area="main">Native title</div>
      </div>
      <div data-app-shell-header-slot="end"><button id="native-window-action" style="pointer-events:auto">Window</button></div>
    </header>
    <div data-app-shell-main-content-layout="default"><div data-app-shell-thread-edge-divider="false">
      <div data-app-shell-main-content-top-fade="true"></div>
      <div data-app-shell-focus-area="main">Native content</div>
    </div></div>
  </body></html>`,
    { runScripts: 'dangerously', url: 'https://codex.local/native' },
  )
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', { value: () => ({ length: 1 }) })
  const document = dom.window.document
  // Desktop 26.924 keeps native route identity in a Data Router Context. The
  // production Manager requires this read-only seam before opening a pane.
  const nativeRouter = {
    state: { location: { pathname: '/', search: '', hash: '', key: 'native-home' }, historyAction: 'POP' },
    subscribe: (_listener: () => void) => () => {},
  }
  Object.defineProperty(document.getElementById('root')!, '__reactContainer$fixture', {
    enumerable: true,
    value: { child: { memoizedProps: { value: { router: nativeRouter } } } },
  })
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, right: left + width, bottom: top + height, width, height }) as DOMRect
  document.querySelector<HTMLElement>('nav[data-app-navigation-rail]')!.getBoundingClientRect = () =>
    rect(0, 44, 52, 800)
  document.querySelector<HTMLElement>('nav[role="navigation"]')!.getBoundingClientRect = () => rect(52, 44, 238, 800)
  document.getElementById('native-resizer')!.getBoundingClientRect = () => rect(282, 44, 16, 800)
  document.querySelector<HTMLElement>('[data-app-shell-main-content-layout]')!.getBoundingClientRect = () =>
    rect(290, 44, 1000, 800)
  document.querySelector<HTMLElement>('[data-app-shell-thread-edge-divider]')!.getBoundingClientRect = () =>
    rect(290, 44, 1000, 800)
  document.querySelector<HTMLElement>('header[data-app-shell-titlebar]')!.getBoundingClientRect = () =>
    rect(0, 0, 1290, 44)
  const nativeHeaderTitle = document.querySelector<HTMLElement>('[data-app-shell-main-titlebar]')!
  nativeHeaderTitle.getBoundingClientRect = () => rect(290, 0, 1000, 44)
  document.querySelector<HTMLElement>('[data-app-shell-header-slot="start"]')!.getBoundingClientRect = () =>
    rect(0, 0, 290, 44)
  document.querySelector<HTMLElement>('[data-app-shell-titlebar-slot="main"]')!.getBoundingClientRect = () =>
    rect(290, 0, 964, 44)
  document.querySelector<HTMLElement>('[data-app-shell-header-slot="end"]')!.getBoundingClientRect = () =>
    rect(1254, 0, 36, 44)
  const nativeBack = document.getElementById('native-back')!
  const nativeForward = document.getElementById('native-forward')!
  const nativeWindowAction = document.getElementById('native-window-action')!
  nativeBack.getBoundingClientRect = () => rect(88, 8, 28, 28)
  nativeForward.getBoundingClientRect = () => rect(122, 8, 28, 28)
  nativeWindowAction.getBoundingClientRect = () => rect(1260, 8, 28, 28)
  const header = document.querySelector<HTMLElement>('header[data-app-shell-titlebar]')!
  const nativeGetComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  const regions = new Map<Element, string>([
    [header, 'drag'],
    [nativeHeaderTitle, 'none'],
    [nativeBack, 'no-drag'],
    [nativeForward, 'no-drag'],
    [nativeWindowAction, 'no-drag'],
  ])
  Object.defineProperty(dom.window, 'getComputedStyle', {
    value: (element: Element) => {
      const style = nativeGetComputedStyle(element)
      Object.defineProperty(style, 'webkitAppRegion', { value: regions.get(element) ?? '' })
      return style
    },
  })
  Object.defineProperty(document, 'elementFromPoint', { value: () => document.body })
  const nativeGetBoundingClientRect = dom.window.HTMLElement.prototype.getBoundingClientRect
  dom.window.HTMLElement.prototype.getBoundingClientRect = function() {
    if (this.hasAttribute('data-cordisx-manager-titlebar-seat')) {
      const parentLeft = this.style.position === 'absolute'
        ? this.parentElement?.getBoundingClientRect().left ?? 0
        : 0
      return rect(
        parentLeft + (Number.parseFloat(this.style.left) || 0),
        0,
        Number.parseFloat(this.style.width) || 0,
        44,
      )
    }
    if (this.hasAttribute('data-cordisx-manager-sidebar-resizer')) return rect(285, 44, 10, 800)
    return nativeGetBoundingClientRect.call(this)
  }
  Object.defineProperty(dom.window, 'fetch', {
    value: async () => ({
      ok: false,
      status: 503,
      url: 'https://cordisx.github.io/marketplace/index.json',
      text: async () => '',
    }),
  })
  const bridge = new Map<string, BridgeState>([
    ['live-config', { revision: 0, config: { timeout: 30 } }],
    ['restart-config', { revision: 0, config: { label: 'good' } }],
    ['app-restart-config', { revision: 0, config: { label: 'active' } }],
    ['service-restart-config', { revision: 0, config: { endpoint: 'local' } }],
  ])
  const failCommit = new Set<string>()
  ;(dom.window as unknown as Record<string, unknown>).__cordisxConfigRequestV1 = (payload: string) => {
    const request = JSON.parse(payload) as {
      requestId: string
      operation: 'stage' | 'commit' | 'abort'
      identity: { pluginId: string }
      expectedRevision?: number
      candidateRevision?: number
      config?: unknown
    }
    const state = bridge.get(request.identity.pluginId)!
    let response: Record<string, unknown>
    if (request.operation === 'stage') {
      if (state.revision !== request.expectedRevision || state.candidate !== undefined) {
        response = {
          requestId: request.requestId,
          ok: false,
          code: 'conflict',
          actualRevision: state.revision,
          error: 'conflict',
        }
      } else {
        state.candidate = { revision: state.revision + 1, config: request.config }
        response = { requestId: request.requestId, ok: true, value: { candidateRevision: state.revision + 1 } }
      }
    } else if (request.operation === 'commit') {
      if (failCommit.delete(request.identity.pluginId)) {
        response = { requestId: request.requestId, ok: false, code: 'rejected', error: 'simulated persistence failure' }
      } else if (state.candidate?.revision !== request.candidateRevision) {
        response = {
          requestId: request.requestId,
          ok: false,
          code: 'conflict',
          actualRevision: state.revision,
          error: 'conflict',
        }
      } else {
        state.revision = state.candidate.revision
        state.config = state.candidate.config
        delete state.candidate
        response = { requestId: request.requestId, ok: true, value: { revision: state.revision } }
      }
    } else {
      delete state.candidate
      response = { requestId: request.requestId, ok: true }
    }
    queueMicrotask(() => {
      const receive = (dom.window as unknown as Record<string, unknown>).__cordisxConfigReceiveV1 as
        | ((value: string) => void)
        | undefined
      receive?.(JSON.stringify(response))
    })
  }
  if (options.serviceHandler) {
    const handler = options.serviceHandler
    ;(dom.window as unknown as Record<string, unknown>).__cordisxServiceConfigRequestV1 = (payload: string) => {
      const request = parseServiceConfigBindingRequest(
        JSON.parse(payload),
        handler.token,
        handler.profileId,
        handler.generation,
      )
      void handler.handle(request).then(value => {
        const receive = (dom.window as unknown as Record<string, unknown>).__cordisxServiceConfigReceiveV1 as
          | ((value: string) => void)
          | undefined
        receive?.(JSON.stringify({ requestId: request.requestId, ok: true, value }))
      })
    }
  }
  dom.window.eval(bundle)
  for (
    let attempt = 0;
    attempt < 50 && dom.window.document.documentElement.dataset.cordisxReady !== 'true';
    attempt += 1
  ) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const runtime = (dom.window as unknown as { __cordisxRuntime?: RuntimeHandle }).__cordisxRuntime
  if (runtime === undefined) throw new Error('CordisX runtime did not start')
  return { dom, runtime, bridge, failCommit }
}

describe('plugin config runtime', () => {
  it('runs an actual plugin fiber restart through the external configuration fence', async () => {
    const { dom, runtime, bridge } = await boot()
    const state = (dom.window as unknown as {
      __cordisxRestartConfigFixture: { restartApply: string[]; restartDispose: number }
    }).__cordisxRestartConfigFixture
    const lifecycle = new CdpPluginLifecycleRuntime()
    const session = {
      async send(_method: string, params: { expression: string }) {
        return { result: { value: await dom.window.eval(params.expression) } }
      },
    }
    const remove = lifecycle.register(session as never)
    try {
      expect(
        await lifecycle.pluginConfiguration({
          kind: 'plugin-configuration',
          action: 'update',
          pluginId: 'restart-config',
          expectedRevision: 0,
          operations: [{ op: 'set', path: ['label'], value: 'external' }],
        }),
      ).toMatchObject({ status: 'ok', configuration: { revision: 1, value: { label: 'external' } } })
      expect(state.restartApply).toEqual(['good', 'external'])
      expect(state.restartDispose).toBe(1)
      expect(bridge.get('restart-config')).toMatchObject({ revision: 1, config: { label: 'external' } })
      expect(
        await lifecycle.pluginConfiguration({
          kind: 'plugin-configuration',
          action: 'update',
          pluginId: 'service-restart-config',
          expectedRevision: 0,
          operations: [{ op: 'set', path: ['endpoint'], value: 'remote' }],
        }),
      ).toEqual({ status: 'rejected', reason: 'configuration-read-only' })
    } finally {
      remove()
      await runtime.dispose()
      dom.window.close()
    }
  })

  it('preserves unknown when the renderer disconnects after a committed fiber restart', async () => {
    const { dom, runtime, bridge } = await boot()
    const lifecycle = new CdpPluginLifecycleRuntime()
    let remove = () => {}
    remove = lifecycle.register({
      async send(_method: string, params: { expression: string }) {
        const value = await dom.window.eval(params.expression)
        remove()
        return { result: { value } }
      },
    } as never)
    try {
      expect(
        await lifecycle.pluginConfiguration({
          kind: 'plugin-configuration',
          action: 'update',
          pluginId: 'restart-config',
          expectedRevision: 0,
          operations: [{ op: 'set', path: ['label'], value: 'committed' }],
        }),
      ).toEqual({ status: 'unknown', reason: 'renderer-disconnected' })
      expect(bridge.get('restart-config')).toMatchObject({ revision: 1, config: { label: 'committed' } })
    } finally {
      remove()
      await runtime.dispose()
      dom.window.close()
    }
  })

  it('completes a real service configuration transaction and provider-fleet restart under the fence', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-external-service-config-'))
    const target = path.join(root, 'config.json')
    await ensureHomeConfig(target)
    await updateHomeConfigAtomic(config => ({
      ...config,
      plugins: [{ id: 'restart-config', entry: 'file:///fixture', config: {} }],
    }), target)
    const fleet = await ProviderFleet.create([])
    let failFinalize = false
    const token = 'c'.repeat(64)
    const generation = 'external-config-service'
    const contract = {
      ...CLI_PROXY_PROVIDER_RUNTIME_CONFIG_CONTRACT,
      identity: { ...CLI_PROXY_PROVIDER_RUNTIME_CONFIG_CONTRACT.identity, pluginId: 'restart-config' },
    }
    const api = new HostServiceConfigNarrowApi({
      contract,
      profileId: 'work',
      generation,
      ownerToken: token,
      configPath: target,
      writable: true,
      authorize: () => true,
      restartService: async () => {
        const result = await fleet.reconfigure([])
        return {
          ...result,
          finalize: async () => {
            await result.finalize()
            if (failFinalize) throw new Error('validation-failed')
          },
        }
      },
    })
    const serviceHandler = createServiceConfigBridgeHandler({
      token,
      profileId: 'work',
      generation,
      services: [{ pluginId: 'restart-config', serviceId: contract.identity.serviceId, api }],
    })
    const { dom, runtime } = await boot({ serviceHandler })
    const lifecycle = new CdpPluginLifecycleRuntime()
    const remove = lifecycle.register({
      async send(_method: string, params: { expression: string }) {
        return { result: { value: await dom.window.eval(params.expression) } }
      },
    } as never)
    try {
      const listed = await lifecycle.pluginConfiguration({
        kind: 'plugin-configuration',
        action: 'services',
        pluginId: 'restart-config',
      })
      if (listed.status !== 'ok' || !('services' in listed)) throw new Error('missing service descriptor')
      const descriptor = listed.services[0]!
      expect(descriptor).toMatchObject({ configApplies: 'service-restart', revision: 0 })
      const result = await lifecycle.pluginConfiguration({
        kind: 'plugin-configuration',
        action: 'update-service',
        pluginId: 'restart-config',
        mutation: {
          contract: 'cordisx.service-config-mutation/v1',
          schemaVersion: 1,
          identity: descriptor.identity,
          scope: descriptor.scope,
          expectedRevision: descriptor.revision,
          configuration: { contract: 'cordisx.cli-proxy-provider-runtime-config/v1', schemaVersion: 1, providers: [] },
        },
      })
      expect(result).toMatchObject({
        status: 'ok',
        result: { status: 'applied', revision: 1, configApplies: 'service-restart' },
      })
      expect(await api.descriptor()).toMatchObject({ revision: 1, lastGoodRevision: 1 })
      failFinalize = true
      const web = await startManagerWeb(
        {
          appId: 'codex',
          profileId: 'work',
          generation,
          isCurrent: async () => true,
          request: async (operation: Parameters<typeof lifecycle.pluginConfiguration>[0]) =>
            await lifecycle.pluginConfiguration(operation),
        } as unknown as Parameters<typeof startManagerWeb>[0],
      )
      try {
        const url = new URL(web.url)
        const session = await fetch(`${url.origin}/api/session`, {
          method: 'POST',
          headers: { origin: url.origin, 'content-type': 'application/json' },
          body: JSON.stringify({ token: url.hash.slice(1) }),
        })
        const { token: browserToken } = await session.json() as { token: string }
        const current = await api.descriptor()
        const failed = await fetch(`${url.origin}/api/plugin-configuration`, {
          method: 'POST',
          headers: { origin: url.origin, 'content-type': 'application/json', authorization: `Bearer ${browserToken}` },
          body: JSON.stringify({
            action: 'update-service',
            pluginId: 'restart-config',
            mutation: {
              contract: 'cordisx.service-config-mutation/v1',
              schemaVersion: 1,
              identity: current.identity,
              scope: current.scope,
              expectedRevision: current.revision,
              configuration: {
                contract: 'cordisx.cli-proxy-provider-runtime-config/v1',
                schemaVersion: 1,
                providers: [],
              },
            },
          }),
        })
        expect(await failed.json()).toMatchObject({ status: 'ok', result: { status: 'rejected' } })
        // The error was raised after commit; the stored revision has advanced despite "rejected".
        expect(await api.descriptor()).toMatchObject({ revision: 2, lastGoodRevision: 2 })
      } finally {
        await web.close()
      }
    } finally {
      remove()
      await runtime.dispose()
      dom.window.close()
      await fleet.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('stages app-restart values without mutating the current fiber and refuses unbound service restarts', async () => {
    const { dom, runtime, bridge } = await boot()
    const appState = (dom.window as unknown as {
      __cordisxAppRestartConfigFixture: { applyValues: string[]; watchedValues: string[] }
    }).__cordisxAppRestartConfigFixture
    expect(appState).toEqual({ applyValues: ['active'], watchedValues: [] })

    await runtime.updatePluginConfig('app-restart-config', 0, [{ op: 'set', path: ['label'], value: 'next-launch' }])
    expect(bridge.get('app-restart-config')).toMatchObject({ revision: 1, config: { label: 'next-launch' } })
    expect(appState).toEqual({ applyValues: ['active'], watchedValues: [] })
    expect(runtime.snapshot().plugins.find(plugin => plugin.id === 'app-restart-config')?.configuration).toMatchObject({
      applies: 'app-restart',
      revision: 1,
      lastGoodRevision: 0,
      value: { label: 'next-launch' },
      writable: true,
    })

    const service = runtime.snapshot().plugins.find(plugin => plugin.id === 'service-restart-config')?.configuration
    expect(service).toMatchObject({ applies: 'service-restart', revision: 0, lastGoodRevision: 0, writable: false })
    await expect(runtime.updatePluginConfig('service-restart-config', 0, [
      { op: 'set', path: ['endpoint'], value: 'remote' },
    ])).rejects.toThrow('requires an owning launcher service restart handler')
    expect(bridge.get('service-restart-config')).toMatchObject({ revision: 0, config: { endpoint: 'local' } })
    await runtime.dispose()
  })

  it('publishes live config without apply and restarts only the owning fiber', async () => {
    const { dom, runtime, bridge } = await boot()
    const global = dom.window as unknown as {
      __cordisxConfigFixture: { liveApply: number; liveDispose: number; liveValues: number[] }
      __cordisxRestartConfigFixture: { restartApply: string[]; restartDispose: number }
    }
    expect(global.__cordisxConfigFixture.liveApply).toBe(1)
    expect(global.__cordisxRestartConfigFixture.restartApply).toEqual(['good'])

    await runtime.updatePluginConfig('live-config', 0, [{ op: 'set', path: ['timeout'], value: 45 }])
    expect(global.__cordisxConfigFixture.liveApply).toBe(1)
    expect(global.__cordisxConfigFixture.liveDispose).toBe(0)
    expect(global.__cordisxConfigFixture.liveValues).toEqual([30, 45])
    expect(bridge.get('live-config')).toMatchObject({ revision: 1, config: { timeout: 45 } })

    await runtime.updatePluginConfig('restart-config', 0, [{ op: 'set', path: ['label'], value: 'next' }])
    expect(global.__cordisxRestartConfigFixture.restartApply).toEqual(['good', 'next'])
    expect(global.__cordisxRestartConfigFixture.restartDispose).toBe(1)
    expect(global.__cordisxConfigFixture.liveApply).toBe(1)
    expect(runtime.snapshot().plugins.find(plugin => plugin.id === 'restart-config')?.configuration.revision).toBe(1)
    await runtime.dispose()
  })

  it('aborts a failed restart candidate and restores last-good on a fresh fiber', async () => {
    const { dom, runtime, bridge } = await boot()
    const state = (dom.window as unknown as {
      __cordisxRestartConfigFixture: { restartApply: string[]; restartDispose: number }
    }).__cordisxRestartConfigFixture
    await expect(runtime.updatePluginConfig('restart-config', 0, [{ op: 'set', path: ['label'], value: 'fail' }]))
      .rejects.toThrow('last-good restored')
    expect(state.restartApply).toEqual(['good', 'fail', 'good'])
    expect(bridge.get('restart-config')).toMatchObject({ revision: 0, config: { label: 'good' } })
    expect(bridge.get('restart-config')?.candidate).toBeUndefined()
    expect(runtime.snapshot().plugins.find(plugin => plugin.id === 'restart-config')).toMatchObject({
      status: 'active',
      configuration: { revision: 0 },
    })
    await runtime.dispose()
  })

  it('persists a blocked restart config without mounting until restore', async () => {
    const { dom, runtime } = await boot()
    const state = (dom.window as unknown as {
      __cordisxRestartConfigFixture: { restartApply: string[]; restartDispose: number }
    }).__cordisxRestartConfigFixture
    await runtime.setPluginBlocked('restart-config', true)
    await runtime.updatePluginConfig('restart-config', 0, [{ op: 'set', path: ['label'], value: 'blocked-next' }])
    expect(state.restartApply).toEqual(['good'])
    expect(runtime.snapshot().plugins.find(plugin => plugin.id === 'restart-config')).toMatchObject({
      status: 'blocked',
      configuration: { revision: 1 },
    })
    await runtime.setPluginBlocked('restart-config', false)
    expect(state.restartApply).toEqual(['good', 'blocked-next'])
    await runtime.dispose()
  })

  it('rolls back a mounted candidate when durable commit fails', async () => {
    const { dom, runtime, bridge, failCommit } = await boot()
    const state = (dom.window as unknown as {
      __cordisxRestartConfigFixture: { restartApply: string[]; restartDispose: number }
    }).__cordisxRestartConfigFixture
    failCommit.add('restart-config')
    await expect(runtime.updatePluginConfig('restart-config', 0, [{ op: 'set', path: ['label'], value: 'candidate' }]))
      .rejects.toThrow('simulated persistence failure')
    expect(state.restartApply).toEqual(['good', 'candidate', 'good'])
    expect(bridge.get('restart-config')).toMatchObject({ revision: 0, config: { label: 'good' } })
    expect(bridge.get('restart-config')?.candidate).toBeUndefined()
    expect(runtime.snapshot().plugins.find(plugin => plugin.id === 'restart-config')).toMatchObject({
      status: 'active',
      configuration: { revision: 0 },
    })
    await runtime.dispose()
  })

  it('reports failed when both candidate start and last-good rollback fail', async () => {
    const { dom, runtime, bridge } = await boot()
    const state = (dom.window as unknown as {
      __cordisxRestartConfigFixture: { restartApply: string[]; restartDispose: number }
    }).__cordisxRestartConfigFixture
    await expect(
      runtime.updatePluginConfig('restart-config', 0, [{ op: 'set', path: ['label'], value: 'fail-rollback' }]),
    )
      .rejects.toThrow('last-good rollback failed')
    expect(state.restartApply).toEqual(['good', 'fail-rollback', 'good'])
    expect(bridge.get('restart-config')).toMatchObject({ revision: 0, config: { label: 'good' } })
    expect(runtime.snapshot().plugins.find(plugin => plugin.id === 'restart-config')).toMatchObject({
      status: 'failed',
      configuration: { revision: 0 },
    })
    await runtime.dispose()
  })

  it('mounts custom field UI and cleans it on owning plugin block', async () => {
    const { dom, runtime, bridge } = await boot()
    const trigger = dom.window.document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!
    trigger.click()
    for (
      let attempt = 0;
      attempt < 200 && dom.window.document.querySelector('[data-plugin-id="live-config"]') === null;
      attempt += 1
    ) {
      if (dom.window.document.querySelector('[data-tab="plugins"]') === null) {
        dom.window.document.querySelector<HTMLButtonElement>('[data-standalone-settings-trigger="true"]')?.click()
      } else {
        dom.window.document.querySelector<HTMLButtonElement>('[data-tab="plugins"]')?.click()
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const row = [...dom.window.document.querySelectorAll<HTMLButtonElement>('[data-plugin-id]')]
      .find(element => element.dataset.pluginId === 'live-config')
    row?.click()
    for (
      let attempt = 0;
      attempt < 200 && dom.window.document.querySelector('[data-plugin-detail-tab="config"]') === null;
      attempt += 1
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    dom.window.document.querySelector<HTMLButtonElement>('[data-plugin-detail-tab="config"]')?.click()
    for (
      let attempt = 0;
      attempt < 200
      && dom.window.document.querySelector('input[type="range"][data-host-form-primitive="custom"]') === null;
      attempt += 1
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const configPanel = dom.window.document.querySelector<HTMLElement>('[role="tabpanel"][aria-label="Configuration"]')
    const timeoutField = configPanel?.querySelector<HTMLElement>('[data-config-path="timeout"]')
    const secretField = configPanel?.querySelector<HTMLElement>('[data-config-path="apiKey"]')
    expect(configPanel?.textContent).not.toContain('Schemastery')
    expect(configPanel?.textContent).not.toContain('实时发布（不重载）')
    expect(configPanel?.textContent).not.toContain('Revision')
    expect(configPanel?.querySelector('.cxm-detail-grid')).toBeNull()
    expect(configPanel?.querySelector('.cxm-config-path')).toBeNull()
    expect(timeoutField?.querySelector('.cxf-label')?.textContent).toBe('Request timeout')
    expect(timeoutField?.querySelector('.cxf-help')?.textContent).toBe('Live timeout')
    expect(secretField?.querySelector('.cxf-label')?.textContent).toBe('Api Key')
    expect(secretField?.querySelectorAll('.cxf-alert')).toHaveLength(1)
    expect(secretField?.textContent).toContain('Managed by Host credentials')
    const state = (dom.window as unknown as {
      __cordisxConfigFixture: { rendererMount: number; rendererDispose: number; rendererAbort: number }
    }).__cordisxConfigFixture
    const range = dom.window.document.querySelector<HTMLInputElement>('input[type="range"]')
    expect(range).not.toBeNull()
    expect(dom.window.document.querySelector<HTMLButtonElement>('.cxr-plugin-config-panel button[type="submit"]'))
      .toBeNull()
    range!.value = '45'
    range!.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    range!.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
    await expect.poll(() => bridge.get('live-config')?.config.timeout).toBe(45)
    expect(state.rendererMount).toBe(state.rendererDispose + 1)
    expect(state.rendererAbort).toBe(state.rendererDispose)
    await runtime.setPluginBlocked('live-config', true)
    expect(state.rendererAbort).toBe(state.rendererMount)
    expect(state.rendererDispose).toBe(state.rendererMount)
    expect(dom.window.document.querySelector('input[type="range"]')).toBeNull()
    await runtime.dispose()
  })

  it('keeps a custom-renderer draft and exposes a bounded form error after a CAS conflict', async () => {
    const { dom, runtime, bridge } = await boot()
    dom.window.document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!.click()
    for (
      let attempt = 0;
      attempt < 200 && dom.window.document.querySelector('[data-plugin-id="live-config"]') === null;
      attempt += 1
    ) {
      if (dom.window.document.querySelector('[data-tab="plugins"]') === null) {
        dom.window.document.querySelector<HTMLButtonElement>('[data-standalone-settings-trigger="true"]')?.click()
      } else {
        dom.window.document.querySelector<HTMLButtonElement>('[data-tab="plugins"]')?.click()
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    ;[...dom.window.document.querySelectorAll<HTMLButtonElement>('[data-plugin-id]')]
      .find(element => element.dataset.pluginId === 'live-config')?.click()
    for (
      let attempt = 0;
      attempt < 200 && dom.window.document.querySelector('[data-plugin-detail-tab="config"]') === null;
      attempt += 1
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    dom.window.document.querySelector<HTMLButtonElement>('[data-plugin-detail-tab="config"]')?.click()
    for (
      let attempt = 0;
      attempt < 200
      && dom.window.document.querySelector('input[type="range"][data-host-form-primitive="custom"]') === null;
      attempt += 1
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const range = dom.window.document.querySelector<HTMLInputElement>('input[type="range"]')!
    expect(dom.window.document.querySelectorAll('#cxm-config-live-config-0')).toHaveLength(1)
    expect(range.dataset.hostFormPrimitive).toBe('custom')
    expect(range.getAttribute('aria-describedby')).toContain('cxm-config-live-config-0-error')
    range.value = '45'
    range.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    for (
      let attempt = 0;
      attempt < 20
      && dom.window.document.querySelector('[data-plugin-config-form="live-config"][data-state="dirty"]') === null;
      attempt += 1
    ) {
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    expect(dom.window.document.querySelector('[data-plugin-config-form="live-config"]')?.getAttribute('data-state'))
      .toBe('dirty')

    bridge.get('live-config')!.revision = 1
    range.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
    for (
      let attempt = 0;
      attempt < 30
      && dom.window.document.querySelector('[data-plugin-config-form="live-config"][data-state="conflict"]') === null;
      attempt += 1
    ) {
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    const conflicted = dom.window.document.querySelector<HTMLElement>('[data-plugin-config-form="live-config"]')!
    expect(conflicted.dataset.state).toBe('conflict')
    expect(dom.window.document.querySelector<HTMLInputElement>('input[type="range"]')?.value).toBe('45')
    expect(dom.window.document.querySelector('.cxf-alert[data-tone="error"]')?.textContent).toContain(
      'Your draft is retained',
    )
    expect(conflicted.querySelector<HTMLButtonElement>('button[type="submit"]')).toBeNull()
    await runtime.dispose()
  })

  it('retains a custom-renderer draft across a committed configuration update', async () => {
    const { dom, runtime, bridge } = await boot()
    try {
      dom.window.document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!.click()
      for (let attempt = 0; attempt < 200; attempt++) {
        const plugin = dom.window.document.querySelector<HTMLButtonElement>('[data-plugin-id="live-config"]')
        if (plugin) {
          plugin.click()
          break
        }
        if (dom.window.document.querySelector('[data-tab="plugins"]') === null) {
          dom.window.document.querySelector<HTMLButtonElement>('[data-standalone-settings-trigger="true"]')?.click()
        } else {
          dom.window.document.querySelector<HTMLButtonElement>('[data-tab="plugins"]')?.click()
        }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      for (let attempt = 0; attempt < 200; attempt++) {
        const tab = dom.window.document.querySelector<HTMLButtonElement>('[data-plugin-detail-tab="config"]')
        if (tab) {
          tab.click()
          break
        }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      for (let attempt = 0; attempt < 200; attempt++) {
        if (dom.window.document.querySelector('input[type="range"][data-host-form-primitive="custom"]')) break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const range = dom.window.document.querySelector<HTMLInputElement>('input[type="range"]')!
      range.value = '45'
      range.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      await expect.poll(() =>
        dom.window.document.querySelector<HTMLElement>('[data-plugin-config-form="live-config"]')?.dataset.state
      ).toBe('dirty')
      await runtime.updatePluginConfig('live-config', 0, [{ op: 'set', path: ['timeout'], value: 55 }])
      await expect.poll(() =>
        dom.window.document.querySelector<HTMLElement>('[data-plugin-config-form="live-config"]')?.dataset.state
      ).toBe('conflict')
      expect(dom.window.document.querySelector<HTMLInputElement>('input[type="range"]')?.value).toBe('45')
      expect(bridge.get('live-config')).toMatchObject({ revision: 1, config: { timeout: 55 } })
      const review = [...dom.window.document.querySelectorAll<HTMLButtonElement>('.cxf-alert button')].find(button =>
        button.textContent?.includes('Review latest and keep my edits')
      )!
      expect(review.disabled).toBe(false)
      review.click()
      await expect.poll(() => bridge.get('live-config')?.revision).toBe(2)
      expect(bridge.get('live-config')).toMatchObject({ config: { timeout: 45 } })
    } finally {
      await runtime.dispose()
      dom.window.close()
    }
  })
})
