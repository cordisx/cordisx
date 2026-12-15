import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type ManagerWebServer, startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { executeMeshCommand } from '../packages/cli/src/cli/mesh-command.js'
import type { ManagerWebOwner } from '../packages/cli/src/cli/manager-web-owner.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import type { MeshTopologyGraphResponse } from '../packages/cli/src/mesh/topology-types.js'

const tempDirs: string[] = []
const activeResources: { close(): Promise<void> }[] = []

function makeOwner(homeDir: string): ManagerWebOwner {
  return {
    homeDir,
    appId: 'codex',
    profileId: 'default',
    generation: `gen-${Date.now()}-${Math.random()}`,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', plugins: [], entries: [] }),
    state: () => ({
      ready: true,
      appId: 'codex',
      profileId: 'default',
      locale: 'zh-CN',
      plugins: [],
      extensionPoints: [],
      routes: [],
      navigation: { routes: [] },
      settingsNavigationItems: [],
      localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
    }),
    execute: async () => ({ ok: true }),
    subscribe: () => () => {},
  } as unknown as ManagerWebOwner
}

async function createNodeServer(displayName: string, groups: readonly string[]): Promise<{
  readonly homeDir: string
  readonly service: MeshNodeService
  readonly web: ManagerWebServer
  readonly origin: string
}> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), `cx-mesh-topo-${displayName.toLowerCase()}-`))
  tempDirs.push(homeDir)

  let origin = 'http://127.0.0.1:0'
  const service = new MeshNodeService({
    homeDir,
    autoInitIfPresent: false,
    heartbeatIntervalMs: 60_000,
    getEndpoints: () => [{ transport: 'lan-http', url: origin, priority: 10 }],
  })
  await service.init({ displayName, groups, zoneId: 'zone:work' })
  const web = await startManagerWeb(makeOwner(homeDir), { homeDir, meshService: service })
  origin = web.localOrigin
  activeResources.push({
    close: async () => {
      await web.close()
      await service.close()
    },
  })
  return { homeDir, service, web, origin }
}

async function getAdminBearer(origin: string): Promise<string> {
  const res = await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ direct: true, resume: true }),
  })
  expect(res.ok).toBe(true)
  const json = await res.json() as { token: string }
  return json.token
}

