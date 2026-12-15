import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { ManagerShareStore, type ShareRecordStored } from '../packages/cli/src/cli/manager-share-store.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

const RENDERER_ID = 'a'.repeat(64)
const RENDERER_GRANT = 'b'.repeat(64)
const INSTANCE_TOKEN = 'c'.repeat(64)

function createFakeOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-1',
    pid: process.pid,
    processStartedAt: '2026-12-14T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async (operation: unknown) => {
      const op = operation as Record<string, unknown>
      if (op.kind === 'manager-renderer' && op.action === 'open') {
        return {
          status: 'ok',
          commands: true,
          channels: ['platform-tasks'],
          handle: {
            rendererId: RENDERER_ID,
            grant: RENDERER_GRANT,
            ownerGeneration: 'gen-1',
          },
        }
      }
      return { status: 'ok', items: [] }
    },
  }
}

describe('Owner-only share link re-copy (sealedToken + GET /api/shares url)', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-share-recopy-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('seals tokens at rest with 0600 key, unseals across store restart, and rejects tampered ciphertext', async () => {
    const store1 = new ManagerShareStore(homeDir)
    const created = await store1.createShare({
      providerId: 'codex',
      remoteSessionId: 'sess-sealed-1',
      title: 'Sealed Share',
      ttlSeconds: 3600,
      createdByAccountId: 'local-owner',
    })

    // Key file and shares.json both have 0600 permissions and never contain plaintext token
    const keyStat = await stat(path.join(homeDir, 'share-seal.key'))
    expect(keyStat.mode & 0o777).toBe(0o600)
    const rawShares = await readFile(path.join(homeDir, 'shares.json'), 'utf8')
    expect(rawShares).not.toContain(created.token)
    const doc = JSON.parse(rawShares) as { version: number; shares: ShareRecordStored[] }
    expect(doc.shares).toHaveLength(1)
    expect(doc.shares[0]!.sealedToken).toMatch(/^v1:[^:]+:[^:]+:[^:]+$/u)

    // Restart store against same homeDir -> unseal succeeds with exact original token
    const store2 = new ManagerShareStore(homeDir)
    const records = await store2.listStoredShares()
    expect(records).toHaveLength(1)
    expect(await store2.unsealShareToken(records[0]!)).toBe(created.token)

    // Tampered ciphertext returns undefined cleanly
    const tampered = {
      ...records[0]!,
      sealedToken: `${records[0]!.sealedToken!.slice(0, -4)}AAAA`,
    }
    expect(await store2.unsealShareToken(tampered)).toBeUndefined()

    // Swapped shareId (AAD mismatch) returns undefined cleanly
    const swapped = {
      ...records[0]!,
      shareId: 'other_share_id_123456',
    }
    expect(await store2.unsealShareToken(swapped)).toBeUndefined()

    // In-memory store (no homeDir) uses ephemeral random key cleanly
    const memStore = new ManagerShareStore()
    const memCreated = await memStore.createShare({
      providerId: 'codex',
      remoteSessionId: 'sess-mem-1',
      createdByAccountId: 'test-owner',
    })
    const memRecords = await memStore.listStoredShares()
    expect(await memStore.unsealShareToken(memRecords[0]!)).toBe(memCreated.token)
  })

  it('loads and redeems legacy shares.json entries without sealedToken and omits url cleanly', async () => {
    const legacyToken = randomBytes(32).toString('base64url')
    const legacyTokenHash = createHash('sha256').update(legacyToken, 'utf8').digest('hex')
    const legacyShareId = randomBytes(16).toString('base64url')
    await writeFile(
      path.join(homeDir, 'shares.json'),
      `${
        JSON.stringify(
          {
            version: 1,
            shares: [
              {
                shareId: legacyShareId,
                tokenHash: legacyTokenHash,
                providerId: 'codex',
                remoteSessionId: 'sess-legacy-1',
                title: 'Legacy Share',
                createdAt: new Date().toISOString(),
                expiresAt: null,
                revokedAt: null,
                allowLiveStream: true,
                createdByAccountId: 'local-owner',
              },
            ],
          },
          null,
          2,
        )
      }\n`,
      { mode: 0o600 },
    )

    const store = new ManagerShareStore(homeDir)
    const listed = await store.listStoredShares()
    expect(listed).toHaveLength(1)
    expect(listed[0]!.sealedToken).toBeUndefined()
    expect(await store.unsealShareToken(listed[0]!)).toBeUndefined()

    const redeemed = await store.redeemShareToken(legacyToken)
    expect(redeemed.status).toBe('ok')
    if (redeemed.status === 'ok') {
      expect(redeemed.share.shareId).toBe(legacyShareId)
    }
  })

  it('returns working url in GET /api/shares across server restart for owner only, omits on inactive/legacy, and denies guests/unauth', async () => {
    const legacyToken = randomBytes(32).toString('base64url')
    const legacyTokenHash = createHash('sha256').update(legacyToken, 'utf8').digest('hex')
    const legacyShareId = randomBytes(16).toString('base64url')
    await writeFile(
      path.join(homeDir, 'shares.json'),
      `${
        JSON.stringify(
          {
            version: 1,
            shares: [
              {
                shareId: legacyShareId,
                tokenHash: legacyTokenHash,
                providerId: 'codex',
                remoteSessionId: 'sess-recopy',
                title: 'Legacy Entry',
                createdAt: new Date(Date.now() - 10_000).toISOString(),
                expiresAt: null,
                revokedAt: null,
                allowLiveStream: true,
                createdByAccountId: 'local-owner',
              },
            ],
          },
          null,
          2,
        )
      }\n`,
      { mode: 0o600 },
    )

    // First server instance: create active share + short-lived expired share + revoked share
    const web1 = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      rendererGateway: { pid: process.pid, processStartedAt: '2026-12-14T00:00:00Z', instanceToken: INSTANCE_TOKEN },
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
    })

    let createdShareId = ''
    let createdUrl = ''
    let revokedShareId = ''
    let expiredShareId = ''
    try {
      const ownerSessionRes = await fetch(`${web1.localOrigin}/api/session`, {
        method: 'POST',
        headers: { origin: web1.localOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      const { token: ownerToken } = await ownerSessionRes.json() as { token: string }

      const createRes = await fetch(`${web1.localOrigin}/api/shares`, {
        method: 'POST',
        headers: {
          origin: web1.localOrigin,
          authorization: `Bearer ${ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          providerId: 'codex',
          remoteSessionId: 'sess-recopy',
          title: 'Active Share',
          ttlSeconds: 3600,
        }),
      })
      expect(createRes.status).toBe(201)
      const created = await createRes.json() as { share: { shareId: string }; url: string; jsonUrl: string }
      createdShareId = created.share.shareId
      createdUrl = created.url
      expect(created.jsonUrl).toBe(`${created.url}.json`)

      // Create and immediately revoke another share
      const createRevokedRes = await fetch(`${web1.localOrigin}/api/shares`, {
        method: 'POST',
        headers: {
          origin: web1.localOrigin,
          authorization: `Bearer ${ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          providerId: 'codex',
          remoteSessionId: 'sess-recopy',
          title: 'Revoked Share',
        }),
      })
      const createdRevoked = await createRevokedRes.json() as { share: { shareId: string } }
      revokedShareId = createdRevoked.share.shareId
      await fetch(`${web1.localOrigin}/api/shares/${revokedShareId}`, {
        method: 'DELETE',
        headers: { origin: web1.localOrigin, authorization: `Bearer ${ownerToken}` },
      })

      // Create an already-expired share
      const createExpiredRes = await fetch(`${web1.localOrigin}/api/shares`, {
        method: 'POST',
        headers: {
          origin: web1.localOrigin,
          authorization: `Bearer ${ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          providerId: 'codex',
          remoteSessionId: 'sess-recopy',
          title: 'Expired Share',
          ttlSeconds: 0.001,
        }),
      })
      const createdExpired = await createExpiredRes.json() as { share: { shareId: string } }
      expiredShareId = createdExpired.share.shareId
      await new Promise(resolve => setTimeout(resolve, 20))
    } finally {
      await web1.close()
    }

    // Second server instance (restart against same homeDir)
    const web2 = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      rendererGateway: { pid: process.pid, processStartedAt: '2026-12-14T00:00:00Z', instanceToken: INSTANCE_TOKEN },
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
    })

    try {
      // Unauthenticated GET /api/shares -> 401
      const unauthRes = await fetch(`${web2.publicListenerOrigin}/api/shares`)
      expect(unauthRes.status).toBe(401)
      expect(await unauthRes.text()).not.toContain('/s/')

      const ownerSessionRes = await fetch(`${web2.localOrigin}/api/session`, {
        method: 'POST',
        headers: { origin: web2.localOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      const { token: ownerToken } = await ownerSessionRes.json() as { token: string }

      // Owner GET /api/shares?includeInactive=1
      const listRes = await fetch(
        `${web2.localOrigin}/api/shares?providerId=codex&remoteSessionId=sess-recopy&includeInactive=1`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      )
      expect(listRes.status).toBe(200)
      const listed = await listRes.json() as {
        shares: Array<{
          shareId: string
          url?: string
          jsonUrl?: string
          token?: string
          tokenHash?: string
          sealedToken?: string
        }>
      }

      const activeItem = listed.shares.find(item => item.shareId === createdShareId)!
      expect(activeItem).toBeDefined()
      expect(activeItem.token).toBeUndefined()
      expect(activeItem.tokenHash).toBeUndefined()
      expect(activeItem.sealedToken).toBeUndefined()
      expect(activeItem.url).toBeDefined()
      expect(activeItem.jsonUrl).toBe(`${activeItem.url}.json`)
      expect(new URL(activeItem.url!).pathname).toBe(new URL(createdUrl).pathname)

      // Legacy, revoked, and expired entries never expose url or jsonUrl
      const legacyItem = listed.shares.find(item => item.shareId === legacyShareId)!
      expect(legacyItem).toBeDefined()
      expect(legacyItem.url).toBeUndefined()
      expect(legacyItem.jsonUrl).toBeUndefined()

      const revokedItem = listed.shares.find(item => item.shareId === revokedShareId)!
      expect(revokedItem).toBeDefined()
      expect(revokedItem.url).toBeUndefined()
      expect(revokedItem.jsonUrl).toBeUndefined()

      const expiredItem = listed.shares.find(item => item.shareId === expiredShareId)!
      expect(expiredItem).toBeDefined()
      expect(expiredItem.url).toBeUndefined()
      expect(expiredItem.jsonUrl).toBeUndefined()

      // Redeeming the exact url returned by GET /api/shares -> 303 /share/:shareId
      const recopiedPath = new URL(activeItem.url!).pathname
      const redeemRes = await fetch(`${web2.publicListenerOrigin}${recopiedPath}`, { redirect: 'manual' })
      expect(redeemRes.status).toBe(303)
      expect(redeemRes.headers.get('location')).toBe(`/share/${createdShareId}`)

      // Guest session obtained from redeeming share still gets 403 on GET /api/shares and never sees url
      const setCookies = redeemRes.headers.getSetCookie()
      const guestCookie = setCookies.find(h => /^cordisx_share_session(?:_[a-f0-9]{8})?=/u.test(h))?.split(';')[0] ?? ''
      const guestListRes = await fetch(`${web2.publicListenerOrigin}/api/shares`, {
        headers: { cookie: guestCookie },
      })
      expect(guestListRes.status).toBe(403)
      expect(await guestListRes.text()).not.toContain('/s/')
    } finally {
      await web2.close()
    }
  })

  it('serves anonymous read-only JSON transcript at /s/:token.json and /s/:token?format=json with fail-closed 404/410', async () => {
    const readCalls: Array<{ providerId: string; remoteSessionId: string }> = []
    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      rendererGateway: { pid: process.pid, processStartedAt: '2026-12-14T00:00:00Z', instanceToken: INSTANCE_TOKEN },
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      readSharedSession: async target => {
        readCalls.push(target)
        return {
          ok: true,
          value: {
            contract: 'cordisx.platform-session/v1',
            schemaVersion: 1,
            ref: target,
            hostId: 'secret-host-id',
            accountId: 'secret-account-id',
            cwd: '/private/owner/workspace',
            model: { providerId: 'openai', modelId: 'gpt-5' },
            runtimeLabel: 'Codex',
            title: 'Shared Transcript Title',
            state: 'idle',
            createdAt: '2026-12-14T10:00:00Z',
            updatedAt: '2026-12-14T10:05:00Z',
            turns: [
              {
                id: 'turn-1',
                state: 'completed',
                items: [
                  { id: 'u1', kind: 'user-message', text: 'Hello share!' },
                  { id: 'a1', kind: 'assistant-message', text: 'Hi from JSON export!' },
                ],
              },
            ],
            totalTurnCount: 1,
            hasOlderTurns: false,
          },
        }
      },
    })

    try {
      const ownerSessionRes = await fetch(`${web.localOrigin}/api/session`, {
        method: 'POST',
        headers: { origin: web.localOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      const { token: ownerToken } = await ownerSessionRes.json() as { token: string }

      const createRes = await fetch(`${web.localOrigin}/api/shares`, {
        method: 'POST',
        headers: {
          origin: web.localOrigin,
          authorization: `Bearer ${ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          providerId: 'codex',
          remoteSessionId: 'sess-json-1',
          title: 'JSON Share Demo',
          ttlSeconds: 3600,
        }),
      })
      expect(createRes.status).toBe(201)
      const created = await createRes.json() as { share: { shareId: string }; url: string; jsonUrl: string }
      expect(created.jsonUrl).toBe(`${created.url}.json`)

      // 1. GET /s/:token.json -> 200 valid JSON with no-store + no-referrer and no internal host/account/cwd leaks
      const jsonPath = new URL(created.jsonUrl).pathname
      const extRes = await fetch(`${web.publicListenerOrigin}${jsonPath}`)
      expect(extRes.status).toBe(200)
      expect(extRes.headers.get('content-type')).toContain('application/json')
      expect(extRes.headers.get('cache-control')).toBe('no-store')
      expect(extRes.headers.get('referrer-policy')).toBe('no-referrer')
      const extBody = await extRes.json() as Record<string, unknown>
      expect(extBody.schemaVersion).toBe('cordisx.share-transcript/v1')
      expect(extBody.share).toMatchObject({ shareId: created.share.shareId, allowLiveStream: true })
      expect(extBody.session).toMatchObject({
        providerId: 'codex',
        sessionId: 'sess-json-1',
        title: 'Shared Transcript Title',
        status: 'idle',
      })
      expect(JSON.stringify(extBody)).not.toContain('secret-host-id')
      expect(JSON.stringify(extBody)).not.toContain('secret-account-id')
      expect(JSON.stringify(extBody)).not.toContain('/private/owner/workspace')
      expect(readCalls).toEqual([{ providerId: 'codex', remoteSessionId: 'sess-json-1' }])

      // 2. GET /s/:token?format=json -> 200 valid JSON
      const basePath = new URL(created.url).pathname
      const queryRes = await fetch(`${web.publicListenerOrigin}${basePath}?format=json`)
      expect(queryRes.status).toBe(200)
      const queryBody = await queryRes.json() as { schemaVersion: string; turns: unknown[] }
      expect(queryBody.schemaVersion).toBe('cordisx.share-transcript/v1')
      expect(queryBody.turns).toHaveLength(1)

      // 3. Unknown token -> 404 JSON
      const unknownRes = await fetch(`${web.publicListenerOrigin}/s/${'z'.repeat(43)}.json`)
      expect(unknownRes.status).toBe(404)
      expect(await unknownRes.json()).toEqual({ error: 'SHARE_NOT_FOUND' })

      // 4. Revoked share -> 410 Gone JSON
      const revokeRes = await fetch(`${web.localOrigin}/api/shares/${created.share.shareId}`, {
        method: 'DELETE',
        headers: { origin: web.localOrigin, authorization: `Bearer ${ownerToken}` },
      })
      expect(revokeRes.status).toBe(200)

      const revokedExtRes = await fetch(`${web.publicListenerOrigin}${jsonPath}`)
      expect(revokedExtRes.status).toBe(410)
      expect(await revokedExtRes.json()).toEqual({ error: 'SHARE_REVOKED' })

      const revokedQueryRes = await fetch(`${web.publicListenerOrigin}${basePath}?format=json`)
      expect(revokedQueryRes.status).toBe(410)
      expect(await revokedQueryRes.json()).toEqual({ error: 'SHARE_REVOKED' })

      // 5. Expired share -> 410 Gone JSON
      const expRes = await fetch(`${web.localOrigin}/api/shares`, {
        method: 'POST',
        headers: {
          origin: web.localOrigin,
          authorization: `Bearer ${ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          providerId: 'codex',
          remoteSessionId: 'sess-json-exp',
          ttlSeconds: 0.001,
        }),
      })
      const expCreated = await expRes.json() as { jsonUrl: string }
      await new Promise(resolve => setTimeout(resolve, 20))
      const expiredJsonRes = await fetch(`${web.publicListenerOrigin}${new URL(expCreated.jsonUrl).pathname}`)
      expect(expiredJsonRes.status).toBe(410)
      expect(await expiredJsonRes.json()).toEqual({ error: 'SHARE_EXPIRED' })
    } finally {
      await web.close()
    }
  })
})
