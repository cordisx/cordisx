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
import {
  MeshAddNodePage,
  resetMeshSshDiscoverySwrCacheForTests,
} from '../packages/cli/src/renderer/manager/pages/MeshAddNodePage.js'

const MOCK_DISCOVERY = {
  schemaVersion: 'mesh/v1',
  ok: true,
  sshConfigPath: '/Users/alice/.ssh/config',
  configExists: true,
  discoveredAt: '2026-12-16T05:00:00.000Z',
  cached: false,
  candidates: [
    {
      hostAlias: 'gpu-devbox',
      hostName: '10.10.0.42',
      user: 'alice',
      port: 22,
      carrier: 'ssh',
      enableable: true,
      alreadyConnected: false,
      probe: {
        hostAlias: 'gpu-devbox',
        reachable: true,
        verified: true,
        probeState: 'ready',
        reasonCode: 'ok',
        reason: 'CordisX service is running',
        status: 'ready',
        version: '1.2.4',
        nodeId: 'node_aaaaaaaaaaaaaaaaaaaaaaaa',
        nodeName: 'GPU Devbox A100',
        webPort: 19646,
        platform: 'linux',
        arch: 'x64',
        probeDurationMs: 120,
      },
    },
    {
      hostAlias: 'mac-mini-lab',
      hostName: '192.168.1.90',
      user: 'lab',
      port: 22,
      carrier: 'ssh',
      enableable: false,
      alreadyConnected: true,
      connectedNodeId: 'node_bbbbbbbbbbbbbbbbbbbbbbbb',
      connectedZoneId: 'zone:work',
      probe: {
        hostAlias: 'mac-mini-lab',
        reachable: true,
        verified: true,
        probeState: 'ready',
        reasonCode: 'ok',
        reason: 'CordisX service is running',
        status: 'ready',
        version: '1.2.4',
        nodeName: 'Mac mini Lab',
        platform: 'darwin',
        arch: 'arm64',
        probeDurationMs: 95,
      },
    },
    {
      hostAlias: 'legacy-db',
      hostName: '10.10.0.99',
      user: 'root',
      port: 22,
      carrier: 'ssh',
      enableable: false,
      alreadyConnected: false,
      probe: {
        hostAlias: 'legacy-db',
        reachable: true,
        verified: false,
        probeState: 'not-installed',
        reasonCode: 'cordisx-not-found',
        reason: 'CordisX CLI not detected on remote host',
        probeDurationMs: 80,
      },
    },
    {
      hostAlias: 'bastion-timeout',
      hostName: '10.99.0.1',
      user: 'ops',
      port: 2222,
      carrier: 'ssh',
      enableable: false,
      alreadyConnected: false,
      probe: {
        hostAlias: 'bastion-timeout',
        reachable: false,
        verified: false,
        probeState: 'ssh-unreachable',
        reasonCode: 'ssh-timeout',
        reason: 'SSH connection timed out',
        probeDurationMs: 4000,
      },
    },
  ],
}

const MOCK_TOPOLOGY = {
  schemaVersion: 'mesh/v1',
  ok: true,
  localNodeId: 'node_111111111111111111111111',
  meshId: 'mesh_ui001',
  nodes: [],
  edges: [],
  zones: [
    { zoneId: 'zone:work', meshId: 'mesh_ui001', nodeIds: [], peerCount: 1, activePeerCount: 1 },
    { zoneId: 'zone:personal', meshId: 'mesh_ui002', nodeIds: [], peerCount: 0, activePeerCount: 0 },
  ],
  reachability: [],
  generatedAt: '2026-12-16T05:00:00.000Z',
}

