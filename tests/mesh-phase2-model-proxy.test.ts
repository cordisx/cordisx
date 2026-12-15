import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  MESH_MODEL_PROXY_SCOPE,
  MeshNodeService,
  type MeshPeerLinkPolicy,
  type MeshZoneId,
} from '../packages/cli/src/mesh/index.js'

const SECRET_OAUTH_TOKEN = 'oauth-fakemodel-secret-token-xyz987654321'
const SECRET_COOKIE = 'fakemodel_sid=super_secret_cookie_value_999'

interface LoopbackProxyNode {
  readonly label: string
  readonly homeDir: string
  readonly service: MeshNodeService
  readonly origin: string
  readonly close: () => Promise<void>
}

const cleanupFns: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn().catch(() => undefined)
  }
})

async function startFakeModelServer(): Promise<{
  readonly origin: string
  readonly receivedAuthHeaders: string[]
  readonly close: () => Promise<void>
}> {
  const receivedAuthHeaders: string[] = []
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const auth = req.headers.authorization ?? ''
    receivedAuthHeaders.push(String(auth))
    if (auth !== `Bearer ${SECRET_OAUTH_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }

    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array))
    const rawBody = Buffer.concat(chunks).toString('utf8')

    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': SECRET_COOKIE,
        authorization: `Bearer ${SECRET_OAUTH_TOKEN}`,
      })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-5-codex', object: 'model', owned_by: 'fakemodel' },
            { id: 'claude-sonnet-4-5', object: 'model', owned_by: 'fakemodel' },
          ],
        }),
      )
      return
    }

    if (req.url === '/v1/responses' && req.method === 'POST') {
      const parsed = JSON.parse(rawBody || '{}') as { model?: string; input?: string; triggerSecretError?: boolean }
      if (parsed.triggerSecretError) {
        res.writeHead(500, { 'content-type': 'application/json', 'set-cookie': SECRET_COOKIE })
        res.end(JSON.stringify({ error: `Upstream failed with token ${SECRET_OAUTH_TOKEN}` }))
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': SECRET_COOKIE,
        'x-api-key': SECRET_OAUTH_TOKEN,
      })
      res.end(
        JSON.stringify({
          id: 'resp_mesh_proxy_001',
          object: 'response',
          model: parsed.model ?? 'gpt-5-codex',
          output_text: `Proxied echo: ${parsed.input ?? ''}`,
        }),
      )
      return
    }

    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const parsed = JSON.parse(rawBody || '{}') as { model?: string }
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': SECRET_COOKIE })
      res.end(
        JSON.stringify({
          id: 'chatcmpl_mesh_proxy_001',
          object: 'chat.completion',
          model: parsed.model ?? 'gpt-5-codex',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Hello via Zero-Secret Proxy!' } }],
        }),
      )
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const origin = `http://127.0.0.1:${address.port}`
  const close = async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  cleanupFns.push(close)
  return { origin, receivedAuthHeaders, close }
}

async function createLoopbackProxyNode(options: {
  readonly label: string
  readonly holdFakeModelSecret?: boolean
}): Promise<LoopbackProxyNode> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), `cordisx-mesh-p2-proxy-${options.label}-`))
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify(createDefaultHomeConfig(), null, 2))
  const accountStore = new ManagerAccountStore(homeDir)
  let origin = ''
  const service = new MeshNodeService({
    homeDir,
    accountStore,
    autoInitIfPresent: false,
    heartbeatIntervalMs: 60_000,
    getEndpoints: () => (origin ? [{ transport: 'lan-http', url: origin, priority: 10 }] : []),
    ...(options.holdFakeModelSecret
      ? {
        resolveUpstreamAuth: serviceId =>
          serviceId === 'fakemodel-work'
            ? {
              headers: { authorization: `Bearer ${SECRET_OAUTH_TOKEN}` },
              secretValues: [SECRET_OAUTH_TOKEN, SECRET_COOKIE],
            }
            : undefined,
      }
      : {}),
  })

  const owner = {
    homeDir,
    appId: 'codex',
    profileId: 'default',
    generation: `gen-${randomUUID()}`,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', plugins: [], entries: [] }),
  } as unknown as ManagerOwner

  const manager = await startManagerWeb(owner, {
    homeDir,
    meshService: service,
  })
  origin = manager.localOrigin
  await service.start()

  const close = async () => {
    await service.close()
    await manager.close()
    await rm(homeDir, { recursive: true, force: true })
  }
  cleanupFns.push(close)
  return { label: options.label, homeDir, service, origin, close }
}

