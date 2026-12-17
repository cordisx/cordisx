import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { executeMeshCommand } from '../packages/cli/src/cli/mesh-command.js'
import { parseMacOsDisplaysProfilerJson } from '../packages/cli/src/mesh/cua-desktop-media.js'
import {
  authorizeMeshCapabilityInvocation,
  createDesktopCuaCapabilityAdapter,
  type CuaCommandRunInput,
  type CuaCommandRunner,
  DesktopCuaCapabilityAdapter,
  handleMeshLocalManagerHttpRequest,
  handleMeshPeerHttpRoutes,
  isValidMeshNodeDescriptor,
  type MeshCapabilityHandler,
  MeshNodeService,
  registerMeshCapabilityHandler,
  registerMeshDeviceEndpoint,
  resetMeshCapabilityRegistriesForTests,
} from '../packages/cli/src/mesh/index.js'

const OWNER_PRINCIPAL: ManagerPrincipal = {
  kind: 'owner',
  accountId: 'local-owner',
  role: 'admin',
  displayName: 'Owner',
}

const MEMBER_PRINCIPAL: ManagerPrincipal = {
  kind: 'member',
  accountId: 'acct_member',
  role: 'member',
  displayName: 'Alice',
}

const VIEWER_PRINCIPAL: ManagerPrincipal = {
  kind: 'member',
  accountId: 'acct_viewer',
  role: 'viewer',
  displayName: 'Bob',
}

interface StartedMeshNode {
  readonly homeDir: string
  readonly service: MeshNodeService
  readonly server: Server
  readonly origin: string
  readonly nodeId: string
  principal: ManagerPrincipal
  canManageMesh?: boolean
}

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  resetMeshCapabilityRegistriesForTests()
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

async function startMeshNode(options: {
  readonly displayName: string
  readonly zoneId?: `zone:${string}`
  readonly cuaRunner?: CuaCommandRunner
  readonly disableBuiltinCuaAdapter?: boolean
  readonly includeGlobalCapabilities?: boolean
  readonly capabilityHandlers?: readonly MeshCapabilityHandler[]
  readonly principal?: ManagerPrincipal
  readonly canManageMesh?: boolean
}): Promise<StartedMeshNode> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-cap-'))
  let origin = ''
  const service = new MeshNodeService({
    homeDir,
    autoInitIfPresent: false,
    includeGlobalCapabilities: options.includeGlobalCapabilities ?? false,
    disableBuiltinAdbAdapter: true,
    ...(options.disableBuiltinCuaAdapter ? { disableBuiltinCuaAdapter: true } : {}),
    ...(options.cuaRunner ? { cuaAdapterOptions: { runner: options.cuaRunner, probeCacheTtlMs: 0 } } : {}),
    ...(options.capabilityHandlers ? { capabilityHandlers: options.capabilityHandlers } : {}),
    getEndpoints: () => (origin ? [{ transport: 'lan-http', url: origin, priority: 10 }] : []),
  })

  const state: { principal: ManagerPrincipal; canManageMesh?: boolean } = {
    principal: options.principal ?? OWNER_PRINCIPAL,
    ...(options.canManageMesh !== undefined ? { canManageMesh: options.canManageMesh } : {}),
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, origin || 'http://127.0.0.1')
    if (url.pathname === '/api/session' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, token: 'test-session-token' }))
      return
    }
    if (await handleMeshPeerHttpRoutes({ request: req, response: res, service })) {
      return
    }
    if (url.pathname === '/api/mesh' || url.pathname.startsWith('/api/mesh/')) {
      const handled = await handleMeshLocalManagerHttpRequest({
        request: req,
        response: res,
        url,
        principal: state.principal,
        ...(state.canManageMesh !== undefined ? { canManageMesh: state.canManageMesh } : {}),
        service,
      })
      if (handled) return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  origin = `http://127.0.0.1:${port}`

  const identity = await service.init({
    displayName: options.displayName,
    ...(options.zoneId ? { zoneId: options.zoneId } : {}),
  })

  cleanupQueue.push(async () => {
    await service.close()
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(homeDir, { recursive: true, force: true })
  })

  return {
    homeDir,
    service,
    server,
    origin,
    nodeId: identity.nodeId,
    get principal() {
      return state.principal
    },
    set principal(next: ManagerPrincipal) {
      state.principal = next
    },
    get canManageMesh() {
      return state.canManageMesh
    },
    set canManageMesh(next: boolean | undefined) {
      state.canManageMesh = next
    },
  }
}

