// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import {
  isManagerDocumentAddress,
  readManagerAddress,
} from '../packages/cli/src/independent-manager/manager-document-address.js'
import type { ManagerModel, ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { ManagerHeader } from '../packages/cli/src/renderer/manager/components/ManagerHeader.js'
import {
  buildFallbackTopologyGraph,
  computeTopologyLayout,
  TOPOLOGY_NODE_H,
  TOPOLOGY_NODE_W,
} from '../packages/cli/src/renderer/manager/components/MeshTopologyGraph.js'
import { StandaloneSettingsNavigation } from '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
import { managerAddress } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import { managerHeaderBackRoute } from '../packages/cli/src/renderer/manager/model/header-navigation.js'
import type { ManagerRouter } from '../packages/cli/src/renderer/manager/model/routes.js'
import { resetMeshClusterSwrCacheForTests } from '../packages/cli/src/renderer/manager/model/useMeshClusterData.js'
import { MeshClusterPage } from '../packages/cli/src/renderer/manager/pages/MeshClusterPage.js'
import { MeshNodeDetailPage } from '../packages/cli/src/renderer/manager/pages/MeshNodeDetailPage.js'
import { MeshTopologyPage } from '../packages/cli/src/renderer/manager/pages/MeshTopologyPage.js'

const MOCK_STATUS = {
  schemaVersion: 'mesh/v1',
  ok: true,
  meshId: 'mesh_phase2ui001',
  self: {
    schemaVersion: 'mesh/v1',
    meshId: 'mesh_phase2ui001',
    nodeId: 'node_111111111111111111111111',
    displayName: 'Work Mac A',
    publicKey: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    cordisxVersion: '1.2.0',
    groups: ['mac-local'],
    tags: {},
    capabilities: {
      os: 'darwin',
      arch: 'arm64',
      hasDesktopUi: true,
      installedRuntimes: [{ runtime: 'codex', version: '0.99.0', available: true }],
      supportedTransports: ['https', 'lan-http'],
    },
    endpoints: [{ transport: 'lan-http', url: 'http://10.0.0.10:19646', priority: 10 }],
    activeSessionCount: 3,
    health: 'healthy',
    observedStateHash: 'a'.repeat(64),
    lastSeenHlc: `${String(Date.now()).padStart(13, '0')}:0001:node_111111111111111111111111`,
    zoneIds: ['zone:work', 'zone:personal'],
  },
  peers: [
    {
      schemaVersion: 'mesh/v1',
      meshId: 'mesh_phase2ui001',
      nodeId: 'node_222222222222222222222222',
      displayName: 'Devbox Linux B',
      publicKey: 'ed25519:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      cordisxVersion: '1.2.0',
      groups: ['workers'],
      tags: {},
      capabilities: {
        os: 'linux',
        arch: 'x64',
        hasDesktopUi: false,
        installedRuntimes: [{ runtime: 'codex', version: '0.99.0', available: true }],
        supportedTransports: ['lan-http'],
      },
      endpoints: [{ transport: 'lan-http', url: 'http://10.0.0.20:19646', priority: 10 }],
      activeSessionCount: 5,
      health: 'healthy',
      observedStateHash: 'b'.repeat(64),
      lastSeenHlc: `${String(Date.now() - 8_000).padStart(13, '0')}:0002:node_222222222222222222222222`,
      zoneId: 'zone:work',
    },
    {
      schemaVersion: 'mesh/v1',
      meshId: 'mesh_phase2ui002',
      nodeId: 'node_333333333333333333333333',
      displayName: 'Phone Bridge C',
      publicKey: 'ed25519:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=',
      cordisxVersion: '1.2.0',
      groups: ['mobile'],
      tags: {},
      capabilities: {
        os: 'darwin',
        arch: 'arm64',
        hasDesktopUi: true,
        installedRuntimes: [],
        supportedTransports: ['bluetooth'],
      },
      endpoints: [{ transport: 'bluetooth', url: 'bt://phone-bridge', priority: 10 }],
      activeSessionCount: 0,
      health: 'offline',
      observedStateHash: 'c'.repeat(64),
      lastSeenHlc: `${String(Date.now() - 600_000).padStart(13, '0')}:0001:node_333333333333333333333333`,
      zoneId: 'zone:personal',
    },
  ],
  revokedNodeIds: [],
  versionVector: {},
  zones: [
    { zoneId: 'zone:work', meshId: 'mesh_phase2ui001', peerCount: 1, activePeerCount: 1, versionVector: {} },
    { zoneId: 'zone:personal', meshId: 'mesh_phase2ui002', peerCount: 1, activePeerCount: 0, versionVector: {} },
  ],
  peerLinkPolicies: {
    node_222222222222222222222222: {
      zoneId: 'zone:work',
      controlDirection: 'mutual',
      exportScopes: ['zone:work', 'model-proxy'],
      relayMembership: true,
    },
    node_333333333333333333333333: {
      zoneId: 'zone:personal',
      controlDirection: 'manage-outbound',
      exportScopes: ['zone:personal'],
      relayMembership: false,
    },
  },
}

const MOCK_SYNC_STATUS = {
  ok: true,
  zones: [
    {
      zoneId: 'zone:work',
      meshId: 'mesh_phase2ui001',
      latestRevision: 4,
      appliedRevision: 3,
      signerNodeId: 'node_111111111111111111111111',
      status: 'drifted',
      driftCount: 2,
      lockedKeys: ['core.settings.enforceAuditLog'],
      hasRollbackSnapshot: true,
      localOverridesCount: 1,
    },
  ],
}

const MOCK_MODEL_PROXY = {
  ok: true,
  localExports: [
    {
      serviceId: 'fakemodel-work',
      displayName: 'FakeModel OAuth',
      originNodeId: 'node_111111111111111111111111',
      originDisplayName: 'Work Mac A',
      zoneId: 'zone:work',
      allowedZones: ['zone:work'],
      protocols: ['openai-responses', 'openai-completions'],
      models: ['gpt-5-codex', 'claude-sonnet-4-5'],
      credentialTier: 'zero-secret-proxy',
      proxyPath: '/api/mesh/model-proxy/fakemodel-work',
      enabled: true,
    },
  ],
  remoteServices: [
    {
      serviceId: 'devbox-openai',
      displayName: 'Devbox OpenAI Proxy',
      originNodeId: 'node_222222222222222222222222',
      originDisplayName: 'Devbox Linux B',
      zoneId: 'zone:work',
      protocols: ['openai-responses'],
      models: ['gpt-5-codex'],
      credentialTier: 'zero-secret-proxy',
      proxyPath: '/api/mesh/model-proxy/devbox-openai',
      enabled: true,
    },
  ],
}

const MOCK_CAPABILITIES = {
  schemaVersion: 'mesh/v1',
  ok: true,
  nodeId: 'node_222222222222222222222222',
  displayName: 'Devbox Linux B',
  isSelf: false,
  zoneId: 'zone:work',
  capabilities: [
    {
      descriptor: {
        id: 'desktop-cua',
        kind: 'desktop-session',
        deviceClass: 'abstract',
        carrier: 'cua-driver',
        label: 'Desktop CUA (Background GUI)',
        description: 'Background native GUI observation & automation via cua-driver without stealing focus.',
        version: '0.9.1',
        available: true,
        transport: 'mesh-tunnel',
        actions: ['list-apps', 'list-windows', 'snapshot', 'screenshot', 'click', 'scroll', 'type', 'key'],
      },
      policy: {
        capabilityId: 'desktop-cua',
        enabled: true,
        accessLevel: 'view-only',
        allowedSourceZones: ['zone:work'],
      },
      effectiveAccessLevel: 'view-only',
      sourceNodeId: 'node_222222222222222222222222',
    },
    {
      descriptor: {
        id: 'browser-cdp',
        kind: 'browser',
        deviceClass: 'abstract',
        carrier: 'cdp',
        label: 'Chrome Browser (CDP)',
        description: 'Remote browser inspection & automation over Chrome DevTools Protocol.',
        version: '1.0.0',
        available: false,
        unavailableReason: 'No active Chrome CDP endpoint attached',
        transport: 'mesh-tunnel',
        actions: ['list-targets', 'screenshot', 'click', 'navigate'],
        endpoints: [{
          id: 'cdp:chrome-work',
          label: 'Chrome (Work)',
          kind: 'browser',
          deviceClass: 'abstract',
          carrier: 'cdp',
        }],
      },
      policy: {
        capabilityId: 'browser-cdp',
        enabled: false,
        accessLevel: 'disabled',
      },
      effectiveAccessLevel: 'disabled',
      sourceNodeId: 'node_222222222222222222222222',
    },
  ],
  deviceEndpoints: [],
}

function createMeshFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input)
    if (url === '/api/mesh/status') {
      return new Response(JSON.stringify(MOCK_STATUS), { status: 200 })
    }
    if (url === '/api/mesh/sync/status') {
      return new Response(JSON.stringify(MOCK_SYNC_STATUS), { status: 200 })
    }
    if (url === '/api/mesh/model-proxy/services') {
      return new Response(JSON.stringify(MOCK_MODEL_PROXY), { status: 200 })
    }
    if (url === '/api/mesh/sync/plan' && init?.method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          plans: [
            {
              zoneId: 'zone:work',
              meshId: 'mesh_phase2ui001',
              currentRevision: 4,
              appliedRevision: 3,
              targetRevision: 4,
              status: 'drifted',
              driftCount: 1,
              diffs: [
                {
                  domain: 'runtimes',
                  path: 'runtimes.codex.targetVersion',
                  action: 'update',
                  currentValue: '0.98.0',
                  desiredValue: '0.99.0',
                  sourceLayer: 'zone',
                },
              ],
              effectiveState: {
                zoneId: 'zone:work',
                revision: 4,
                core: {},
                plugins: {},
                runtimes: {},
                skippedUnsupported: [],
                ignoredLockedOverrides: [],
                layerSources: {},
              },
              ignoredLockedOverrides: [],
              generatedAt: new Date().toISOString(),
            },
          ],
        }),
        { status: 200 },
      )
    }
    if (url === '/api/mesh/sync/apply' && init?.method === 'POST') {
      return new Response(JSON.stringify({ ok: true, zoneId: 'zone:work', appliedRevision: 4 }), { status: 200 })
    }
    if (url.startsWith('/api/mesh/nodes/') && url.endsWith('/capabilities')) {
      return new Response(JSON.stringify(MOCK_CAPABILITIES), { status: 200 })
    }
    if (url.includes('/capabilities/') && url.endsWith('/policy') && init?.method === 'PUT') {
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      const accessLevel = typeof body.accessLevel === 'string' ? body.accessLevel : 'view-only'
      const enabled = typeof body.enabled === 'boolean' ? body.enabled : accessLevel !== 'disabled'
      return new Response(
        JSON.stringify({
          schemaVersion: 'mesh/v1',
          ok: true,
          nodeId: 'node_222222222222222222222222',
          capabilityId: 'desktop-cua',
          policy: {
            capabilityId: 'desktop-cua',
            enabled,
            accessLevel,
            ...(Array.isArray(body.allowedSourceZones) ? { allowedSourceZones: body.allowedSourceZones } : {}),
          },
          effectiveAccessLevel: enabled ? accessLevel : 'disabled',
        }),
        { status: 200 },
      )
    }
    if (url === '/api/mesh/topology/link' && init?.method === 'PUT') {
      return new Response(JSON.stringify({ ok: true, nodeId: 'node_222222222222222222222222' }), { status: 200 })
    }
    if (url === '/api/mesh/topology/invite' && init?.method === 'POST') {
      return new Response(JSON.stringify({ ok: true, token: 'mesh-invite-demo-token', zoneId: 'zone:work' }), {
        status: 200,
      })
    }
    if (url.startsWith('/api/mesh/topology/peer/') && init?.method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true, revokedNodeId: 'node_222222222222222222222222' }), {
        status: 200,
      })
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  resetMeshClusterSwrCacheForTests()
  document.body.innerHTML = ''
})

