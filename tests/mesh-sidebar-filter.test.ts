import { describe, expect, it, vi } from 'vitest'
import type { CordisXSessionSummary } from '../packages/cli/src/contracts.js'
import type { MeshNodeDescriptor, MeshStatusResponse } from '../packages/cli/src/mesh/protocol-v1.js'
import {
  CONVERSATION_SIDEBAR_FILTER_CONTRACT,
  CONVERSATION_SIDEBAR_FILTER_QUEUE_GLOBAL,
  CONVERSATION_SIDEBAR_FILTER_REGISTER_EVENT,
  CONVERSATION_SIDEBAR_FILTER_REGISTRY_GLOBAL,
  type ConversationSidebarFilterContribution,
  type ConversationSidebarFilterRegistryV1,
  installMeshDeviceSidebarFilter,
  MESH_DEVICE_SIDEBAR_FILTER_ID,
  type SidebarFilterCatalogContext,
} from '../packages/cli/src/renderer/manager/model/mesh-sidebar-filter.js'

const SELF_NODE_ID = 'node_aaaaaaaaaaaaaaaaaaaaaaaa'
const PEER_A_NODE_ID = 'node_bbbbbbbbbbbbbbbbbbbbbbbb'
const PEER_B_NODE_ID = 'node_cccccccccccccccccccccccc'

function makePeer(
  nodeId: string,
  displayName: string,
  health: MeshNodeDescriptor['health'] = 'healthy',
): MeshNodeDescriptor {
  return {
    schemaVersion: 'mesh/v1',
    meshId: 'mesh_test_cluster_01',
    nodeId,
    displayName,
    publicKey: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    cordisxVersion: '1.3.2',
    groups: [],
    tags: {},
    capabilities: {
      os: 'linux',
      arch: 'x64',
      hasDesktopUi: false,
      installedRuntimes: [{ runtime: 'codex', version: '1.3.2', available: true }],
      supportedTransports: ['lan-http'],
    },
    endpoints: [{ transport: 'lan-http', url: 'http://10.0.0.2:4132', priority: 10 }],
    activeSessionCount: 0,
    health,
    observedStateHash: '0'.repeat(64),
    lastSeenHlc: `1700000000000:0000:${nodeId}`,
  }
}

function makeStatus(peers: readonly MeshNodeDescriptor[]): MeshStatusResponse {
  return {
    schemaVersion: 'mesh/v1',
    ok: true,
    meshId: 'mesh_test_cluster_01',
    self: makePeer(SELF_NODE_ID, 'MacBook Pro', 'healthy'),
    peers,
    revokedNodeIds: [],
    versionVector: {},
  }
}

function makeSession(overrides: {
  providerId: string
  remoteSessionId?: string
  hostId?: string
}): CordisXSessionSummary {
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ref: {
      providerId: overrides.providerId,
      remoteSessionId: overrides.remoteSessionId ?? 'sess-1',
    },
    hostId: overrides.hostId ?? 'local',
    model: { providerId: overrides.providerId, modelId: 'gpt-5-codex' },
    cwd: '/workspace',
    state: 'active',
  }
}

function makeContext(overrides: Partial<SidebarFilterCatalogContext> = {}): SidebarFilterCatalogContext {
  return {
    locale: 'zh-CN',
    sessions: [],
    models: [],
    runtimeTargets: [],
    searchTerm: '',
    ...overrides,
  }
}