describe('DesktopCuaCapabilityAdapter & argv safety', () => {
  it('gracefully reports available=false on headless servers when cua-driver binary is missing', async () => {
    const adapter = createDesktopCuaCapabilityAdapter({
      binaryPath: '/nonexistent/cua-driver-missing',
      runner: async () => ({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        spawnErrorCode: 'ENOENT',
        spawnErrorMessage: 'spawn /nonexistent/cua-driver-missing ENOENT',
      }),
    })
    const desc = await adapter.describe()
    expect(desc.id).toBe('desktop-cua')
    expect(desc.available).toBe(false)
    expect(desc.unavailableReason).toContain('cua-driver CLI not installed')
    expect(desc.deviceClass).toBe('abstract')
    expect(desc.carrier).toBe('cua-driver')
    expect(desc.defaultAccessLevel).toBe('disabled')
  })

  it('passes strict argv arrays with zero shell interpolation and enforces background delivery by default', async () => {
    const calls: CuaCommandRunInput[] = []
    const runner: CuaCommandRunner = async input => {
      calls.push(input)
      if (input.argv[0] === '--version') {
        return { exitCode: 0, stdout: 'cua-driver 0.8.2\n', stderr: '', timedOut: false, truncated: false }
      }
      if (input.argv[0] === 'get_window_state') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ tree_markdown: '[14] AXButton "Send"', screenshot_width: 1280 }),
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ verified: true, effect: 'confirmed' }),
        stderr: '',
        timedOut: false,
        truncated: false,
      }
    }

    const adapter = new DesktopCuaCapabilityAdapter({ runner, probeCacheTtlMs: 0 })
    const desc = await adapter.describe()
    expect(desc.available).toBe(true)
    expect(desc.version).toBe('0.8.2')

    // Verify required access levels: view-only vs interact vs full-control (foreground escalation)
    expect(adapter.requiredAccessLevel('list-windows', {})).toBe('view-only')
    expect(adapter.requiredAccessLevel('snapshot', { pid: 844, window_id: 10725 })).toBe('view-only')
    expect(adapter.requiredAccessLevel('screenshot', { pid: 844, window_id: 10725 })).toBe('view-only')
    expect(adapter.requiredAccessLevel('click', { pid: 844, window_id: 10725, element_index: 14 })).toBe('interact')
    expect(
      adapter.requiredAccessLevel('click', {
        pid: 844,
        window_id: 10725,
        element_index: 14,
        delivery_mode: 'foreground',
      }),
    ).toBe('full-control')
    expect(adapter.requiredAccessLevel('launch-app', { bundle_id: 'com.apple.finder' })).toBe('full-control')

    // Snapshot invocation
    const snap = await adapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'snapshot',
      params: { pid: 844, window_id: 10725, include_screenshot: false },
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      isRemoteCaller: true,
      accessLevel: 'view-only',
    })
    expect(snap.ok).toBe(true)
    expect(snap.data).toEqual({ tree_markdown: '[14] AXButton "Send"', screenshot_width: 1280 })
    expect(calls.at(-1)?.argv).toEqual([
      'get_window_state',
      JSON.stringify({ pid: 844, window_id: 10725, include_screenshot: false }),
    ])

    // Shell metacharacters in `type` stay safely JSON-serialized inside argv[1]
    const shellPayload = '$(rm -rf /); `whoami` | cat /etc/passwd'
    const typed = await adapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'type',
      params: { pid: 844, window_id: 10725, element_index: 5, text: shellPayload },
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      isRemoteCaller: true,
      accessLevel: 'interact',
    })
    expect(typed.ok).toBe(true)
    const lastArgv = calls.at(-1)?.argv ?? []
    expect(lastArgv[0]).toBe('type_text')
    expect(JSON.parse(lastArgv[1]!)).toEqual({
      pid: 844,
      window_id: 10725,
      element_index: 5,
      delivery_mode: 'background',
      text: shellPayload,
    })

    // Remote caller attempting host filesystem write via screenshot_out_file is rejected!
    const badRemoteFile = await adapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'snapshot',
      params: { pid: 844, window_id: 10725, screenshot_out_file: '/tmp/exfil.jpg' },
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      isRemoteCaller: true,
      accessLevel: 'view-only',
    })
    expect(badRemoteFile.ok).toBe(false)
    expect(badRemoteFile.errorCode).toBe('INVALID_PARAMS')

    // Timeout error handling
    const timeoutAdapter = createDesktopCuaCapabilityAdapter({
      runner: async () => ({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: true,
        truncated: false,
      }),
    })
    const timedOutRes = await timeoutAdapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'list-windows',
      params: {},
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_111111111111111111111111',
      isRemoteCaller: false,
      accessLevel: 'view-only',
    })
    expect(timedOutRes.ok).toBe(false)
    expect(timedOutRes.errorCode).toBe('CUA_TIMEOUT')
  })

  it('parses macOS multi-display profiler output and supports list-displays, desktop-snapshot, and scope=desktop clicks', async () => {
    const parsedDisplays = parseMacOsDisplaysProfilerJson(
      JSON.stringify({
        SPDisplaysDataType: [
          {
            spdisplays_ndrvs: [
              {
                _name: 'Color LCD',
                _spdisplays_displayID: '1',
                _spdisplays_pixels: '3024 x 1964',
                spdisplays_resolution: '1512 x 982 @ 120.00Hz',
                spdisplays_connection_type: 'spdisplays_internal',
                spdisplays_online: 'spdisplays_yes',
              },
              {
                _name: 'P32A2V',
                _spdisplays_displayID: '2',
                _spdisplays_pixels: '3840 x 2160',
                spdisplays_resolution: '1920 x 1080 @ 144.00Hz',
                spdisplays_main: 'spdisplays_yes',
                spdisplays_online: 'spdisplays_yes',
              },
            ],
          },
        ],
      }),
    )
    expect(parsedDisplays).toHaveLength(2)
    expect(parsedDisplays[0]).toMatchObject({
      displayId: '2',
      index: 1,
      name: 'P32A2V',
      width: 1920,
      height: 1080,
      scaleFactor: 2,
      isMain: true,
    })
    expect(parsedDisplays[1]).toMatchObject({
      displayId: '1',
      index: 2,
      name: 'Color LCD',
      width: 1512,
      height: 982,
      scaleFactor: 2,
      isBuiltIn: true,
    })

    const calls: CuaCommandRunInput[] = []
    const adapter = new DesktopCuaCapabilityAdapter({
      probeCacheTtlMs: 0,
      runner: async input => {
        calls.push(input)
        if (input.argv[0] === 'get_screen_size') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ width: 1920, height: 1080, scale_factor: 2 }),
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, screenshot_width: 1920, screenshot_height: 1080 }),
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      },
    })

    const dispRes = await adapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'list-displays',
      params: {},
      callerNodeId: 'node_1',
      targetNodeId: 'node_2',
      isRemoteCaller: true,
      accessLevel: 'view-only',
    })
    expect(dispRes.ok).toBe(true)
    expect((dispRes.data as { displays: unknown[] }).displays).toHaveLength(1)

    const clickRes = await adapter.invoke({
      capabilityId: 'desktop-cua',
      action: 'click',
      params: { scope: 'desktop', x: 640, y: 360 },
      callerNodeId: 'node_1',
      targetNodeId: 'node_2',
      isRemoteCaller: true,
      accessLevel: 'interact',
    })
    expect(clickRes.ok).toBe(true)
    expect(calls.at(-1)?.argv).toEqual([
      'click',
      JSON.stringify({ x: 640, y: 360, scope: 'desktop', delivery_mode: 'background' }),
    ])
  })
})

