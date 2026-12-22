import React, { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { readManagerAddress } from '../packages/cli/src/independent-manager/manager-document-address.js'
import { managerAddress } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import { managerHeaderBackRoute } from '../packages/cli/src/renderer/manager/model/header-navigation.js'
import { primaryFor } from '../packages/cli/src/renderer/manager/model/routes.js'
import { canAccessManagerRoute } from '../packages/cli/src/renderer/manager/model/rbac-client.js'
import { evaluateEffectivePermissions } from '../packages/cli/src/rbac-evaluator.js'
import { ModelProviderRegistry, type ModelProviderSnapshot } from '../packages/cli/src/renderer/model-providers.js'
import {
  activeManagedConsoleSeat,
  registerManagedConsoleSeat,
} from '../packages/cli/src/renderer/managed-console-seats.js'
import { createBrowserManagedServiceConsole } from '../packages/cli/src/renderer/managed-service-console-view.js'
import { NavigationRegistry, OutletRegistry, PageRegistry } from '../packages/cli/src/renderer/navigation.js'
import { HostContextStore } from '../packages/cli/src/renderer/validation.js'
import { CORDISX_PAGE_SCHEMA_V4, CORDISX_ROUTE_SCHEMA_V2 } from '../packages/cli/src/contracts.js'
import type { ManagerModel, ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { catalogFixture, catalogView } from './helpers/catalog-management-fixture.js'
import { TestCodexRouteHistory } from './helpers/codex-route-history.js'
import { reactManagerFixture } from './helpers/react-manager.js'
import { fakeI18n, FakeOutlet } from './suites/navigation.fixtures.js'

function minimalSnapshot(locale = 'zh-CN'): ManagerSnapshot {
  return {
    version: '1.3.2',
    plugins: [],
    registrations: [],
    commands: [],
    navigation: { routes: [], pages: [], outlets: [] },
    localization: { locale, fallbackLocale: 'en', availableLocales: ['en', 'zh-CN'] },
    localeCatalogs: [],
    localizationDiagnostics: [],
    platform: { hostId: 'standalone', capabilities: [] },
    permissions: [],
  } as unknown as ManagerSnapshot
}

describe('Model service detail route, mounting, and UI', () => {
  it('parses, serializes, and authorizes /manager/model-services/<providerId> routes', () => {
    const snapshot = minimalSnapshot()
    expect(readManagerAddress('/manager/model-services/defaults')).toEqual({ kind: 'model-defaults' })
    expect(readManagerAddress('/manager/model-services/fm-aiden')).toEqual({
      kind: 'model-service-detail',
      providerId: 'fm-aiden',
    })
    expect(readManagerAddress('/manager/model-services/custom%3Aopenai')).toEqual({
      kind: 'model-service-detail',
      providerId: 'custom:openai',
    })
    expect(managerAddress({ kind: 'model-service-detail', providerId: 'fm-aiden' }, snapshot)).toBe(
      '/manager/model-services/fm-aiden',
    )
    expect(primaryFor({ kind: 'model-service-detail', providerId: 'fm-aiden' })).toBe('model-services')
    expect(managerHeaderBackRoute({ kind: 'model-service-detail', providerId: 'fm-aiden' })).toEqual({
      kind: 'primary',
      page: 'model-services',
    })

    const viewer = evaluateEffectivePermissions({ isAdmin: false, roleId: 'viewer' })
    const modelAdmin = evaluateEffectivePermissions({
      isAdmin: false,
      roleId: 'models',
      role: { allow: ['host.models.manage'], deny: [] },
    })
    expect(canAccessManagerRoute({ kind: 'model-service-detail', providerId: 'fm-aiden' }, viewer)).toBe(false)
    expect(canAccessManagerRoute({ kind: 'model-service-detail', providerId: 'fm-aiden' }, modelAdmin)).toBe(true)
  })

  it('preserves pluginId and owner-bound detailRoute on HostModelProvider', async () => {
    const registry = new ModelProviderRegistry(async () => [
      {
        providerId: 'aiden',
        pluginId: 'aiden',
        title: 'Aiden',
        models: [{ id: 'aiden-pro', label: 'Aiden Pro' }],
      },
      {
        providerId: 'fm-aiden',
        pluginId: 'model-services',
        title: 'Aiden (fakemodel)',
        models: [{ id: 'fm-model', label: 'FM Model' }],
      },
    ])
    try {
      const aiden = registry.bind('aiden', 'gen-1', () => true)
      const ms = registry.bind('model-services', 'gen-1', () => true)
      aiden.facade.present(
        {
          providerId: 'aiden',
          title: 'Aiden',
          icon: 'host:key',
          detailRoute: { id: 'manager' },
        } as Parameters<typeof aiden.facade.present>[0],
      )
      ms.facade.present(
        {
          providerId: 'fm-aiden',
          title: 'Aiden（fakemodel）',
          icon: 'host:key',
          detailRoute: { id: 'provider-detail', params: { kind: 'aiden' } },
        } as Parameters<typeof ms.facade.present>[0],
      )
      // Reject malformed detailRoute
      expect(() =>
        aiden.facade.present(
          {
            providerId: 'other',
            title: 'Other',
            icon: 'host:key',
            detailRoute: { id: '../escape' },
          } as Parameters<typeof aiden.facade.present>[0],
        )
      ).toThrow()

      await registry.refresh()
      const snapshot = registry.snapshot()
      expect(snapshot.providers.find(item => item.providerId === 'aiden')).toMatchObject({
        pluginId: 'aiden',
        detailRoute: { id: 'manager' },
      })
      expect(snapshot.providers.find(item => item.providerId === 'fm-aiden')).toMatchObject({
        pluginId: 'model-services',
        detailRoute: { id: 'provider-detail', params: { kind: 'aiden' } },
      })
    } finally {
      registry.dispose()
    }
  })

  it('mounts model provider detail routes via manager.content without requiring navigation-items slot', async () => {
    const fixture = reactManagerFixture()
    const pages = new PageRegistry()
    const outlets = new OutletRegistry()
    const i18n = fakeI18n()
    const seatFor = i18n.seatFor.bind(i18n)
    Object.assign(i18n, {
      subscribeInternal: () => () => {},
      seatFor: (...args: Parameters<typeof seatFor>) => {
        const seat = seatFor(...args)
        const snap = seat.getSnapshot()
        return { ...seat, getSnapshot: () => snap }
      },
    })
    const navigation = new NavigationRegistry(pages, outlets, i18n, new TestCodexRouteHistory(), new HostContextStore())
    const container = fixture.document.createElement('div')
    fixture.document.body.append(container)

    outlets.declare(
      {
        schemaVersion: 1,
        id: 'manager.content',
        authority: 'host-adapter',
        scope: 'manager',
        preferredPlacement: 'absolute',
        contextPolicy: 'semantic',
        presentationGroup: 'manager',
      },
      new FakeOutlet(container),
      path => path.startsWith('/manager/extensions/'),
    )

    let denyManagerContent = false
    navigation.setAccessResolver(
      {
        decision: (_owner, pointId) =>
          pointId === 'manager.content'
            ? {
              policy: 'allow',
              effectivePolicy: denyManagerContent ? 'deny' : 'allow',
              authorized: !denyManagerContent,
            }
            : { policy: 'deny', effectivePolicy: 'deny', authorized: false, reason: 'navigation-items denied' },
        authorizeSurfaceRoute: () => ({
          policy: 'deny',
          effectivePolicy: 'deny',
          authorized: false,
          reason: 'manager.settings.navigation-items is denied',
        }),
        authorizeOutletRoute: () => ({
          policy: 'allow',
          effectivePolicy: denyManagerContent ? 'deny' : 'allow',
          authorized: !denyManagerContent,
        }),
        authorizeOutletPage: () => ({
          policy: 'allow',
          effectivePolicy: denyManagerContent ? 'deny' : 'allow',
          authorized: !denyManagerContent,
        }),
        authorizeOutletPageCommand: () => ({ policy: 'allow', effectivePolicy: 'allow', authorized: true }),
      } as unknown as Parameters<typeof navigation.setAccessResolver>[0],
    )

    let receivedParams: Record<string, unknown> | undefined
    let seatAuthorized = false
    pages.register(
      'aiden',
      {
        $schema: CORDISX_PAGE_SCHEMA_V4,
        schemaVersion: 4,
        id: 'detail-page',
        title: { key: 'title', fallback: 'Aiden' },
        description: { key: 'desc', fallback: 'Aiden detail' },
        icon: 'host:key',
      },
      mountCtx => {
        receivedParams = { ...mountCtx.params }
        const child = mountCtx.document.createElement('div')
        child.dataset.customDetail = 'mounted'
        mountCtx.container.append(child)
        seatAuthorized = activeManagedConsoleSeat(child, 'aiden')
        return () => {
          child.remove()
        }
      },
    )
    navigation.register('aiden', {
      $schema: CORDISX_ROUTE_SCHEMA_V2,
      schemaVersion: 2,
      id: 'provider-detail',
      outlet: 'manager.content',
      path: '/manager/extensions/aiden/provider/:kind',
      page: 'detail-page',
      title: { key: 'title', fallback: 'Aiden' },
      description: { key: 'desc', fallback: 'Aiden detail' },
    })

    try {
      const mount = await navigation.mountModelProviderDetail(
        'aiden',
        { id: 'provider-detail', params: { kind: 'aiden' } },
        container,
      )
      expect(receivedParams).toEqual({ kind: 'aiden' })
      expect(seatAuthorized).toBe(true)
      expect(container.querySelector('[data-custom-detail="mounted"]')).not.toBeNull()
      await mount.dispose()

      denyManagerContent = true
      await expect(
        navigation.mountModelProviderDetail('aiden', { id: 'provider-detail', params: { kind: 'aiden' } }, container),
      ).rejects.toThrow()
    } finally {
      await navigation.dispose()
      container.remove()
      await fixture.dispose()
    }
  })

  it('forwards validated landingPath in renderer managed console mount() and readBrowserEntry()', async () => {
    const fixture = reactManagerFixture()
    const seat = fixture.document.createElement('div')
    const target = fixture.document.createElement('div')
    seat.append(target)
    fixture.document.body.append(seat)
    const abort = new AbortController()
    registerManagedConsoleSeat(seat, 'model-services', abort.signal)
    const calls: unknown[] = []
    const binding = {
      bindingId: 'binding-1',
      identity: { source: 'https://example.test/source', pluginId: 'model-services', serviceId: 'gateway' },
      scope: { profileId: 'profile-1', generation: 'host-one' },
    } as const
    const consoleApi = createBrowserManagedServiceConsole({
      descriptor: {
        contract: 'cordisx.managed-service-console/v1',
        serviceGeneration: 'gen-1',
        nativeMount: true,
        browserEntry: true,
      },
      binding,
      owner: 'model-services',
      nextId: () => `id-${calls.length + 1}`,
      invoke: async request => {
        calls.push(request)
        if (request.operation === 'consoleBrowser' && request.request.action === 'issue') {
          return {
            status: 'available',
            binding,
            serviceGeneration: 'gen-1',
            origin: 'http://example.cordisx-console.localhost:18302',
            url: `http://example.cordisx-console.localhost:18302/auth/managed-console/browser?ticket=${'a'.repeat(32)}`,
          }
        }
        return { status: 'mounted' }
      },
    }) as ReturnType<typeof createBrowserManagedServiceConsole> & {
      mount(
        target: HTMLElement,
        options?: { readonly signal?: AbortSignal; readonly landingPath?: string },
      ): ReturnType<ReturnType<typeof createBrowserManagedServiceConsole>['mount']>
      readBrowserEntry(options?: { readonly signal?: AbortSignal; readonly landingPath?: string }): Promise<unknown>
    }

    const previousResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver

    try {
      const browserEntry = await consoleApi.readBrowserEntry({ landingPath: '/providers/aiden' })
      expect(browserEntry).toMatchObject({ status: 'available' })
      expect(calls[0]).toMatchObject({
        operation: 'consoleBrowser',
        request: { action: 'issue', landingPath: '/providers/aiden' },
      })

      const invalidBrowser = await consoleApi.readBrowserEntry({ landingPath: '/providers/../secret' })
      expect(invalidBrowser).toEqual({ status: 'unavailable', reason: 'failed' })

      const mounted = await consoleApi.mount(target, { landingPath: '/pools' })
      expect(mounted).toMatchObject({ status: 'mounted' })
      expect(calls.find(item => (item as { operation?: string }).operation === 'consoleView')).toMatchObject({
        operation: 'consoleView',
        request: { action: 'mount', landingPath: '/pools' },
      })
      if (mounted.status === 'mounted') await mounted.dispose()

      const invalidMount = await consoleApi.mount(target, { landingPath: '//evil.invalid/pools' })
      expect(invalidMount).toEqual({ status: 'unavailable', reason: 'failed' })
    } finally {
      globalThis.ResizeObserver = previousResizeObserver
      abort.abort()
      seat.remove()
      await fixture.dispose()
    }
  })

  it('opens detail page when clicking avatar or title without toggling card collapse (including empty providers)', async () => {
    const fixture = reactManagerFixture()
    const { ModelServicesPage } = await import('../packages/cli/src/renderer/manager/pages/ModelServicesPage.js')
    const host = catalogFixture([
      catalogView({
        bindingRef: 'binding-openrouter',
        providerId: 'openrouter',
        title: 'OpenRouter',
      }),
    ])
    const snapshot: ModelProviderSnapshot = {
      loading: false,
      entries: [],
      providers: [
        {
          providerId: 'aiden',
          pluginId: 'aiden',
          title: 'Aiden',
          icon: 'host:key',
          models: [],
        },
        {
          providerId: 'deepseek',
          pluginId: 'native',
          title: 'DeepSeek',
          icon: 'host:key',
          models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }],
        },
      ],
    }
    const registry = {
      subscribe: () => () => {},
      refresh: async () => {},
      snapshot: () => snapshot,
      hasLiveSource: () => true,
      management: host.client,
    }
    const opened: string[] = []
    try {
      await host.client.refresh()
      await fixture.render(
        <ModelServicesPage
          registry={registry as unknown as ModelProviderRegistry}
          locale="zh-CN"
          onOpenProviderDetail={id => opened.push(id)}
        />,
      )

      // CatalogBinding: clicking avatar/title opens detail without expanding
      const bindingCard = fixture.element('[data-binding-ref="binding-openrouter"]')
      const bindingToggle = bindingCard.querySelector('.cxmc-binding-toggle') as HTMLButtonElement
      expect(bindingToggle.getAttribute('aria-expanded')).toBe('false')
      await fixture.click('[data-binding-ref="binding-openrouter"] [data-provider-detail-trigger="avatar"]')
      await fixture.click('[data-binding-ref="binding-openrouter"] [data-provider-detail-trigger="title"]')
      expect(opened).toEqual(['openrouter', 'openrouter'])
      expect(bindingToggle.getAttribute('aria-expanded')).toBe('false')
      await fixture.click('[data-binding-ref="binding-openrouter"] .cxmc-binding-toggle')
      expect(bindingToggle.getAttribute('aria-expanded')).toBe('true')

      // UnifiedProviderCard (0 models -> disabled toggle): avatar & title STILL open detail!
      const cards = [...fixture.document.querySelectorAll('.cxms-provider')]
      const aidenCard = cards.find(node => node.textContent?.includes('Aiden'))!
      const aidenToggle = aidenCard.querySelector('.cxms-provider-toggle') as HTMLButtonElement
      expect(aidenToggle.disabled).toBe(true)
      await act(async () => {
        ;(aidenCard.querySelector('[data-provider-detail-trigger="avatar"]') as HTMLButtonElement).click()
        ;(aidenCard.querySelector('[data-provider-detail-trigger="title"]') as HTMLButtonElement).click()
      })
      expect(opened).toEqual(['openrouter', 'openrouter', 'aiden', 'aiden'])

      // UnifiedProviderCard (with models): avatar/title do not toggle, header toggle still works
      const deepseekCard = cards.find(node => node.textContent?.includes('DeepSeek'))!
      const deepseekToggle = deepseekCard.querySelector('.cxms-provider-toggle') as HTMLButtonElement
      expect(deepseekToggle.getAttribute('aria-expanded')).toBe('false')
      await act(async () => {
        ;(deepseekCard.querySelector('[data-provider-detail-trigger="title"]') as HTMLButtonElement).click()
      })
      expect(opened.at(-1)).toBe('deepseek')
      expect(deepseekToggle.getAttribute('aria-expanded')).toBe('false')
      await act(async () => {
        deepseekToggle.click()
      })
      expect(deepseekToggle.getAttribute('aria-expanded')).toBe('true')
    } finally {
      await fixture.dispose()
    }
  })

  it('renders plugin custom detail route with fallback on error, and renders default detail page otherwise', async () => {
    const fixture = reactManagerFixture()
    const { ModelServiceDetailPage } = await import(
      '../packages/cli/src/renderer/manager/pages/ModelServiceDetailPage.js'
    )
    const { ManagerHeader } = await import('../packages/cli/src/renderer/manager/components/ManagerHeader.js')
    const snapshot: ModelProviderSnapshot = {
      loading: false,
      entries: [],
      providers: [
        {
          providerId: 'fm-aiden',
          pluginId: 'model-services',
          title: 'Aiden（fakemodel）',
          icon: 'host:key',
          detailRoute: { id: 'provider-detail', params: { kind: 'aiden' } },
          models: [{ id: 'aiden-pro', label: 'Aiden Pro' }],
        },
        {
          providerId: 'plain-openai',
          pluginId: 'native',
          title: 'OpenAI',
          icon: 'host:key',
          defaultModelId: 'gpt-4o',
          models: [
            { id: 'gpt-4o', label: 'GPT-4o' },
            { id: 'gpt-4o-mini', label: 'GPT-4o mini' },
          ],
        },
      ],
    }
    const registry = {
      subscribe: () => () => {},
      refresh: async () => {},
      snapshot: () => snapshot,
      hasLiveSource: () => true,
    } as unknown as ModelProviderRegistry

    let shouldFailMount = false
    const mountModelProviderDetail = vi.fn(async (owner, reference, container) => {
      if (shouldFailMount) throw new Error('plugin mount failed')
      const el = container.ownerDocument.createElement('div')
      el.dataset.mountedPluginDetail = `${owner}:${reference.id}:${String(reference.params?.kind ?? '')}`
      container.append(el)
      return {
        routeId: `${owner}:${reference.id}`,
        pageId: `${owner}:page`,
        abort: vi.fn(),
        dispose: vi.fn(async () => el.remove()),
      }
    })
    const model = {
      modelProviders: registry,
      mountModelProviderDetail,
      closeManagerContent: vi.fn(async () => {}),
    } as unknown as ManagerModel
    const router = {
      route: { kind: 'model-service-detail' as const, providerId: 'fm-aiden' },
      navigate: vi.fn(),
      replace: vi.fn(),
      openDetail: vi.fn(),
      back: vi.fn(),
      capture: () => [{ kind: 'primary' as const, page: 'model-services' as const }],
    }

    try {
      // 1. Plugin-customized detail route + ManagerHeader breadcrumb
      const headerActionsSeat = fixture.document.createElement('div')
      await fixture.render(
        <>
          <ManagerHeader
            router={router as unknown as Parameters<typeof ManagerHeader>[0]['router']}
            snapshot={minimalSnapshot('zh-CN')}
            model={model}
            surface="modal"
            standaloneMode={true}
            workspaceMode={false}
          />
          <ModelServiceDetailPage
            model={model}
            router={router}
            providerId="fm-aiden"
            locale="zh-CN"
            headerActionsSeat={headerActionsSeat}
          />
        </>,
      )
      expect(fixture.document.body.textContent).toContain('模型服务')
      expect(fixture.document.body.textContent).toContain('Aiden（fakemodel）')
      expect(
        fixture.document.querySelector('[data-manager-page-header-actions="true"]')?.hasAttribute('hidden'),
      ).toBe(false)
      expect(mountModelProviderDetail).toHaveBeenCalledWith(
        'model-services',
        { id: 'provider-detail', params: { kind: 'aiden' } },
        expect.any(HTMLElement),
        expect.objectContaining({ headerActions: headerActionsSeat }),
      )
      expect(
        fixture.document.querySelector('[data-mounted-plugin-detail="model-services:provider-detail:aiden"]'),
      ).not.toBeNull()

      // 2. Plugin mount error -> fallback button switches cleanly to default detail view
      shouldFailMount = true
      await fixture.render(
        <ModelServiceDetailPage
          model={model}
          router={router}
          providerId="fm-aiden"
          locale="zh-CN"
          headerActionsSeat={headerActionsSeat}
        />,
      )
      expect(fixture.document.querySelector('[data-model-service-detail-error="true"]')).not.toBeNull()
      await fixture.click('[data-model-service-detail-error="true"] button:last-of-type')
      expect(fixture.document.querySelector('[data-model-service-detail-mode="default"]')).not.toBeNull()
      expect(fixture.document.body.textContent).toContain('Aiden Pro')

      // 3. Provider without detailRoute -> default CordisX detail page with searchable models
      await fixture.render(
        <ModelServiceDetailPage
          model={model}
          router={{ ...router, route: { kind: 'model-service-detail', providerId: 'plain-openai' } }}
          providerId="plain-openai"
          locale="zh-CN"
        />,
      )
      expect(fixture.document.querySelector('[data-model-service-detail-mode="default"]')).not.toBeNull()
      expect(fixture.document.body.textContent).toContain('OpenAI')
      expect(fixture.document.body.textContent).toContain('GPT-4o')
      expect(fixture.document.body.textContent).toContain('GPT-4o mini')
    } finally {
      await fixture.dispose()
    }
  })

  it('resolves contentInset=none presentation for non-rail detail routes and enables full-bleed embedded sizing', async () => {
    const fixture = reactManagerFixture()
    const { ModelServiceDetailPage } = await import(
      '../packages/cli/src/renderer/manager/pages/ModelServiceDetailPage.js'
    )
    const { useEmbeddedModelDetail } = await import(
      '../packages/cli/src/renderer/manager/hooks/useEmbeddedModelDetail.js'
    )
    const pages = new PageRegistry()
    const outlets = new OutletRegistry()
    const i18n = fakeI18n()
    const seatFor = i18n.seatFor.bind(i18n)
    Object.assign(i18n, {
      subscribeInternal: () => () => {},
      seatFor: (...args: Parameters<typeof seatFor>) => {
        const seat = seatFor(...args)
        const snap = seat.getSnapshot()
        return { ...seat, getSnapshot: () => snap }
      },
    })
    const navigation = new NavigationRegistry(pages, outlets, i18n, new TestCodexRouteHistory(), new HostContextStore())
    const outletContainer = fixture.document.createElement('div')
    outlets.declare(
      {
        schemaVersion: 1,
        id: 'manager.content',
        authority: 'host-adapter',
        scope: 'manager',
        preferredPlacement: 'absolute',
        contextPolicy: 'semantic',
        presentationGroup: 'manager',
      },
      new FakeOutlet(outletContainer),
      path => path.startsWith('/manager/extensions/'),
    )
    pages.register(
      'model-services',
      {
        $schema: CORDISX_PAGE_SCHEMA_V4,
        schemaVersion: 4,
        id: 'provider-detail',
        contentInset: 'none',
        title: { key: 'title', fallback: 'fakemodel' },
        description: { key: 'desc', fallback: 'fakemodel detail' },
        icon: 'host:key',
      },
      mountCtx => {
        const stack = mountCtx.document.createElement('div')
        stack.className = 'cxr-ui-stack'
        stack.dataset.fill = 'true'
        const iframe = mountCtx.document.createElement('iframe')
        iframe.title = 'fakemodel console'
        stack.append(iframe)
        mountCtx.container.append(stack)
        return () => stack.remove()
      },
    )
    navigation.register('model-services', {
      $schema: CORDISX_ROUTE_SCHEMA_V2,
      schemaVersion: 2,
      id: 'provider-detail',
      outlet: 'manager.content',
      path: '/manager/extensions/model-services/provider/:kind',
      page: 'provider-detail',
      title: { key: 'title', fallback: 'fakemodel' },
      description: { key: 'desc', fallback: 'fakemodel detail' },
    })

    // Without ctx.managerContent.register(), managerContentPresentation stays undefined,
    // while modelProviderDetailPresentation resolves the page's contentInset='none'.
    expect(
      navigation.managerContentPresentation('model-services', { id: 'provider-detail', params: { kind: 'aiden' } }),
    ).toBeUndefined()
    expect(
      navigation.modelProviderDetailPresentation('model-services', {
        id: 'provider-detail',
        params: { kind: 'aiden' },
      }),
    ).toMatchObject({ contentInset: 'none', title: 'fakemodel' })

    const snapshot: ModelProviderSnapshot = {
      loading: false,
      entries: [],
      providers: [{
        providerId: 'fm-aiden',
        pluginId: 'model-services',
        title: 'Aiden（fakemodel）',
        icon: 'host:key',
        detailRoute: { id: 'provider-detail', params: { kind: 'aiden' } },
        models: [],
      }],
    }
    const registry = {
      subscribe: () => () => {},
      refresh: async () => {},
      snapshot: () => snapshot,
      hasLiveSource: () => true,
    } as unknown as ModelProviderRegistry
    const model = {
      subscribe: () => () => {},
      snapshot: () => minimalSnapshot('zh-CN'),
      modelProviders: registry,
      modelProviderDetailPresentation: (
        owner: string,
        ref: { readonly id: string; readonly params?: Record<string, string> },
      ) => navigation.modelProviderDetailPresentation(owner, ref),
      mountModelProviderDetail: (
        owner: string,
        ref: { readonly id: string; readonly params?: Record<string, string> },
        container: HTMLElement,
      ) => navigation.mountModelProviderDetail(owner, ref, container),
      closeManagerContent: () => navigation.closeManagerContent(),
    } as unknown as ManagerModel
    const router = {
      route: { kind: 'model-service-detail' as const, providerId: 'fm-aiden' },
      navigate: vi.fn(),
      replace: vi.fn(),
      openDetail: vi.fn(),
      back: vi.fn(),
      capture: () => [{ kind: 'primary' as const, page: 'model-services' as const }],
    }

    function EmbeddedHostProbe() {
      const embedded = useEmbeddedModelDetail(router.route, model)
      return (
        <div className="cxr-content" data-content-layout={embedded ? 'embedded' : 'document'}>
          <ModelServiceDetailPage model={model} router={router} providerId="fm-aiden" locale="zh-CN" />
        </div>
      )
    }

    try {
      await fixture.render(<EmbeddedHostProbe />)
      await vi.waitFor(() => {
        expect(fixture.document.querySelector('iframe[title="fakemodel console"]')).not.toBeNull()
      })
      expect(fixture.element('.cxr-content').dataset.contentLayout).toBe('embedded')
      const host = fixture.element('.cxmsd-plugin-host')
      expect(host.dataset.contentInset).toBe('none')
      const pageEl = fixture.element('[data-cordisx-manager-page]')
      expect(pageEl.style.width).toBe('100%')
      expect(pageEl.style.height).toBe('100%')
      expect(fixture.element('[data-cordisx-manager-page-body]').dataset.cordisxPageContentInset).toBe('none')
    } finally {
      await fixture.render(null)
      await navigation.dispose()
      await fixture.dispose()
    }
  })
})