async function pairWithPolicy(
  inviter: LoopbackProxyNode,
  joiner: LoopbackProxyNode,
  zoneId: MeshZoneId,
  linkPolicy: MeshPeerLinkPolicy,
): Promise<void> {
  const minted = await inviter.service.createInvite({
    zoneId,
    linkPolicy,
    endpointOverride: inviter.origin,
  })
  await joiner.service.joinWithInviteToken({
    token: minted.token,
    displayName: joiner.label,
    selfEndpointOverride: joiner.origin,
    zoneId,
  })
}

describe('CordisX Mesh Phase 2 — Zero-Secret Model Service / fakemodel Remote Proxy', () => {
  it('forwards OpenAI & Responses requests over mutual-auth Mesh transport with ZERO secret leakage and fail-closed zone/scope checks', async () => {
    const ZONE_WORK: MeshZoneId = 'zone:work'
    const ZONE_PERSONAL: MeshZoneId = 'zone:personal'

    const fakeModel = await startFakeModelServer()
    const ownerNodeA = await createLoopbackProxyNode({ label: 'Owner-A', holdFakeModelSecret: true })
    const authorizedPeerB = await createLoopbackProxyNode({ label: 'Authorized-B' })
    const noScopePeerD = await createLoopbackProxyNode({ label: 'NoScope-D' })
    const foreignZonePeerC = await createLoopbackProxyNode({ label: 'Foreign-C' })

    await ownerNodeA.service.init({ displayName: 'Owner-A', zoneId: ZONE_WORK })
    await ownerNodeA.service.init({ displayName: 'Owner-A', zoneId: ZONE_PERSONAL })

    // B: zone:work + exportScopes: ['zone:work', 'model-proxy'] -> AUTHORIZED
    await pairWithPolicy(ownerNodeA, authorizedPeerB, ZONE_WORK, {
      zoneId: ZONE_WORK,
      controlDirection: 'mutual',
      exportScopes: [ZONE_WORK, MESH_MODEL_PROXY_SCOPE],
      relayMembership: true,
    })
    // D: zone:work WITHOUT 'model-proxy' in exportScopes -> DENIED 403
    await pairWithPolicy(ownerNodeA, noScopePeerD, ZONE_WORK, {
      zoneId: ZONE_WORK,
      controlDirection: 'mutual',
      exportScopes: [ZONE_WORK],
      relayMembership: true,
    })
    // C: zone:personal WITH 'model-proxy', but service is only exported to zone:work -> DENIED 403
    await pairWithPolicy(ownerNodeA, foreignZonePeerC, ZONE_PERSONAL, {
      zoneId: ZONE_PERSONAL,
      controlDirection: 'manage-outbound',
      exportScopes: [ZONE_PERSONAL, MESH_MODEL_PROXY_SCOPE],
      relayMembership: false,
    })

    // Owner A opts in to export `fakemodel-work` ONLY to `zone:work`
    await ownerNodeA.service.phase2.modelProxy.upsertExport({
      serviceId: 'fakemodel-work',
      displayName: 'FakeModel OAuth Bridge',
      baseUrl: fakeModel.origin,
      protocols: ['openai-responses', 'openai-completions'],
      models: ['gpt-5-codex', 'claude-sonnet-4-5'],
      allowedZones: [ZONE_WORK],
      enabled: true,
    })

    const ownerNodeId = (await ownerNodeA.service.getSelfDescriptor(undefined, ZONE_WORK)).nodeId

    // 1. Authorized peer B discovers `fakemodel-work` with ZERO secrets / ZERO baseUrl in catalog!
    const listedOnB = await authorizedPeerB.service.phase2.listModelProxyServices({ zoneId: ZONE_WORK })
    expect(listedOnB.remoteServices).toHaveLength(1)
    expect(listedOnB.remoteServices[0]!.serviceId).toBe('fakemodel-work')
    expect(listedOnB.remoteServices[0]!.credentialTier).toBe('zero-secret-proxy')
    const serializedCatalog = JSON.stringify(listedOnB)
    expect(serializedCatalog).not.toContain(SECRET_OAUTH_TOKEN)
    expect(serializedCatalog).not.toContain(fakeModel.origin)

    // 2. Peer B forwards `/v1/models`, `/v1/responses`, and `/v1/chat/completions` over mutual-auth Mesh transport!
    const modelsRes = await authorizedPeerB.service.phase2.forwardModelProxyToPeer({
      peerNodeId: ownerNodeId,
      serviceId: 'fakemodel-work',
      method: 'GET',
      subpath: '/v1/models',
      zoneId: ZONE_WORK,
    })
    expect(modelsRes.ok).toBe(true)
    expect(modelsRes.status).toBe(200)
    expect(modelsRes.headers['set-cookie']).toBeUndefined()
    expect(modelsRes.headers.authorization).toBeUndefined()
    expect(modelsRes.headers['x-cordisx-mesh-proxy-tier']).toBe('zero-secret-proxy')
    const modelsJson = JSON.parse(Buffer.from(modelsRes.body).toString('utf8')) as { data: { id: string }[] }
    expect(modelsJson.data.map(m => m.id)).toEqual(['gpt-5-codex', 'claude-sonnet-4-5'])

    const responsesRes = await authorizedPeerB.service.phase2.forwardModelProxyToPeer({
      peerNodeId: ownerNodeId,
      serviceId: 'fakemodel-work',
      method: 'POST',
      subpath: '/v1/responses',
      contentType: 'application/json',
      rawBody: Buffer.from(JSON.stringify({ model: 'gpt-5-codex', input: 'Ping mesh!' }), 'utf8'),
      zoneId: ZONE_WORK,
    })
    expect(responsesRes.ok).toBe(true)
    expect(responsesRes.headers['set-cookie']).toBeUndefined()
    expect(responsesRes.headers['x-api-key']).toBeUndefined()
    const respText = Buffer.from(responsesRes.body).toString('utf8')
    expect(JSON.parse(respText).output_text).toBe('Proxied echo: Ping mesh!')
    expect(respText).not.toContain(SECRET_OAUTH_TOKEN)

    const chatRes = await authorizedPeerB.service.phase2.forwardModelProxyToPeer({
      peerNodeId: ownerNodeId,
      serviceId: 'fakemodel-work',
      method: 'POST',
      subpath: '/v1/chat/completions',
      contentType: 'application/json',
      rawBody: Buffer.from(
        JSON.stringify({ model: 'gpt-5-codex', messages: [{ role: 'user', content: 'hi' }] }),
        'utf8',
      ),
      zoneId: ZONE_WORK,
    })
    expect(chatRes.ok).toBe(true)
    expect(JSON.parse(Buffer.from(chatRes.body).toString('utf8')).choices[0].message.content).toBe(
      'Hello via Zero-Secret Proxy!',
    )

    // Verify upstream actually received Owner A's secret (injected locally on Owner A only!)
    expect(fakeModel.receivedAuthHeaders.every(h => h === `Bearer ${SECRET_OAUTH_TOKEN}`)).toBe(true)

    // 3. Even when upstream leaks the secret in an error body, proxy scrubs it to `[REDACTED]`!
    const errRes = await authorizedPeerB.service.phase2.forwardModelProxyToPeer({
      peerNodeId: ownerNodeId,
      serviceId: 'fakemodel-work',
      method: 'POST',
      subpath: '/v1/responses',
      contentType: 'application/json',
      rawBody: Buffer.from(JSON.stringify({ triggerSecretError: true }), 'utf8'),
      zoneId: ZONE_WORK,
    })
    expect(errRes.status).toBe(500)
    const errBodyText = Buffer.from(errRes.body).toString('utf8')
    expect(errBodyText).not.toContain(SECRET_OAUTH_TOKEN)
    expect(errBodyText).toContain('[REDACTED]')
    expect(errRes.headers['set-cookie']).toBeUndefined()

    // 4. Non-inference subpath blocked fail-closed (403)
    const badPathRes = await authorizedPeerB.service.phase2.forwardModelProxyToPeer({
      peerNodeId: ownerNodeId,
      serviceId: 'fakemodel-work',
      method: 'GET',
      subpath: '/admin/oauth-tokens',
      zoneId: ZONE_WORK,
    })
    expect(badPathRes.status).toBe(403)

    // 5. Peer D (in zone:work, missing 'model-proxy' exportScope) gets 403 & empty catalog!
    const listedOnD = await noScopePeerD.service.phase2.listModelProxyServices({ zoneId: ZONE_WORK })
    expect(listedOnD.remoteServices).toEqual([])
    const deniedD = await noScopePeerD.service.phase2.forwardModelProxyToPeer({
      peerNodeId: ownerNodeId,
      serviceId: 'fakemodel-work',
      method: 'GET',
      subpath: '/v1/models',
      zoneId: ZONE_WORK,
    })
    expect(deniedD.status).toBe(403)

    // 6. Foreign-zone Peer C (zone:personal) gets 403 & empty catalog!
    const listedOnC = await foreignZonePeerC.service.phase2.listModelProxyServices({ zoneId: ZONE_PERSONAL })
    expect(listedOnC.remoteServices).toEqual([])
    const deniedC = await foreignZonePeerC.service.phase2.forwardModelProxyToPeer({
      peerNodeId: ownerNodeId,
      serviceId: 'fakemodel-work',
      method: 'GET',
      subpath: '/v1/models',
      zoneId: ZONE_PERSONAL,
    })
    expect(deniedC.status).toBe(403)
  })
})
