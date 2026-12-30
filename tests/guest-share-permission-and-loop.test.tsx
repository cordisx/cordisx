import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CORDISX_CAPABILITY_CATALOG_VERSION } from '../packages/cli/src/capability-risk-catalog.js'
import { publishSessionPrincipal } from '../packages/cli/src/independent-manager/standalone-session-principal.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V3 } from '../packages/cli/src/permission-contracts.js'
import { domPermissionAuthorizationKeyV3 } from '../packages/cli/src/permission-model-v3.js'
import { installStandaloneManager } from '../packages/cli/src/renderer/manager/install-standalone.js'
import { MemoryPermissionPolicyStore, PermissionBroker } from '../packages/cli/src/renderer/platform.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V11, normalizeUsageManifestV11 } from '../packages/cli/src/usage-permissions.js'
import { managerModel, managerSnapshot } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  AnimatedBrandMark: () => <span />,
  BrandMark: () => <span />,
  createBrandMarkElement: (document: Document) => document.createElement('span'),
}))
vi.mock('../packages/cli/src/renderer/host-ui/HostIcon.js', () => ({ HostIcon: () => <span /> }))
vi.mock('../packages/cli/src/renderer/host-ui/HostBrandIcon.js', () => ({ HostBrandIcon: () => <span /> }))

const GUEST_SHARE_ID = 'NAFS3fDMReDnIhnMTIOj9w'
const GUEST_PRINCIPAL = {
  mode: 'guest-readonly' as const,
  canManageShares: false,
  shareId: GUEST_SHARE_ID,
  scope: {
    providerId: 'fm-aiden',
    remoteSessionId: '01a2ac53-114c-7a62-99db-684e6dd085a5',
    allowLiveStream: true,
  },
}

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  __cordisxSessionPrincipalV1: (globalThis as { __cordisxSessionPrincipalV1?: unknown }).__cordisxSessionPrincipalV1,
}

afterEach(() => {
  Object.assign(globalThis, savedGlobals)
  if (savedGlobals.__cordisxSessionPrincipalV1 === undefined) {
    delete (globalThis as { __cordisxSessionPrincipalV1?: unknown }).__cordisxSessionPrincipalV1
  }
})

function buildManifest(pluginId: string, points: readonly string[]) {
  return normalizeUsageManifestV11({
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V11,
    schemaVersion: 11,
    id: pluginId,
    services: [],
    capabilities: [
      { name: 'ui.extension-points.render', required: false, scope: { extensionPoints: [...points] } },
    ],
  }, pluginId)
}

function createBroker() {
  const store = new MemoryPermissionPolicyStore()
  const request = vi.fn(async () => 'deny' as const)
  const requestV2 = vi.fn(async () => undefined)
  const broker = new PermissionBroker(
    store,
    { request },
    () => new Date(),
    50,
    'default',
    'runtime',
    undefined,
    undefined,
    { request: requestV2, requestV3: requestV2, requestV4: requestV2, requestUsageV6: requestV2 },
  )
  return { broker, store, requestV2 }
}

