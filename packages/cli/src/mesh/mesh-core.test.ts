import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManagerAccountStore } from '../cli/manager-account-store.js'
import { isGuestBlockedApiPath, LOCAL_OWNER_PRINCIPAL, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import { MeshPeerProviderConnection } from '../providers/mesh-peer-provider.js'
import { decodeMeshInviteToken, MeshAuth } from './auth.js'
import { deriveMeshNodeId, generateMeshKeypair, MeshHlcClock, sha256Hex } from './crypto.js'
import { MeshPeerHttpClient } from './http-client.js'
import { buildMeshNodeDescriptor, MeshIdentityStore } from './identity-store.js'
import { MeshPeerRegistry } from './peer-registry.js'
import { runWithMeshPrincipal } from './principal-context.js'
import {
  buildMeshRequestSigningPayload,
  canMeshEdgeControl,
  canMeshEdgeExportScope,
  canMeshEdgeRelayMembership,
  canMeshPrincipalPerform,
  compareMeshHlc,
  formatMeshProviderId,
  invertMeshControlDirection,
  isLocalOnlyMeshPath,
  isValidMeshPeerLinkPolicy,
  isValidMeshZoneId,
  matchesMeshNodeSelector,
  MESH_HTTP_HEADERS,
  type MeshPeerLinkPolicy,
  parseMeshProviderId,
  validateMeshDelegatedRoute,
} from './protocol-v1.js'

const tempDirs: string[] = []

async function createTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-unit-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Mesh v1 protocol conformance & crypto primitives', () => {
  it('matches normative signing payload, HLC ordering, selector rules, and local-only fence', () => {
    const payload = buildMeshRequestSigningPayload({
      method: 'POST',
      pathAndQuery: '/mesh/v1/gossip/heartbeat',
      bodySha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      hlc: '1765632000000:0001:node_0123456789abcdef01234567',
      nonce: 'nonce_abc12345',
    })
    expect(payload).toBe(
      'POST\n/mesh/v1/gossip/heartbeat\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n1765632000000:0001:node_0123456789abcdef01234567\nnonce_abc12345',
    )

    const orderedHlcs = [
      '1765631999999:9999:node_ffffffffffffffffffffffff',
      '1765632000000:0000:node_000000000000000000000000',
      '1765632000000:0000:node_0123456789abcdef01234567',
      '1765632000000:0001:node_000000000000000000000000',
      '1765632000001:0000:node_000000000000000000000000',
    ]
    for (let i = 0; i < orderedHlcs.length - 1; i += 1) {
      expect(compareMeshHlc(orderedHlcs[i]!, orderedHlcs[i + 1]!)).toBe(-1)
    }

    expect(
      matchesMeshNodeSelector(
        {
          groups: ['mac-local', 'dev'],
          capabilities: {
            os: 'darwin',
            arch: 'arm64',
            hasDesktopUi: true,
            installedRuntimes: [],
            supportedTransports: ['https'],
          },
        },
        { os: ['darwin'], requiresDesktopUi: true },
      ),
    ).toBe(true)

    expect(
      matchesMeshNodeSelector(
        {
          groups: ['prod-bot'],
          capabilities: {
            os: 'linux',
            arch: 'x64',
            hasDesktopUi: false,
            installedRuntimes: [],
            supportedTransports: ['https'],
          },
        },
        { os: ['darwin'], requiresDesktopUi: true },
      ),
    ).toBe(false)

    expect(isLocalOnlyMeshPath('/webAccess/bindHost')).toBe(true)
    expect(isLocalOnlyMeshPath('/identity/privateKey')).toBe(true)
    expect(isLocalOnlyMeshPath('/plugins/conversations/enabled')).toBe(false)

    const formatted = formatMeshProviderId('node_0123456789abcdef01234567', 'claude-code-local')
    expect(formatted).toBe('mesh:node_0123456789abcdef01234567:claude-code-local')
    expect(parseMeshProviderId(formatted)).toEqual({
      nodeId: 'node_0123456789abcdef01234567',
      remoteProviderId: 'claude-code-local',
    })
  })

  it('advances monotonic HLC across same-millisecond bursts and remote clock skew', () => {
    let wall = 1_765_632_000_000
    const clock = new MeshHlcClock('node_0123456789abcdef01234567', () => wall)
    const h1 = clock.now()
    const h2 = clock.now()
    expect(compareMeshHlc(h1, h2)).toBe(-1)

    const futureRemote = '1765632005000:0007:node_fedcba9876543210fedcba98'
    const h3 = clock.observe(futureRemote)
    expect(compareMeshHlc(futureRemote, h3)).toBe(-1)
  })
})

