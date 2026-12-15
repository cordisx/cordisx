import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCertifiedWebSigner } from '../packages/cli/src/cli/certified-web-signer.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { encodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import {
  createDefaultHomeConfig,
  parseHomeConfig,
  updateHomeConfigAtomic,
} from '../packages/cli/src/config/home-config.js'
import { startStandaloneManager } from '../packages/cli/src/independent-manager/standalone-client.js'

const RENDERER_GRANT = 'b'.repeat(64)
const INSTANCE_TOKEN = 'c'.repeat(64)

function extractCookieValue(setCookieHeaders: readonly string[], name: string): string | undefined {
  const scopedPrefix = new RegExp(`^${name}(?:_[a-f0-9]{8})?=`)
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0]?.trim() ?? ''
    if (scopedPrefix.test(first)) return first.slice(first.indexOf('=') + 1)
  }
  return undefined
}

describe('Plain-HTTP LAN Authenticated Member & Admin Connection', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-lan-member-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('connects authenticated member/admin on non-loopback plain-HTTP LAN (bootstrap, admit, certified-trust, reload & multi-tab)', async () => {
    const certifiedSigner = createCertifiedWebSigner()
    const upstreamArtifactServer = http.createServer((req, res) => {
      if (req.url?.endsWith('/module.js')) {
        const body = Buffer.from('export default {}\n', 'utf8')
        res.writeHead(200, { 'content-type': 'text/javascript', 'content-length': String(body.byteLength) })
        res.end(body)
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(resolve => upstreamArtifactServer.listen(0, '127.0.0.1', () => resolve()))
    const upstreamPort = (upstreamArtifactServer.address() as { port: number }).port
    const convLease = '1'.repeat(64)
    const chanLease = '2'.repeat(64)
    const privateGraphs = [
      {
        leaseId: convLease,
        pluginId: 'conversations',
        moduleGeneration: 'conv-gen-1',
        baseUrl: `http://127.0.0.1:${upstreamPort}/cordisx-plugin-artifacts/${'3'.repeat(64)}/${convLease}/`,
        entryUrl: `http://127.0.0.1:${upstreamPort}/cordisx-plugin-artifacts/${'3'.repeat(64)}/${convLease}/module.js`,
        initialStyleUrls: [],
      },
      {
        leaseId: chanLease,
        pluginId: 'channel',
        moduleGeneration: 'chan-gen-1',
        baseUrl: `http://127.0.0.1:${upstreamPort}/cordisx-plugin-artifacts/${'4'.repeat(64)}/${chanLease}/`,
        entryUrl: `http://127.0.0.1:${upstreamPort}/cordisx-plugin-artifacts/${'4'.repeat(64)}/${chanLease}/module.js`,
        initialStyleUrls: [],
      },
    ]
    let nextRendererSeq = 1
    const encodedBundle = await encodeManagerRendererBundle(
      Buffer.from('export function startStandaloneManagerComposition() {}\n', 'utf8'),
    )
    const owner: ManagerOwner = {
      appId: 'codex',
      profileId: 'default',
      generation: 'gen-1',
      pid: process.pid,
      processStartedAt: '2026-12-13T00:00:00Z',
      homeDir,
      isCurrent: async () => true,
      request: async (operation: unknown) => {
        const op = operation as Record<string, unknown>
        if (op.kind === 'manager-renderer' && op.action === 'open') {
          const rid = String(nextRendererSeq++).padStart(64, 'a')
          return {
            status: 'ok',
            commands: true,
            channels: [
              'plugin-management',
              'permission-policy',
              'platform-tasks',
              'model-services',
              'certified-trust',
            ],
            handle: { rendererId: rid, grant: RENDERER_GRANT, ownerGeneration: 'gen-1' },
          }
        }
        if (op.kind === 'manager-renderer' && op.action === 'admit') return { status: 'ok', value: { admitted: true } }
        if (op.kind === 'manager-renderer' && op.action === 'poll') {
          await new Promise(resolve => setTimeout(resolve, 25))
          return { status: 'ok', value: { command: null } }
        }
        if (op.kind === 'manager-renderer' && op.action === 'revoke') return { status: 'ok' }
        if (op.kind === 'manager-renderer' && op.action === 'call' && op.channel === 'manager-bootstrap') {
          const payload = op.payload as Record<string, unknown>
          if (payload.action === 'status') return { status: 'ok', value: { status: 'ok', current: true } }
          if (payload.action === 'prepare') {
            return {
              status: 'ok',
              value: {
                status: 'ok',
                snapshot: {
                  active: {
                    recordKind: 'active',
                    profileId: 'default',
                    runtimeGeneration: 'gen-1',
                    revision: 1,
                    plugins: [
                      { id: 'conversations', enabled: true, moduleGeneration: 'conv-gen-1' },
                      { id: 'channel', enabled: true, moduleGeneration: 'chan-gen-1' },
                    ],
                  },
                  registryEpoch: 1,
                },
                privateGraphs,
              },
            }
          }
          if (payload.action === 'complete') {
            expect(payload.optionalPermissionKey).toBe(true)
            expect(payload.permissionPublicKey).toBeUndefined()
            return { status: 'ok', value: { status: 'ok', initialGraphs: payload.graphs, bundle: encodedBundle } }
          }
        }
        if (op.kind === 'manager-renderer' && op.action === 'call' && op.channel === 'certified-trust') {
          const { requestId } = JSON.parse(String(op.payload)) as { requestId: string }
          const handle = op.handle as { rendererId: string }
          const now = Date.now()
          const signed = certifiedSigner.sign({
            contract: 'cordisx.certified-web-snapshot/v1',
            rendererId: handle.rendererId,
            profileId: 'default',
            ownerGeneration: 'gen-1',
            sequence: 1,
            issuedAt: now,
            expiresAt: now + 60_000,
            artifacts: [
              {
                alias: `https://renderer.cordisx.invalid/plugin/${'5'.repeat(64)}`,
                reference: {
                  kind: 'host-verified-certified-artifact',
                  pluginId: 'conversations',
                  version: '1.0.2',
                  integrity: `sha256:${'5'.repeat(64)}`,
                  fingerprint: `sha256:${'7'.repeat(64)}`,
                  revision: '2026-12-01T00:00:00Z',
                  expiresAt: '2027-12-01T00:00:00Z',
                },
              },
              {
                alias: `https://renderer.cordisx.invalid/plugin/${'6'.repeat(64)}`,
                reference: {
                  kind: 'host-verified-certified-artifact',
                  pluginId: 'channel',
                  version: '1.0.0',
                  integrity: `sha256:${'6'.repeat(64)}`,
                  fingerprint: `sha256:${'8'.repeat(64)}`,
                  revision: '2026-12-01T00:00:00Z',
                  expiresAt: '2027-12-01T00:00:00Z',
                },
              },
            ],
          })
          return { status: 'ok', value: { requestId, ok: true, value: signed } }
        }
        return { status: 'ok', items: [] }
      },
    }

    const config = parseHomeConfig({
      ...createDefaultHomeConfig(),
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      auth: {
        providers: {
          'test-lan-sso': { enabled: true, autoApproveAdminSubjects: ['lan-admin-1'], allowSelfRegistration: true },
        },
      },
    })
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })

    let currentSubject = { subject: 'lan-admin-1', displayName: 'LAN Admin' }
    const registry = new AuthProviderRegistry()
    registry.register({
      id: 'test-lan-sso',
      label: 'LAN SSO',
      kind: 'oidc',
      isEnabled: cfg => cfg?.enabled === true,
      buildAuthorizeRedirect: async () => ({ redirectUrl: 'https://sso.example.test/auth' }),
      handleCallback: async () => ({ ok: true, identity: { providerId: 'test-lan-sso', ...currentSubject } }),
    })

    const web = await startManagerWeb(owner, {
      homeDir,
      authProviderRegistry: registry,
      rendererGateway: { pid: process.pid, processStartedAt: '2026-12-13T00:00:00Z', instanceToken: INSTANCE_TOKEN },
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      env: { ...process.env, CORDISX_HOME: homeDir },
    })

    try {
      const publicPort = new URL(web.publicListenerOrigin!).port
      const lanOrigin = `http://10.37.51.228:${publicPort}`
      const lanFetch = async (pathnameAndSearch: string, init: RequestInit = {}): Promise<Response> => {
        const hdrs: Record<string, string> = { host: `10.37.51.228:${publicPort}` }
        if (init.headers) {
          new Headers(init.headers).forEach((v, k) => {
            hdrs[k] = v
          })
          hdrs.host = `10.37.51.228:${publicPort}`
        }
        const bodyStr = typeof init.body === 'string' ? init.body : undefined
        if (bodyStr !== undefined) hdrs['content-length'] = String(Buffer.byteLength(bodyStr))
        return await new Promise<Response>((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: Number(publicPort),
              path: pathnameAndSearch,
              method: init.method ?? 'GET',
              headers: hdrs,
            },
            res => {
              const chunks: Buffer[] = []
              res.on('data', (c: Buffer) => chunks.push(c))
              res.on('end', () => {
                const respHeaders = new Headers()
                for (const [k, v] of Object.entries(res.headers)) {
                  if (Array.isArray(v)) { for (const item of v) respHeaders.append(k, item) }
                  else if (v !== undefined) respHeaders.set(k, v)
                }
                const status = res.statusCode ?? 500
                resolve(
                  new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), {
                    status,
                    headers: respHeaders,
                  }),
                )
              })
            },
          )
          req.on('error', reject)
          if (init.signal) {
            if (init.signal.aborted) {
              req.destroy(new Error('aborted'))
              return
            }
            init.signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true })
          }
          if (bodyStr !== undefined) req.write(bodyStr)
          req.end()
        })
      }

      // Unauthenticated POST /api/session { direct: true } remains strictly 403 DIRECT_SESSION_FORBIDDEN
      const unauthDirect = await lanFetch('/api/session', {
        method: 'POST',
        headers: { origin: lanOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      expect(unauthDirect.status).toBe(403)
      expect(await unauthDirect.json()).toEqual({ error: 'DIRECT_SESSION_FORBIDDEN' })

      // Admin logs in via OAuth callback on LAN Host header -> 303 /
      const adminCb = await lanFetch('/api/auth/providers/test-lan-sso/callback')
      expect(adminCb.status).toBe(303)
      expect(adminCb.headers.get('location')).toBe('/')
      const adminAuthToken = extractCookieValue(adminCb.headers.getSetCookie(), 'cordisx_auth_session')!

      // Register and approve a member account
      currentSubject = { subject: 'lan-member-1', displayName: 'LAN Member' }
      await lanFetch('/api/auth/providers/test-lan-sso/callback')
      const accountsRes = await lanFetch('/api/accounts', {
        headers: { cookie: `cordisx_auth_session=${adminAuthToken}` },
      })
      const { accounts } = await accountsRes.json() as {
        accounts: Array<{ accountId: string; displayName: string }>
      }
      const memberAcc = accounts.find(a => a.displayName === 'LAN Member')!
      await lanFetch(`/api/accounts/${memberAcc.accountId}`, {
        method: 'PATCH',
        headers: {
          origin: lanOrigin,
          cookie: `cordisx_auth_session=${adminAuthToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ status: 'active', role: 'member' }),
      })
      const memberCb = await lanFetch('/api/auth/providers/test-lan-sso/callback')
      expect(memberCb.status).toBe(303)
      expect(memberCb.headers.get('location')).toBe('/')
      const memberAuthToken = extractCookieValue(memberCb.headers.getSetCookie(), 'cordisx_auth_session')!

      const bootPlainHttpLanTab = async (cookieJar: Map<string, string>, routePath = '/manager/plugins') => {
        const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: `${lanOrigin}${routePath}` })
        const win = dom.window
        Object.defineProperty(win, 'isSecureContext', { value: false, configurable: true })
        Object.defineProperty(win.navigator, 'serviceWorker', { value: undefined, configurable: true })
        Object.defineProperty(win, 'crypto', {
          value: {
            getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
            subtle: undefined,
            randomUUID: undefined,
          },
          configurable: true,
        })
        const buildCookieHeader = (targetPath: string) => {
          const pairs: string[] = []
          for (const [k, v] of cookieJar.entries()) {
            if (!v) continue
            if (k.startsWith('cordisx_renderer_session')) {
              if (targetPath.startsWith('/api/renderer/')) pairs.push(`${k}=${v}`)
            } else {
              pairs.push(`${k}=${v}`)
            }
          }
          return pairs.join('; ')
        }
        const recordSetCookies = (setCookies: readonly string[]) => {
          for (const raw of setCookies) {
            const first = raw.split(';')[0]?.trim() ?? ''
            const eq = first.indexOf('=')
            if (eq <= 0) continue
            const k = first.slice(0, eq)
            const v = first.slice(eq + 1)
            if (v) cookieJar.set(k, v)
            else cookieJar.delete(k)
          }
        }
        const statuses: Array<{ path: string; status: number }> = []
        let latestBootstrapGraphs: Array<{ entryUrl: string }> = []
        Object.defineProperty(win, 'fetch', {
          value: async (inputUrl: string, init?: RequestInit) => {
            const u = new URL(inputUrl, lanOrigin)
            const headers = new Headers(init?.headers)
            if ((init?.method ?? 'GET').toUpperCase() !== 'GET') headers.set('origin', lanOrigin)
            if (init?.credentials === 'same-origin') {
              const cookieStr = buildCookieHeader(u.pathname)
              if (cookieStr) headers.set('cookie', cookieStr)
            }
            const res = await lanFetch(u.pathname + u.search, { ...init, headers })
            recordSetCookies(res.headers.getSetCookie())
            statuses.push({ path: u.pathname, status: res.status })
            if ((u.pathname === '/api/renderer/bootstrap' || u.pathname === '/api/renderer/open') && res.ok) {
              const cloned = await res.clone().json() as {
                initialGraphs?: Array<{ entryUrl: string }>
                bootstrap?: { initialGraphs?: Array<{ entryUrl: string }> }
              }
              const graphs = cloned.initialGraphs ?? cloned.bootstrap?.initialGraphs
              if (graphs) latestBootstrapGraphs = graphs
            }
            return res
          },
        })
        let certifiedSnapshotCount = 0
        const runtime = {
          activePluginGeneration: () => ({
            recordKind: 'active',
            profileId: 'default',
            runtimeGeneration: 'gen-1',
            revision: 1,
            plugins: [
              { id: 'conversations', enabled: true, moduleGeneration: 'conv-gen-1' },
              { id: 'channel', enabled: true, moduleGeneration: 'chan-gen-1' },
            ],
          }),
          pluginRegistryEpoch: () => 1,
          dispose: vi.fn(),
        }
        const stageRegistry = {
          stage: ({ id }: { id: string }) => ({ id, ready: Promise.resolve() }),
          publish: () => true,
          retire: () => true,
          dispose: () => undefined,
        }
        const unavailable = vi.fn()
        const manager = startStandaloneManager({
          window: win as unknown as Window,
          onUnavailable: unavailable,
          importBundle: async (bundlePath: string) => {
            const bundleRes = await lanFetch(bundlePath, { headers: { cookie: buildCookieHeader(bundlePath) } })
            expect(bundleRes.status).toBe(200)
            return {
              certifiedWebPublicKey: certifiedSigner.publicKey as JsonWebKey,
              startStandaloneManagerComposition: async (
                _signal,
                _verify,
                _onUnknown,
                _regPolicy,
                permissionSigner,
                regCertified,
              ) => {
                expect(permissionSigner).toBeUndefined()
                regCertified?.({
                  replace: snapshot => {
                    certifiedSnapshotCount = snapshot.artifacts.length
                  },
                  clear: () => {
                    certifiedSnapshotCount = 0
                  },
                })
                Object.assign(win, {
                  __cordisxRuntime: runtime,
                  __cordisxPluginGenerationResourcesV1: stageRegistry,
                })
                return runtime as never
              },
            }
          },
        })
        const ready = await manager.ready
        return {
          dom,
          win,
          manager,
          ready,
          unavailable,
          statuses,
          getGraphs: () => latestBootstrapGraphs,
          getCertifiedCount: () => certifiedSnapshotCount,
          buildCookieHeader,
        }
      }

      for (const [expectedMode, authToken] of [['member', memberAuthToken], ['owner', adminAuthToken]] as const) {
        const jar = new Map<string, string>([['cordisx_auth_session', authToken]])

        const tab1 = await bootPlainHttpLanTab(jar, '/manager/plugins')
        expect(tab1.ready).toBe(true)
        expect(tab1.unavailable).not.toHaveBeenCalled()
        expect(tab1.statuses.every(s => s.status === 200)).toBe(true)
        expect(tab1.getCertifiedCount()).toBe(2)
        // SHA-256 subtle.digest shim works on plain-HTTP LAN (e.g. plugin-conversations Notebook.open)!
        const creationDigest = await tab1.win.crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode('creation-v1'),
        )
        expect(new Uint8Array(creationDigest)).toHaveLength(32)
        expect(typeof tab1.win.crypto.randomUUID()).toBe('string')
        expect(
          (tab1.win as unknown as { __cordisxSessionPrincipalV1?: { mode?: string } }).__cordisxSessionPrincipalV1
            ?.mode,
        ).toBe(expectedMode)

        const tab2 = await bootPlainHttpLanTab(jar, '/manager/appearance')
        expect(tab2.ready).toBe(true)
        expect(tab2.unavailable).not.toHaveBeenCalled()
        expect(tab2.getCertifiedCount()).toBe(2)

        // Sibling tab graph asset still resolves via cookie even after Tab 2 updated cordisx_renderer_session!
        const tab1GraphPath = new URL(tab1.getGraphs()[0]!.entryUrl).pathname
        const siblingGraphRes = await lanFetch(tab1GraphPath, {
          headers: { cookie: tab1.buildCookieHeader(tab1GraphPath) },
        })
        expect(siblingGraphRes.status).toBe(200)

        // Closing Tab 1 MUST NOT kill cordisx_auth_session or Tab 2
        await tab1.manager.close()
        tab1.dom.window.close()

        const reloadDocRes = await lanFetch('/', {
          headers: { cookie: `cordisx_auth_session=${jar.get('cordisx_auth_session')}` },
        })
        expect(reloadDocRes.status).toBe(200)

        const tab3 = await bootPlainHttpLanTab(jar, '/')
        expect(tab3.ready).toBe(true)
        expect(tab3.unavailable).not.toHaveBeenCalled()
        expect(tab3.getCertifiedCount()).toBe(2)

        await tab2.manager.close()
        tab2.dom.window.close()
        await tab3.manager.close()
        tab3.dom.window.close()
      }
    } finally {
      await web.close()
      await new Promise<void>(resolve => upstreamArtifactServer.close(() => resolve()))
    }
  })
})
