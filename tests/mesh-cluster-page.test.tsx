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
import { StandaloneSettingsNavigation } from '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
import { managerAddress } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import { managerHeaderBackRoute } from '../packages/cli/src/renderer/manager/model/header-navigation.js'
import type { ManagerRouter } from '../packages/cli/src/renderer/manager/model/routes.js'
import { MeshClusterPage } from '../packages/cli/src/renderer/manager/pages/MeshClusterPage.js'
import { MeshNodeDetailPage } from '../packages/cli/src/renderer/manager/pages/MeshNodeDetailPage.js'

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
  document.body.innerHTML = ''
})

describe('MeshClusterPage & MeshNodeDetailPage UI, routing & navigation parity', () => {
  it('routes /manager/mesh as top-level under 连接 and /manager/mesh/nodes/:id as a secondary page with back breadcrumb', async () => {
    expect(isManagerDocumentAddress('/manager/mesh')).toBe(true)
    expect(readManagerAddress('/manager/mesh')).toEqual({ kind: 'mesh' })
    expect(managerHeaderBackRoute({ kind: 'mesh' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'mesh' }, undefined, { kind: 'primary', page: 'plugins' })).toBeUndefined()

    const nodeRoute = {
      kind: 'mesh-node' as const,
      nodeId: 'node_222222222222222222222222',
      displayName: 'Devbox Linux B',
    }
    expect(isManagerDocumentAddress('/manager/mesh/nodes/node_222222222222222222222222')).toBe(true)
    expect(readManagerAddress('/manager/mesh/nodes/node_222222222222222222222222')).toEqual({
      kind: 'mesh-node',
      nodeId: 'node_222222222222222222222222',
    })
    expect(managerHeaderBackRoute(nodeRoute)).toEqual({ kind: 'mesh' })

    const snapshot = {
      localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
      plugins: [],
      settingsNavigationItems: [],
      navigation: { routes: [] },
    } as unknown as ManagerSnapshot
    expect(managerAddress({ kind: 'mesh' }, snapshot)).toBe('/manager/mesh')
    expect(managerAddress(nodeRoute, snapshot)).toBe('/manager/mesh/nodes/node_222222222222222222222222')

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
      // 1. Primary route: /manager/mesh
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
      expect(meshNavBtn?.textContent).toContain('节点集群')
      expect(meshNavBtn?.getAttribute('aria-current')).toBe('page')
      expect(container.querySelector('.cxr-header-back')).toBeNull()
      expect(container.querySelector('main > header h2')?.textContent).toBe('节点集群')

      // 2. Secondary route: /manager/mesh/nodes/:id
      await act(async () => {
        root.render(
          <div>
            <StandaloneSettingsNavigation locale="zh-CN" route={nodeRoute} onSelect={() => {}} />
            <main>
              <ManagerHeader
                router={makeRouter(nodeRoute)}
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

      const activeMeshBtn = container.querySelector('button[data-tab="mesh"]')
      expect(activeMeshBtn?.getAttribute('aria-current')).toBe('page')
      expect(container.querySelector('.cxr-header-back')).not.toBeNull()
      expect(container.querySelector('main > header')?.textContent).toContain('节点集群')
      expect(container.querySelector('main > header')?.textContent).toContain('Devbox Linux B')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('renders Topology Overview Graph + unified Nodes List on MeshClusterPage and navigates on click', async () => {
    const fetchMock = createMeshFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    const onOpenNode = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(<MeshClusterPage locale="zh-CN" onOpenNode={onOpenNode} />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(container.querySelector('.cxr-settings-column--browse')).not.toBeNull()
      // Shared TDesign / Host controls only + HostThemeProjection on standalone mount
      const pageEl = container.querySelector('[data-mesh-cluster-page="true"]')
      expect(pageEl?.classList.contains('cxh-tdesign-root')).toBe(true)
      expect(pageEl?.hasAttribute('data-cordisx-app-theme')).toBe(true)
      expect(container.querySelector('select')).toBeNull()
      expect(container.querySelector('.cxm-btn')).toBeNull()
      expect(container.querySelector('[data-mesh-zone-filter] .t-select')).not.toBeNull()
      const addIconBtn = container.querySelector<HTMLButtonElement>('[data-mesh-topology-add-btn]')
      expect(addIconBtn?.classList.contains('cxr-ui-icon-action')).toBe(true)
      expect(addIconBtn?.getAttribute('aria-label')).toBe('添加 / 配对节点')
      // NO manual refresh button — uses SWR automatic focus/visibility revalidation
      expect(container.querySelector('[aria-label="刷新"]')).toBeNull()
      const callsBeforeFocus = fetchMock.mock.calls.filter(([u]) => u === '/api/mesh/status').length
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
        await Promise.resolve()
      })
      expect(fetchMock.mock.calls.filter(([u]) => u === '/api/mesh/status').length).toBeGreaterThan(callsBeforeFocus)

      // Interactive Network Topology Overview Graph renders zones, nodes, and isolation wall
      expect(container.querySelector('[data-mesh-topology-svg="true"]')).not.toBeNull()
      expect(container.querySelector('[data-mesh-topology-zone="zone:work"]')).not.toBeNull()
      expect(container.querySelector('[data-mesh-topology-zone="zone:personal"]')).not.toBeNull()
      expect(container.querySelector('[data-isolation-wall="true"]')).not.toBeNull()

      // Unified Nodes List renders self + peers with isolation wall & shared model badges
      expect(container.querySelectorAll('[data-mesh-node-row]').length).toBe(3)
      expect(container.querySelector('[data-mesh-self-row="true"]')?.textContent).toContain('Work Mac A')
      expect(container.querySelector('[data-mesh-node-row="node_333333333333333333333333"]')?.textContent).toContain(
        '拓扑隔离墙',
      )

      // Clicking a node in the SVG topology graph navigates to its secondary detail page
      const peerSvgNode = container.querySelector<SVGGElement>(
        '[data-mesh-topology-node="node_222222222222222222222222"]',
      )!
      await act(async () => {
        peerSvgNode.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await Promise.resolve()
      })
      expect(onOpenNode).toHaveBeenCalledWith('node_222222222222222222222222', 'Devbox Linux B', 'overview')

      // Clicking a row in the Nodes List also navigates to its secondary detail page
      const peerRow = container.querySelector<HTMLButtonElement>(
        '[data-mesh-node-row="node_333333333333333333333333"]',
      )!
      await act(async () => {
        peerRow.click()
        await Promise.resolve()
      })
      expect(onOpenNode).toHaveBeenCalledWith('node_333333333333333333333333', 'Phone Bridge C', 'overview')

      // Open Add / Invite Node dialog and generate invite token
      const addNodeBtn = container.querySelector<HTMLButtonElement>('[data-mesh-topology-add-btn]')!
      await act(async () => {
        addNodeBtn.click()
        await Promise.resolve()
      })
      expect(document.body.querySelector('[data-mesh-add-dialog="true"]')).not.toBeNull()
      const genInviteBtn = document.body.querySelector<HTMLButtonElement>('[data-mesh-dialog-invite-submit]')!
      await act(async () => {
        genInviteBtn.click()
        await Promise.resolve()
      })
      expect(
        fetchMock.mock.calls.some(([u, init]) => u === '/api/mesh/topology/invite' && init?.method === 'POST'),
      ).toBe(true)
      expect(document.body.querySelector('[data-mesh-generated-invite="true"]')?.textContent).toContain(
        'mesh-invite-demo-token',
      )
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
      // Exposed zero-secret proxied models for Devbox Linux B
      expect(container.querySelector('[data-mesh-proxy-card="devbox-openai"]')?.textContent).toContain('零密钥代理')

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

      // Switch back to 概览与连接 tab and revoke peer via Danger Zone confirmation dialog
      const overviewTabBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        el => el.textContent?.includes('概览与连接'),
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