describe('MeshIdentityStore & MeshPeerRegistry', () => {
  it('enforces 0700 mesh dir, 0600 identity.key & node.json, deterministic nodeId, and tamper rejection', async () => {
    const homeDir = await createTempHome()
    const store = new MeshIdentityStore(homeDir)

    const created = await store.init({
      displayName: 'mac-local',
      groups: ['Mac-Local', 'dev', 'dev'],
      tags: { owner: 'alice' },
    })

    expect(created.nodeId).toBe(`node_${sha256Hex(created.keypair.rawPublicKey).slice(0, 24)}`)
    expect(deriveMeshNodeId(created.publicKey)).toBe(created.nodeId)
    expect(created.groups).toEqual(['mac-local', 'dev'])

    const [dirStat, keyStat, nodeStat] = await Promise.all([
      stat(store.meshDir),
      stat(store.keyPath),
      stat(store.nodePath),
    ])
    expect(dirStat.mode & 0o777).toBe(0o700)
    expect(keyStat.mode & 0o777).toBe(0o600)
    expect(nodeStat.mode & 0o777).toBe(0o600)

    // Re-init preserves private key and nodeId
    const updated = await store.updateMetadata({ displayName: 'mac-studio' })
    expect(updated.nodeId).toBe(created.nodeId)
    expect(updated.displayName).toBe('mac-studio')

    // Tampering node.json with another nodeId fails closed on load()
    await writeFile(
      store.nodePath,
      JSON.stringify({
        schemaVersion: 'mesh/v1',
        meshId: created.meshId,
        nodeId: 'node_ffffffffffffffffffffffff',
        displayName: 'spoofed',
        publicKey: created.publicKey,
        groups: [],
        tags: {},
      }),
      { mode: 0o600 },
    )
    await expect(store.load()).rejects.toThrow(/identity mismatch/i)
  })

  it('tracks peer heartbeats, transitions to offline after 3 misses, and enforces permanent revocation tombstones', async () => {
    const homeDir = await createTempHome()
    const registry = new MeshPeerRegistry(homeDir)
    const meshId = 'mesh_unit_cluster_01'
    await registry.open(meshId)

    const peerKey = generateMeshKeypair()
    const peerDesc = buildMeshNodeDescriptor({
      identity: {
        meshId,
        nodeId: peerKey.nodeId,
        displayName: 'dev-linux-01',
        publicKey: peerKey.publicKey,
        groups: ['dev'],
        tags: {},
      },
      endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:19999', priority: 10 }],
    })

    const upserted = await registry.upsertPeer(peerDesc, { resetHeartbeat: true })
    expect(upserted.accepted).toBe(true)
    expect((await stat(registry.filePath)).mode & 0o777).toBe(0o600)

    // Spoofed publicKey != nodeId is rejected
    const attackerKey = generateMeshKeypair()
    const spoofed = await registry.upsertPeer({ ...peerDesc, publicKey: attackerKey.publicKey })
    expect(spoofed.accepted).toBe(false)

    // 3 missed heartbeats -> offline
    expect((await registry.recordMissedHeartbeat(peerKey.nodeId, 3)).transitionedOffline).toBe(false)
    expect((await registry.recordMissedHeartbeat(peerKey.nodeId, 3)).transitionedOffline).toBe(false)
    expect((await registry.recordMissedHeartbeat(peerKey.nodeId, 3)).transitionedOffline).toBe(true)
    expect((await registry.getPeer(peerKey.nodeId))?.descriptor.health).toBe('offline')

    // Revocation tombstone removes peer and blocks re-admission
    await registry.recordRevocation({
      schemaVersion: 'mesh/v1',
      revocationId: 'a'.repeat(64),
      meshId,
      revokedNodeId: peerKey.nodeId,
      revokedPublicKey: peerKey.publicKey,
      reason: 'decommissioned',
      hlc: `1765632010000:0001:${peerKey.nodeId}`,
      revokedAtMs: 1_765_632_010_000,
      signerNodeId: attackerKey.nodeId,
      signerPrincipalId: 'owner',
      signature: 'ed25519:' + 'A'.repeat(86),
    })
    expect(await registry.isRevoked(peerKey.nodeId)).toBe(true)
    expect(await registry.getPeer(peerKey.nodeId)).toBeUndefined()
    expect((await registry.upsertPeer(peerDesc, { resetHeartbeat: true })).accepted).toBe(false)
  })
})

