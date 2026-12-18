import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_OWNER_PRINCIPAL, type ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { MESH_DEFAULT_ZONE_ID, type MeshChannelOverviewResponse } from '../packages/cli/src/mesh/index.js'
import {
  callLocalManagerApi,
  pairNodes,
  startChannelMeshNode as startMeshNodeWithCleanup,
} from './helpers/mesh-channel-proxy-harness.js'

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

function startChannelMeshNode(options: Parameters<typeof startMeshNodeWithCleanup>[1]) {
  return startMeshNodeWithCleanup(cleanupQueue, options)
}

describe('Mesh Channel Proxy routes (local + peer-to-peer)', () => {
  it('supports all 5 endpoints on self node, strips secrets, preserves blank appSecret on PATCH, and paginates logs', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'MacBook Local', withChannel: true })
    const harness = nodeA.harness!

    // 1. Create Feishu connection on self node
    const created = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: {
        platform: 'feishu',
        displayName: 'Ops Bot',
        selectors: ['direct', 'mentions'],
        appId: 'cli_a1b2c3d4',
        appSecret: 'super-secret-value-1',
      },
    })
    expect(created.status).toBe(200)
    expect(created.body.ok).toBe(true)
    expect(created.body.status).toBe('applied')
    expect(typeof created.body.connectionToken).toBe('string')
    expect(created.body.revision).toBe(1)

    const token = created.body.connectionToken as string
    const storedAfterCreate = harness.getStoredConfig()
    expect(storedAfterCreate.connections).toHaveLength(1)
    const originalSecretRef = storedAfterCreate.connections[0]!.secretRef!
    expect(originalSecretRef).toMatch(/^host-secret:channel\/default\//)
    expect([...harness.secretItems.values()]).toContain('super-secret-value-1')

    // 2. Overview returns public fields and NEVER leaks appSecret / secretRef
    const overviewRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
    })
    expect(overviewRes.status).toBe(200)
    const overview = overviewRes.body as unknown as MeshChannelOverviewResponse
    expect(overview.ok).toBe(true)
    expect(overview.selfNodeId).toBe(nodeA.nodeId)
    expect(overview.nodes).toHaveLength(1)
    const selfNode = overview.nodes[0]!
    expect(selfNode.isSelf).toBe(true)
    expect(selfNode.online).toBe(true)
    expect(selfNode.revision).toBe(1)
    expect(selfNode.accounts).toHaveLength(1)
    const acc = selfNode.accounts[0]!
    expect(acc.connectionToken).toBe(token)
    expect(acc.adapterKind).toBe('feishu')
    expect(acc.displayName).toBe('Ops Bot')
    expect(acc.accountName).toBe('Bot cli_a1b2c3d4')
    expect(acc.connectionState).toBe('ready')
    expect(acc.configurationState).toBe('ready')
    expect(acc.selectors).toEqual(['direct', 'mentions'])
    expect(acc.appId).toBe('cli_a1b2c3d4')
    expect(acc.tenantId).toBe('tenant_cli_a1b2c3d4')
    expect('appSecret' in acc).toBe(false)
    expect('secretRef' in acc).toBe(false)
    expect(JSON.stringify(overview)).not.toContain('super-secret-value-1')
    expect(JSON.stringify(overview)).not.toContain('host-secret:')

    // 3. PATCH with blank/omitted appSecret MUST preserve existing secretRef and stored secret
    const patchedBlank = await callLocalManagerApi({
      service: nodeA.service,
      method: 'PATCH',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${encodeURIComponent(token)}`,
      body: {
        displayName: 'Ops Bot Renamed',
        selectors: ['direct', 'group'],
        appSecret: '   ',
      },
    })
    expect(patchedBlank.status).toBe(200)
    expect(patchedBlank.body.ok).toBe(true)
    expect(patchedBlank.body.revision).toBe(2)

    const storedAfterBlankPatch = harness.getStoredConfig()
    expect(storedAfterBlankPatch.connections[0]!.secretRef).toBe(originalSecretRef)
    expect((storedAfterBlankPatch.connections[0] as { displayName?: string }).displayName).toBe('Ops Bot Renamed')
    expect((storedAfterBlankPatch.connections[0] as { selectors?: readonly string[] }).selectors).toEqual([
      'direct',
      'group',
    ])

    // 3b. PATCH with non-empty appSecret rotates the stored secret
    const patchedSecret = await callLocalManagerApi({
      service: nodeA.service,
      method: 'PATCH',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${encodeURIComponent(token)}`,
      body: {
        appSecret: 'rotated-secret-value-2',
      },
    })
    expect(patchedSecret.status).toBe(200)
    expect(patchedSecret.body.ok).toBe(true)
    expect(patchedSecret.body.revision).toBe(3)
    const rotatedSecretRef = harness.getStoredConfig().connections[0]!.secretRef!
    expect(rotatedSecretRef).not.toBe(originalSecretRef)
    expect([...harness.secretItems.values()]).toContain('rotated-secret-value-2')

    // 4. Actions: disable -> enable -> reconnect, and reject unsupported action
    const disableRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/action`,
      body: { operation: 'connection.disable' },
    })
    expect(disableRes.status).toBe(200)
    expect(disableRes.body.ok).toBe(true)
    expect(harness.getStoredConfig().connections[0]!.enabled).toBe(false)

    const enableRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/action`,
      body: { operation: 'connection.enable' },
    })
    expect(enableRes.status).toBe(200)
    expect(enableRes.body.ok).toBe(true)
    expect(harness.getStoredConfig().connections[0]!.enabled).toBe(true)

    const reconnectRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/action`,
      body: { operation: 'connection.reconnect' },
    })
    expect(reconnectRes.status).toBe(200)
    expect(reconnectRes.body.ok).toBe(true)
    expect(harness.reconnectCalls).toHaveLength(1)

    const invalidAction = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/action`,
      body: { operation: 'connection.delete' },
    })
    expect(invalidAction.status).toBe(400)
    expect(invalidAction.body.code).toBe('UNSUPPORTED_OPERATION')

    // 5. Logs pagination
    const connRef = harness.getStoredConfig().connections[0]!.ref
    harness.addAuditLog({
      id: 'log-1',
      ref: connRef,
      action: 'connection.start',
      outcome: 'applied',
      recordedAt: '2026-12-18T00:01:00.000Z',
    })
    harness.addAuditLog({
      id: 'log-2',
      ref: connRef,
      action: 'connection.retry',
      outcome: 'retrying',
      recordedAt: '2026-12-18T00:02:00.000Z',
    })
    harness.addAuditLog({
      id: 'log-3',
      ref: connRef,
      action: 'connection.stop',
      outcome: 'error',
      recordedAt: '2026-12-18T00:03:00.000Z',
    })

    const logsPage1 = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/logs`,
      query: { limit: '2' },
    })
    expect(logsPage1.status).toBe(200)
    expect(logsPage1.body.ok).toBe(true)
    const entries1 = logsPage1.body.entries as Array<Record<string, unknown>>
    expect(entries1).toHaveLength(2)
    expect(entries1[0]!.entryId).toBe('log-3')
    expect(entries1[0]!.event).toBe('connection.stopped')
    expect(entries1[0]!.level).toBe('error')
    expect(typeof logsPage1.body.nextCursor).toBe('string')

    const logsPage2 = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/logs`,
      query: { limit: '2', cursor: logsPage1.body.nextCursor as string },
    })
    expect(logsPage2.status).toBe(200)
    expect((logsPage2.body.entries as unknown[]).length).toBeGreaterThanOrEqual(1)
  })

  it('fans out overview across online, legacy-404, unsupported-501, and offline peers and proxies all remote CRUD/action/log calls over Mutual-Ed25519', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'Local Hub', withChannel: true })
    const nodeB = await startChannelMeshNode({
      displayName: 'Remote Linux Peer',
      withChannel: true,
      injectLeakedSecretInSnapshot: true,
    })
    const nodeC = await startChannelMeshNode({ displayName: 'Legacy Peer', legacy404: true })
    const nodeD = await startChannelMeshNode({ displayName: 'No-Channel Peer', withChannel: false })
    const nodeE = await startChannelMeshNode({ displayName: 'Offline Peer', withChannel: true })

    await pairNodes(nodeA, nodeB)
    await pairNodes(nodeA, nodeC)
    await pairNodes(nodeA, nodeD)
    await pairNodes(nodeA, nodeE)

    // Shut down nodeE's HTTP server to simulate an unreachable/offline peer
    await nodeE.closeServerOnly()

    // Create a Feishu connection on remote Node B via Node A's proxy endpoint
    const remoteCreate = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections`,
      body: {
        platform: 'feishu',
        displayName: 'Remote Feishu Bot',
        selectors: ['direct', 'mentions'],
        appId: 'cli_remote999',
        appSecret: 'remote-top-secret',
      },
    })
    expect(remoteCreate.status).toBe(200)
    expect(remoteCreate.body.ok).toBe(true)
    expect(remoteCreate.body.status).toBe('applied')
    const remoteToken = remoteCreate.body.connectionToken as string
    expect(nodeB.harness!.getStoredConfig().connections).toHaveLength(1)
    const remoteOriginalSecretRef = nodeB.harness!.getStoredConfig().connections[0]!.secretRef!

    // Overview fan-out across all 5 nodes never fails and strips leaked secret fields from peer B
    const overviewRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
    })
    expect(overviewRes.status).toBe(200)
    const overview = overviewRes.body as unknown as MeshChannelOverviewResponse
    expect(overview.ok).toBe(true)
    expect(overview.selfNodeId).toBe(nodeA.nodeId)
    expect(overview.nodes).toHaveLength(5)
    expect(overview.nodes[0]!.nodeId).toBe(nodeA.nodeId)
    expect(overview.nodes[0]!.isSelf).toBe(true)

    const peerBNode = overview.nodes.find(n => n.nodeId === nodeB.nodeId)!
    expect(peerBNode.online).toBe(true)
    expect(peerBNode.error).toBeUndefined()
    expect(peerBNode.accounts).toHaveLength(1)
    expect(peerBNode.accounts[0]!.displayName).toBe('Remote Feishu Bot')
    expect(peerBNode.accounts[0]!.appId).toBe('cli_remote999')
    // Even though nodeB's bridge attempted to inject appSecret/secretRef, strict sanitization strips both!
    expect(JSON.stringify(peerBNode)).not.toContain('SHOULD_NEVER_LEAK')
    expect(JSON.stringify(peerBNode)).not.toContain('remote-top-secret')
    expect(JSON.stringify(peerBNode)).not.toContain('secretRef')

    const peerCNode = overview.nodes.find(n => n.nodeId === nodeC.nodeId)!
    expect(peerCNode.error).toBe('unsupported')
    expect(peerCNode.accounts).toEqual([])

    const peerDNode = overview.nodes.find(n => n.nodeId === nodeD.nodeId)!
    expect(peerDNode.error).toBe('unsupported')
    expect(peerDNode.accounts).toEqual([])

    const peerENode = overview.nodes.find(n => n.nodeId === nodeE.nodeId)!
    expect(peerENode.online).toBe(false)
    expect(peerENode.error).toBe('offline')
    expect(peerENode.accounts).toEqual([])

    // Remote PATCH with blank appSecret preserves remote secretRef
    const remotePatch = await callLocalManagerApi({
      service: nodeA.service,
      method: 'PATCH',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections/${
        encodeURIComponent(remoteToken)
      }`,
      body: {
        displayName: 'Remote Feishu Bot v2',
        selectors: ['direct'],
        appSecret: '',
      },
    })
    expect(remotePatch.status).toBe(200)
    expect(remotePatch.body.ok).toBe(true)
    expect(nodeB.harness!.getStoredConfig().connections[0]!.secretRef).toBe(remoteOriginalSecretRef)
    expect((nodeB.harness!.getStoredConfig().connections[0] as { displayName?: string }).displayName).toBe(
      'Remote Feishu Bot v2',
    )

    // Remote action: disable -> enable -> reconnect
    const remoteDisable = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections/${
        encodeURIComponent(remoteToken)
      }/action`,
      body: { operation: 'connection.disable' },
    })
    expect(remoteDisable.status).toBe(200)
    expect(nodeB.harness!.getStoredConfig().connections[0]!.enabled).toBe(false)

    const remoteReconnect = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections/${
        encodeURIComponent(remoteToken)
      }/action`,
      body: { operation: 'connection.reconnect' },
    })
    expect(remoteReconnect.status).toBe(200)
    expect(nodeB.harness!.reconnectCalls).toHaveLength(1)

    // Remote logs
    const remoteLogs = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections/${
        encodeURIComponent(remoteToken)
      }/logs`,
      query: { limit: '10' },
    })
    expect(remoteLogs.status).toBe(200)
    expect(remoteLogs.body.ok).toBe(true)
    expect((remoteLogs.body.entries as Array<Record<string, unknown>>).length).toBeGreaterThanOrEqual(1)
  })

  it('enforces RBAC on Manager Web routes and inbound/outbound edge control + RBAC on Peer routes', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'Controller A', withChannel: true })
    const nodeB = await startChannelMeshNode({ displayName: 'Target B', withChannel: true })

    // Pair with observe-only policy from A -> B: A can observe B, but cannot manage B!
    await pairNodes(nodeA, nodeB, {
      zoneId: MESH_DEFAULT_ZONE_ID,
      controlDirection: 'observe-only',
      exportScopes: ['*'],
      relayMembership: true,
    })

    const guestPrincipal: ManagerPrincipal = {
      kind: 'guest',
      shareId: 'share_test123',
      role: 'viewer',
      scope: {
        kind: 'session',
        providerId: 'codex',
        remoteSessionId: 'sess_1',
        allowLiveStream: false,
      },
    }
    const viewerPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: 'acc_viewer_1',
      role: 'viewer',
      displayName: 'Read-Only Viewer',
    }

    // Guest is blocked on all local manager channel endpoints
    const guestOverview = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
      principal: guestPrincipal,
    })
    expect(guestOverview.status).toBe(403)

    // Viewer can read overview, but is blocked from creating connections on self or remote
    const viewerOverview = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
      principal: viewerPrincipal,
      canManageChannels: false,
    })
    expect(viewerOverview.status).toBe(200)
    const viewerNodes = (viewerOverview.body as unknown as MeshChannelOverviewResponse).nodes
    expect(viewerNodes.find(n => n.nodeId === nodeB.nodeId)?.error).toBeUndefined()

    const viewerCreate = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: { platform: 'simulator', displayName: 'Unauthorized Sim' },
      principal: viewerPrincipal,
      canManageChannels: false,
    })
    expect(viewerCreate.status).toBe(403)
    expect(viewerCreate.body.requiredScope).toBe('host.channels.manage')

    // Edge control: observe-only link allows overview read on B, but blocks write on B (403)
    const blockedRemoteCreate = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections`,
      body: { platform: 'simulator', displayName: 'Blocked By Edge Control' },
      principal: LOCAL_OWNER_PRINCIPAL,
      canManageChannels: true,
    })
    expect(blockedRemoteCreate.status).toBe(403)
    expect(String(blockedRemoteCreate.body.error)).toContain('edge-control-denied')

    // Direct peer-to-peer call from A to B with observe-only: B enforces inbound.manage denial even if A bypasses outbound check!
    const peerBEntry = nodeA.service.peerRegistry.getPeerSync(nodeB.nodeId)!
    const adminAssertion = nodeA.service.getAuth()!.signPrincipalAssertion(LOCAL_OWNER_PRINCIPAL)
    const directPeerWrite = await nodeA.service.httpClient.requestPeerJson({
      peer: peerBEntry.descriptor,
      method: 'POST',
      pathAndQuery: '/mesh/v1/channels/connections',
      body: { platform: 'simulator', displayName: 'Direct Bypass Attempt' },
      principalAssertion: adminAssertion,
    })
    expect(directPeerWrite.ok).toBe(false)
    expect(directPeerWrite.status).toBe(403)
    expect(directPeerWrite.errorMessage).toContain('edge-control-denied:inbound.manage')

    // Direct peer-to-peer call with viewer assertion on a mutual link: read allowed, write denied by peer.manage RBAC
    const nodeC = await startChannelMeshNode({ displayName: 'Mutual Target C', withChannel: true })
    await pairNodes(nodeA, nodeC, {
      zoneId: MESH_DEFAULT_ZONE_ID,
      controlDirection: 'mutual',
      exportScopes: ['*'],
      relayMembership: true,
    })
    const peerCEntry = nodeA.service.peerRegistry.getPeerSync(nodeC.nodeId)!
    const viewerAssertion = nodeA.service.getAuth()!.signPrincipalAssertion(viewerPrincipal)

    const directRead = await nodeA.service.httpClient.requestPeerJson({
      peer: peerCEntry.descriptor,
      method: 'GET',
      pathAndQuery: '/mesh/v1/channels/snapshot',
      principalAssertion: viewerAssertion,
    })
    expect(directRead.ok).toBe(true)
    expect(directRead.status).toBe(200)

    const directWriteAsViewer = await nodeA.service.httpClient.requestPeerJson({
      peer: peerCEntry.descriptor,
      method: 'POST',
      pathAndQuery: '/mesh/v1/channels/connections',
      body: { platform: 'simulator', displayName: 'Viewer Direct Write' },
      principalAssertion: viewerAssertion,
    })
    expect(directWriteAsViewer.ok).toBe(false)
    expect(directWriteAsViewer.status).toBe(403)
    expect(directWriteAsViewer.errorMessage).toContain('rbac-denied:peer.manage')

    // Guest assertion directly against peer snapshot is denied
    const guestAssertion = nodeA.service.getAuth()!.signPrincipalAssertion(guestPrincipal)
    const directReadAsGuest = await nodeA.service.httpClient.requestPeerJson({
      peer: peerCEntry.descriptor,
      method: 'GET',
      pathAndQuery: '/mesh/v1/channels/snapshot',
      principalAssertion: guestAssertion,
    })
    expect(directReadAsGuest.ok).toBe(false)
    expect(directReadAsGuest.status).toBe(403)
  })

  it('cleans up captured secret when config persistence fails and handles credential validation failures cleanly', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'Failure Safety Node', withChannel: true })
    const harness = nodeA.harness!

    // Failed credential validation rejects without writing any secret
    const badCreds = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: {
        platform: 'feishu',
        displayName: 'Bad Creds Bot',
        selectors: ['direct'],
        appId: 'cli_badcreds',
        appSecret: 'bad-secret',
      },
    })
    expect(badCreds.status).toBe(400)
    expect(badCreds.body.ok).toBe(false)
    expect(badCreds.body.code).toBe('CREDENTIAL_VALIDATION_FAILED')
    expect(harness.secretItems.size).toBe(0)

    // Stage failure cleans up captured secret so no orphaned secret remains
    harness.setFailNextStage(true)
    const stageFail = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: {
        platform: 'feishu',
        displayName: 'Stage Fail Bot',
        selectors: ['direct'],
        appId: 'cli_stagefail',
        appSecret: 'valid-secret-that-must-rollback',
      },
    })
    expect(stageFail.body.ok).toBe(false)
    expect(harness.secretItems.size).toBe(0)
  })

  it('supports progressive single-node overview queries (?nodeId=self, ?nodeId=<peerId>, offline short-circuit, 404 unknown) while preserving unfiltered overview', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'Local Hub A', withChannel: true })
    const nodeB = await startChannelMeshNode({ displayName: 'Online Peer B', withChannel: true })
    const nodeC = await startChannelMeshNode({ displayName: 'Online Peer C', withChannel: true })
    const nodeD = await startChannelMeshNode({ displayName: 'Offline Peer D', withChannel: true })

    await pairNodes(nodeA, nodeB)
    await pairNodes(nodeA, nodeC)
    await pairNodes(nodeA, nodeD)

    // Create one local bot on A and one remote bot on B
    const localCreate = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: { platform: 'simulator', displayName: 'Local Sim Bot' },
    })
    expect(localCreate.status).toBe(200)

    const peerBCreate = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections`,
      body: { platform: 'simulator', displayName: 'Peer B Sim Bot' },
    })
    expect(peerBCreate.status).toBe(200)

    // Mark nodeD offline in registry so overview knows it is offline in-memory
    await nodeA.service.peerRegistry.recordMissedHeartbeat(nodeD.nodeId, 1)

    const requestPeerSpy = vi.spyOn(nodeA.service.httpClient, 'requestPeerJson')

    // 1. ?nodeId=self returns ONLY local node + instant peers[] metadata with ZERO remote peer HTTP calls
    for (const selfAlias of ['self', 'local', nodeA.nodeId]) {
      requestPeerSpy.mockClear()
      const selfRes = await callLocalManagerApi({
        service: nodeA.service,
        method: 'GET',
        pathname: '/api/mesh/channels/overview',
        query: { nodeId: selfAlias },
      })
      expect(selfRes.status).toBe(200)
      expect(requestPeerSpy).not.toHaveBeenCalled()
      const selfOverview = selfRes.body as unknown as MeshChannelOverviewResponse
      expect(selfOverview.ok).toBe(true)
      expect(selfOverview.selfNodeId).toBe(nodeA.nodeId)
      expect(selfOverview.partial).toBe(true)
      expect(selfOverview.nodes).toHaveLength(1)
      expect(selfOverview.nodes[0]!.nodeId).toBe(nodeA.nodeId)
      expect(selfOverview.nodes[0]!.isSelf).toBe(true)
      expect(selfOverview.nodes[0]!.accounts).toHaveLength(1)
      expect(selfOverview.nodes[0]!.accounts[0]!.displayName).toBe('Local Sim Bot')
      expect(selfOverview.peers).toEqual([
        { nodeId: nodeB.nodeId, displayName: 'Online Peer B', online: true },
        { nodeId: nodeC.nodeId, displayName: 'Online Peer C', online: true },
        { nodeId: nodeD.nodeId, displayName: 'Offline Peer D', online: false },
      ])
    }

    // 2. ?nodeId=<onlinePeerId> invokes requestPeerJson ONLY for that single peer
    requestPeerSpy.mockClear()
    const peerBRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
      query: { nodeId: nodeB.nodeId },
    })
    expect(peerBRes.status).toBe(200)
    expect(requestPeerSpy).toHaveBeenCalledTimes(1)
    expect(requestPeerSpy.mock.calls[0]?.[0]?.peer.nodeId).toBe(nodeB.nodeId)
    const peerBOverview = peerBRes.body as unknown as MeshChannelOverviewResponse
    expect(peerBOverview.ok).toBe(true)
    expect(peerBOverview.selfNodeId).toBe(nodeA.nodeId)
    expect(peerBOverview.partial).toBe(true)
    expect(peerBOverview.nodes).toHaveLength(1)
    expect(peerBOverview.nodes[0]!.nodeId).toBe(nodeB.nodeId)
    expect(peerBOverview.nodes[0]!.isSelf).toBe(false)
    expect(peerBOverview.nodes[0]!.online).toBe(true)
    expect(peerBOverview.nodes[0]!.accounts).toHaveLength(1)
    expect(peerBOverview.nodes[0]!.accounts[0]!.displayName).toBe('Peer B Sim Bot')

    // 3. ?nodeId=<offlinePeerId> short-circuits immediately with NODE_OFFLINE and ZERO network calls
    requestPeerSpy.mockClear()
    const peerDRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
      query: { nodeId: nodeD.nodeId },
    })
    expect(peerDRes.status).toBe(200)
    expect(requestPeerSpy).not.toHaveBeenCalled()
    const peerDOverview = peerDRes.body as unknown as MeshChannelOverviewResponse
    expect(peerDOverview.ok).toBe(true)
    expect(peerDOverview.selfNodeId).toBe(nodeA.nodeId)
    expect(peerDOverview.partial).toBe(true)
    expect(peerDOverview.nodes).toEqual([
      {
        nodeId: nodeD.nodeId,
        displayName: 'Offline Peer D',
        isSelf: false,
        online: false,
        revision: 0,
        availableOperations: [],
        accounts: [],
        error: 'NODE_OFFLINE',
      },
    ])

    // 4. Unknown ?nodeId=nope returns 404 NODE_NOT_FOUND without network calls
    requestPeerSpy.mockClear()
    const unknownRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
      query: { nodeId: 'nope' },
    })
    expect(unknownRes.status).toBe(404)
    expect(unknownRes.body).toEqual({ ok: false, error: 'NODE_NOT_FOUND' })
    expect(requestPeerSpy).not.toHaveBeenCalled()

    // 5. Unfiltered overview remains 100% backward-compatible and also includes peers[] metadata
    requestPeerSpy.mockClear()
    const fullRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
    })
    expect(fullRes.status).toBe(200)
    expect(requestPeerSpy).toHaveBeenCalledTimes(2)
    const fullOverview = fullRes.body as unknown as MeshChannelOverviewResponse
    expect(fullOverview.ok).toBe(true)
    expect(fullOverview.selfNodeId).toBe(nodeA.nodeId)
    expect(fullOverview.partial).toBeUndefined()
    expect(fullOverview.nodes).toHaveLength(4)
    expect(fullOverview.nodes[0]!.nodeId).toBe(nodeA.nodeId)
    expect(fullOverview.nodes.find(n => n.nodeId === nodeD.nodeId)?.error).toBe('offline')
    expect(fullOverview.peers).toEqual([
      { nodeId: nodeB.nodeId, displayName: 'Online Peer B', online: true },
      { nodeId: nodeC.nodeId, displayName: 'Online Peer C', online: true },
      { nodeId: nodeD.nodeId, displayName: 'Offline Peer D', online: false },
    ])
  })
})