describe('guest-readonly share extension-point authorization & anti-loop guard', () => {
  it('authorizes conversations manager.content and manager.settings.navigation-items under guest-readonly without prior persistent allow', async () => {
    ;(globalThis as { __cordisxSessionPrincipalV1?: unknown }).__cordisxSessionPrincipalV1 = GUEST_PRINCIPAL
    const { broker, requestV2 } = createBroker()
    const convIdentity = { id: 'conversations', source: 'https://renderer.cordisx.invalid/plugin/conv' }
    const otherIdentity = { id: 'other-plugin', source: 'https://renderer.cordisx.invalid/plugin/other' }

    const unregisterConv = broker.register(
      convIdentity,
      buildManifest('conversations', ['manager.content', 'manager.settings.navigation-items', 'composer.toolbar']),
      { pluginId: 'conversations', moduleGeneration: 'gen-1' },
    )
    const unregisterOther = broker.register(
      otherIdentity,
      buildManifest('other-plugin', ['manager.content', 'manager.settings.navigation-items']),
      { pluginId: 'other-plugin', moduleGeneration: 'gen-2' },
    )

    try {
      for (const point of ['manager.content', 'manager.settings.navigation-items']) {
        expect(broker.domAccess(convIdentity, point)).toMatchObject({
          authorized: true,
          state: 'allowed',
          reason: 'permission.guest-share',
          policy: 'allow',
        })
        expect(await broker.requestDomAccess(convIdentity, point)).toMatchObject({
          authorized: true,
          state: 'allowed',
          reason: 'permission.guest-share',
        })
      }

      // Non-allowlisted extension points on conversations remain review-pending.
      expect(broker.domAccess(convIdentity, 'composer.toolbar')).toMatchObject({
        authorized: false,
        state: 'pending',
        reason: 'permission.review-pending',
      })

      // Non-allowlisted plugins remain review-pending even in guest-readonly sessions.
      expect(broker.domAccess(otherIdentity, 'manager.content')).toMatchObject({
        authorized: false,
        state: 'pending',
        reason: 'permission.review-pending',
      })

      expect(requestV2).not.toHaveBeenCalled()
    } finally {
      unregisterConv()
      unregisterOther()
    }
  })

  it('respects explicit deny-persistent policy on conversations even in guest-readonly sessions', async () => {
    ;(globalThis as { __cordisxSessionPrincipalV1?: unknown }).__cordisxSessionPrincipalV1 = GUEST_PRINCIPAL
    const convIdentity = { id: 'conversations', source: 'https://renderer.cordisx.invalid/plugin/conv' }
    const store = new MemoryPermissionPolicyStore([], [], [{
      $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V3,
      schemaVersion: 3,
      key: domPermissionAuthorizationKeyV3({
        profileId: 'default',
        identity: { source: convIdentity.source, pluginId: convIdentity.id },
        pointId: 'manager.content',
        catalogVersion: CORDISX_CAPABILITY_CATALOG_VERSION,
      }),
      policy: 'deny-persistent',
    }])
    const broker = new PermissionBroker(
      store,
      { request: async () => 'deny' },
      () => new Date(),
      50,
      'default',
      'runtime',
    )
    const unregister = broker.register(
      convIdentity,
      buildManifest('conversations', ['manager.content', 'manager.settings.navigation-items']),
      { pluginId: 'conversations', moduleGeneration: 'gen-1' },
    )
    try {
      expect(broker.domAccess(convIdentity, 'manager.content')).toMatchObject({
        authorized: false,
        state: 'denied',
        reason: 'permission.denied-persistent',
      })
      // Un-denied point remains allowed.
      expect(broker.domAccess(convIdentity, 'manager.settings.navigation-items')).toMatchObject({
        authorized: true,
        state: 'allowed',
        reason: 'permission.guest-share',
      })
    } finally {
      unregister()
      broker.dispose()
    }
  })

  it('does not auto-authorize conversations when session principal is not guest-readonly', () => {
    delete (globalThis as { __cordisxSessionPrincipalV1?: unknown }).__cordisxSessionPrincipalV1
    const { broker } = createBroker()
    const convIdentity = { id: 'conversations', source: 'https://renderer.cordisx.invalid/plugin/conv' }
    const unregister = broker.register(
      convIdentity,
      buildManifest('conversations', ['manager.content']),
      { pluginId: 'conversations', moduleGeneration: 'gen-1' },
    )
    try {
      expect(broker.domAccess(convIdentity, 'manager.content')).toMatchObject({
        authorized: false,
        state: 'pending',
        reason: 'permission.review-pending',
      })
    } finally {
      unregister()
    }
  })

  it('never ping-pongs between manager-content and forbidden permission route when guest nav item has permissionReview', async () => {
    const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
      url: `http://10.37.51.228:33210/share/${GUEST_SHARE_ID}`,
    })
    const fetchMock = vi.fn(async () => new Response('{}', { status: 403 }))
    Object.defineProperty(dom.window, 'fetch', { value: fetchMock, configurable: true })
    publishSessionPrincipal(dom.window as unknown as Window, GUEST_PRINCIPAL)
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      MutationObserver: dom.window.MutationObserver,
      IS_REACT_ACT_ENVIRONMENT: true,
    })

    const model = managerModel(managerSnapshot({
      localization: {
        locale: 'zh-CN',
        direction: 'ltr',
        version: 1,
      },
      settingsNavigationItems: [{
        id: 'conversations:open-web',
        owner: 'conversations',
        group: 'before-settings',
        navigationGroup: 'collaboration',
        order: 1,
        title: '对话',
        description: '对话',
        pageTitle: '对话',
        pageDescription: '对话',
        icon: 'host:chat',
        disabled: false,
        route: { id: 'web-chat' },
        permissionReview: {
          capability: 'ui.extension-points.render',
          fingerprint: 'fp-conversations-content',
        },
      }],
    }))

    let mutationCount = 0
    const observer = new dom.window.MutationObserver(records => {
      mutationCount += records.length
    })

    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installStandaloneManager(dom.window.document, model)
      })
      observer.observe(dom.window.document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      })
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 60))
      })
      observer.disconnect()

      expect(mutationCount).toBe(0)
      expect(dom.window.document.querySelector('[data-guest-share-unavailable="true"]')).not.toBeNull()
      expect(dom.window.document.querySelector('[data-manager-route-forbidden="true"]')).toBeNull()
      expect(dom.window.document.querySelector('[data-manager-permission-review-redirect="true"]')).toBeNull()
      const fetchedUrls = fetchMock.mock.calls.map(call => String(call[0]))
      expect(fetchedUrls).not.toContain('/api/mesh/status')
      expect(fetchedUrls).not.toContain('/api/auth/me')
    } finally {
      observer.disconnect()
      await act(async () => dispose?.())
      dom.window.close()
    }
  })

  it.each([
    {
      name: 'renders permission review redirect when sourceKey matches in non-guest mode',
      guest: false,
      urlSourceKey: 'a'.repeat(64),
      pluginSourceKey: 'a'.repeat(64),
      expectedSelector: '[data-manager-permission-review-redirect="true"]',
    },
    {
      name: 'renders guest unavailable notice when sourceKey matches in guest-readonly mode',
      guest: true,
      urlSourceKey: 'a'.repeat(64),
      pluginSourceKey: 'a'.repeat(64),
      expectedSelector: '[data-guest-share-unavailable="true"]',
    },
    {
      name: 'rejects genuine sourceKey mismatch even when permissionReview is set',
      guest: false,
      urlSourceKey: 'b'.repeat(64),
      pluginSourceKey: 'a'.repeat(64),
      expectedSelector: '[data-manager-route-unavailable="true"]',
    },
    {
      name: 'rejects unverified sourceKey when opaque plugin lacks navigationSourceKey',
      guest: false,
      urlSourceKey: 'b'.repeat(64),
      pluginSourceKey: undefined,
      expectedSelector: '[data-manager-route-unavailable="true"]',
    },
  ])('$name', async ({ guest, urlSourceKey, pluginSourceKey, expectedSelector }) => {
    const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
      url: `http://10.37.51.228:33210/manager/app/conversations%3Aopen-web/web-chat?source=${urlSourceKey}`,
    })
    const fetchMock = vi.fn(async () => new Response('{}', { status: 403 }))
    Object.defineProperty(dom.window, 'fetch', { value: fetchMock, configurable: true })
    if (guest) {
      publishSessionPrincipal(dom.window as unknown as Window, GUEST_PRINCIPAL)
    } else {
      delete (dom.window as { __cordisxSessionPrincipalV1?: unknown }).__cordisxSessionPrincipalV1
      delete (globalThis as { __cordisxSessionPrincipalV1?: unknown }).__cordisxSessionPrincipalV1
    }
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      MutationObserver: dom.window.MutationObserver,
      IS_REACT_ACT_ENVIRONMENT: true,
    })

    const model = managerModel(managerSnapshot({
      localization: {
        locale: 'zh-CN',
        direction: 'ltr',
        version: 1,
      },
      plugins: [{
        id: 'conversations',
        source: `https://renderer.cordisx.invalid/plugin/${'c'.repeat(64)}`,
        ...(pluginSourceKey === undefined ? {} : { navigationSourceKey: pluginSourceKey }),
        name: 'Conversations',
        inject: [],
        config: {},
        configuration: { schemaVersion: 1, fields: [], values: {}, revision: 1 } as never,
        status: 'active',
      }],
      settingsNavigationItems: [{
        id: 'conversations:open-web',
        owner: 'conversations',
        group: 'before-settings',
        navigationGroup: 'collaboration',
        order: 1,
        title: '对话',
        description: '对话',
        pageTitle: '对话',
        pageDescription: '对话',
        icon: 'host:chat',
        disabled: false,
        route: { id: 'web-chat' },
        permissionReview: {
          capability: 'ui.extension-points.render',
          fingerprint: 'fp-conversations-content',
        },
      }],
    }))

    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installStandaloneManager(dom.window.document, model)
      })
      expect(dom.window.document.querySelector(expectedSelector)).not.toBeNull()
      if (expectedSelector !== '[data-manager-route-unavailable="true"]') {
        expect(dom.window.document.querySelector('[data-manager-route-unavailable="true"]')).toBeNull()
      }
    } finally {
      await act(async () => dispose?.())
      dom.window.close()
    }
  })
})