describe('MeshAuth: mutual Ed25519, invite TTL/PoP, replay cache, and RBAC matrix', () => {
  it('verifies valid requests and rejects tampered, expired, replayed, unknown, and revoked signatures with 401', () => {
    let nowMs = 1_765_632_000_000
    const meshId = 'mesh_auth_test_1234'
    const nodeA = generateMeshKeypair()
    const nodeB = generateMeshKeypair()
    const unknownNode = generateMeshKeypair()
    const revokedSet = new Set<string>()

    const authA = new MeshAuth({
      meshId,
      nodeId: nodeA.nodeId,
      publicKey: nodeA.publicKey,
      privateKey: nodeA.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: id => (id === nodeB.nodeId ? nodeB.publicKey : undefined),
      isNodeRevoked: id => revokedSet.has(id),
    })
    const authB = new MeshAuth({
      meshId,
      nodeId: nodeB.nodeId,
      publicKey: nodeB.publicKey,
      privateKey: nodeB.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: id => (id === nodeA.nodeId ? nodeA.publicKey : undefined),
      isNodeRevoked: id => revokedSet.has(id),
    })

    const body = JSON.stringify({ hello: 'mesh' })
    const headers = authA.signHttpRequest({
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body,
    })
    const lowerHeaders = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    )

    // 1. Valid request passes
    const okResult = authB.verifyHttpRequest({
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      headers: lowerHeaders,
      rawBody: Buffer.from(body, 'utf8'),
    })
    expect(okResult.ok).toBe(true)

    // 2. Replayed nonce rejected with 401
    const replayResult = authB.verifyHttpRequest({
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      headers: lowerHeaders,
      rawBody: Buffer.from(body, 'utf8'),
    })
    expect(replayResult).toMatchObject({ ok: false, status: 401, reason: 'replayed-request-nonce' })

    // 3. Tampered body rejected with 401
    const freshHeaders = Object.fromEntries(
      Object.entries(
        authA.signHttpRequest({ method: 'POST', pathAndQuery: '/mesh/v1/tasks/list', body }),
      ).map(([k, v]) => [k.toLowerCase(), v]),
    )
    const tampered = authB.verifyHttpRequest({
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      headers: freshHeaders,
      rawBody: Buffer.from(JSON.stringify({ hello: 'tampered' }), 'utf8'),
    })
    expect(tampered).toMatchObject({ ok: false, status: 401, reason: 'invalid-request-signature' })

    // 4. Expired HLC (>60s) rejected with 401
    const expiringHeaders = Object.fromEntries(
      Object.entries(
        authA.signHttpRequest({ method: 'GET', pathAndQuery: '/mesh/v1/tasks/models' }),
      ).map(([k, v]) => [k.toLowerCase(), v]),
    )
    nowMs += 65_000
    const expired = authB.verifyHttpRequest({
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      headers: expiringHeaders,
      rawBody: Buffer.alloc(0),
    })
    expect(expired).toMatchObject({ ok: false, status: 401, reason: 'hlc-outside-replay-window' })

    // 5. Unknown node rejected with 401
    const authUnknown = new MeshAuth({
      meshId,
      nodeId: unknownNode.nodeId,
      publicKey: unknownNode.publicKey,
      privateKey: unknownNode.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: () => undefined,
      isNodeRevoked: () => false,
    })
    const unknownHeaders = Object.fromEntries(
      Object.entries(
        authUnknown.signHttpRequest({ method: 'GET', pathAndQuery: '/mesh/v1/tasks/models' }),
      ).map(([k, v]) => [k.toLowerCase(), v]),
    )
    const unknownRes = authB.verifyHttpRequest({
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      headers: unknownHeaders,
      rawBody: Buffer.alloc(0),
    })
    expect(unknownRes).toMatchObject({ ok: false, status: 401, reason: 'unknown-peer-node' })

    // 6. Revoked node rejected with 401
    revokedSet.add(nodeA.nodeId)
    const revokedHeaders = Object.fromEntries(
      Object.entries(
        authA.signHttpRequest({ method: 'GET', pathAndQuery: '/mesh/v1/tasks/models' }),
      ).map(([k, v]) => [k.toLowerCase(), v]),
    )
    expect(
      authB.verifyHttpRequest({
        method: 'GET',
        pathAndQuery: '/mesh/v1/tasks/models',
        headers: revokedHeaders,
        rawBody: Buffer.alloc(0),
      }),
    ).toMatchObject({ ok: false, status: 401, reason: 'peer-revoked' })
    expect(MESH_HTTP_HEADERS.node).toBe('X-CordisX-Mesh-Node')
  })

  it('enforces invite TTL, single-use nonce, and Ed25519 Proof-of-Possession on join', () => {
    let nowMs = 1_765_632_000_000
    const meshId = 'mesh_invite_test_01'
    const inviter = generateMeshKeypair()
    const joiner = generateMeshKeypair()
    const imposter = generateMeshKeypair()

    const inviterAuth = new MeshAuth({
      meshId,
      nodeId: inviter.nodeId,
      publicKey: inviter.publicKey,
      privateKey: inviter.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: () => undefined,
      isNodeRevoked: () => false,
    })
    const joinerAuth = new MeshAuth({
      meshId,
      nodeId: joiner.nodeId,
      publicKey: joiner.publicKey,
      privateKey: joiner.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: () => undefined,
      isNodeRevoked: () => false,
    })
    const imposterAuth = new MeshAuth({
      meshId,
      nodeId: imposter.nodeId,
      publicKey: imposter.publicKey,
      privateKey: imposter.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: () => undefined,
      isNodeRevoked: () => false,
    })

    const minted = inviterAuth.mintInvite({
      inviterEndpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:18888', priority: 10 }],
      ttlMs: 5_000,
      defaultGroups: ['dev'],
    })
    const decoded = decodeMeshInviteToken(minted.token)!
    expect(decoded.meshId).toBe(meshId)

    const joinerDesc = buildMeshNodeDescriptor({
      identity: {
        meshId,
        nodeId: joiner.nodeId,
        displayName: 'joiner-01',
        publicKey: joiner.publicKey,
        groups: ['dev'],
        tags: {},
      },
      endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:18889', priority: 10 }],
    })

    // Imposter signing PoP for joiner's descriptor fails closed
    const badPop = imposterAuth.signJoinProofOfPossession(decoded)
    expect(
      inviterAuth.verifyJoinProofOfPossession({
        invite: decoded,
        joiner: joinerDesc,
        proofOfPossession: badPop,
      }),
    ).toMatchObject({ ok: false, status: 401, reason: 'invalid-proof-of-possession' })

    // Valid PoP succeeds once, second consumption of same invite nonce fails
    const goodPop = joinerAuth.signJoinProofOfPossession(decoded)
    expect(inviterAuth.verifyInvite(decoded, { consumeNonce: true }).ok).toBe(true)
    expect(
      inviterAuth.verifyJoinProofOfPossession({
        invite: decoded,
        joiner: joinerDesc,
        proofOfPossession: goodPop,
      }).ok,
    ).toBe(true)
    expect(inviterAuth.verifyInvite(decoded, { consumeNonce: true })).toMatchObject({
      ok: false,
      status: 401,
      reason: 'invite-already-used',
    })

    // Expired invite fails closed
    const shortInvite = inviterAuth.mintInvite({
      inviterEndpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:18888', priority: 10 }],
      ttlMs: 2_000,
    })
    nowMs += 3_000
    expect(inviterAuth.verifyInvite(shortInvite.invite)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'invite-expired',
    })
  })

  it('enforces full MeshPrincipalAssertion RBAC matrix, guest blocking, and ManagerAccountStore status checks', async () => {
    const homeDir = await createTempHome()
    const accountStore = new ManagerAccountStore(homeDir)
    const login = await accountStore.upsertExternalLogin({
      providerId: 'feishu',
      subject: 'ou_user_1',
      displayName: 'Bob',
      bootstrapFirstAdmin: false,
      allowSelfRegistration: true,
    })
    // Account starts as `pending` / `viewer`
    const nodeA = generateMeshKeypair()
    const nodeB = generateMeshKeypair()
    const meshId = 'mesh_rbac_matrix_01'

    const authA = new MeshAuth({
      meshId,
      nodeId: nodeA.nodeId,
      publicKey: nodeA.publicKey,
      privateKey: nodeA.privateKeyObject,
      resolvePeerPublicKey: id => (id === nodeB.nodeId ? nodeB.publicKey : undefined),
      isNodeRevoked: () => false,
    })
    const authB = new MeshAuth({
      meshId,
      nodeId: nodeB.nodeId,
      publicKey: nodeB.publicKey,
      privateKey: nodeB.privateKeyObject,
      accountStore,
      resolvePeerPublicKey: id => (id === nodeA.nodeId ? nodeA.publicKey : undefined),
      isNodeRevoked: () => false,
    })

    // Guest blocked on all /api/mesh/* routes
    expect(isGuestBlockedApiPath('/api/mesh')).toBe(true)
    expect(isGuestBlockedApiPath('/api/mesh/status')).toBe(true)
    expect(isGuestBlockedApiPath('/api/mesh/invite')).toBe(true)
    expect(isGuestBlockedApiPath('/api/mesh/join')).toBe(true)
    expect(isGuestBlockedApiPath('/api/mesh/revoke')).toBe(true)

    // Pending account in ManagerAccountStore is rejected with 403
    const pendingPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: login.account.accountId,
      role: 'member',
      displayName: 'Bob',
    }
    const pendingAssertion = authA.signPrincipalAssertion(pendingPrincipal)
    expect(await authB.verifyPrincipalAssertion(pendingAssertion, nodeA.nodeId)).toMatchObject({
      ok: false,
      status: 403,
      reason: 'account-not-active',
    })

    // Activate Bob as `viewer` -> claiming `member` is rejected with 403 (`account-role-downgraded`)
    await accountStore.updateAccount(login.account.accountId, { status: 'active', role: 'viewer' })
    expect(await authB.verifyPrincipalAssertion(pendingAssertion, nodeA.nodeId)).toMatchObject({
      ok: false,
      status: 403,
      reason: 'account-role-downgraded',
    })

    // Viewer assertion: read/list/stream/view allowed; write/mutate/manage denied
    const viewerAssertion = authA.signPrincipalAssertion({
      kind: 'member',
      accountId: login.account.accountId,
      role: 'viewer',
      displayName: 'Bob',
    })
    const verifiedViewer = await authB.verifyPrincipalAssertion(viewerAssertion, nodeA.nodeId)
    expect(verifiedViewer.ok).toBe(true)
    expect(canMeshPrincipalPerform(viewerAssertion, 'mesh.view')).toBe(true)
    expect(canMeshPrincipalPerform(viewerAssertion, 'session.list')).toBe(true)
    expect(canMeshPrincipalPerform(viewerAssertion, 'session.read')).toBe(true)
    expect(canMeshPrincipalPerform(viewerAssertion, 'session.stream')).toBe(true)
    expect(canMeshPrincipalPerform(viewerAssertion, 'session.write')).toBe(false)
    expect(canMeshPrincipalPerform(viewerAssertion, 'desired-state.mutate')).toBe(false)
    expect(canMeshPrincipalPerform(viewerAssertion, 'peer.manage')).toBe(false)

    // Member assertion: session.write allowed; desired-state.mutate & peer.manage denied
    await accountStore.updateAccount(login.account.accountId, { role: 'member' })
    const memberAssertion = authA.signPrincipalAssertion(pendingPrincipal)
    expect((await authB.verifyPrincipalAssertion(memberAssertion, nodeA.nodeId)).ok).toBe(true)
    expect(canMeshPrincipalPerform(memberAssertion, 'session.write')).toBe(true)
    expect(canMeshPrincipalPerform(memberAssertion, 'peer.manage')).toBe(false)

    // Owner/Admin assertion: all actions allowed
    const adminAssertion = authA.signPrincipalAssertion(LOCAL_OWNER_PRINCIPAL)
    expect(canMeshPrincipalPerform(adminAssertion, 'peer.manage')).toBe(true)
    expect(canMeshPrincipalPerform(adminAssertion, 'desired-state.mutate')).toBe(true)

    // Guest assertion: strictly scoped to single session & allowLiveStream
    const meshProviderOnA = formatMeshProviderId(nodeB.nodeId, 'codex')
    const guestAssertion = authA.signPrincipalAssertion({
      kind: 'guest',
      shareId: 'share_abc123456789',
      role: 'viewer',
      scope: {
        kind: 'session',
        providerId: meshProviderOnA,
        remoteSessionId: 'sess_allowed',
        allowLiveStream: false,
      },
    })
    expect(authB.authorizeAction(guestAssertion, 'mesh.view').ok).toBe(false)
    expect(authB.authorizeAction(guestAssertion, 'session.list').ok).toBe(false)
    expect(
      authB.authorizeAction(guestAssertion, 'session.read', {
        localOrMeshProviderId: 'codex',
        remoteSessionId: 'sess_allowed',
      }).ok,
    ).toBe(true)
    expect(
      authB.authorizeAction(guestAssertion, 'session.read', {
        localOrMeshProviderId: 'codex',
        remoteSessionId: 'sess_other',
      }).ok,
    ).toBe(false)
    expect(
      authB.authorizeAction(guestAssertion, 'session.stream', {
        localOrMeshProviderId: 'codex',
        remoteSessionId: 'sess_allowed',
      }).ok,
    ).toBe(false)
  })
})