describe('MeshClusterPage, MeshTopologyPage & MeshNodeDetailPage UI, routing & layout parity', () => {
  it('routes 节点与设备 + 拓扑概览 under 连接, preserves legacy aliases, and supports back breadcrumbs from both entry points', async () => {
    // Primary routes & legacy aliases
    expect(isManagerDocumentAddress('/manager/mesh')).toBe(true)
    expect(readManagerAddress('/manager/mesh')).toEqual({ kind: 'mesh' })
    expect(readManagerAddress('/manager/nodes')).toEqual({ kind: 'mesh' })
    expect(readManagerAddress('/manager/mesh/nodes')).toEqual({ kind: 'mesh' })
    expect(readManagerAddress('/settings/mesh')).toEqual({ kind: 'mesh' })
    expect(readManagerAddress('/settings/nodes')).toEqual({ kind: 'mesh' })

    expect(isManagerDocumentAddress('/manager/mesh/topology')).toBe(true)
    expect(readManagerAddress('/manager/mesh/topology')).toEqual({ kind: 'mesh-topology' })
    expect(readManagerAddress('/manager/topology')).toEqual({ kind: 'mesh-topology' })
    expect(readManagerAddress('/manager/mesh-topology')).toEqual({ kind: 'mesh-topology' })
    expect(readManagerAddress('/settings/topology')).toEqual({ kind: 'mesh-topology' })

    expect(managerHeaderBackRoute({ kind: 'mesh' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'mesh' }, undefined, { kind: 'primary', page: 'plugins' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'mesh-topology' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'mesh-topology' }, undefined, { kind: 'mesh' })).toBeUndefined()

    const nodeFromListRoute = {
      kind: 'mesh-node' as const,
      nodeId: 'node_222222222222222222222222',
      displayName: 'Devbox Linux B',
      from: 'mesh' as const,
    }
    const nodeFromTopologyRoute = {
      kind: 'mesh-node' as const,
      nodeId: 'node_222222222222222222222222',
      displayName: 'Devbox Linux B',
      from: 'mesh-topology' as const,
    }

    expect(isManagerDocumentAddress('/manager/mesh/nodes/node_222222222222222222222222')).toBe(true)
    expect(readManagerAddress('/manager/mesh/nodes/node_222222222222222222222222')).toEqual({
      kind: 'mesh-node',
      nodeId: 'node_222222222222222222222222',
    })
    expect(isManagerDocumentAddress('/manager/mesh/topology/nodes/node_222222222222222222222222')).toBe(true)
    expect(readManagerAddress('/manager/mesh/topology/nodes/node_222222222222222222222222')).toEqual({
      kind: 'mesh-node',
      nodeId: 'node_222222222222222222222222',
      from: 'mesh-topology',
    })
    expect(managerHeaderBackRoute(nodeFromListRoute)).toEqual({ kind: 'mesh' })
    expect(managerHeaderBackRoute(nodeFromTopologyRoute)).toEqual({ kind: 'mesh-topology' })
    expect(
      managerHeaderBackRoute(
        { kind: 'mesh-node', nodeId: 'node_222222222222222222222222' },
        undefined,
        { kind: 'mesh-topology' },
      ),
    ).toEqual({ kind: 'mesh-topology' })

    const snapshot = {
      localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
      plugins: [],
      settingsNavigationItems: [],
      navigation: { routes: [] },
    } as unknown as ManagerSnapshot
    expect(managerAddress({ kind: 'mesh' }, snapshot)).toBe('/manager/mesh')
    expect(managerAddress({ kind: 'mesh-topology' }, snapshot)).toBe('/manager/mesh/topology')
    expect(managerAddress(nodeFromListRoute, snapshot)).toBe('/manager/mesh/nodes/node_222222222222222222222222')
    expect(managerAddress(nodeFromTopologyRoute, snapshot)).toBe(
      '/manager/mesh/topology/nodes/node_222222222222222222222222',
    )

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const makeRouter = (route: ManagerRouter['route']) =>
      ({
        route,
        navigate: () => {},
        replace: () => {},
        openDetail: () => {},
        back: () => {},
        capture: () => [route],
      }) as unknown as ManagerRouter

    try {
      // 1. Primary route: 节点与设备 (/manager/mesh)
      await act(async () => {
        root.render(
          <div>
            <StandaloneSettingsNavigation locale="zh-CN" route={{ kind: 'mesh' }} onSelect={() => {}} />
            <main>
              <ManagerHeader
                router={makeRouter({ kind: 'mesh' })}
                snapshot={snapshot}
                model={{} as ManagerModel}
                surface="modal"
                standaloneMode
                workspaceMode={false}
              />
            </main>
          </div>,
        )
      })

      const connectionsGroup = container.querySelector('[role="group"][aria-label="连接"]')
      expect(connectionsGroup).not.toBeNull()
      expect(connectionsGroup?.getAttribute('data-settings-group')).toBe('connections')
      const meshNavBtn = connectionsGroup?.querySelector('button[data-tab="mesh"]')
      const topoNavBtn = connectionsGroup?.querySelector('button[data-tab="mesh-topology"]')
      expect(meshNavBtn?.textContent).toContain('节点与设备')
      expect(topoNavBtn?.textContent).toContain('拓扑概览')
      expect(meshNavBtn?.getAttribute('aria-current')).toBe('page')
      expect(topoNavBtn?.getAttribute('aria-current')).toBeNull()
      expect(container.querySelector('.cxr-header-back')).toBeNull()
      expect(container.querySelector('main > header h2')?.textContent).toBe('节点与设备')

      // 2. Primary route: 拓扑概览 (/manager/mesh/topology)
      await act(async () => {
        root.render(
          <div>
            <StandaloneSettingsNavigation locale="zh-CN" route={{ kind: 'mesh-topology' }} onSelect={() => {}} />
            <main>
              <ManagerHeader
                router={makeRouter({ kind: 'mesh-topology' })}
                snapshot={snapshot}
                model={{} as ManagerModel}
                surface="modal"
                standaloneMode
                workspaceMode={false}
              />
            </main>
          </div>,
        )
      })
      expect(container.querySelector('button[data-tab="mesh-topology"]')?.getAttribute('aria-current')).toBe('page')
      expect(container.querySelector('button[data-tab="mesh"]')?.getAttribute('aria-current')).toBeNull()
      expect(container.querySelector('.cxr-header-back')).toBeNull()
      expect(container.querySelector('main > header h2')?.textContent).toBe('拓扑概览')

      // 3. Secondary route entered from 节点与设备: ← 节点与设备 / Devbox Linux B
      await act(async () => {
        root.render(
          <div>
            <StandaloneSettingsNavigation locale="zh-CN" route={nodeFromListRoute} onSelect={() => {}} />
            <main>
              <ManagerHeader
                router={makeRouter(nodeFromListRoute)}
                snapshot={snapshot}
                model={{} as ManagerModel}
                surface="modal"
                standaloneMode
                workspaceMode={false}
              />
            </main>
          </div>,
        )
      })
      expect(container.querySelector('button[data-tab="mesh"]')?.getAttribute('aria-current')).toBe('page')
      expect(container.querySelector('.cxr-header-back')).not.toBeNull()
      expect(container.querySelector('main > header')?.textContent).toContain('节点与设备')
      expect(container.querySelector('main > header')?.textContent).toContain('Devbox Linux B')

      // 4. Secondary route entered from 拓扑概览: ← 拓扑概览 / Devbox Linux B
      await act(async () => {
        root.render(
          <div>
            <StandaloneSettingsNavigation locale="zh-CN" route={nodeFromTopologyRoute} onSelect={() => {}} />
            <main>
              <ManagerHeader
                router={makeRouter(nodeFromTopologyRoute)}
                snapshot={snapshot}
                model={{} as ManagerModel}
                surface="modal"
                standaloneMode
                workspaceMode={false}
              />
            </main>
          </div>,
        )
      })
      expect(container.querySelector('button[data-tab="mesh-topology"]')?.getAttribute('aria-current')).toBe('page')
      expect(container.querySelector('button[data-tab="mesh"]')?.getAttribute('aria-current')).toBeNull()
      expect(container.querySelector('.cxr-header-back')).not.toBeNull()
      expect(container.querySelector('main > header')?.textContent).toContain('拓扑概览')
      expect(container.querySelector('main > header')?.textContent).toContain('Devbox Linux B')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('encloses nodes cleanly inside their isolation zone bounding box for 1-node, single-zone, and filtered layouts', () => {
    // 1. Single-node local cluster (zone:default with only local node n37-051-228)
    const singleNodeStatus = {
      ...MOCK_STATUS,
      self: {
        ...MOCK_STATUS.self,
        displayName: 'n37-051-228',
        zoneIds: ['zone:default'],
      },
      peers: [],
      zones: [
        { zoneId: 'zone:default', meshId: MOCK_STATUS.meshId, peerCount: 0, activePeerCount: 0, versionVector: {} },
      ],
      peerLinkPolicies: {},
    }
    const singleGraph = buildFallbackTopologyGraph(singleNodeStatus as never, [], [])
    const singleLayout = computeTopologyLayout(singleGraph, 'all')
    expect(singleLayout.hulls).toHaveLength(1)
    expect(singleLayout.nodes).toHaveLength(1)
    const [defaultHull] = singleLayout.hulls
    const [selfPos] = singleLayout.nodes
    expect(defaultHull!.zone.zoneId).toBe('zone:default')
    expect(defaultHull!.enclosedNodeIds).toEqual([singleNodeStatus.self.nodeId])
    expect(defaultHull!.hasHealthyNode).toBe(true)
    // Strictly enclosed inside zone:default box (zero detached floating zone hull)
    expect(defaultHull!.x).toBeLessThan(selfPos!.x)
    expect(selfPos!.x + TOPOLOGY_NODE_W).toBeLessThan(defaultHull!.x + defaultHull!.width)
    expect(defaultHull!.y + 30).toBeLessThan(selfPos!.y)
    expect(selfPos!.y + TOPOLOGY_NODE_H).toBeLessThan(defaultHull!.y + defaultHull!.height)

    // 2. Multi-zone graph filtered to a single zone encloses BOTH local node and peer inside zone:work
    const multiGraph = buildFallbackTopologyGraph(
      MOCK_STATUS as never,
      MOCK_MODEL_PROXY.localExports as never,
      MOCK_MODEL_PROXY.remoteServices as never,
    )
    const workOnlyLayout = computeTopologyLayout(multiGraph, 'zone:work')
    expect(workOnlyLayout.hulls).toHaveLength(1)
    expect(workOnlyLayout.nodes).toHaveLength(2)
    const workHull = workOnlyLayout.hulls[0]!
    expect(workHull.zone.zoneId).toBe('zone:work')
    for (const pos of workOnlyLayout.nodes) {
      expect(workHull.x).toBeLessThan(pos.x)
      expect(pos.x + TOPOLOGY_NODE_W).toBeLessThan(workHull.x + workHull.width)
      expect(workHull.y + 30).toBeLessThan(pos.y)
      expect(pos.y + TOPOLOGY_NODE_H).toBeLessThan(workHull.y + workHull.height)
    }

    // 3. Multi-zone bridge graph ('all') keeps both zone hulls enclosing their respective peers without overlap
    const allZonesLayout = computeTopologyLayout(multiGraph, 'all')
    expect(allZonesLayout.hulls).toHaveLength(2)
    const [hullA, hullB] = allZonesLayout.hulls
    expect(hullA!.y + hullA!.height).toBeLessThan(hullB!.y)
    for (const hull of allZonesLayout.hulls) {
      for (const enclosedId of hull.enclosedNodeIds) {
        const pos = allZonesLayout.nodeMap.get(enclosedId)!
        expect(hull.x).toBeLessThan(pos.x)
        expect(pos.x + TOPOLOGY_NODE_W).toBeLessThan(hull.x + hull.width)
        expect(hull.y + 30).toBeLessThan(pos.y)
        expect(pos.y + TOPOLOGY_NODE_H).toBeLessThan(hull.y + hull.height)
      }
    }
  })

  it('renders dedicated Nodes & Devices list on MeshClusterPage without stacking the topology canvas', async () => {
    const fetchMock = createMeshFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    const onOpenNode = vi.fn()
    const onAddNode = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(<MeshClusterPage locale="zh-CN" onOpenNode={onOpenNode} onAddNode={onAddNode} />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(container.querySelector('.cxr-settings-column.cxr-settings-column--browse')).not.toBeNull()
      // Dedicated list page must NOT stack the topology canvas above the list
      expect(container.querySelector('[data-mesh-topology-svg="true"]')).toBeNull()
      // Shared TDesign / Host controls only + HostThemeProjection on standalone mount
      const pageEl = container.querySelector('[data-mesh-cluster-page="true"]')
      expect(pageEl?.classList.contains('cxh-tdesign-root')).toBe(true)
      expect(pageEl?.hasAttribute('data-cordisx-app-theme')).toBe(true)
      expect(container.querySelector('select')).toBeNull()
      expect(container.querySelector('.cxm-btn')).toBeNull()
      expect(container.querySelector('[data-mesh-zone-filter] .t-select')).not.toBeNull()
      const addIconBtn = container.querySelector<HTMLButtonElement>('[data-mesh-topology-add-btn]')
      expect(addIconBtn?.classList.contains('cxr-ui-icon-action')).toBe(true)
      expect(addIconBtn?.closest('.cxh-action-group')).not.toBeNull()
      expect(addIconBtn?.getAttribute('aria-label')).toBe('添加 / 配对节点')
      // NO manual refresh button — uses SWR automatic focus/visibility revalidation
      expect(container.querySelector('[aria-label="刷新"]')).toBeNull()
      const callsBeforeFocus = fetchMock.mock.calls.filter(([u]) => u === '/api/mesh/status').length
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
        await Promise.resolve()
      })
      expect(fetchMock.mock.calls.filter(([u]) => u === '/api/mesh/status').length).toBeGreaterThan(callsBeforeFocus)

      // Unified Nodes List renders self + peers with isolation wall & shared model badges
      expect(container.querySelectorAll('[data-mesh-node-row]').length).toBe(3)
      expect(container.querySelector('[data-mesh-self-row="true"]')?.textContent).toContain('Work Mac A')
      expect(container.querySelector('[data-mesh-node-row="node_333333333333333333333333"]')?.textContent).toContain(
        '拓扑隔离墙',
      )

      // Clicking a row in the Nodes List navigates to its secondary detail page
      const peerRow = container.querySelector<HTMLButtonElement>(
        '[data-mesh-node-row="node_333333333333333333333333"]',
      )!
      await act(async () => {
        peerRow.click()
        await Promise.resolve()
      })
      expect(onOpenNode).toHaveBeenCalledWith('node_333333333333333333333333', 'Phone Bridge C', 'overview')

      // Clicking `+` navigates to the dedicated secondary Add & Pair Node page (no cramped modal)
      const addNodeBtn = container.querySelector<HTMLButtonElement>('[data-mesh-topology-add-btn]')!
      await act(async () => {
        addNodeBtn.click()
        await Promise.resolve()
      })
      expect(onAddNode).toHaveBeenCalledTimes(1)
      expect(document.body.querySelector('[data-mesh-add-dialog="true"]')).toBeNull()
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('renders dedicated full-height Topology Overview canvas on MeshTopologyPage with search highlight and node navigation', async () => {
    const fetchMock = createMeshFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    const onOpenNode = vi.fn()
    const onAddNode = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(<MeshTopologyPage locale="zh-CN" onOpenNode={onOpenNode} onAddNode={onAddNode} />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(container.querySelector('[data-mesh-topology-page="true"]')).not.toBeNull()
      expect(container.querySelector('.cxr-settings-column.cxr-settings-column--browse')).not.toBeNull()
      // Dedicated topology canvas does NOT stack the full node list beneath it
      expect(container.querySelector('[data-mesh-node-list="true"]')).toBeNull()
      expect(container.querySelector('.cxr-ui-pan-zoom-canvas[data-fill="true"]')).not.toBeNull()
      expect(container.querySelector('[data-mesh-topology-svg="true"]')).not.toBeNull()
      expect(container.querySelector('[data-mesh-topology-zone="zone:work"]')).not.toBeNull()
      expect(container.querySelector('[data-mesh-topology-zone="zone:personal"]')).not.toBeNull()
      expect(container.querySelector('[data-isolation-wall="true"]')).not.toBeNull()

      // Search input highlights matching node and gently dims non-matching nodes
      const searchInput = container.querySelector<HTMLInputElement>('input[type="search"], .cxh-search-field input')!
      expect(searchInput).not.toBeNull()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      await act(async () => {
        setter?.call(searchInput, 'Devbox')
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
        await Promise.resolve()
      })
      expect(
        container.querySelector('[data-mesh-topology-node="node_222222222222222222222222"]')?.getAttribute(
          'data-search-match',
        ),
      ).toBe('true')
      expect(
        container.querySelector('[data-mesh-topology-node="node_333333333333333333333333"]')?.getAttribute(
          'data-search-dimmed',
        ),
      ).toBe('true')

      // Clicking a node in the SVG topology graph navigates to its secondary detail page
      const peerSvgNode = container.querySelector<SVGGElement>(
        '[data-mesh-topology-node="node_222222222222222222222222"]',
      )!
      await act(async () => {
        peerSvgNode.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await Promise.resolve()
      })
      expect(onOpenNode).toHaveBeenCalledWith('node_222222222222222222222222', 'Devbox Linux B', 'overview')

      // Clicking `+` on Topology Overview also navigates to dedicated Add & Pair Node secondary page
      const addBtn = container.querySelector<HTMLButtonElement>('[data-mesh-topology-add-btn]')!
      await act(async () => {
        addBtn.click()
        await Promise.resolve()
      })
      expect(onAddNode).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('renders MeshNodeDetailPage with real-time auto-save SchemaForm, proxied models, Desired-State Sync, and Danger Zone', async () => {
    const fetchMock = createMeshFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    const onBack = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(
          <MeshNodeDetailPage
            nodeId="node_222222222222222222222222"
            initialDisplayName="Devbox Linux B"
            locale="zh-CN"
            onBack={onBack}
          />,
        )
      })
      await act(async () => {
        await Promise.resolve()
      })

      const detailEl = container.querySelector('[data-mesh-node-detail-page="true"]')
      expect(detailEl).not.toBeNull()
      expect(detailEl?.classList.contains('cxh-tdesign-root')).toBe(true)
      expect(detailEl?.hasAttribute('data-cordisx-app-theme')).toBe(true)
      expect(container.querySelector('[data-mesh-detail-node-code="true"]')?.textContent).toBe(
        'node_222222222222222222222222',
      )
      // Real-time auto-save SchemaForm: NO Save/Reset footer buttons
      expect(container.querySelector('.cxh-schema-form-footer')).toBeNull()

      // Toggle relayMembership switch in SchemaForm -> triggers immediate PUT /api/mesh/topology/link
      const relaySwitch = container.querySelector<HTMLElement>('[data-schema-field-key="relayMembership"] .t-switch')
        ?? container.querySelector<HTMLElement>('.t-switch')
      expect(relaySwitch).not.toBeNull()
      await act(async () => {
        relaySwitch!.click()
        await Promise.resolve()
      })
      expect(
        fetchMock.mock.calls.some(([u, init]) => u === '/api/mesh/topology/link' && init?.method === 'PUT'),
      ).toBe(true)

      // Switch to 设备能力 tab (设备能力与远端授权)
      const capTabBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        el => el.textContent?.includes('设备能力'),
      )!
      expect(capTabBtn).not.toBeNull()
      await act(async () => {
        capTabBtn.click()
        await Promise.resolve()
      })
      const capSection = container.querySelector('[data-mesh-detail-capabilities="true"]')
      expect(capSection).not.toBeNull()
      expect(capSection?.textContent).toContain('设备能力与远端授权')
      const cuaRow = container.querySelector('[data-mesh-capability-row="desktop-cua"]')
      expect(cuaRow).not.toBeNull()
      expect(cuaRow?.getAttribute('data-capability-available')).toBe('true')
      expect(cuaRow?.getAttribute('data-capability-level')).toBe('view-only')
      expect(container.querySelector('[data-mesh-capability-availability="desktop-cua"]')?.textContent).toContain(
        '可用',
      )
      expect(container.querySelector('[data-mesh-capability-availability="browser-cdp"]')?.textContent).toContain(
        '不可用',
      )
      expect(container.querySelector('[data-mesh-capability-endpoint="cdp:chrome-work"]')?.textContent).toContain(
        'Chrome (Work)',
      )

      // Toggle zone restriction switch on desktop-cua -> auto-saves PUT /api/mesh/nodes/.../capabilities/desktop-cua/policy
      const zoneSwitch = container.querySelector<HTMLElement>(
        '[data-mesh-capability-row="desktop-cua"] .t-switch',
      )
      expect(zoneSwitch).not.toBeNull()
      await act(async () => {
        zoneSwitch!.click()
        await Promise.resolve()
      })
      expect(
        fetchMock.mock.calls.some(
          ([u, init]) => String(u).includes('/capabilities/desktop-cua/policy') && init?.method === 'PUT',
        ),
      ).toBe(true)

      // Switch to 共享模型 tab -> exposed zero-secret proxied models for Devbox Linux B
      const modelsTabBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        el => el.textContent?.includes('共享模型'),
      )!
      expect(modelsTabBtn).not.toBeNull()
      await act(async () => {
        modelsTabBtn.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-mesh-proxy-card="devbox-openai"]')?.textContent).toContain('零密钥代理')

      // Switch to 同步与策略 tab and run Desired-State Sync Plan & Apply
      const syncTabBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        el => el.textContent?.includes('同步与策略'),
      )!
      expect(syncTabBtn).not.toBeNull()
      await act(async () => {
        syncTabBtn.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-mesh-detail-tab="sync"]')).not.toBeNull()

      const planBtn = container.querySelector<HTMLButtonElement>('[data-mesh-sync-plan-btn]')!
      await act(async () => {
        planBtn.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-mesh-plan-preview="zone:work"]')?.textContent).toContain(
        'runtimes.codex.targetVersion',
      )

      const applyBtn = container.querySelector<HTMLButtonElement>('[data-mesh-sync-apply-btn]')!
      await act(async () => {
        applyBtn.click()
        await Promise.resolve()
      })
      expect(
        fetchMock.mock.calls.some(([u, init]) => u === '/api/mesh/sync/apply' && init?.method === 'POST'),
      ).toBe(true)

      // Switch back to 概览 tab and revoke peer via Danger Zone confirmation dialog
      const overviewTabBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        el => el.textContent?.includes('概览'),
      )!
      await act(async () => {
        overviewTabBtn.click()
        await Promise.resolve()
      })
      const revokeBtn = container.querySelector<HTMLButtonElement>('[data-mesh-detail-revoke-btn]')!
      await act(async () => {
        revokeBtn.click()
        await Promise.resolve()
      })
      const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-mesh-confirm-revoke-btn]')!
      expect(confirmBtn).not.toBeNull()
      await act(async () => {
        confirmBtn.click()
        await Promise.resolve()
      })
      expect(
        fetchMock.mock.calls.some(
          ([u, init]) => String(u).startsWith('/api/mesh/topology/peer/') && init?.method === 'DELETE',
        ),
      ).toBe(true)
      expect(onBack).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root.unmount())
    }
  })
})
