import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { ManagerRendererSessions } from '../packages/cli/src/cli/manager-renderer-sessions.js'
import { dispatchManagerRendererOperation } from '../packages/cli/src/cli/manager-renderer-rpc.js'
import { ServiceRendererCompositionReads } from '../packages/cli/src/cli/service-renderer-composition-reads.js'

const secret = () => randomBytes(32).toString('hex')

function generatePermissionPublicKey(): JsonWebKey {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return publicKey.export({ format: 'jwk' }) as JsonWebKey
}

describe('Wave 2 Track A: warm bootstrap cache, immutable static bundle & combined handshake', () => {
  it(
    'keeps warm POST /api/renderer/bootstrap fast across changing rendererId/keys, serves immutable /api/renderer/bundle/<digest>.js + 304, and invalidates on disk/generation changes',
    async () => {
      const f = await fixture({ protectProfileInputs: true })
      for (const id of ['alpha', 'beta', 'gamma', 'delta']) {
        const rev = f.lifecycle.snapshot().active.revision
        await f.install(
          id,
          rev,
          false,
          `export const padding = ${JSON.stringify(id.repeat(100_000))}; export function apply() {}`,
        )
      }
      const authority = new ManagerRendererSessions({
        profileId: f.profileId,
        ownerGeneration: f.generation,
        ownerCurrent: () => true,
        authenticateGateway: async value => value.instanceToken === f.gateway.instanceToken,
        participant: f.participants.participant,
        channels: new Map([
          ['manager-bootstrap', f.bootstrap.channel()],
          ['plugin-management', {
            prepare: () => ({ mode: 'read' as const, dispatch: async () => ({ ok: true }) }),
          }],
        ]),
      })
      const web = await startManagerWeb({
        appId: 'codex',
        profileId: f.profileId,
        generation: f.generation,
        homeDir: f.homeDir,
        isCurrent: async () => true,
        request: async operation => await dispatchManagerRendererOperation(authority, operation),
      }, { rendererGateway: f.gateway })

      const origin = new URL(web.url).origin
      const post = async (route: string, data: unknown, token?: string) =>
        await fetch(origin + route, {
          method: 'POST',
          headers: {
            origin,
            'content-type': 'application/json',
            ...(token ? { authorization: 'Bearer ' + token } : {}),
          },
          body: JSON.stringify(data),
        })

      let compositionReadCalls = 0
      let compositionReadMs = 0
      const origRead = ServiceRendererCompositionReads.prototype.read
      ServiceRendererCompositionReads.prototype.read = async function(...args) {
        const t0 = performance.now()
        compositionReadCalls++
        try {
          return await origRead.apply(this, args)
        } finally {
          compositionReadMs += performance.now() - t0
        }
      }

      try {
        // 1. Cold open + bootstrap (legacy 2-RTT path still works!)
        const coldSessionRes = await post('/api/session', { token: new URL(web.issueUrl()).hash.slice(1) })
        const coldToken = (await coldSessionRes.json() as { token: string }).token
        const coldOpen = await post('/api/renderer/open', {}, coldToken)
        expect(coldOpen.status).toBe(200)
        const coldOpenJson = await coldOpen.json() as { rendererId: string }
        const coldBoot = await post('/api/renderer/bootstrap', {}, coldToken)
        expect(coldBoot.status).toBe(200)
        const coldBootJson = await coldBoot.json() as {
          bundleUrl: string
          immutableBundleUrl?: string
          bootstrapConfig?: {
            version: number
            certifiedWebPublicKey: JsonWebKey | null
            plugins: { id: string }[]
            metadata: { standaloneRendererId: string }
          }
          initialGraphs: { pluginId: string }[]
        }
        expect(coldBootJson.bundleUrl).toBe('/api/renderer/bundle.js')
        expect(coldBootJson.immutableBundleUrl).toMatch(/^\/api\/renderer\/bundle\/[a-f0-9]{64}\.js$/u)
        expect(coldBootJson.bootstrapConfig?.version).toBe(1)
        expect(coldBootJson.bootstrapConfig?.metadata.standaloneRendererId).toBe(coldOpenJson.rendererId)
        expect(coldBootJson.bootstrapConfig?.plugins.map(p => p.id).sort()).toEqual(['alpha', 'beta', 'delta', 'gamma'])

        // 2. Verify immutable static runtime bundle: Cache-Control immutable, br, ETag, 304, and 401 when unauthenticated
        const unauthRes = await fetch(origin + coldBootJson.immutableBundleUrl!)
        expect(unauthRes.status).toBe(401)

        const staticRes = await fetch(origin + coldBootJson.immutableBundleUrl!, {
          headers: { authorization: 'Bearer ' + coldToken, 'accept-encoding': 'br' },
        })
        expect(staticRes.status).toBe(200)
        expect(staticRes.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
        expect(staticRes.headers.get('content-encoding')).toBe('br')
        const etag = staticRes.headers.get('etag')
        expect(etag).toBeTruthy()
        const staticCode = await staticRes.text()
        expect(staticCode).toContain('export function startStandaloneManagerComposition')
        // Static runtime entry must NEVER embed plugin IDs or per-session rendererId
        expect(staticCode).not.toContain('alpha')
        expect(staticCode).not.toContain(coldOpenJson.rendererId)

        const notModified = await fetch(origin + coldBootJson.immutableBundleUrl!, {
          headers: { authorization: 'Bearer ' + coldToken, 'accept-encoding': 'br', 'if-none-match': etag! },
        })
        expect(notModified.status).toBe(304)

        // Legacy /api/renderer/bundle.js remains backward-compatible
        const legacyRes = await fetch(origin + '/api/renderer/bundle.js', {
          headers: { authorization: 'Bearer ' + coldToken },
        })
        expect(legacyRes.status).toBe(200)
        expect(legacyRes.headers.get('cache-control')).toContain('no-store')

        // 3. Warm reload via combined 1-RTT POST /api/renderer/open { bootstrap: true }
        compositionReadCalls = 0
        compositionReadMs = 0
        const warmSessionRes = await post('/api/session', { token: new URL(web.issueUrl()).hash.slice(1) })
        const warmToken = (await warmSessionRes.json() as { token: string }).token
        const tWarm0 = performance.now()
        const warmCombined = await post(
          '/api/renderer/open',
          { bootstrap: true, permissionPublicKey: generatePermissionPublicKey() },
          warmToken,
        )
        const warmCombinedMs = performance.now() - tWarm0
        expect(warmCombined.status).toBe(200)
        const warmCombinedJson = await warmCombined.json() as {
          rendererId: string
          bootstrap?: {
            status: string
            bundleUrl: string
            immutableBundleUrl?: string
            bootstrapConfig?: { metadata: { standaloneRendererId: string } }
            initialGraphs: { pluginId: string }[]
          }
        }
        expect(warmCombinedJson.rendererId).not.toBe(coldOpenJson.rendererId)
        expect(warmCombinedJson.bootstrap?.status).toBe('ok')
        expect(warmCombinedJson.bootstrap?.immutableBundleUrl).toBe(coldBootJson.immutableBundleUrl)
        expect(warmCombinedJson.bootstrap?.bootstrapConfig?.metadata.standaloneRendererId).toBe(
          warmCombinedJson.rendererId,
        )
        expect(f.bootstrap.generationCacheStats().hits).toBeGreaterThanOrEqual(1)
        expect(compositionReadCalls).toBeLessThanOrEqual(5)
        expect(compositionReadMs).toBeLessThan(25)
        expect(warmCombinedMs).toBeLessThan(150)

        // 4. Verify generation invalidation when a new plugin is installed
        const beforeInvalidations = f.bootstrap.generationCacheStats().invalidations
        await f.install('epsilon', f.lifecycle.snapshot().active.revision, false, 'export function apply() {}')
        expect(f.bootstrap.generationCacheStats().invalidations).toBeGreaterThan(beforeInvalidations)

        const afterInstallSession = await post('/api/session', { token: new URL(web.issueUrl()).hash.slice(1) })
        const afterInstallToken = (await afterInstallSession.json() as { token: string }).token
        const afterInstallOpen = await post('/api/renderer/open', { bootstrap: true }, afterInstallToken)
        expect(afterInstallOpen.status).toBe(200)
        const afterInstallJson = await afterInstallOpen.json() as {
          bootstrap?: { bootstrapConfig?: { plugins: { id: string }[] } }
        }
        expect(afterInstallJson.bootstrap?.bootstrapConfig?.plugins.map(p => p.id)).toContain('epsilon')

        // 5. Fail-closed verification: tampering a staged package file on disk invalidates stat-verified readback cache
        const activeAlpha = f.lifecycle.snapshot().active.plugins.find(p => p.id === 'alpha')!
        const alphaModulePath = path.join(
          f.homeDir,
          'packages',
          'sha256',
          activeAlpha.digest.slice('sha256:'.length),
          'module.js',
        )
        await chmod(alphaModulePath, 0o600)
        await writeFile(alphaModulePath, 'export const tampered = true;\n', 'utf8')
        const tamperSession = await post('/api/session', { token: new URL(web.issueUrl()).hash.slice(1) })
        const tamperToken = (await tamperSession.json() as { token: string }).token
        const tamperOpen = await post('/api/renderer/open', { bootstrap: true }, tamperToken)
        expect(tamperOpen.status).toBe(503)
      } finally {
        ServiceRendererCompositionReads.prototype.read = origRead
        authority.dispose()
        await web.close()
        await f.close()
      }
    },
    30_000,
  )

  it(
    'emits HTML <link rel="modulepreload"> on authenticated warm reloads (loopback + LAN), never leaks on /login, and preserves Guest isolation',
    async () => {
      const f = await fixture({ protectProfileInputs: true })
      await f.install('conversations', f.lifecycle.snapshot().active.revision, false, 'export function apply() {}')
      await f.install('secret-plugin', f.lifecycle.snapshot().active.revision, false, 'export function apply() {}')
      const authority = new ManagerRendererSessions({
        profileId: f.profileId,
        ownerGeneration: f.generation,
        ownerCurrent: () => true,
        authenticateGateway: async value => value.instanceToken === f.gateway.instanceToken,
        participant: f.participants.participant,
        channels: new Map([
          ['manager-bootstrap', f.bootstrap.channel()],
          ['plugin-management', {
            prepare: () => ({ mode: 'read' as const, dispatch: async () => ({ ok: true }) }),
          }],
        ]),
      })
      const webAccess = {
        enabled: true as const,
        bindHost: '127.0.0.1',
        port: 0,
        auth: {
          mode: 'local-only' as const,
          passwordHash: '',
          allowedProviders: [] as const,
        },
      }
      const web = await startManagerWeb({
        appId: 'codex',
        profileId: f.profileId,
        generation: f.generation,
        homeDir: f.homeDir,
        isCurrent: async () => true,
        request: async operation => await dispatchManagerRendererOperation(authority, operation),
      }, { rendererGateway: f.gateway, webAccess })

      const localOrigin = new URL(web.url).origin
      const publicOrigin = web.publicListenerOrigin!
      const post = async (originUrl: string, route: string, data: unknown, headers: Record<string, string> = {}) =>
        await fetch(originUrl + route, {
          method: 'POST',
          headers: { origin: originUrl, 'content-type': 'application/json', ...headers },
          body: JSON.stringify(data),
        })

      try {
        // 1. Warm the Host code on loopback and collect the owner auth cookie
        const s1 = await post(localOrigin, '/api/session', { token: new URL(web.issueUrl()).hash.slice(1) })
        const t1 = (await s1.json() as { token: string }).token
        const open1 = await post(
          localOrigin,
          '/api/renderer/open',
          { bootstrap: true },
          { authorization: 'Bearer ' + t1 },
        )
        expect(open1.status).toBe(200)
        const setCookies = open1.headers.getSetCookie?.() ?? []
        const cookieHeader = setCookies.map(c => c.split(';')[0]).join('; ')
        expect(cookieHeader).toMatch(/cordisx_auth_session_[a-f0-9]{8}=/u)
        const open1Json = await open1.json() as {
          bootstrap?: { immutableBundleUrl?: string }
        }
        const immutableBundleUrl = open1Json.bootstrap!.immutableBundleUrl!

        // 2. Unauthenticated loopback HTML has NO modulepreload hints; authenticated warm reload DOES
        const coldHtml = await (await fetch(localOrigin + '/')).text()
        expect(coldHtml).not.toContain('rel="modulepreload"')

        const warmHtml = await (await fetch(localOrigin + '/', { headers: { cookie: cookieHeader } })).text()
        expect(warmHtml).toContain(`rel="modulepreload" href="${immutableBundleUrl}"`)
        expect(warmHtml).toMatch(/rel="modulepreload" href="\/api\/renderer\/host\/[a-f0-9]{64}\/host-[^"]+\.js"/u)
        const hostPreloadMatch = /rel="modulepreload" href="(\/api\/renderer\/host\/[a-f0-9]{64}\/host-[^"]+\.js)"/u
          .exec(warmHtml)
        expect(hostPreloadMatch?.[1]).toBeTruthy()

        // 3. Preload URLs succeed immediately with auth cookie (before calling /api/renderer/open on the new reload!)
        const preloadedBundle = await fetch(localOrigin + immutableBundleUrl, {
          headers: { cookie: cookieHeader, 'accept-encoding': 'br' },
        })
        expect(preloadedBundle.status).toBe(200)
        expect(preloadedBundle.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')

        const preloadedHost = await fetch(localOrigin + hostPreloadMatch![1]!, {
          headers: { cookie: cookieHeader, 'accept-encoding': 'br' },
        })
        expect(preloadedHost.status).toBe(200)
        expect(preloadedHost.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')

        // 4. Unauthenticated LAN / redirects to /login and /login NEVER leaks modulepreload or plugin names
        const unauthLanDoc = await fetch(publicOrigin + '/', { redirect: 'manual' })
        expect(unauthLanDoc.status).toBe(303)
        expect(unauthLanDoc.headers.get('location')).toMatch(/^\/login/u)
        const loginHtml = await (await fetch(publicOrigin + '/login')).text()
        expect(loginHtml).not.toContain('rel="modulepreload"')
        expect(loginHtml).not.toContain('secret-plugin')
        expect(loginHtml).not.toContain(immutableBundleUrl)

        // 5. Guest share session on LAN: combined handshake returns ONLY ['conversations'] and immutable bundle leaks nothing
        const createShareRes = await post(
          localOrigin,
          '/api/shares',
          { providerId: 'codex', remoteSessionId: `sess-${secret().slice(0, 8)}`, title: 'Guest Perf Test' },
          { authorization: 'Bearer ' + t1 },
        )
        expect(createShareRes.status).toBe(201)
        const createdShare = await createShareRes.json() as { url: string }
        const redeemRes = await fetch(createdShare.url, { redirect: 'manual' })
        expect(redeemRes.status).toBe(303)
        const guestCookie = (redeemRes.headers.getSetCookie?.() ?? []).map(c => c.split(';')[0]).join('; ')
        const directForbidden = await post(publicOrigin, '/api/session', { direct: true, resume: true })
        expect(directForbidden.status).toBe(403)
        expect(await directForbidden.json()).toEqual({ error: 'DIRECT_SESSION_FORBIDDEN' })
        const guestSess = await post(publicOrigin, '/api/session', { cookie: true }, { cookie: guestCookie })
        expect(guestSess.status).toBe(200)
        const guestToken = (await guestSess.json() as { token: string }).token
        const guestOpen = await post(
          publicOrigin,
          '/api/renderer/open',
          { bootstrap: true },
          { authorization: 'Bearer ' + guestToken, cookie: guestCookie },
        )
        expect(guestOpen.status).toBe(200)
        const guestJson = await guestOpen.json() as {
          principal: { mode: string }
          bootstrap?: {
            immutableBundleUrl?: string
            initialGraphs: { pluginId: string }[]
            bootstrapConfig?: { plugins: { id: string }[] }
          }
        }
        expect(guestJson.principal.mode).toBe('guest-readonly')
        expect(guestJson.bootstrap?.immutableBundleUrl).toBe(immutableBundleUrl)
        expect(guestJson.bootstrap?.initialGraphs.map(g => g.pluginId)).toEqual(['conversations'])
        expect(guestJson.bootstrap?.bootstrapConfig?.plugins.map(p => p.id)).toEqual(['conversations'])
      } finally {
        authority.dispose()
        await web.close()
        await f.close()
      }
    },
    30_000,
  )
})