describe('Extensible capability registry, fail-closed policy enforcement, and abstract device projection', () => {
  it('enforces fail-closed default, access-level ladder, zone restriction, peer whitelist, and link policy', async () => {
    const adapter = createDesktopCuaCapabilityAdapter({
      runner: async () => ({ exitCode: 0, stdout: 'cua-driver 1.0.0', stderr: '', timedOut: false, truncated: false }),
    })
    const desc = await adapter.describe()

    // 1. Fail-closed default -> disabled rejects even view-only
    const deniedDefault = authorizeMeshCapabilityInvocation({
      handler: adapter,
      descriptor: desc,
      policy: { capabilityId: 'desktop-cua', enabled: false, accessLevel: 'disabled' },
      action: 'list-windows',
      params: {},
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      zoneId: 'zone:work',
    })
    expect(deniedDefault.ok).toBe(false)
    if (!deniedDefault.ok) expect(deniedDefault.code).toBe('CAPABILITY_DISABLED')

    // 2. view-only allows snapshot, rejects click
    const okSnap = authorizeMeshCapabilityInvocation({
      handler: adapter,
      descriptor: desc,
      policy: {
        capabilityId: 'desktop-cua',
        enabled: true,
        accessLevel: 'view-only',
        allowedSourceZones: ['zone:work'],
      },
      action: 'snapshot',
      params: { pid: 100, window_id: 1 },
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      zoneId: 'zone:work',
    })
    expect(okSnap.ok).toBe(true)

    const deniedClick = authorizeMeshCapabilityInvocation({
      handler: adapter,
      descriptor: desc,
      policy: {
        capabilityId: 'desktop-cua',
        enabled: true,
        accessLevel: 'view-only',
        allowedSourceZones: ['zone:work'],
      },
      action: 'click',
      params: { pid: 100, window_id: 1, element_index: 3 },
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      zoneId: 'zone:work',
    })
    expect(deniedClick.ok).toBe(false)
    if (!deniedClick.ok) expect(deniedClick.code).toBe('CAPABILITY_ACCESS_DENIED')

    // 3. Cross-zone blocked by allowedSourceZones
    const deniedZone = authorizeMeshCapabilityInvocation({
      handler: adapter,
      descriptor: desc,
      policy: {
        capabilityId: 'desktop-cua',
        enabled: true,
        accessLevel: 'interact',
        allowedSourceZones: ['zone:work'],
      },
      action: 'click',
      params: { pid: 100, window_id: 1, element_index: 3 },
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      zoneId: 'zone:personal',
    })
    expect(deniedZone.ok).toBe(false)
    if (!deniedZone.ok) expect(deniedZone.code).toBe('CAPABILITY_ZONE_DENIED')

    // 4. allowedPeerNodeIds whitelist
    const deniedPeer = authorizeMeshCapabilityInvocation({
      handler: adapter,
      descriptor: desc,
      policy: {
        capabilityId: 'desktop-cua',
        enabled: true,
        accessLevel: 'interact',
        allowedPeerNodeIds: ['node_aaaaaaaaaaaaaaaaaaaaaaaa'],
      },
      action: 'click',
      params: { pid: 100, window_id: 1, element_index: 3 },
      callerNodeId: 'node_bbbbbbbbbbbbbbbbbbbbbbbb',
      targetNodeId: 'node_222222222222222222222222',
      zoneId: 'zone:work',
    })
    expect(deniedPeer.ok).toBe(false)
    if (!deniedPeer.ok) expect(deniedPeer.code).toBe('CAPABILITY_PEER_DENIED')

    // 5. observe-only peer link policy blocks inbound interact even if capability policy allows interact
    const deniedLink = authorizeMeshCapabilityInvocation({
      handler: adapter,
      descriptor: desc,
      policy: { capabilityId: 'desktop-cua', enabled: true, accessLevel: 'interact' },
      action: 'click',
      params: { pid: 100, window_id: 1, element_index: 3 },
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      zoneId: 'zone:work',
      linkPolicy: {
        zoneId: 'zone:work',
        controlDirection: 'observe-only',
        exportScopes: ['zone:work'],
        relayMembership: true,
      },
    })
    expect(deniedLink.ok).toBe(false)
    if (!deniedLink.ok) expect(deniedLink.reason).toBe('edge-control-denied:inbound.manage')

    // 6. requireApproval blocks unapproved remote invocation
    const deniedApproval = authorizeMeshCapabilityInvocation({
      handler: adapter,
      descriptor: desc,
      policy: { capabilityId: 'desktop-cua', enabled: true, accessLevel: 'interact', requireApproval: true },
      action: 'click',
      params: { pid: 100, window_id: 1, element_index: 3 },
      callerNodeId: 'node_111111111111111111111111',
      targetNodeId: 'node_222222222222222222222222',
      zoneId: 'zone:work',
    })
    expect(deniedApproval.ok).toBe(false)
    if (!deniedApproval.ok) expect(deniedApproval.code).toBe('APPROVAL_REQUIRED')
  })

  it('registers plugin capability handlers and abstract device endpoints (browser via cdp) into Mesh descriptor & topology', async () => {
    const unregisterHandler = registerMeshCapabilityHandler({
      id: 'browser-cdp',
      describe: () => ({
        id: 'browser-cdp',
        kind: 'browser',
        deviceClass: 'abstract',
        carrier: 'cdp',
        label: 'Chrome Browser (CDP)',
        version: '1.0.0',
        available: true,
        transport: 'mesh-tunnel',
        actions: ['list-targets', 'screenshot', 'click', 'navigate'],
        actionLevels: {
          'list-targets': 'view-only',
          screenshot: 'view-only',
          click: 'interact',
          navigate: 'interact',
        },
        defaultAccessLevel: 'disabled',
      }),
      invoke: async ctx => ({
        ok: true,
        data: { capability: 'browser-cdp', action: ctx.action, params: ctx.params },
      }),
    })
    const unregisterEndpoint = registerMeshDeviceEndpoint({
      id: 'cdp:chrome-work',
      displayName: 'Chrome (Work Profile)',
      kind: 'browser',
      deviceClass: 'abstract',
      carrier: 'cdp',
      capabilityId: 'browser-cdp',
      metadata: { browserName: 'Google Chrome' },
    })

    const node = await startMeshNode({
      displayName: 'Work Mac',
      zoneId: 'zone:work',
      includeGlobalCapabilities: true,
      cuaRunner: async () => ({
        exitCode: 0,
        stdout: 'cua-driver 0.9.0',
        stderr: '',
        timedOut: false,
        truncated: false,
      }),
    })

    const descriptor = await node.service.getSelfDescriptor(undefined, 'zone:work')
    expect(isValidMeshNodeDescriptor(descriptor)).toBe(true)
    expect(descriptor.capabilities.deviceCapabilities?.map(c => c.id)).toEqual(['browser-cdp', 'desktop-cua'])
    expect(descriptor.capabilities.deviceEndpoints).toHaveLength(1)
    expect(descriptor.capabilities.deviceEndpoints?.[0]?.kind).toBe('browser')
    expect(descriptor.capabilities.deviceEndpoints?.[0]?.deviceClass).toBe('abstract')
    expect(descriptor.capabilities.deviceEndpoints?.[0]?.carrier).toBe('cdp')

    const topo = await node.service.topology.buildTopologyGraph(node.service)
    const browserTopoNode = topo.nodes.find(n => n.nodeId === `${node.nodeId}/cdp:chrome-work`)
    expect(browserTopoNode).toBeDefined()
    expect(browserTopoNode?.deviceKind).toBe('browser')
    expect(browserTopoNode?.deviceClass).toBe('abstract')
    expect(browserTopoNode?.carrier).toBe('cdp')
    expect(browserTopoNode?.parentNodeId).toBe(node.nodeId)
    expect(browserTopoNode?.hostNodeId).toBe(node.nodeId)
    expect(browserTopoNode?.isDeviceEndpoint).toBe(true)
    expect(
      topo.edges.some(e =>
        e.sourceNodeId === node.nodeId && e.targetNodeId === browserTopoNode?.nodeId && e.transportKind === 'cdp'
      ),
    ).toBe(true)

    unregisterEndpoint()
    unregisterHandler()
  })
})