describe('Host mesh:device conversation sidebar filter contribution', () => {
  it('queues contribution before plugin-conversations mounts, dispatches CustomEvent, and cleans up on dispose', () => {
    const dispatchedEvents: CustomEvent[] = []
    const hostGlobal: Record<string, unknown> = {
      CustomEvent,
      dispatchEvent: (event: Event) => {
        dispatchedEvents.push(event as CustomEvent)
        return true
      },
    }

    const dispose = installMeshDeviceSidebarFilter({
      hostGlobal,
      pollIntervalMs: 0,
      initialStatus: makeStatus([makePeer(PEER_A_NODE_ID, 'gear-dev', 'healthy')]),
    })

    const queue = hostGlobal[CONVERSATION_SIDEBAR_FILTER_QUEUE_GLOBAL] as ConversationSidebarFilterContribution[]
    expect(Array.isArray(queue)).toBe(true)
    expect(queue).toHaveLength(1)
    expect(queue[0]?.id).toBe(MESH_DEVICE_SIDEBAR_FILTER_ID)
    expect(queue[0]?.order).toBe(10)
    expect(queue[0]?.icon).toBe('host:network')
    expect(queue[0]?.control.kind).toBe('multi-select')
    expect(dispatchedEvents).toHaveLength(1)
    expect(dispatchedEvents[0]?.type).toBe(CONVERSATION_SIDEBAR_FILTER_REGISTER_EVENT)
    expect((dispatchedEvents[0]?.detail as { contribution?: { id?: string } })?.contribution?.id).toBe('mesh:device')

    dispose()
    expect(queue).toHaveLength(0)
  })

  it('registers directly onto existing __CORDISX_CONVERSATION_SIDEBAR_FILTER_REGISTRY_V1__ and disposes cleanly', () => {
    const registered: ConversationSidebarFilterContribution<unknown>[] = []
    const disposer = vi.fn(() => {
      registered.length = 0
    })
    const registry: ConversationSidebarFilterRegistryV1 = {
      contract: CONVERSATION_SIDEBAR_FILTER_CONTRACT,
      register: contribution => {
        registered.push(contribution)
        return disposer
      },
    }
    const hostGlobal: Record<string, unknown> = {
      [CONVERSATION_SIDEBAR_FILTER_REGISTRY_GLOBAL]: registry,
    }

    const dispose = installMeshDeviceSidebarFilter({
      hostGlobal,
      pollIntervalMs: 0,
      initialStatus: makeStatus([]),
    })

    expect(registered).toHaveLength(1)
    expect(registered[0]?.id).toBe('mesh:device')
    expect(hostGlobal[CONVERSATION_SIDEBAR_FILTER_QUEUE_GLOBAL]).toBeUndefined()

    dispose()
    expect(disposer).toHaveBeenCalledTimes(1)
    expect(registered).toHaveLength(0)
  })

  it('shows whenever >= 1 peer exists (even with 0 sessions), provides localized options/summaries, and filters sessions accurately', async () => {
    const statusQueue = [
      makeStatus([
        makePeer(PEER_A_NODE_ID, 'gear-dev', 'healthy'),
        makePeer(PEER_B_NODE_ID, 'lab-gpu', 'offline'),
      ]),
    ]
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => statusQueue[0],
    })) as unknown as typeof globalThis.fetch

    let contribution!: ConversationSidebarFilterContribution<readonly string[]>
    const hostGlobal: Record<string, unknown> = {
      [CONVERSATION_SIDEBAR_FILTER_REGISTRY_GLOBAL]: {
        contract: CONVERSATION_SIDEBAR_FILTER_CONTRACT,
        register: (c: ConversationSidebarFilterContribution<readonly string[]>) => {
          contribution = c
          return () => {}
        },
      },
    }

    const dispose = installMeshDeviceSidebarFilter({
      hostGlobal,
      fetch: fetchMock,
      pollIntervalMs: 0,
    })

    const onUpdate = vi.fn()
    const unsubscribe = contribution.subscribe!(onUpdate)

    // Wait for initial /api/mesh/status fetch to settle.
    await vi.waitFor(() => {
      expect(onUpdate).toHaveBeenCalledTimes(1)
    })

    const zhCtx = makeContext({ locale: 'zh-CN', sessions: [] })
    const enCtx = makeContext({ locale: 'en', sessions: [] })

    // Visible even with 0 sessions because Mesh peers are paired!
    expect(contribution.visible!(zhCtx)).toBe(true)
    expect(typeof contribution.label === 'function' ? contribution.label('zh-CN') : contribution.label).toBe('设备')
    expect(typeof contribution.label === 'function' ? contribution.label('en') : contribution.label).toBe('Device')

    const zhOptions = contribution.getOptions!(zhCtx)
    expect(zhOptions).toEqual([
      { value: 'local', label: '本机 (MacBook Pro)', statusTone: 'online' },
      { value: `node:${PEER_A_NODE_ID}`, label: 'gear-dev', statusTone: 'online', badge: '在线' },
      { value: `node:${PEER_B_NODE_ID}`, label: 'lab-gpu', statusTone: 'offline', badge: '离线' },
    ])

    const enOptions = contribution.getOptions!(enCtx)
    expect(enOptions).toEqual([
      { value: 'local', label: 'This device (MacBook Pro)', statusTone: 'online' },
      { value: `node:${PEER_A_NODE_ID}`, label: 'gear-dev', statusTone: 'online', badge: 'Online' },
      { value: `node:${PEER_B_NODE_ID}`, label: 'lab-gpu', statusTone: 'offline', badge: 'Offline' },
    ])

    // Active state & summary formatting.
    expect(contribution.isActive!([])).toBe(false)
    expect(contribution.isActive!([`node:${PEER_A_NODE_ID}`])).toBe(true)
    expect(contribution.formatActiveSummary!([], zhCtx)).toBeUndefined()
    expect(contribution.formatActiveSummary!([`node:${PEER_A_NODE_ID}`], zhCtx)).toBe('设备: gear-dev')
    expect(contribution.formatActiveSummary!(['local', `node:${PEER_A_NODE_ID}`], zhCtx)).toBe('设备: 2 台')
    expect(contribution.formatActiveSummary!(['local', `node:${PEER_A_NODE_ID}`], enCtx)).toBe('Device: 2 devices')

    // Session matching logic.
    const localSession = makeSession({ providerId: 'openai', hostId: 'local' })
    const localSelfHostSession = makeSession({ providerId: 'claude-code-local', hostId: SELF_NODE_ID })
    const peerAProviderSession = makeSession({
      providerId: `mesh:${PEER_A_NODE_ID}:openai`,
      hostId: PEER_A_NODE_ID,
    })
    const peerBHostIdSession = makeSession({
      providerId: 'openai',
      hostId: PEER_B_NODE_ID,
    })

    // Empty filter matches everything.
    expect(contribution.matches(localSession, [], zhCtx)).toBe(true)
    expect(contribution.matches(peerAProviderSession, [], zhCtx)).toBe(true)

    // 'local' matches non-mesh local sessions only.
    expect(contribution.matches(localSession, ['local'], zhCtx)).toBe(true)
    expect(contribution.matches(localSelfHostSession, ['local'], zhCtx)).toBe(true)
    expect(contribution.matches(peerAProviderSession, ['local'], zhCtx)).toBe(false)
    expect(contribution.matches(peerBHostIdSession, ['local'], zhCtx)).toBe(false)

    // Single remote peer selection.
    expect(contribution.matches(peerAProviderSession, [`node:${PEER_A_NODE_ID}`], zhCtx)).toBe(true)
    expect(contribution.matches(peerBHostIdSession, [`node:${PEER_A_NODE_ID}`], zhCtx)).toBe(false)
    expect(contribution.matches(localSession, [`node:${PEER_A_NODE_ID}`], zhCtx)).toBe(false)

    // Multi-select combining local + peer B (matched via hostId).
    const multi = ['local', `node:${PEER_B_NODE_ID}`]
    expect(contribution.matches(localSession, multi, zhCtx)).toBe(true)
    expect(contribution.matches(peerBHostIdSession, multi, zhCtx)).toBe(true)
    expect(contribution.matches(peerAProviderSession, multi, zhCtx)).toBe(false)

    unsubscribe()
    dispose()
  })

  it('hides when no Mesh peers or Mesh sessions exist, and reveals immediately if context contains Mesh sessions', () => {
    let contribution!: ConversationSidebarFilterContribution<readonly string[]>
    const hostGlobal: Record<string, unknown> = {
      [CONVERSATION_SIDEBAR_FILTER_REGISTRY_GLOBAL]: {
        contract: CONVERSATION_SIDEBAR_FILTER_CONTRACT,
        register: (c: ConversationSidebarFilterContribution<readonly string[]>) => {
          contribution = c
          return () => {}
        },
      },
    }

    const dispose = installMeshDeviceSidebarFilter({
      hostGlobal,
      pollIntervalMs: 0,
      initialStatus: makeStatus([]),
    })

    expect(contribution.visible!(makeContext())).toBe(false)

    const ctxWithRemoteSession = makeContext({
      sessions: [makeSession({ providerId: `mesh:${PEER_A_NODE_ID}:openai`, hostId: PEER_A_NODE_ID })],
    })
    expect(contribution.visible!(ctxWithRemoteSession)).toBe(true)
    expect(contribution.getOptions!(ctxWithRemoteSession)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: `node:${PEER_A_NODE_ID}`, label: PEER_A_NODE_ID }),
      ]),
    )

    dispose()
  })

  it('exposes toServerQuery returning orthogonal nodeIds for selected local and remote devices', () => {
    let contribution!: ConversationSidebarFilterContribution<readonly string[]>
    const hostGlobal: Record<string, unknown> = {
      [CONVERSATION_SIDEBAR_FILTER_REGISTRY_GLOBAL]: {
        contract: CONVERSATION_SIDEBAR_FILTER_CONTRACT,
        register: (c: ConversationSidebarFilterContribution<readonly string[]>) => {
          contribution = c
          return () => {}
        },
      },
    }

    const dispose = installMeshDeviceSidebarFilter({
      hostGlobal,
      pollIntervalMs: 0,
      initialStatus: makeStatus([
        makePeer(PEER_A_NODE_ID, 'gear-dev', 'healthy'),
        makePeer(PEER_B_NODE_ID, 'lab-gpu', 'healthy'),
      ]),
    })

    const ctx = makeContext({
      runtimeTargets: [
        { model: { ref: { providerId: 'openai' } } },
        { model: { ref: { providerId: `mesh:${PEER_A_NODE_ID}:fm-aiden` } } },
        { model: { ref: { providerId: `mesh:${PEER_A_NODE_ID}:agy-local` } } },
        { model: { ref: { providerId: `mesh:${PEER_B_NODE_ID}:openai` } } },
      ],
    })

    expect(contribution.toServerQuery?.([], ctx)).toEqual({})
    expect(contribution.toServerQuery?.(['local'], ctx)).toEqual({ nodeIds: ['local'] })
    expect(contribution.toServerQuery?.([`node:${PEER_A_NODE_ID}`], ctx)).toEqual({
      nodeIds: [PEER_A_NODE_ID],
    })
    expect(contribution.toServerQuery?.(['local', `node:${PEER_B_NODE_ID}`], ctx)).toEqual({
      nodeIds: ['local', PEER_B_NODE_ID],
    })

    dispose()
  })

  it('never fetches /api/mesh/status on /share/:shareId or under guest-readonly principal', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 403 }))
    const focusListeners: Array<() => void> = []
    const fakeView = {
      location: { pathname: '/share/NAFS3fDMReDnIhnMTIOj9w' },
      fetch: fetchMock,
      addEventListener: vi.fn((event: string, fn: () => void) => {
        if (event === 'focus') focusListeners.push(fn)
      }),
      removeEventListener: vi.fn(),
      setInterval: vi.fn(() => 1 as unknown as ReturnType<typeof setInterval>),
      clearInterval: vi.fn(),
    } as unknown as Window
    const fakeDoc = {
      defaultView: fakeView,
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Document

    const disposeByPath = installMeshDeviceSidebarFilter({
      document: fakeDoc,
      hostGlobal: {},
      fetch: fetchMock,
      pollIntervalMs: 50,
    })
    await Promise.resolve()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fakeView.addEventListener).not.toHaveBeenCalled()
    expect(fakeView.setInterval).not.toHaveBeenCalled()
    disposeByPath()

    const fakeViewNormalPath = {
      ...fakeView,
      location: { pathname: '/' },
      addEventListener: vi.fn(),
      setInterval: vi.fn(() => 2 as unknown as ReturnType<typeof setInterval>),
    } as unknown as Window
    const disposeByPrincipal = installMeshDeviceSidebarFilter({
      document: { ...fakeDoc, defaultView: fakeViewNormalPath } as unknown as Document,
      hostGlobal: { __cordisxSessionPrincipalV1: { mode: 'guest-readonly' } },
      fetch: fetchMock,
      pollIntervalMs: 50,
    })
    await Promise.resolve()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fakeViewNormalPath.addEventListener).not.toHaveBeenCalled()
    expect(fakeViewNormalPath.setInterval).not.toHaveBeenCalled()
    disposeByPrincipal()
  })
})
