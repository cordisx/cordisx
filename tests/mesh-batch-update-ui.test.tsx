// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { resetMeshClusterSwrCacheForTests } from '../packages/cli/src/renderer/manager/model/useMeshClusterData.js'
import { MeshClusterPage } from '../packages/cli/src/renderer/manager/pages/MeshClusterPage.js'

const SELF_ID = 'node_111111111111111111111111'
const PEER_OK_ID = 'node_222222222222222222222222'
const PEER_OLD_ID = 'node_333333333333333333333333'
const PEER_OFF_ID = 'node_444444444444444444444444'

const MOCK_STATUS = {
  schemaVersion: 'mesh/v1',
  ok: true,
  meshId: 'mesh_batchui001',
  self: {
    schemaVersion: 'mesh/v1',
    meshId: 'mesh_batchui001',
    nodeId: SELF_ID,
    displayName: 'Local Mac',
    publicKey: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    cordisxVersion: '1.3.6',
    groups: ['mac-local'],
    tags: {},
    capabilities: {
      os: 'darwin',
      arch: 'arm64',
      hasDesktopUi: true,
      installedRuntimes: [],
      supportedTransports: ['lan-http'],
    },
    endpoints: [{ transport: 'lan-http', url: 'http://10.0.0.1:19646', priority: 10 }],
    activeSessionCount: 1,
    health: 'healthy',
    observedStateHash: 'a'.repeat(64),
    lastSeenHlc: `${String(Date.now()).padStart(13, '0')}:0001:${SELF_ID}`,
    zoneIds: ['zone:work'],
  },
  peers: [
    {
      schemaVersion: 'mesh/v1',
      meshId: 'mesh_batchui001',
      nodeId: PEER_OK_ID,
      displayName: 'Linux Worker',
      publicKey: 'ed25519:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      cordisxVersion: '1.3.6',
      groups: ['workers'],
      tags: {},
      capabilities: {
        os: 'linux',
        arch: 'x64',
        hasDesktopUi: false,
        installedRuntimes: [],
        supportedTransports: ['lan-http'],
      },
      endpoints: [{ transport: 'lan-http', url: 'http://10.0.0.2:19646', priority: 10 }],
      activeSessionCount: 0,
      health: 'healthy',
      observedStateHash: 'b'.repeat(64),
      lastSeenHlc: `${String(Date.now()).padStart(13, '0')}:0002:${PEER_OK_ID}`,
      zoneId: 'zone:work',
    },
    {
      schemaVersion: 'mesh/v1',
      meshId: 'mesh_batchui001',
      nodeId: PEER_OLD_ID,
      displayName: 'Older Peer',
      publicKey: 'ed25519:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=',
      cordisxVersion: '1.3.5',
      groups: [],
      tags: {},
      capabilities: {
        os: 'darwin',
        arch: 'arm64',
        hasDesktopUi: true,
        installedRuntimes: [],
        supportedTransports: ['lan-http'],
      },
      endpoints: [{ transport: 'lan-http', url: 'http://10.0.0.3:19646', priority: 10 }],
      activeSessionCount: 0,
      health: 'healthy',
      observedStateHash: 'c'.repeat(64),
      lastSeenHlc: `${String(Date.now()).padStart(13, '0')}:0003:${PEER_OLD_ID}`,
      zoneId: 'zone:work',
    },
    {
      schemaVersion: 'mesh/v1',
      meshId: 'mesh_batchui001',
      nodeId: PEER_OFF_ID,
      displayName: 'Offline Win',
      publicKey: 'ed25519:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD=',
      cordisxVersion: '1.3.5',
      groups: [],
      tags: {},
      capabilities: {
        os: 'win32',
        arch: 'x64',
        hasDesktopUi: true,
        installedRuntimes: [],
        supportedTransports: ['lan-http'],
      },
      endpoints: [{ transport: 'lan-http', url: 'http://10.0.0.4:19646', priority: 10 }],
      activeSessionCount: 0,
      health: 'offline',
      observedStateHash: 'd'.repeat(64),
      lastSeenHlc: `${String(Date.now() - 600_000).padStart(13, '0')}:0004:${PEER_OFF_ID}`,
      zoneId: 'zone:work',
    },
  ],
  revokedNodeIds: [],
  versionVector: {},
  zones: [{ zoneId: 'zone:work', meshId: 'mesh_batchui001', peerCount: 3, activePeerCount: 2, versionVector: {} }],
}