function createFetchMock(options: { readonly failDiscovery?: boolean } = {}) {
  const connectedAliases = new Set<string>(['mac-mini-lab'])
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url
    if (u.startsWith('/api/mesh/discovery/ssh/enable') && init?.method === 'POST') {
      const parsed = JSON.parse(String(init.body ?? '{}')) as { hostAlias?: string }
      const alias = parsed.hostAlias ?? 'gpu-devbox'
      connectedAliases.add(alias)
      return new Response(
        JSON.stringify({
          ok: true,
          carrier: 'ssh',
          sshHostAlias: alias,
          node: { nodeId: 'node_aaaaaaaaaaaaaaaaaaaaaaaa', displayName: 'GPU Devbox A100' },
          topology: MOCK_TOPOLOGY,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.startsWith('/api/mesh/discovery/ssh')) {
      if (options.failDiscovery) {
        return new Response(JSON.stringify({ ok: false, message: 'Discovery temporarily unavailable' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      const nextDiscovery = {
        ...MOCK_DISCOVERY,
        candidates: MOCK_DISCOVERY.candidates.map(item =>
          connectedAliases.has(item.hostAlias)
            ? { ...item, alreadyConnected: true, enableable: false, connectedNodeId: 'node_aaaaaaaaaaaaaaaaaaaaaaaa' }
            : item
        ),
      }
      return new Response(JSON.stringify(nextDiscovery), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u === '/api/mesh/topology') {
      return new Response(JSON.stringify(MOCK_TOPOLOGY), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u === '/api/mesh/topology/invite' && init?.method === 'POST') {
      return new Response(
        JSON.stringify({ ok: true, token: 'mesh-invite-secondary-token-123' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u === '/api/mesh/topology/join' && init?.method === 'POST') {
      return new Response(
        JSON.stringify({ ok: true, topology: MOCK_TOPOLOGY }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  })
}

const BASE_SNAPSHOT = {
  localization: { locale: 'zh-CN' },
  plugins: [],
  navigation: { routes: [], pages: [] },
  settingsNavigationItems: [],
  platform: { hostId: 'standalone' },
} as unknown as ManagerSnapshot

afterEach(() => {
  resetMeshSshDiscoverySwrCacheForTests()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('MeshAddNodePage routes, breadcrumbs, SSH discovery, and manual SchemaForm pairing', () => {
  it('routes /manager/mesh/add and /manager/mesh/topology/add with accurate back breadcrumbs and sidebar highlight', async () => {
    expect(isManagerDocumentAddress('/manager/mesh/add')).toBe(true)
    expect(isManagerDocumentAddress('/manager/mesh/topology/add')).toBe(true)
    expect(readManagerAddress('/manager/mesh/add')).toEqual({ kind: 'mesh-add', from: 'mesh' })
    expect(readManagerAddress('/manager/mesh/topology/add')).toEqual({ kind: 'mesh-add', from: 'mesh-topology' })
    expect(managerAddress({ kind: 'mesh-add', from: 'mesh' }, BASE_SNAPSHOT)).toBe('/manager/mesh/add')
    expect(managerAddress({ kind: 'mesh-add', from: 'mesh-topology' }, BASE_SNAPSHOT)).toBe(
      '/manager/mesh/topology/add',
    )
    expect(managerHeaderBackRoute({ kind: 'mesh-add', from: 'mesh' })).toEqual({ kind: 'mesh' })
    expect(managerHeaderBackRoute({ kind: 'mesh-add', from: 'mesh-topology' })).toEqual({ kind: 'mesh-topology' })

    const navigate = vi.fn()
    const replace = vi.fn()
    const back = vi.fn()
    const router = {
      route: { kind: 'mesh-add', from: 'mesh-topology' },
      navigate,
      replace,
      openDetail: vi.fn(),
      back,
      capture: () => [{ kind: 'mesh-topology' }, { kind: 'mesh-add', from: 'mesh-topology' }],
      restore: vi.fn(),
    } as unknown as ReturnType<
      typeof import('../packages/cli/src/renderer/manager/hooks/useManagerRouter.js').useManagerRouter
    >

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <>
            <ManagerHeader
              router={router}
              snapshot={BASE_SNAPSHOT}
              model={{} as ManagerModel}
              surface="pane"
              standaloneMode
              workspaceMode={false}
            />
            <StandaloneSettingsNavigation
              locale="zh-CN"
              route={{ kind: 'mesh-add', from: 'mesh-topology' }}
              router={router as unknown as ManagerRouter}
              settingsItems={[]}
              collapsed={false}
              onCollapse={vi.fn()}
            />
          </>,
        )
      })
      expect(container.textContent).toContain('拓扑概览')
      expect(container.textContent).toContain('添加与配对节点')
      const backBtn = container.querySelector<HTMLButtonElement>('.cxr-header-back')!
      expect(backBtn).not.toBeNull()
      await act(async () => {
        backBtn.click()
      })
      expect(back).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('renders SSH discovery verified vs unavailable groups, enables verified host, and switches to SchemaForm manual pairing', async () => {
    const fetchMock = createFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    const onOpenNode = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(<MeshAddNodePage locale="zh-CN" from="mesh" onOpenNode={onOpenNode} />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      const pageEl = container.querySelector('[data-mesh-add-node-page="true"]')
      expect(pageEl).not.toBeNull()
      expect(pageEl?.classList.contains('cxr-settings-column--form')).toBe(true)
      expect(pageEl?.classList.contains('cxh-tdesign-root')).toBe(true)
      expect(pageEl?.hasAttribute('data-cordisx-app-theme')).toBe(true)
      // Zero redundant single-form <h3> and zero manual refresh button in healthy state
      expect(container.querySelector('h3')).toBeNull()
      expect(container.querySelector('[aria-label="刷新"]')).toBeNull()

      // Verified group shows gpu-devbox (enableable) & mac-mini-lab (已连接)
      const verifiedGroup = container.querySelector('[data-mesh-ssh-group="verified"]')!
      expect(verifiedGroup.textContent).toContain('已发现 CordisX 服务（可启用）')
      expect(verifiedGroup.textContent).toContain('gpu-devbox')
      expect(verifiedGroup.textContent).toContain('alice@10.10.0.42:22')
      expect(verifiedGroup.textContent).toContain('CordisX v1.2.4')
      expect(verifiedGroup.textContent).toContain('GPU Devbox A100')
      expect(container.querySelector('[data-mesh-ssh-connected-badge="mac-mini-lab"]')?.textContent).toContain('已连接')

      // Unavailable group shows legacy-db & bastion-timeout with disabled switches and calm reasons
      const unavailableGroup = container.querySelector('[data-mesh-ssh-group="unavailable"]')!
      expect(unavailableGroup.textContent).toContain('未检测到 CordisX 服务 / SSH 不可达')
      expect(unavailableGroup.textContent).toContain('未检测到运行中的 CordisX 服务')
      expect(unavailableGroup.textContent).toContain('SSH 免密未就绪或连接超时')
      const disabledLegacy = container.querySelector('[data-mesh-ssh-disabled-switch="legacy-db"]')
      expect(disabledLegacy?.classList.contains('t-is-disabled') || disabledLegacy?.hasAttribute('disabled')).toBe(true)

      // Toggling the enable switch for gpu-devbox posts to /api/mesh/discovery/ssh/enable
      const enableSwitch = container.querySelector<HTMLElement>('[data-mesh-ssh-enable-switch="gpu-devbox"]')!
      expect(enableSwitch).not.toBeNull()
      await act(async () => {
        enableSwitch.click()
        await Promise.resolve()
      })
      const enableCall = fetchMock.mock.calls.find(
        ([u, init]) => String(u) === '/api/mesh/discovery/ssh/enable' && init?.method === 'POST',
      )
      expect(enableCall).toBeDefined()
      expect(JSON.parse(String(enableCall![1]?.body))).toMatchObject({ hostAlias: 'gpu-devbox', zoneId: 'zone:work' })
      expect(container.querySelector('[data-mesh-ssh-connected-badge="gpu-devbox"]')?.textContent).toContain('已连接')

      // SWR focus revalidation triggers background re-fetch
      const callsBeforeFocus = fetchMock.mock.calls.filter(([u]) => String(u) === '/api/mesh/discovery/ssh').length
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
        await Promise.resolve()
      })
      expect(
        fetchMock.mock.calls.filter(([u]) => String(u) === '/api/mesh/discovery/ssh').length,
      ).toBeGreaterThan(callsBeforeFocus)

      // Switch segmented control to 手动配对 / 邀请码 -> renders SchemaForm with NO redundant <h3>
      const manualRadio = container.querySelector<HTMLElement>('[data-mesh-add-mode="manual"]')!
      await act(async () => {
        manualRadio.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-mesh-manual-pairing-panel="true"]')).not.toBeNull()
      expect(container.querySelector('h3')).toBeNull()
      expect(container.querySelector('[data-config-path="inviteToken"]')).not.toBeNull()

      // Switch manualAction inside SchemaForm to invite & generate invite token
      const inviteOption = Array.from(container.querySelectorAll<HTMLElement>('.t-radio-button')).find(
        el => el.textContent?.includes('生成邀请码'),
      )!
      expect(inviteOption).not.toBeNull()
      await act(async () => {
        inviteOption.click()
        await Promise.resolve()
      })
      const submitBtn = container.querySelector<HTMLButtonElement>('[data-mesh-manual-submit="true"]')!
      await act(async () => {
        submitBtn.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-mesh-generated-invite="true"]')?.textContent).toContain(
        'mesh-invite-secondary-token-123',
      )
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('shows calm error surface with Retry action when SSH discovery fails', async () => {
    const fetchMock = createFetchMock({ failDiscovery: true })
    vi.stubGlobal('fetch', fetchMock)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<MeshAddNodePage locale="zh-CN" from="mesh" />)
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(container.querySelector('[data-mesh-ssh-error="true"]')).not.toBeNull()
      const retryBtn = container.querySelector<HTMLButtonElement>('[data-mesh-ssh-retry="true"]')!
      expect(retryBtn.textContent).toContain('重试')
      await act(async () => {
        retryBtn.click()
        await Promise.resolve()
      })
      expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/mesh/discovery/ssh?refresh=1')).toBe(true)
    } finally {
      await act(async () => root.unmount())
    }
  })
})