describe('MeshPeerProviderConnection offline fallback & origin-side RBAC', () => {
  it('degrades cleanly to unavailable when peer goes offline and blocks viewer writes at origin', async () => {
    const meshId = 'mesh_provider_unit_01'
    const nodeA = generateMeshKeypair()
    const nodeB = generateMeshKeypair()
    const authA = new MeshAuth({
      meshId,
      nodeId: nodeA.nodeId,
      publicKey: nodeA.publicKey,
      privateKey: nodeA.privateKeyObject,
      resolvePeerPublicKey: () => nodeB.publicKey,
      isNodeRevoked: () => false,
    })

    let peerDescriptor = buildMeshNodeDescriptor({
      identity: {
        meshId,
        nodeId: nodeB.nodeId,
        displayName: 'dev-box',
        publicKey: nodeB.publicKey,
        groups: ['dev'],
        tags: {},
      },
      endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:19991', priority: 10 }],
    })

    const httpClient = new MeshPeerHttpClient(() => authA, {
      fetch: async () =>
        new Response(
          JSON.stringify({
            schemaVersion: 'mesh/v1',
            ok: true,
            nodeId: nodeB.nodeId,
            sessions: [
              {
                providerId: 'codex',
                remoteSessionId: 'sess_cached_1',
                hostId: nodeB.nodeId,
                title: 'Cached Session',
                updatedAt: '2026-12-13T12:00:00Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })

    const conn = new MeshPeerProviderConnection({
      peer: peerDescriptor,
      remoteProviderId: 'codex',
      remoteDisplayName: 'Codex',
      runtimeId: 'codex',
      getPeerDescriptor: () => peerDescriptor,
      getAuth: () => authA,
      httpClient,
    })

    expect(conn.providerId).toBe(`mesh:${nodeB.nodeId}:codex`)
    expect(conn.status().state).toBe('ready')

    const listed = await conn.listSessions({})
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(listed.value.sessions[0]?.hostId).toBe(nodeB.nodeId)
      expect(listed.value.sessions[0]?.ref.providerId).toBe(`mesh:${nodeB.nodeId}:codex`)
    }

    // Viewer principal blocked fail-closed at origin before network call
    const viewerPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: 'acc_viewer_1234',
      role: 'viewer',
      displayName: 'Viewer User',
    }
    const deniedWrite = await runWithMeshPrincipal(viewerPrincipal, () =>
      conn.createSession({
        model: { providerId: conn.providerId, modelId: 'gpt-5' },
        cwd: '/tmp',
      }))
    expect(deniedWrite).toMatchObject({
      ok: false,
      error: { code: 'permission-denied' },
    })

    // Transition peer offline -> status is `unavailable`, cached summaries remain intact
    peerDescriptor = { ...peerDescriptor, health: 'offline' }
    conn.updatePeerState(peerDescriptor)
    expect(conn.status().state).toBe('unavailable')
    expect(conn.cachedSessionSummaries).toHaveLength(1)

    const offlineRead = await conn.readSession({ providerId: conn.providerId, remoteSessionId: 'sess_cached_1' })
    expect(offlineRead).toMatchObject({
      ok: false,
      error: { code: 'adapter-unavailable', retryable: true },
    })

    await conn.close()
    httpClient.close()
  })

  it('validates Phase 1.5 zone IDs, link policies, relay walls, scoped export, and delegated routes', () => {
    expect(isValidMeshZoneId('zone:work')).toBe(true)
    expect(isValidMeshZoneId('zone:personal')).toBe(true)
    expect(isValidMeshZoneId('work')).toBe(false)
    expect(isValidMeshZoneId('zone:UPPER')).toBe(false)

    const personalPolicy: MeshPeerLinkPolicy = {
      zoneId: 'zone:personal',
      controlDirection: 'manage-outbound',
      exportScopes: ['zone:personal'],
      relayMembership: false,
      maxDelegatedHops: 0,
    }
    const workPolicy: MeshPeerLinkPolicy = {
      zoneId: 'zone:work',
      controlDirection: 'mutual',
      exportScopes: ['zone:work'],
      relayMembership: true,
      maxDelegatedHops: 4,
    }
    expect(isValidMeshPeerLinkPolicy(personalPolicy)).toBe(true)
    expect(isValidMeshPeerLinkPolicy(workPolicy)).toBe(true)
    expect(isValidMeshPeerLinkPolicy({ ...personalPolicy, maxDelegatedHops: 99 })).toBe(false)

    // Relay wall & cross-zone fence
    expect(canMeshEdgeRelayMembership('zone:personal', personalPolicy, 'zone:personal')).toBe(false)
    expect(canMeshEdgeRelayMembership('zone:work', workPolicy, 'zone:work')).toBe(true)
    expect(canMeshEdgeRelayMembership('zone:work', workPolicy, 'zone:personal')).toBe(false)

    // Fail-closed scoped export
    expect(canMeshEdgeExportScope(['zone:personal'], personalPolicy)).toBe(true)
    expect(canMeshEdgeExportScope(['zone:work'], personalPolicy)).toBe(false)
    expect(canMeshEdgeExportScope(['zone:work', 'zone:personal'], personalPolicy)).toBe(false)
    expect(canMeshEdgeExportScope([], personalPolicy)).toBe(false)

    // Directed control matrix
    expect(canMeshEdgeControl('manage-outbound', 'outbound.manage')).toBe(true)
    expect(canMeshEdgeControl('manage-outbound', 'inbound.manage')).toBe(false)
    expect(canMeshEdgeControl('managed-inbound', 'outbound.manage')).toBe(false)
    expect(canMeshEdgeControl('managed-inbound', 'inbound.manage')).toBe(true)
    expect(canMeshEdgeControl('observe-only', 'outbound.observe')).toBe(true)
    expect(canMeshEdgeControl('observe-only', 'inbound.manage')).toBe(false)
    expect(invertMeshControlDirection('manage-outbound')).toBe('managed-inbound')
    expect(invertMeshControlDirection('managed-inbound')).toBe('manage-outbound')

    // Delegated route validation
    const kpB = generateMeshKeypair()
    const validHop = {
      nodeId: kpB.nodeId,
      zoneId: 'zone:work' as const,
      forwardedAtMs: 1_700_000_000_000,
      signature: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
    }
    expect(validateMeshDelegatedRoute([validHop], 'zone:work')).toEqual({ ok: true })
    expect(validateMeshDelegatedRoute([validHop], 'zone:personal')).toEqual({
      ok: false,
      reason: 'cross-zone-hop',
    })
    expect(validateMeshDelegatedRoute([validHop, validHop], 'zone:work')).toEqual({
      ok: false,
      reason: 'route-loop',
    })
  })

  it('isolates per-zone MeshPeerRegistry files and verifies signed delegated route hops', async () => {
    const homeDir = await createTempHome()
    const workReg = new MeshPeerRegistry(homeDir, { zoneId: 'zone:work' })
    const personalReg = new MeshPeerRegistry(homeDir, { zoneId: 'zone:personal' })
    await workReg.open('mesh_work_1111')
    await personalReg.open('mesh_personal_2222')

    const kpA = generateMeshKeypair()
    const kpB = generateMeshKeypair()
    const kpD = generateMeshKeypair()
    const peerB = buildMeshNodeDescriptor({
      identity: {
        meshId: 'mesh_work_1111',
        nodeId: kpB.nodeId,
        displayName: 'B',
        publicKey: kpB.publicKey,
        groups: ['work'],
        tags: {},
      },
      zoneId: 'zone:work',
    })
    // Cross-zone upsert into personalReg MUST be rejected.
    const rejected = await personalReg.upsertPeer(peerB)
    expect(rejected.accepted).toBe(false)

    // Same-zone upsert succeeds with linkPolicy.
    const accepted = await workReg.upsertPeer(peerB, {
      linkPolicy: {
        zoneId: 'zone:work',
        controlDirection: 'mutual',
        exportScopes: ['zone:work'],
        relayMembership: true,
      },
    })
    expect(accepted.accepted).toBe(true)
    expect(await personalReg.listPeers()).toHaveLength(0)

    // Verify end-to-end signed delegated hop (A -> B -> D)
    const nowMs = 1_760_000_000_000
    const keys = new Map([
      [kpA.nodeId, kpA.publicKey],
      [kpB.nodeId, kpB.publicKey],
      [kpD.nodeId, kpD.publicKey],
    ])
    const authA = new MeshAuth({
      meshId: 'mesh_work_1111',
      zoneId: 'zone:work',
      nodeId: kpA.nodeId,
      publicKey: kpA.publicKey,
      privateKey: kpA.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: id => keys.get(id),
      isNodeRevoked: () => false,
    })
    const authB = new MeshAuth({
      meshId: 'mesh_work_1111',
      zoneId: 'zone:work',
      nodeId: kpB.nodeId,
      publicKey: kpB.publicKey,
      privateKey: kpB.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: id => keys.get(id),
      isNodeRevoked: () => false,
    })
    const authD = new MeshAuth({
      meshId: 'mesh_work_1111',
      zoneId: 'zone:work',
      nodeId: kpD.nodeId,
      publicKey: kpD.publicKey,
      privateKey: kpD.privateKeyObject,
      now: () => nowMs,
      resolvePeerPublicKey: id => keys.get(id),
      isNodeRevoked: () => false,
    })
    const assertionA = authA.signPrincipalAssertion(LOCAL_OWNER_PRINCIPAL, { zoneId: 'zone:work' })
    const hopB = authB.signDelegatedRouteHop({
      assertion: assertionA,
      targetNodeId: kpD.nodeId,
      zoneId: 'zone:work',
    })
    expect(
      authD.verifyDelegatedRoute({
        hops: [hopB],
        assertion: assertionA,
        targetNodeId: kpD.nodeId,
        expectedZoneId: 'zone:work',
        immediateSenderNodeId: kpB.nodeId,
      }),
    ).toEqual({ ok: true })
  })
})