afterEach(() => {
  resetMeshClusterSwrCacheForTests()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('MeshClusterPage batch parallel update UI', () => {
  it('shows node versions, probes update support, runs parallel batch, and renders per-node status pills', async () => {
    let runBody: Record<string, unknown> | null = null
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/api/mesh/status') return new Response(JSON.stringify(MOCK_STATUS), { status: 200 })
      if (url === '/api/mesh/model-proxy/services') {
        return new Response(JSON.stringify({ ok: true, localExports: [], remoteServices: [] }), { status: 200 })
      }
      if (url === '/api/mesh/topology') {
        return new Response(JSON.stringify({ ok: false }), { status: 404 })
      }
      if (url === '/api/mesh/updates/status') {
        return new Response(
          JSON.stringify({
            schemaVersion: 'mesh/v1',
            contract: 'cordisx.mesh-system-update/v1',
            ok: true,
            latestHostVersion: '1.3.7',
            checkedAtMs: Date.now(),
            nodes: [
              {
                nodeId: SELF_ID,
                displayName: 'Local Mac',
                isSelf: true,
                health: 'healthy',
                cordisxVersion: '1.3.6',
                platform: 'darwin-arm64',
                updateSupported: true,
                plugins: [],
              },
              {
                nodeId: PEER_OK_ID,
                displayName: 'Linux Worker',
                isSelf: false,
                health: 'healthy',
                cordisxVersion: '1.3.6',
                platform: 'linux-x64',
                updateSupported: true,
                plugins: [],
              },
              {
                nodeId: PEER_OLD_ID,
                displayName: 'Older Peer',
                isSelf: false,
                health: 'healthy',
                cordisxVersion: '1.3.5',
                platform: 'darwin-arm64',
                updateSupported: false,
                unsupportedReason: 'peer-upgrade-required',
                plugins: [],
              },
              {
                nodeId: PEER_OFF_ID,
                displayName: 'Offline Win',
                isSelf: false,
                health: 'offline',
                cordisxVersion: '1.3.5',
                platform: 'win32-x64',
                updateSupported: false,
                unsupportedReason: 'peer-offline',
                plugins: [],
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url === '/api/mesh/updates/run' && init?.method === 'POST') {
        runBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            schemaVersion: 'mesh/v1',
            contract: 'cordisx.mesh-system-update/v1',
            ok: true,
            batch: {
              batchId: 'batch_ui_001',
              startedAtMs: Date.now(),
              updatedAtMs: Date.now(),
              status: 'partial-failure',
              request: { updateHost: true, updatePlugins: true, restartService: true },
              nodes: [
                {
                  nodeId: SELF_ID,
                  displayName: 'Local Mac',
                  isSelf: true,
                  phase: 'completed',
                  plugins: [],
                  updatedAtMs: Date.now(),
                },
                {
                  nodeId: PEER_OK_ID,
                  displayName: 'Linux Worker',
                  isSelf: false,
                  phase: 'failed',
                  plugins: [],
                  error: 'npm-failed',
                  updatedAtMs: Date.now(),
                },
              ],
            },
          }),
          { status: 202 },
        )
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(<MeshClusterPage locale="zh-CN" />)
    })

    const versionBadges = container.querySelectorAll('[data-mesh-node-version]')
    expect(versionBadges.length).toBe(4)

    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-mesh-batch-update-toggle]')!
    await act(async () => {
      toggleBtn.click()
    })

    expect(container.querySelector('[data-mesh-batch-bar]')).not.toBeNull()
    expect(container.querySelector(`[data-mesh-node-row="${PEER_OLD_ID}"]`)?.getAttribute('aria-disabled')).toBe('true')
    expect(container.querySelector(`[data-mesh-node-row="${PEER_OFF_ID}"]`)?.getAttribute('aria-disabled')).toBe('true')

    const selectAllBtn = container.querySelector<HTMLButtonElement>('[data-mesh-batch-select-all]')!
    await act(async () => {
      selectAllBtn.click()
    })

    const runBtn = container.querySelector<HTMLButtonElement>('[data-mesh-batch-run]')!
    expect(runBtn.textContent).toContain('2')
    await act(async () => {
      runBtn.click()
    })

    expect(runBody).toEqual({
      nodeIds: [SELF_ID, PEER_OK_ID],
      updateHost: true,
      updatePlugins: true,
      restartService: true,
    })
    expect(container.querySelector(`[data-mesh-node-row="${SELF_ID}"] [data-mesh-update-phase="completed"]`)).not
      .toBeNull()
    expect(container.querySelector(`[data-mesh-node-row="${PEER_OK_ID}"] [data-mesh-update-retry="${PEER_OK_ID}"]`)).not
      .toBeNull()

    await act(async () => {
      root.unmount()
    })
  })
})
