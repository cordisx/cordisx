import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  type BrowserPolicyLike,
  type BrowserPrincipalLike,
  BrowserProfileStore,
  createBrowserCdpPluginHost,
  type MeshCapabilityHandler,
  type MeshDeviceEndpointRegistration,
  type MeshRegistryAdapter,
} from '../src/index.js'

function makePolicy(input: { isAdmin?: boolean; scopes?: readonly string[] }): BrowserPolicyLike {
  const scopes = new Set(input.scopes ?? [])
  return {
    isAdmin: Boolean(input.isAdmin),
    can: scope => Boolean(input.isAdmin) || scopes.has(scope),
  }
}

async function startMockCdpWs(): Promise<{
  readonly port: number
  readonly wsUrl: string
  pushFrame(sessionId: string): void
  close(): Promise<void>
}> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo
  let lastSocket: WebSocket | undefined

  wss.on('connection', ws => {
    lastSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> }
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      if (msg.method === 'Browser.getVersion') return reply({ product: 'Chrome/136.0.0.0' })
      if (msg.method === 'Target.getTargets') {
        return reply({
          targetInfos: [{ targetId: 't-main', type: 'page', title: 'Review App', url: 'https://app.local/review' }],
        })
      }
      if (msg.method === 'Target.attachToTarget') return reply({ sessionId: 'cdp-s-main' })
      if (msg.method === 'DOM.getNodeForLocation') return reply({ nodeId: 12 })
      if (msg.method === 'DOM.describeNode') {
        return reply({
          node: {
            nodeId: 12,
            localName: 'h1',
            attributes: ['class', 'hero-title'],
            children: [{ nodeName: '#text', nodeValue: 'Welcome to CordisX' }],
          },
        })
      }
      if (msg.method === 'DOM.getBoxModel') {
        return reply({ model: { border: [20, 40, 320, 40, 320, 80, 20, 80] } })
      }
      if (msg.method === 'CSS.getComputedStyleForNode') {
        return reply({ computedStyle: [{ name: 'font-size', value: '24px' }] })
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from('png-crop').toString('base64') })
      }
      return reply({})
    })
  })

  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/secret-token-999`,
    pushFrame(cdpSessionId: string) {
      lastSocket?.send(
        JSON.stringify({
          method: 'Page.screencastFrame',
          sessionId: cdpSessionId,
          params: {
            data: Buffer.from('live-jpeg-frame').toString('base64'),
            sessionId: 501,
            metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1 },
          },
        }),
      )
    },
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('3-layer ProfileStore, authenticated HTTP/WS routes, RBAC & Mesh abstract browser projection', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('persists 3-layer profiles, enforces platform lock, and never exposes raw cdpUrl in public projection', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-browser-store-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const filePath = path.join(dir, 'profiles.json')

    const admin = makePolicy({ isAdmin: true })
    const member = makePolicy({ isAdmin: false, scopes: ['browser.view', 'browser.manage-profiles'] })

    const store = new BrowserProfileStore({ filePath })
    const saved = await store.upsertProfile({
      accountId: 'admin-1',
      layer: 'platform',
      locked: true,
      policy: admin,
      profile: {
        id: 'corp-chrome',
        name: '公司审查浏览器',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: 'ws://127.0.0.1:9444/devtools/browser/super-secret-uuid',
        meshZoneIds: ['zone:corp'],
        meshAccessLevel: 'comment-inspect',
      },
    })
    expect(saved.ok).toBe(true)
    expect(saved.profile?.hasCdpUrl).toBe(true)
    expect(JSON.stringify(saved.profile)).not.toContain('9444')
    expect(JSON.stringify(saved.profile)).not.toContain('super-secret-uuid')

    // Member cannot override platform-locked profile
    const blocked = await store.upsertProfile({
      accountId: 'member-1',
      layer: 'user',
      policy: member,
      profile: {
        id: 'corp-chrome',
        name: 'Override Attempt',
        mode: 'auto-discover',
        enabled: true,
      },
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.status).toBe(403)
    expect(blocked.error).toBe('PROFILE_LOCKED_BY_PLATFORM')

    // Reload from disk verifies persistence
    const reloaded = new BrowserProfileStore({ filePath })
    const resolved = await reloaded.resolveForAccount('member-1', member)
    const found = resolved.profiles.find(p => p.id === 'corp-chrome')
    expect(found?.locked).toBe(true)
    expect(found?.layer).toBe('platform')
  })

  it('proxies HTTP + WS screencast with strict RBAC, never leaks raw CDP ports, and projects abstract Mesh device nodes', async () => {
    const mockCdp = await startMockCdpWs()
    cleanups.push(() => mockCdp.close())

    const meshEndpoints = new Map<string, MeshDeviceEndpointRegistration>()
    let registeredCapability: MeshCapabilityHandler | undefined
    const remoteCalls: Array<{ nodeId: string; capabilityId: string; action: string }> = []

    const meshAdapter: MeshRegistryAdapter = {
      localNodeId: 'node-mac-studio',
      registerMeshDeviceEndpoint: ep => {
        meshEndpoints.set(ep.id, ep)
      },
      unregisterMeshDeviceEndpoint: id => {
        meshEndpoints.delete(id)
      },
      registerMeshCapabilityHandler: handler => {
        registeredCapability = handler
      },
      unregisterMeshCapabilityHandler: () => {
        registeredCapability = undefined
      },
      invokeRemoteNodeCapability: async input => {
        remoteCalls.push({ nodeId: input.nodeId, capabilityId: input.capabilityId, action: input.action })
        return { forwarded: true, nodeId: input.nodeId, action: input.action }
      },
    }

    const host = createBrowserCdpPluginHost({
      meshAdapter,
      discoverFn: async () => [
        {
          id: 'cdp-local-1',
          browserName: 'Google Chrome',
          browserVersion: 'Chrome/136.0.0.0',
          source: 'devtools-active-port',
          host: '127.0.0.1',
          port: mockCdp.port,
          wsPath: '/devtools/browser/secret-token-999',
          wsUrl: mockCdp.wsUrl,
          targetCount: 1,
          discoveredAt: new Date().toISOString(),
        },
      ],
    })
    cleanups.push(() => host.close())

    const principals: Record<string, { principal: BrowserPrincipalLike; policy: BrowserPolicyLike }> = {
      admin: {
        principal: { accountId: 'admin-1', role: 'admin' },
        policy: makePolicy({ isAdmin: true }),
      },
      viewer: {
        principal: { accountId: 'viewer-1', role: 'viewer' },
        policy: makePolicy({ isAdmin: false, scopes: ['browser.view', 'browser.comment'] }),
      },
      member: {
        principal: { accountId: 'member-1', role: 'member' },
        policy: makePolicy({ isAdmin: false, scopes: ['browser.view', 'browser.comment', 'browser.manage-profiles'] }),
      },
    }

    const server: Server = createServer((req, res) => {
      const roleHeader = String(req.headers['x-test-role'] ?? 'admin')
      const auth = principals[roleHeader]
      if (!auth) {
        res.writeHead(401)
        res.end()
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      void host.handleHttp({
        request: req,
        response: res,
        url,
        principal: auth.principal,
        policy: auth.policy,
      })
    })
    host.attachWebSocket(server, async (_req, url) => {
      const role = url.searchParams.get('role')
      return role ? principals[role] : undefined
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    // 1. Auto-discover returns public projection with ZERO raw port / secret token leak
    const discRes = await fetch(`${base}/api/browser-cdp/discover`, {
      method: 'POST',
      headers: { 'x-test-role': 'viewer', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(discRes.status).toBe(200)
    const discText = await discRes.text()
    expect(discText).not.toContain(String(mockCdp.port))
    expect(discText).not.toContain('secret-token-999')
    const discJson = JSON.parse(discText) as { endpoints: Array<{ id: string }> }
    expect(discJson.endpoints).toHaveLength(1)

    // 2. Non-admin member attempting privileged runAsUser profile creation is blocked with 403
    const privRes = await fetch(`${base}/api/browser-cdp/profiles/evil-runas`, {
      method: 'PUT',
      headers: { 'x-test-role': 'member', 'content-type': 'application/json' },
      body: JSON.stringify({
        layer: 'user',
        profile: {
          name: 'Escalation',
          mode: 'managed-launch',
          enabled: true,
          launchConfig: { runAsUser: 'root' },
        },
      }),
    })
    expect(privRes.status).toBe(403)

    // 3. Start session via discovered endpoint & verify Mesh abstract browser device projection!
    const startRes = await fetch(`${base}/api/browser-cdp/sessions`, {
      method: 'POST',
      headers: { 'x-test-role': 'viewer', 'content-type': 'application/json' },
      body: JSON.stringify({ discoveredEndpointId: 'cdp-local-1' }),
    })
    expect(startRes.status).toBe(201)
    const startText = await startRes.text()
    expect(startText).not.toContain(String(mockCdp.port))
    expect(startText).not.toContain('secret-token-999')
    const { session } = JSON.parse(startText) as { session: { sessionId: string; meshDeviceId: string } }

    const meshEp = meshEndpoints.get(session.meshDeviceId)
    expect(meshEp).toBeDefined()
    expect(meshEp?.kind).toBe('browser')
    expect(meshEp?.deviceClass).toBe('abstract')
    expect(meshEp?.carrier).toBe('cdp')
    expect(meshEp?.health).toBe('healthy')
    expect(meshEp?.parentNodeId).toBe('node-mac-studio')
    expect(JSON.stringify(meshEp)).not.toContain('secret-token-999')

    // 4. RBAC: viewer can inspect/screenshot, CANNOT interact (403)!
    const inspectRes = await fetch(`${base}/api/browser-cdp/sessions/${session.sessionId}/inspect`, {
      method: 'POST',
      headers: { 'x-test-role': 'viewer', 'content-type': 'application/json' },
      body: JSON.stringify({ x: 50, y: 50 }),
    })
    expect(inspectRes.status).toBe(200)
    const inspectJson = (await inspectRes.json()) as { inspected: { selector: string } }
    expect(inspectJson.inspected.selector).toBe('h1.hero-title')

    const interactForbidden = await fetch(`${base}/api/browser-cdp/sessions/${session.sessionId}/interact`, {
      method: 'POST',
      headers: { 'x-test-role': 'viewer', 'content-type': 'application/json' },
      body: JSON.stringify({ action: { kind: 'click', x: 50, y: 50 } }),
    })
    expect(interactForbidden.status).toBe(403)

    // 5. Mesh capability handler aligns 1:1 with #860 MeshCapabilityHandler & enforces fail-closed levels
    expect(registeredCapability).toBeDefined()
    expect(registeredCapability!.id).toBe('browser-cdp')
    const descriptor = await registeredCapability!.describe()
    expect(descriptor.id).toBe('browser-cdp')
    expect(descriptor.kind).toBe('browser')
    expect(descriptor.deviceClass).toBe('abstract')
    expect(descriptor.carrier).toBe('cdp')
    expect(descriptor.transport).toBe('mesh-tunnel')
    expect(descriptor.defaultAccessLevel).toBe('disabled')
    expect(registeredCapability!.requiredAccessLevel?.('list-sessions', {})).toBe('view-only')
    expect(registeredCapability!.requiredAccessLevel?.('inspect-point', {})).toBe('comment-inspect')
    expect(registeredCapability!.requiredAccessLevel?.('click', {})).toBe('interact')
    expect(registeredCapability!.requiredAccessLevel?.('stop-session', {})).toBe('full-control')
    expect(registeredCapability!.requiredAccessLevel?.('unknown-action', {})).toBe('full-control')

    const denied = await registeredCapability!.invoke({
      capabilityId: 'browser-cdp',
      action: 'click',
      params: { sessionId: session.sessionId, x: 10, y: 10 },
      callerNodeId: 'node-server-a',
      targetNodeId: 'node-mac-studio',
      isRemoteCaller: true,
      accessLevel: 'view-only',
    })
    expect(denied.ok).toBe(false)
    expect(denied.errorCode).toBe('MESH_CAPABILITY_FORBIDDEN')

    const meshInspect = await registeredCapability!.invoke({
      capabilityId: 'browser-cdp',
      action: 'inspect-point',
      params: { sessionId: session.sessionId, x: 30, y: 50 },
      callerNodeId: 'node-server-a',
      targetNodeId: 'node-mac-studio',
      isRemoteCaller: true,
      accessLevel: 'comment-inspect',
    })
    expect(meshInspect.ok).toBe(true)
    expect((meshInspect.data as { selector: string }).selector).toBe('h1.hero-title')

    // 6. Remote Mesh node forwarding route
    const remoteRes = await fetch(`${base}/api/browser-cdp/remote/node-linux-gpu/invoke`, {
      method: 'POST',
      headers: { 'x-test-role': 'viewer', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'inspect-point', params: { x: 10, y: 10 } }),
    })
    expect(remoteRes.status).toBe(200)
    expect(remoteCalls).toEqual([{ nodeId: 'node-linux-gpu', capabilityId: 'browser-cdp', action: 'inspect-point' }])

    // 7. Authenticated WS screencast stream (unauth rejected with 401; viewer receives frame!)
    const wsPort = (server.address() as AddressInfo).port
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/api/browser-cdp/stream?sessionId=${session.sessionId}`)
        ws.once('open', () => resolve())
        ws.once('error', err => reject(err))
      }),
    ).rejects.toThrow(/401/)

    const receivedFrame = await new Promise<{ type: string; frame: { sessionId: string } }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${wsPort}/api/browser-cdp/stream?sessionId=${session.sessionId}&role=viewer`,
      )
      ws.once('open', () => {
        setTimeout(() => mockCdp.pushFrame('cdp-s-main'), 35)
      })
      ws.once('message', data => {
        const parsed = JSON.parse(String(data)) as { type: string; frame: { sessionId: string } }
        ws.close()
        resolve(parsed)
      })
      ws.once('error', reject)
    })
    expect(receivedFrame.type).toBe('frame')
    expect(receivedFrame.frame.sessionId).toBe(session.sessionId)

    // 8. Stopping session unregisters Mesh abstract browser device node
    const stopRes = await fetch(`${base}/api/browser-cdp/sessions/${session.sessionId}`, {
      method: 'DELETE',
      headers: { 'x-test-role': 'admin' },
    })
    expect(stopRes.status).toBe(200)
    expect(meshEndpoints.has(session.meshDeviceId)).toBe(false)
  })
})