describe('Authenticated Mesh Capability HTTP Tunnel, Multi-Hop Relay, RBAC & CLI', () => {
  it('supports peer capability listing, RBAC-gated policy updates, direct & 2-hop relayed invocation, and CLI commands', async () => {
    const cuaCalls: CuaCommandRunInput[] = []
    const macCuaRunner: CuaCommandRunner = async input => {
      cuaCalls.push(input)
      if (input.argv[0] === '--version') {
        return { exitCode: 0, stdout: 'cua-driver 0.9.1\n', stderr: '', timedOut: false, truncated: false }
      }
      if (input.argv[0] === 'list_windows') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ windows: [{ pid: 844, window_id: 10725, title: 'Slack' }] }),
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      }
      if (input.argv[0] === 'get_window_state') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ tree_markdown: '[14] AXButton "Reply"', degraded: false }),
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      }
      if (input.argv[0] === 'click') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ verified: true, effect: 'confirmed' }),
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      }
      return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, truncated: false }
    }

    // Headless Linux server A (no cua-driver installed)
    const serverA = await startMeshNode({
      displayName: 'Feishu Linux Server',
      zoneId: 'zone:work',
      cuaRunner: async () => ({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        spawnErrorCode: 'ENOENT',
        spawnErrorMessage: 'ENOENT',
      }),
    })

    // Relay Gateway B
    const relayB = await startMeshNode({
      displayName: 'Office Relay Gateway',
      zoneId: 'zone:work',
      cuaRunner: async () => ({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        spawnErrorCode: 'ENOENT',
        spawnErrorMessage: 'ENOENT',
      }),
    })

    // User's Mac C running cua-driver + browser-cdp
    const browserHandler: MeshCapabilityHandler = {
      id: 'browser-cdp',
      describe: () => ({
        id: 'browser-cdp',
        kind: 'browser',
        deviceClass: 'abstract',
        carrier: 'cdp',
        label: 'Chrome Browser (CDP)',
        version: '1.0.0',
        available: true,
        transport: 'mesh-tunnel',
        actions: ['list-targets', 'click'],
        actionLevels: { 'list-targets': 'view-only', click: 'interact' },
        defaultAccessLevel: 'disabled',
      }),
      invoke: async ctx => ({
        ok: true,
        data: { tabs: [{ id: 'tab-1', title: 'CordisX' }], action: ctx.action },
      }),
    }
    const macC = await startMeshNode({
      displayName: 'User MacBook Pro',
      zoneId: 'zone:work',
      cuaRunner: macCuaRunner,
      capabilityHandlers: [browserHandler],
    })

    // Pair A <-> B and B <-> C in `zone:work` with `relayMembership: true` so B relays membership & signed 2-hop routes!
    const inviteAB = await serverA.service.createInvite({
      zoneId: 'zone:work',
      linkPolicy: {
        zoneId: 'zone:work',
        controlDirection: 'mutual',
        exportScopes: ['zone:work'],
        relayMembership: true,
        maxDelegatedHops: 4,
      },
    })
    await relayB.service.joinWithInviteToken({ token: inviteAB.token, zoneId: 'zone:work' })

    const inviteBC = await relayB.service.createInvite({
      zoneId: 'zone:work',
      linkPolicy: {
        zoneId: 'zone:work',
        controlDirection: 'mutual',
        exportScopes: ['zone:work'],
        relayMembership: true,
        maxDelegatedHops: 4,
      },
    })
    await macC.service.joinWithInviteToken({ token: inviteBC.token, zoneId: 'zone:work' })
    await relayB.service.triggerHeartbeatTick('zone:work')

    // 1. Check local capabilities on Server A: desktop-cua is gracefully unavailable
    const localCapsRes = await fetch(`${serverA.origin}/api/mesh/nodes/${serverA.nodeId}/capabilities`)
    expect(localCapsRes.status).toBe(200)
    const localCaps = (await localCapsRes.json()) as {
      capabilities: Array<{ descriptor: { id: string; available: boolean } }>
    }
    expect(localCaps.capabilities.find(c => c.descriptor.id === 'desktop-cua')?.descriptor.available).toBe(false)

    // 2. Discover Mac C's capabilities from Server A via 2-hop relay (A -> B -> C)!
    const remoteCapsRes = await fetch(
      `${serverA.origin}/api/mesh/nodes/${macC.nodeId}/capabilities?zoneId=zone:work&viaNodeId=${relayB.nodeId}`,
    )
    expect(remoteCapsRes.status).toBe(200)
    const remoteCaps = (await remoteCapsRes.json()) as {
      ok: boolean
      nodeId: string
      capabilities: Array<{ descriptor: { id: string; available: boolean }; effectiveAccessLevel: string }>
    }
    expect(remoteCaps.nodeId).toBe(macC.nodeId)
    const cuaEntry = remoteCaps.capabilities.find(c => c.descriptor.id === 'desktop-cua')
    expect(cuaEntry?.descriptor.available).toBe(true)
    expect(cuaEntry?.effectiveAccessLevel).toBe('disabled') // Fail-closed!

    // 3. Invoking desktop-cua while disabled fails closed (403 CAPABILITY_DISABLED)
    const deniedInvoke = await fetch(
      `${serverA.origin}/api/mesh/nodes/${macC.nodeId}/capabilities/desktop-cua/invoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'list-windows',
          params: {},
          zoneId: 'zone:work',
          viaNodeId: relayB.nodeId,
        }),
      },
    )
    expect(deniedInvoke.status).toBe(403)

    // 4. RBAC gate on PUT policy: non-admin member with canManageMesh=false is rejected (403)
    macC.principal = MEMBER_PRINCIPAL
    macC.canManageMesh = false
    const deniedPolicyRes = await fetch(
      `${macC.origin}/api/mesh/nodes/${macC.nodeId}/capabilities/desktop-cua/policy`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, accessLevel: 'view-only' }),
      },
    )
    expect(deniedPolicyRes.status).toBe(403)

    // 5. Grant policy via host.mesh.manage / host.settings.platform (`canManageMesh: true`) -> view-only in zone:work
    macC.canManageMesh = true
    const grantViewRes = await fetch(
      `${macC.origin}/api/mesh/nodes/${macC.nodeId}/capabilities/desktop-cua/policy`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          accessLevel: 'view-only',
          allowedSourceZones: ['zone:work'],
        }),
      },
    )
    expect(grantViewRes.status).toBe(200)
    macC.principal = OWNER_PRINCIPAL

    // 6. Server A invokes `snapshot` on Mac C through 2-hop relay (A -> B -> C) -> SUCCEEDS!
    const snapRes = await fetch(
      `${serverA.origin}/api/mesh/nodes/${macC.nodeId}/capabilities/desktop-cua/invoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'snapshot',
          params: { pid: 844, window_id: 10725 },
          zoneId: 'zone:work',
          viaNodeId: relayB.nodeId,
        }),
      },
    )
    expect(snapRes.status).toBe(200)
    const snapJson = (await snapRes.json()) as {
      ok: boolean
      delegated: boolean
      viaNodeId: string
      result: { ok: boolean; data: { tree_markdown: string } }
    }
    expect(snapJson.ok).toBe(true)
    expect(snapJson.delegated).toBe(true)
    expect(snapJson.viaNodeId).toBe(relayB.nodeId)
    expect(snapJson.result.data.tree_markdown).toContain('[14] AXButton "Reply"')

    // 7. Server A attempts `click` while Mac C is `view-only` -> REJECTED (403)!
    const blockedClick = await fetch(
      `${serverA.origin}/api/mesh/nodes/${macC.nodeId}/capabilities/desktop-cua/invoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'click',
          params: { pid: 844, window_id: 10725, element_index: 14 },
          zoneId: 'zone:work',
          viaNodeId: relayB.nodeId,
        }),
      },
    )
    expect(blockedClick.status).toBe(403)

    // 8. Upgrade Mac C policy remotely from Server A (admin) to `interact` via 2-hop relay, then test viewer vs admin!
    const remotePolicyUpdate = await fetch(
      `${serverA.origin}/api/mesh/nodes/${macC.nodeId}/capabilities/desktop-cua/policy`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          accessLevel: 'interact',
          allowedSourceZones: ['zone:work'],
          zoneId: 'zone:work',
          viaNodeId: relayB.nodeId,
        }),
      },
    )
    expect(remotePolicyUpdate.status).toBe(200)

    // Viewer principal on Server A still CANNOT click even when Mac C allows interact!
    serverA.principal = VIEWER_PRINCIPAL
    const viewerClickDenied = await fetch(
      `${serverA.origin}/api/mesh/nodes/${macC.nodeId}/capabilities/desktop-cua/invoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'click',
          params: { pid: 844, window_id: 10725, element_index: 14 },
          zoneId: 'zone:work',
          viaNodeId: relayB.nodeId,
        }),
      },
    )
    expect(viewerClickDenied.status).toBe(403)

    // Owner/Member principal on Server A CAN click via CLI `cordisx mesh invoke`!
    serverA.principal = OWNER_PRINCIPAL
    const cliCaps = await executeMeshCommand(
      ['capabilities', macC.nodeId, '--zone', 'zone:work', '--via', relayB.nodeId, '--json'],
      { homeDir: serverA.homeDir, managerOrigin: serverA.origin },
    )
    const parsedCliCaps = JSON.parse(cliCaps.output) as { nodeId: string; capabilities: unknown[] }
    expect(parsedCliCaps.nodeId).toBe(macC.nodeId)
    expect(parsedCliCaps.capabilities.length).toBe(2)

    const cliInvoke = await executeMeshCommand(
      [
        'invoke',
        macC.nodeId,
        'desktop-cua',
        'click',
        '--params',
        JSON.stringify({ pid: 844, window_id: 10725, element_index: 14 }),
        '--zone',
        'zone:work',
        '--via',
        relayB.nodeId,
        '--json',
      ],
      { homeDir: serverA.homeDir, managerOrigin: serverA.origin },
    )
    const parsedCliInvoke = JSON.parse(cliInvoke.output) as {
      ok: boolean
      result: { ok: boolean; data: { verified: boolean; effect: string } }
    }
    expect(parsedCliInvoke.ok).toBe(true)
    expect(parsedCliInvoke.result.data).toEqual({ verified: true, effect: 'confirmed' })

    // Verify zero secrets leaked in CLI output and exact background delivery argv
    expect(cliInvoke.output).not.toContain('ed25519')
    const clickCall = cuaCalls.find(c => c.argv[0] === 'click')
    expect(clickCall?.argv).toEqual([
      'click',
      JSON.stringify({ pid: 844, window_id: 10725, element_index: 14, delivery_mode: 'background' }),
    ])

    // 9. Pluggable browser-cdp also works over the exact same tunnel once enabled!
    await macC.service.capabilities.setPolicy('browser-cdp', {
      enabled: true,
      accessLevel: 'view-only',
      allowedSourceZones: ['zone:work'],
    })
    const cliCdp = await executeMeshCommand(
      ['invoke', macC.nodeId, 'browser-cdp', 'list-targets', '--zone', 'zone:work', '--via', relayB.nodeId, '--json'],
      { homeDir: serverA.homeDir, managerOrigin: serverA.origin },
    )
    expect(JSON.parse(cliCdp.output).result.data.tabs[0].title).toBe('CordisX')
  })
})
