import { JSDOM } from 'jsdom'
import path from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  CORDISX_PAGE_SCHEMA_V4,
  CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
  CORDISX_ROUTE_SCHEMA_V2,
  CORDISX_SURFACE_CONTRIBUTION_SCHEMA_V11,
  type CordisXPluginManifestV17,
  type CordisXPluginModule,
} from '../packages/cli/src/contracts.js'
import {
  resolveLocalizedContributionText,
  validatePluginManifestContributionsV17,
} from '../packages/cli/src/plugin-manifest-contributions-v17.js'
import { normalizeLatestRuntimeManifest } from '../packages/cli/src/launcher/latest-runtime-manifest.js'
import { buildRendererCompositionSource } from '../packages/cli/src/launcher/bundle.js'
import { createStandaloneRuntimeGraph } from '../packages/cli/src/launcher/standalone-runtime-graph.js'
import { resourceRegistryInstallSource } from '../packages/cli/src/launcher/plugin-generation-artifact-server.js'
import { normalizePluginManifest } from '../packages/cli/src/renderer/platform/platform-manifest.js'
import { sourceLocator } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import {
  configuredStartupGraphGenerations,
  planStandaloneStartupActivation,
} from '../packages/cli/src/renderer/runtime-startup-plugins.js'
import { installCordisX } from '../packages/cli/src/renderer/runtime.js'
import type { CordisXRuntimeHandle, PluginController } from '../packages/cli/src/renderer/runtime-shared.js'
import { exactDomPermissionPolicies } from './helpers/dom-permission.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  createBrandMarkElement: (document: Document, className?: string) => {
    const mark = document.createElement('span')
    if (className !== undefined) mark.className = className
    return mark
  },
  BrandMark: () => null,
  AnimatedBrandMark: () => null,
}))

const temporaryDirectories: string[] = []
let activeDom: JSDOM | undefined
let activeRuntime: CordisXRuntimeHandle | undefined

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, failed) => {
    resolve = done
    reject = failed
  })
  return { promise, resolve, reject }
}

function installBrowserGlobals(url: string): JSDOM {
  const dom = new JSDOM('<html lang="en"><head></head><body></body></html>', {
    pretendToBeVisual: true,
    url,
  })
  activeDom = dom
  const browser = dom.window
  Object.defineProperty(browser.HTMLElement.prototype, 'getClientRects', {
    configurable: true,
    value: () => ({ length: 1 }),
  })
  for (
    const [name, value] of [
      ['window', browser],
      ['document', browser.document],
      ['history', browser.history],
      ['location', browser.location],
      ['navigator', browser.navigator],
      ['localStorage', browser.localStorage],
      ['HTMLElement', browser.HTMLElement],
      ['HTMLLinkElement', browser.HTMLLinkElement],
      ['Element', browser.Element],
      ['Node', browser.Node],
      ['Text', browser.Text],
      ['Event', browser.Event],
      ['CustomEvent', browser.CustomEvent],
      ['KeyboardEvent', browser.KeyboardEvent],
      ['MouseEvent', browser.MouseEvent],
      ['MutationObserver', browser.MutationObserver],
      ['getComputedStyle', browser.getComputedStyle.bind(browser)],
      ['requestAnimationFrame', browser.requestAnimationFrame.bind(browser)],
      ['cancelAnimationFrame', browser.cancelAnimationFrame.bind(browser)],
    ] as const
  ) vi.stubGlobal(name, value)
  return dom
}

function v17ManagerManifest(
  id: string,
  options: {
    readonly activation?: 'on-route' | 'on-startup' | 'on-idle'
    readonly navId?: string
    readonly routeId?: string
    readonly title?: string | Readonly<Record<string, string>>
    readonly icon?: `host:${string}`
    readonly extraCapabilities?: CordisXPluginManifestV17['capabilities']
  } = {},
): CordisXPluginManifestV17 {
  const navId = options.navId ?? 'main'
  const routeId = options.routeId ?? 'home'
  return {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
    schemaVersion: 17,
    id,
    name: id,
    services: [],
    capabilities: [
      {
        name: 'ui.extension-points.render',
        required: false,
        scope: { extensionPoints: ['manager.settings.navigation-items', 'manager.content'] },
      },
      ...(options.extraCapabilities ?? []),
    ],
    contributions: {
      ...(options.activation === undefined ? {} : { activation: options.activation }),
      managerNavigation: [{
        id: navId,
        group: 'after-settings',
        navigationGroup: 'collaboration',
        order: 10,
        route: { id: routeId },
        title: options.title ?? { en: `${id} App`, 'zh-CN': `${id} 应用` },
        pageTitle: options.title ?? { en: `${id} Page`, 'zh-CN': `${id} 页面` },
        icon: options.icon ?? 'host:chat',
        contentInset: 'none',
      }],
      routes: [{
        id: routeId,
        path: `/manager/extensions/${id}/${routeId}`,
        page: routeId,
        outlet: 'manager.content',
        title: options.title ?? { en: `${id} App`, 'zh-CN': `${id} 应用` },
      }],
    },
  }
}