afterEach(async () => {
  while (activeResources.length > 0) {
    const item = activeResources.pop()!
    await item.close().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Mesh Topology HTTP API & CLI management', () => {
  it('supports GET/POST/PUT/DELETE /api/mesh/topology* end-to-end across paired nodes', async () => {
    const nodeA = await createNodeServer('Controller-A', ['desktop'])
    const nodeB = await createNodeServer('Server-B', ['server'])
    const nodeC = await createNodeServer('Personal-C', ['mobile'])

    const tokenA = await getAdminBearer(nodeA.origin)
    const tokenB = await getAdminBearer(nodeB.origin)
    const tokenC = await getAdminBearer(nodeC.origin)

    // 1. POST /api/mesh/topology/invite (zone:work, mutual, relay=true)
    const inviteWorkRes = await fetch(`${nodeA.origin}/api/mesh/topology/invite`, {
      method: 'POST',
      headers: {
        origin: nodeA.origin,
        authorization: `Bearer ${tokenA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        zoneId: 'zone:work',
        controlDirection: 'bidirectional',
        relayMembership: true,
        exportScopes: ['zone:work', 'model-proxy'],
      }),
    })
    expect(inviteWorkRes.status).toBe(200)
    const inviteWork = await inviteWorkRes.json() as { ok: true; token: string; zoneId: string }
    expect(inviteWork.ok).toBe(true)
    expect(inviteWork.zoneId).toBe('zone:work')

    // 2. POST /api/mesh/topology/join on Node B with deviceKind=desktop for inviter A
    const joinBRes = await fetch(`${nodeB.origin}/api/mesh/topology/join`, {
      method: 'POST',
      headers: {
        origin: nodeB.origin,
        authorization: `Bearer ${tokenB}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        token: inviteWork.token,
        deviceKind: 'desktop',
        controlDirection: 'mutual',
        relayMembership: true,
      }),
    })
    expect(joinBRes.status).toBe(200)
    const joinB = await joinBRes.json() as { ok: true; topology: MeshTopologyGraphResponse }
    expect(joinB.ok).toBe(true)
    expect(joinB.topology.nodes.length).toBe(2)

    // 3. Invite & join Node C in isolated zone:personal with relayMembership=false (isolation wall!)
    const invitePersonalRes = await fetch(`${nodeA.origin}/api/mesh/topology/invite`, {
      method: 'POST',
      headers: {
        origin: nodeA.origin,
        authorization: `Bearer ${tokenA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        zoneId: 'zone:personal',
        controlDirection: 'outbound-only',
        relayMembership: false,
      }),
    })
    expect(invitePersonalRes.status).toBe(200)
    const invitePersonal = await invitePersonalRes.json() as { ok: true; token: string }

    const joinCRes = await fetch(`${nodeC.origin}/api/mesh/topology/join`, {
      method: 'POST',
      headers: {
        origin: nodeC.origin,
        authorization: `Bearer ${tokenC}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: invitePersonal.token, zoneId: 'zone:personal' }),
    })
    expect(joinCRes.status).toBe(200)

    // 4. GET /api/mesh/topology on Node A sees both zones + isolation wall on C
    const topoRes = await fetch(`${nodeA.origin}/api/mesh/topology`, {
      headers: { origin: nodeA.origin, authorization: `Bearer ${tokenA}` },
    })
    expect(topoRes.status).toBe(200)
    const topo = await topoRes.json() as MeshTopologyGraphResponse
    expect(topo.ok).toBe(true)
    expect(topo.zones.map(z => z.zoneId).sort()).toEqual(['zone:personal', 'zone:work'])
    expect(topo.nodes.length).toBe(3)

    const nodeBId = (await nodeB.service.getSelfDescriptor()).nodeId
    const nodeCId = (await nodeC.service.getSelfDescriptor()).nodeId
    const edgeC = topo.edges.find(e => e.targetNodeId === nodeCId)
    expect(edgeC?.isolationWall).toBe(true)
    expect(edgeC?.relayMembership).toBe(false)
    expect(edgeC?.controlDirection).toBe('manage-outbound')

    // 5. PUT /api/mesh/topology/link adjusts Node B deviceKind + policy (toggle isolation wall & scopes)
    const updateRes = await fetch(`${nodeA.origin}/api/mesh/topology/link`, {
      method: 'PUT',
      headers: {
        origin: nodeA.origin,
        authorization: `Bearer ${tokenA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        nodeId: nodeBId,
        zoneId: 'zone:work',
        deviceKind: 'remote-desktop',
        transportKind: 'usb',
        controlDirection: 'outbound-only',
        relayMembership: false,
        exportScopes: ['model-proxy', 'tasks'],
      }),
    })
    expect(updateRes.status).toBe(200)
    const updated = await updateRes.json() as {
      ok: true
      deviceKind: string
      transportKind: string
      policy: { controlDirection: string; relayMembership: boolean; exportScopes: string[] }
      topology: MeshTopologyGraphResponse
    }
    expect(updated.deviceKind).toBe('remote-desktop')
    expect(updated.transportKind).toBe('usb')
    expect(updated.policy.controlDirection).toBe('manage-outbound')
    expect(updated.policy.relayMembership).toBe(false)
    expect(updated.policy.exportScopes).toContain('model-proxy')
    expect(updated.policy.exportScopes).toContain('tasks')
    expect(updated.topology.nodes.find(n => n.nodeId === nodeBId)?.deviceKind).toBe('remote-desktop')
    expect(updated.topology.edges.find(e => e.targetNodeId === nodeBId)?.transportKind).toBe('usb')
    expect(updated.topology.edges.find(e => e.targetNodeId === nodeBId)?.isolationWall).toBe(true)

    // 6. DELETE /api/mesh/topology/peer/:nodeId disconnects Node C cleanly
    const deleteRes = await fetch(
      `${nodeA.origin}/api/mesh/topology/peer/${encodeURIComponent(nodeCId)}?zoneId=zone%3Apersonal`,
      {
        method: 'DELETE',
        headers: { origin: nodeA.origin, authorization: `Bearer ${tokenA}` },
      },
    )
    expect(deleteRes.status).toBe(200)
    const deleted = await deleteRes.json() as { ok: true; topology: MeshTopologyGraphResponse }
    expect(deleted.ok).toBe(true)
    expect(deleted.topology.nodes.some(n => n.nodeId === nodeCId)).toBe(false)
  }, 30_000)

  it(
    'supports `cordisx mesh topology show|invite|connect|link|disconnect` CLI commands over HTTP control plane',
    async () => {
      const nodeA = await createNodeServer('Cli-Hub-A', ['gateway'])
      const nodeB = await createNodeServer('Cli-Device-B', ['desktop'])
      const nodeBId = (await nodeB.service.getSelfDescriptor()).nodeId

      // 1. CLI invite on Node A
      const inviteOut = await executeMeshCommand(
        [
          'topology',
          'invite',
          '--zone',
          'zone:work',
          '--direction',
          'bidirectional',
          '--endpoint',
          nodeA.origin,
          '--json',
        ],
        { homeDir: nodeA.homeDir, managerOrigin: nodeA.origin },
      )
      const inviteJson = JSON.parse(inviteOut.output) as { ok: true; token: string }
      expect(inviteJson.ok).toBe(true)

      // 2. CLI connect on Node B
      const connectOut = await executeMeshCommand(
        [
          'topology',
          'connect',
          inviteJson.token,
          '--device',
          'gateway',
          '--direction',
          'bidirectional',
          '--endpoint',
          nodeB.origin,
          '--json',
        ],
        { homeDir: nodeB.homeDir, managerOrigin: nodeB.origin },
      )
      const connectJson = JSON.parse(connectOut.output) as { ok: true; deviceKind: string }
      expect(connectJson.ok).toBe(true)
      expect(connectJson.deviceKind).toBe('gateway')

      // 3. CLI link update on Node A targeting Node B
      const linkOut = await executeMeshCommand(
        [
          'topology',
          'link',
          nodeBId,
          '--zone',
          'zone:work',
          '--direction',
          'outbound-only',
          '--relay',
          'false',
          '--export',
          'model-proxy,sync',
          '--device',
          'mobile',
          '--transport',
          'bluetooth',
          '--endpoint',
          nodeA.origin,
          '--json',
        ],
        { homeDir: nodeA.homeDir, managerOrigin: nodeA.origin },
      )
      const linkJson = JSON.parse(linkOut.output) as {
        ok: true
        deviceKind: string
        transportKind: string
        policy: { controlDirection: string; relayMembership: boolean; exportScopes: string[] }
      }
      expect(linkJson.ok).toBe(true)
      expect(linkJson.deviceKind).toBe('mobile')
      expect(linkJson.transportKind).toBe('bluetooth')
      expect(linkJson.policy.controlDirection).toBe('manage-outbound')
      expect(linkJson.policy.relayMembership).toBe(false)
      expect(linkJson.policy.exportScopes).toContain('model-proxy')

      // 4. CLI show reflects updated graph
      const showOut = await executeMeshCommand(
        ['topology', 'show', '--endpoint', nodeA.origin, '--json'],
        { homeDir: nodeA.homeDir, managerOrigin: nodeA.origin },
      )
      const showJson = JSON.parse(showOut.output) as MeshTopologyGraphResponse
      expect(showJson.ok).toBe(true)
      expect(showJson.nodes.find(n => n.nodeId === nodeBId)?.deviceKind).toBe('mobile')
      expect(showJson.edges.find(e => e.targetNodeId === nodeBId)?.transportKind).toBe('bluetooth')
      expect(showJson.edges.find(e => e.targetNodeId === nodeBId)?.isolationWall).toBe(true)

      // 5. CLI disconnect removes Node B
      const discOut = await executeMeshCommand(
        ['topology', 'disconnect', nodeBId, '--zone', 'zone:work', '--endpoint', nodeA.origin, '--json'],
        { homeDir: nodeA.homeDir, managerOrigin: nodeA.origin },
      )
      const discJson = JSON.parse(discOut.output) as { ok: true; nodeId: string }
      expect(discJson.ok).toBe(true)
      expect(discJson.nodeId).toBe(nodeBId)
    },
    30_000,
  )
})