function managerAppModule(
  id: string,
  navId: string,
  routeId: string,
  onApply?: (ctx: Context) => void,
): CordisXPluginModule {
  return {
    inject: ['slots', 'pages', 'routes', 'i18n'],
    apply(ctx: Context) {
      ctx.i18n.define({
        namespace: id,
        locale: 'en',
        default: true,
        messages: {
          title: `${id} Live`,
          description: `${id} live description`,
        },
      })
      ctx.pages.register(
        {
          $schema: CORDISX_PAGE_SCHEMA_V4,
          schemaVersion: 4,
          id: routeId,
          title: { key: 'title', fallback: `${id} Live` },
          description: { key: 'description', fallback: `${id} live description` },
          icon: 'host:chat',
          contentInset: 'none',
        },
        mountCtx => {
          const el = document.createElement('div')
          el.dataset.lazyMountedPlugin = id
          el.textContent = `Mounted ${id}`
          mountCtx.container.replaceChildren(el)
        },
      )
      ctx.routes.register({
        $schema: CORDISX_ROUTE_SCHEMA_V2,
        schemaVersion: 2,
        id: routeId,
        path: `/manager/extensions/${id}/${routeId}`,
        outlet: 'manager.content',
        page: routeId,
        title: { key: 'title', fallback: `${id} Live` },
        description: { key: 'description', fallback: `${id} live description` },
      })
      ctx.slots.register(
        {
          $schema: CORDISX_SURFACE_CONTRIBUTION_SCHEMA_V11,
          schemaVersion: 11,
          name: 'manager.settings.navigation-items',
          id: navId,
          group: 'after-settings',
          order: 10,
        },
        {
          navigationGroup: { id: 'collaboration' },
          route: { id: routeId },
        },
      )
      onApply?.(ctx)
    },
  }
}

afterEach(async () => {
  await activeRuntime?.dispose().catch(() => undefined)
  activeRuntime = undefined
  await new Promise(resolve => setTimeout(resolve, 20))
  activeDom?.window.close()
  activeDom = undefined
  vi.unstubAllGlobals()
  for (const dir of temporaryDirectories.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('v17 static manifest contributions & reader', () => {
  it('validates v17 manifests in both renderer and launcher normalizers and rejects invalid fields', () => {
    const manifest = v17ManagerManifest('conversations', {
      activation: 'on-route',
      navId: 'open-web',
      routeId: 'web-chat',
      title: { en: 'Conversations', 'zh-CN': '对话' },
    })
    const rendererNormalized = normalizePluginManifest(manifest, 'conversations')
    expect(rendererNormalized.schemaVersion).toBe(17)
    expect((rendererNormalized as CordisXPluginManifestV17).contributions?.activation).toBe('on-route')

    const launcherNormalized = normalizeLatestRuntimeManifest(manifest, 'conversations')
    expect(launcherNormalized?.schemaVersion).toBe(17)
    expect(resolveLocalizedContributionText({ en: 'Conversations', 'zh-CN': '对话' }, 'zh-CN')).toBe('对话')
    expect(resolveLocalizedContributionText({ en: 'Conversations', zh: '对话' }, 'zh-TW')).toBe('对话')
    expect(resolveLocalizedContributionText({ en: 'Conversations' }, 'ja')).toBe('Conversations')

    expect(() => validatePluginManifestContributionsV17({ unknownKey: true })).toThrow('unsupported')
    expect(() =>
      validatePluginManifestContributionsV17({
        managerNavigation: [{
          id: 'open-web',
          route: { id: 'web-chat' },
          title: 'Conversations',
          contentInset: 'default',
        }],
      })
    ).toThrow('contentInset')
    expect(() =>
      validatePluginManifestContributionsV17({
        managerNavigation: [{
          id: 'open-web',
          route: { id: 'web-chat' },
          title: { bad_locale: 'Nope' },
        }],
      })
    ).toThrow('invalid')
  })
})

describe('lazy standalone runtime graphs & bundle codegen', () => {
  it('emits lazy per-plugin loadModule in standalone mode while keeping eager Promise.all in Desktop mode', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-lazy-graph-'))
    temporaryDirectories.push(root)
    const entry = path.join(root, 'plugin.js')
    await writeFile(entry, 'export function apply() {}\n')

    const origin = 'http://127.0.0.1:43123'
    const baseUrl = `${origin}/api/renderer/graphs/${'b'.repeat(64)}/`
    const descriptor = {
      leaseId: 'a'.repeat(64),
      pluginId: 'conversations',
      moduleGeneration: 'gen-1',
      baseUrl,
      entryUrl: `${baseUrl}module.js`,
      initialStyleUrls: [`${baseUrl}style.css`],
    }
    const graph = createStandaloneRuntimeGraph(descriptor, origin)
    const digest = `sha256:${'c'.repeat(64)}` as const
    const config = {
      version: 1 as const,
      rootDir: root,
      codex: { debugPort: 9229 },
      providers: [],
      plugins: [{
        id: 'conversations',
        entry,
        enabled: true,
        config: {},
        package: { version: '1.0.0', digest, moduleGeneration: 'gen-1', dependencies: [] },
        runtimeGraph: graph,
      }],
    }
    const standaloneComposition = await buildRendererCompositionSource(config, {
      managerPresentationMode: 'standalone',
      standaloneOwner: {
        rendererId: 'd'.repeat(64),
        profileId: 'work',
        generation: 'owner-1',
        managerOrigin: origin,
        isCurrent: () => true,
      },
      profileId: 'work',
      generation: 'owner-1',
      pluginActivation: {
        $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
        schemaVersion: 1,
        recordKind: 'active',
        profileId: 'work',
        revision: 1,
        lastGoodRevision: 1,
        runtimeGeneration: 'owner-1',
        plugins: [{
          id: 'conversations',
          version: '1.0.0',
          digest,
          moduleGeneration: 'gen-1',
          enabled: true,
          dependencies: [],
        }],
      },
      initialRegistryEpoch: 0,
      permission: { profileId: 'work', policies: [] },
    })

    expect(standaloneComposition.source).toContain('loadModule: () =>')
    expect(standaloneComposition.source).not.toContain('await Promise.all([')
    expect(standaloneComposition.source).toContain('initialStyles":[]')

    const desktopComposition = await buildRendererCompositionSource({
      ...config,
      plugins: [{ ...config.plugins[0]!, package: undefined }],
    })
    expect(desktopComposition.source).toContain('await Promise.all([')
    expect(desktopComposition.source).toContain('module: __cordisxPluginGraphModules[0]')
  })

  it('tracks dormant graph leases in resource registry without eager CSS fetch and retires cleanly', () => {
    const dom = installBrowserGlobals('http://127.0.0.1:43123/manager/plugins')
    const origin = 'http://127.0.0.1:43123'
    const baseUrl = `${origin}/api/renderer/graphs/${'e'.repeat(64)}/`
    const descriptor = {
      leaseId: 'f'.repeat(64),
      pluginId: 'dormant-demo',
      moduleGeneration: 'gen-dormant',
      baseUrl,
      entryUrl: `${baseUrl}module.js`,
      initialStyleUrls: [`${baseUrl}app.css`],
    }
    const graph = createStandaloneRuntimeGraph(descriptor, origin)
    dom.window.eval(resourceRegistryInstallSource())
    expect(dom.window.eval(graph.stageSource!)).toBe(true)
    expect(dom.window.document.querySelectorAll('link[rel="stylesheet"]').length).toBe(0)
    expect(dom.window.eval(graph.publishSource)).toBe(true)
    // Retiring a dormant plugin before it was ever loaded succeeds cleanly.
    expect(dom.window.eval(graph.retireSource)).toBe(true)
  })
})

describe('route-first activation, static seeding, single-flight mount & Desktop compatibility', () => {
  it('mounts Manager UI before dormant plugins finish, activates active-route plugin + deps first, and reconciles static v17 nav without duplicates', async () => {
    const convSource = 'file:///plugins/conversations.js'
    const depSource = 'file:///plugins/shared-dep.js'
    const dormantSource = 'file:///plugins/channel.js'
    const idleSource = 'file:///plugins/cli-proxy.js'
    const convSourceKey = sourceLocator({ id: 'conversations', source: convSource })!
    const url = `http://127.0.0.1:43123/manager/app/conversations%3Aopen-web/web-chat?source=${convSourceKey}`
    installBrowserGlobals(url)

    const order: string[] = []
    const convGate = defer<CordisXPluginModule>()
    const depLoaded = vi.fn(async () => {
      order.push('shared-dep:load')
      return {
        apply() {
          order.push('shared-dep:apply')
        },
      }
    })
    const convLoaded = vi.fn(async () => {
      order.push('conversations:load')
      return await convGate.promise
    })
    const channelLoaded = vi.fn(async () => {
      order.push('channel:load')
      return managerAppModule('channel', 'channels', 'channel-home', () => order.push('channel:apply'))
    })
    const idleLoaded = vi.fn(async () => {
      order.push('cli-proxy:load')
      return {
        apply() {
          order.push('cli-proxy:apply')
        },
      }
    })

    const policies = exactDomPermissionPolicies('work', [
      {
        id: 'conversations',
        entry: '/plugins/conversations.js',
        pointIds: ['manager.settings.navigation-items', 'manager.content'],
      },
      {
        id: 'channel',
        entry: '/plugins/channel.js',
        pointIds: ['manager.settings.navigation-items', 'manager.content'],
      },
    ])

    const runtime = await installCordisX([
      {
        id: 'shared-dep',
        source: depSource,
        enabled: true,
        config: {},
        revision: 0,
        manifest: {
          $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
          schemaVersion: 17,
          id: 'shared-dep',
          services: [],
          capabilities: [],
          contributions: { activation: 'on-route' },
        },
        package: {
          version: '1.0.0',
          digest: `sha256:${'1'.repeat(64)}`,
          moduleGeneration: 'gen-dep',
          dependencies: [],
        },
        loadModule: depLoaded,
      },
      {
        id: 'conversations',
        source: convSource,
        enabled: true,
        config: {},
        revision: 0,
        manifest: v17ManagerManifest('conversations', {
          activation: 'on-route',
          navId: 'open-web',
          routeId: 'web-chat',
          title: { en: 'Conversations', 'zh-CN': '对话' },
        }),
        package: {
          version: '1.0.0',
          digest: `sha256:${'2'.repeat(64)}`,
          moduleGeneration: 'gen-conv',
          dependencies: [{ id: 'shared-dep', range: '^1.0.0' }],
        },
        loadModule: convLoaded,
      },
      {
        id: 'channel',
        source: dormantSource,
        enabled: true,
        config: {},
        revision: 0,
        manifest: v17ManagerManifest('channel', {
          activation: 'on-route',
          navId: 'channels',
          routeId: 'channel-home',
          title: { en: 'Channels', 'zh-CN': '频道' },
        }),
        package: {
          version: '1.0.0',
          digest: `sha256:${'3'.repeat(64)}`,
          moduleGeneration: 'gen-chan',
          dependencies: [],
        },
        loadModule: channelLoaded,
      },
      {
        id: 'cli-proxy',
        source: idleSource,
        enabled: true,
        config: {},
        revision: 0,
        manifest: {
          $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
          schemaVersion: 17,
          id: 'cli-proxy',
          services: [],
          capabilities: [],
          contributions: { activation: 'on-idle' },
        },
        package: {
          version: '1.0.0',
          digest: `sha256:${'4'.repeat(64)}`,
          moduleGeneration: 'gen-idle',
          dependencies: [],
        },
        loadModule: idleLoaded,
      },
    ], {
      version: 'test',
      executionPlatform: 'posix',
      providers: [],
      profileId: 'work',
      generation: 'gen-route-first',
      hostKind: 'standalone',
      managerPresentationMode: 'standalone',
      permissionPolicies: policies,
      pluginActivation: {
        $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
        schemaVersion: 1,
        recordKind: 'active',
        profileId: 'work',
        revision: 1,
        lastGoodRevision: 1,
        runtimeGeneration: 'gen-route-first',
        plugins: [
          {
            id: 'shared-dep',
            version: '1.0.0',
            digest: `sha256:${'1'.repeat(64)}`,
            moduleGeneration: 'gen-dep',
            enabled: true,
            dependencies: [],
          },
          {
            id: 'conversations',
            version: '1.0.0',
            digest: `sha256:${'2'.repeat(64)}`,
            moduleGeneration: 'gen-conv',
            enabled: true,
            dependencies: [{ id: 'shared-dep', range: '^1.0.0' }],
          },
          {
            id: 'channel',
            version: '1.0.0',
            digest: `sha256:${'3'.repeat(64)}`,
            moduleGeneration: 'gen-chan',
            enabled: true,
            dependencies: [],
          },
          {
            id: 'cli-proxy',
            version: '1.0.0',
            digest: `sha256:${'4'.repeat(64)}`,
            moduleGeneration: 'gen-idle',
            enabled: true,
            dependencies: [],
          },
        ],
      },
    })
    activeRuntime = runtime

    // Manager UI mounted immediately BEFORE conversations finished loading!
    expect(document.documentElement.dataset.cordisxReady).toBe('true')
    expect(document.querySelector('[data-manager-surface="standalone"]')).not.toBeNull()

    // Static v17 contributions seeded nav & routes for BOTH conversations and dormant channel!
    const preSnapshot = runtime.snapshot()
    expect(preSnapshot.settingsNavigationItems?.map(item => item.id)).toEqual([
      'channel:channels',
      'conversations:open-web',
    ])
    expect(preSnapshot.navigation.routes.map(route => route.qualifiedId)).toEqual(
      expect.arrayContaining(['conversations:web-chat', 'channel:channel-home']),
    )
    // Dormant channel was NOT loaded yet!
    expect(channelLoaded).not.toHaveBeenCalled()

    // Dependency started & finished BEFORE conversations's loadModule!
    await vi.waitFor(() => expect(convLoaded).toHaveBeenCalledTimes(1))
    expect(order.slice(0, 3)).toEqual(['shared-dep:load', 'shared-dep:apply', 'conversations:load'])
    // Background idle plugin (`cli-proxy`) defers until active-route plugin (`conversations`) mounts!
    expect(idleLoaded).not.toHaveBeenCalled()

    // Release conversations module -> mounts cleanly & reconciles static nav without duplicates!
    convGate.resolve(managerAppModule('conversations', 'open-web', 'web-chat', () => order.push('conversations:apply')))
    await vi.waitFor(() => expect(order).toContain('conversations:apply'))
    await vi.waitFor(() => {
      const items = runtime.snapshot().settingsNavigationItems?.filter(item => item.id === 'conversations:open-web')
      expect(items).toHaveLength(1)
      expect(items?.[0]?.title).toBe('conversations Live')
    })
    const postConvSnapshot = runtime.snapshot()
    const convRoutes = postConvSnapshot.navigation.routes.filter(route =>
      route.qualifiedId === 'conversations:web-chat'
    )
    expect(convRoutes).toHaveLength(1)

    // Idle plugin activates in the background!
    await vi.waitFor(() => expect(idleLoaded).toHaveBeenCalledTimes(1), { timeout: 2_000 })
    // Dormant on-route channel is STILL unloaded until clicked/mounted!
    expect(channelLoaded).not.toHaveBeenCalled()

    // Concurrent mountManagerContent calls on dormant channel trigger SINGLE-FLIGHT load + activation!
    const seatA = document.createElement('div')
    const seatB = document.createElement('div')
    const [mountA, mountB] = await Promise.all([
      runtime.mountManagerContent!('channel:channels', { id: 'channel-home' }, seatA, {
        navigate: async () => {},
        back: async () => {},
      }),
      runtime.mountManagerContent!('channel:channels', { id: 'channel-home' }, seatB, {
        navigate: async () => {},
        back: async () => {},
      }),
    ])
    expect(channelLoaded).toHaveBeenCalledTimes(1)
    expect(seatB.querySelector('[data-lazy-mounted-plugin="channel"]')?.textContent).toBe('Mounted channel')
    await mountA.dispose()
    await mountB.dispose()

    // Zero duplicate nav items after channel activation!
    const finalSnapshot = runtime.snapshot()
    expect(finalSnapshot.settingsNavigationItems?.filter(item => item.id === 'channel:channels')).toHaveLength(1)
  })

  it('fails closed on mountManagerContent for permission-ungranted dormant plugins without loading their graph', async () => {
    installBrowserGlobals('http://127.0.0.1:43123/manager/plugins')
    const loadDenied = vi.fn(async () => managerAppModule('secret-app', 'open', 'home'))
    const runtime = await installCordisX([
      {
        id: 'secret-app',
        source: 'file:///plugins/secret-app.js',
        enabled: true,
        config: {},
        revision: 0,
        manifest: v17ManagerManifest('secret-app', {
          activation: 'on-route',
          navId: 'open',
          routeId: 'home',
        }),
        loadModule: loadDenied,
      },
    ], {
      version: 'test',
      executionPlatform: 'posix',
      providers: [],
      profileId: 'work',
      generation: 'gen-fail-closed',
      hostKind: 'standalone',
      managerPresentationMode: 'standalone',
      permissionPolicies: [],
    })
    activeRuntime = runtime

    // Permission is 'ask' -> static nav item projects permissionReview (fail-closed)
    const item = runtime.snapshot().settingsNavigationItems?.find(entry => entry.id === 'secret-app:open')
    expect(item?.permissionReview?.capability).toBe('ui.extension-points.render')

    // Attempting to mount content rejects WITHOUT calling loadModule!
    await expect(runtime.mountManagerContent!('secret-app:open', { id: 'home' }, document.createElement('div'), {
      navigate: async () => {},
      back: async () => {},
    })).rejects.toThrow('not activatable')
    expect(loadDenied).not.toHaveBeenCalled()
  })

  it('tracks dormant configured graphs in configuredPluginGraphGenerations and cleanly uninstalls dormant plugins', async () => {
    expect(configuredStartupGraphGenerations([{
      status: 'active',
      item: {
        id: 'configured-lazy',
        enabled: true,
        loadModule: async () => ({}),
        standaloneConfiguredGraph: true,
        artifactGeneration: 'graph-lazy-1',
      },
    } as unknown as PluginController])).toEqual([{ pluginId: 'configured-lazy', moduleGeneration: 'graph-lazy-1' }])

    installBrowserGlobals('http://127.0.0.1:43123/manager/plugins')
    const dormantLoader = vi.fn(async () => managerAppModule('dormant-pkg', 'open', 'home'))
    const previousActivation = {
      $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
      schemaVersion: 1 as const,
      recordKind: 'active' as const,
      profileId: 'work',
      revision: 1,
      lastGoodRevision: 1,
      runtimeGeneration: 'gen-lifecycle',
      plugins: [{
        id: 'dormant-pkg',
        version: '1.0.0',
        digest: `sha256:${'5'.repeat(64)}` as const,
        moduleGeneration: 'gen-dormant-1',
        enabled: true,
        dependencies: [],
      }],
    }
    const runtime = await installCordisX([
      {
        id: 'dormant-pkg',
        source: 'file:///plugins/dormant-pkg.js',
        enabled: true,
        config: {},
        revision: 0,
        manifest: v17ManagerManifest('dormant-pkg', { activation: 'on-route', navId: 'open', routeId: 'home' }),
        package: {
          version: '1.0.0',
          digest: `sha256:${'5'.repeat(64)}`,
          moduleGeneration: 'gen-dormant-1',
          dependencies: [],
        },
        loadModule: dormantLoader,
      },
    ], {
      version: 'test',
      executionPlatform: 'posix',
      providers: [],
      profileId: 'work',
      generation: 'gen-lifecycle',
      hostKind: 'standalone',
      managerPresentationMode: 'standalone',
      permissionPolicies: [],
      pluginActivation: previousActivation,
    })
    activeRuntime = runtime

    expect(dormantLoader).not.toHaveBeenCalled()
    expect(runtime.activePluginGeneration().plugins).toHaveLength(1)

    // Uninstall the dormant plugin through the real generation transaction lifecycle.
    const candidateActivation = {
      ...previousActivation,
      recordKind: 'candidate' as const,
      transactionId: 'tx-uninstall-dormant',
      revision: 2,
      lastGoodRevision: 1,
      plugins: [],
    }
    await runtime.stagePluginMutation({
      transactionId: 'tx-uninstall-dormant',
      operation: 'uninstall',
      previous: previousActivation,
      candidate: candidateActivation,
      targetId: 'dormant-pkg',
      affectedPluginIds: ['dormant-pkg'],
    })
    await runtime.commitPluginMutation('tx-uninstall-dormant')
    expect(runtime.activePluginGeneration().plugins).toEqual([])
    expect(dormantLoader).not.toHaveBeenCalled()
  })

  it('preserves eager activation in Desktop host mode and mounts parallel fibers cleanly', async () => {
    installBrowserGlobals('https://codex.local/')
    let desktopApplied = false
    let nonAgentServicesOk = false
    let agentAdmissionOk = false
    const desktopLoader = vi.fn(async (): Promise<CordisXPluginModule> => ({
      apply(ctx: Context) {
        desktopApplied = true
        nonAgentServicesOk = ctx.reflect.get('entities') !== undefined
          && ctx.reflect.get('agents') !== undefined
          && ctx.reflect.get('sessions') !== undefined
          && ctx.reflect.get('approvals') !== undefined
          && ctx.reflect.get('agentDetailNavigation') !== undefined
          && ctx.reflect.get('agentSessionDetailReferences') !== undefined
          && ctx.reflect.get('agentAdmission') === undefined
      },
    }))
    const agentPluginLoader = vi.fn(async (): Promise<CordisXPluginModule> => ({
      inject: ['agentAdmission'],
      apply(ctx: Context) {
        agentAdmissionOk = ctx.reflect.get('agentAdmission') !== undefined
          && ctx.reflect.get('agentPageFreshRoomNavigation') !== undefined
      },
    }))

    const runtime = await installCordisX([
      {
        id: 'desktop-slot-plugin',
        source: 'file:///plugins/desktop-slot.js',
        enabled: true,
        config: {},
        revision: 0,
        manifest: v17ManagerManifest('desktop-slot-plugin', { activation: 'on-route' }),
        loadModule: desktopLoader,
      },
      {
        id: 'agent-room-plugin',
        source: 'file:///plugins/agent-room.js',
        enabled: true,
        config: {},
        revision: 0,
        manifest: v17ManagerManifest('agent-room-plugin', { activation: 'on-route' }),
        loadModule: agentPluginLoader,
      },
    ], {
      version: 'test',
      executionPlatform: 'posix',
      workspaceCwd: '/private/tmp/cordisx-desktop-test',
      providers: [],
      profileId: 'work',
      generation: 'gen-desktop-eager',
      permissionPolicies: [],
    })
    activeRuntime = runtime

    // Desktop mode eagerly activates even v17 `on-route` plugins so Desktop slots never regress.
    expect(desktopLoader).toHaveBeenCalledTimes(1)
    expect(desktopApplied).toBe(true)
    expect(nonAgentServicesOk).toBe(true)
    expect(agentPluginLoader).toHaveBeenCalledTimes(1)
    expect(agentAdmissionOk).toBe(true)
  })

  it('plans standalone startup tiers accurately for route-first, on-startup, on-idle, and on-route plugins', () => {
    const makeController = (id: string, manifest: unknown, deps: string[] = []): PluginController => ({
      item: {
        id,
        source: `file:///plugins/${id}.js`,
        enabled: true,
        config: {},
        revision: 0,
        package: {
          version: '1.0.0',
          digest: `sha256:${'9'.repeat(64)}`,
          moduleGeneration: `gen-${id}`,
          dependencies: deps.map(dep => ({ id: dep, range: '^1.0.0' })),
        },
      },
      manifest: normalizePluginManifest(manifest, id),
      status: 'active',
      principalLive: true,
      activationState: 'dormant',
    } as unknown as PluginController)

    const controllers = [
      makeController('startup-core', {
        $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
        schemaVersion: 17,
        id: 'startup-core',
        services: [],
        capabilities: [],
        contributions: { activation: 'on-startup' },
      }),
      makeController(
        'conversations',
        v17ManagerManifest('conversations', {
          activation: 'on-route',
          navId: 'open-web',
          routeId: 'web-chat',
        }),
      ),
      makeController(
        'channel',
        v17ManagerManifest('channel', {
          activation: 'on-route',
          navId: 'channels',
          routeId: 'channel-home',
        }),
      ),
      makeController('legacy-helper', undefined),
    ]

    const plan = planStandaloneStartupActivation(controllers, {
      kind: 'manager-content',
      id: 'conversations:open-web',
      reference: { id: 'web-chat' },
    })
    expect(plan.eagerControllers.map(c => c.item.id)).toEqual(['startup-core'])
    expect(plan.routePrefetchControllers.map(c => c.item.id)).toEqual(['conversations'])
    expect(plan.idleControllers.map(c => c.item.id)).toEqual(['legacy-helper'])
  })
})
