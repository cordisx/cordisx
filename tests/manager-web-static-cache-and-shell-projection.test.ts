import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { CORDISX_CAPABILITY_CATALOG_VERSION } from '../packages/cli/src/capability-risk-catalog.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import {
  buildManagerShellProjection,
  embedShellProjectionInHtml,
  evaluateShellPermissionState,
  projectV17ManifestContributions,
  updateManagerShellProjectionCache,
} from '../packages/cli/src/cli/manager-shell-projection.js'
import { matchesIfNoneMatch, selectStaticShellEncoding } from '../packages/cli/src/cli/manager-web-static-cache.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V3 } from '../packages/cli/src/permission-contracts.js'
import { domPermissionAuthorizationKeyV3 } from '../packages/cli/src/permission-model-v3.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'

function rawRequest(options: {
  readonly port: number
  readonly path: string
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
}): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function seedPluginFixture(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly pluginId: string
  readonly moduleGeneration: string
  readonly runtimeManifest: Record<string, unknown>
  readonly canonicalSource?: string
  readonly policies?: readonly unknown[]
}): Promise<{ readonly digest: `sha256:${string}`; readonly identitySource: string }> {
  const runtimeBytes = Buffer.from(JSON.stringify(input.runtimeManifest), 'utf8')
  const runtimeDigest = `sha256:${createHash('sha256').update(runtimeBytes).digest('hex')}` as const
  const digestHex = createHash('sha256').update(`${input.pluginId}:${input.moduleGeneration}`).digest('hex')
  const digest = `sha256:${digestHex}` as const
  const packageDir = path.join(input.homeDir, 'packages', 'sha256', digestHex)
  await mkdir(packageDir, { recursive: true })
  const manifestObj = {
    contract: 'cordisx.launcher-staged-package/v4',
    package: {
      id: input.pluginId,
      version: '1.0.0',
      ...(input.canonicalSource === undefined ? {} : { canonicalSource: input.canonicalSource }),
      runtimeManifest: { digest: runtimeDigest },
    },
    runtimeObject: {
      sourceDigest: runtimeDigest,
      storedDigest: runtimeDigest,
    },
    distributionArtifact: {
      integrity: runtimeDigest,
    },
  }
  await writeFile(path.join(packageDir, 'manifest.json'), JSON.stringify(manifestObj), 'utf8')
  await writeFile(path.join(packageDir, 'runtime-manifest.json'), runtimeBytes)

  const activationDir = path.join(input.homeDir, 'state', 'profiles', input.profileId, 'plugins')
  await mkdir(activationDir, { recursive: true })
  await writeFile(
    path.join(activationDir, 'active.json'),
    JSON.stringify({
      $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
      schemaVersion: 1,
      recordKind: 'active',
      profileId: input.profileId,
      revision: 1,
      lastGoodRevision: 1,
      runtimeGeneration: 'gen-1',
      plugins: [{
        id: input.pluginId,
        version: '1.0.0',
        digest,
        moduleGeneration: input.moduleGeneration,
        enabled: true,
        dependencies: [],
        ...(input.canonicalSource === undefined ? {} : { canonicalSource: input.canonicalSource }),
      }],
    }),
    'utf8',
  )

  const homeConfig = createDefaultHomeConfig()
  if (input.policies && input.policies.length > 0) {
    ;(homeConfig as unknown as { permissions: unknown[] }).permissions = [...input.policies]
  }
  await writeFile(path.join(input.homeDir, 'config.json'), JSON.stringify(homeConfig), 'utf8')
  const identitySource = input.canonicalSource ?? `file:///cordisx-store/sha256/${digestHex}/entry.js`
  return { digest, identitySource }
}

function makeDomPolicy(
  profileId: string,
  source: string,
  pluginId: string,
  pointId: string,
  policy: 'ask' | 'allow-persistent' | 'deny-persistent',
) {
  return {
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V3,
    schemaVersion: 3,
    key: domPermissionAuthorizationKeyV3({
      profileId,
      identity: { source, pluginId },
      pointId,
      catalogVersion: CORDISX_CAPABILITY_CATALOG_VERSION,
    }),
    policy,
  }
}

describe('static shell asset caching and compression', () => {
  it('negotiates br > gzip > identity and evaluates If-None-Match', () => {
    expect(selectStaticShellEncoding({ 'accept-encoding': 'gzip, deflate, br' })).toBe('br')
    expect(selectStaticShellEncoding({ 'accept-encoding': 'gzip, br;q=0' })).toBe('gzip')
    expect(selectStaticShellEncoding({ 'accept-encoding': 'gzip;q=0.5, br;q=0.9' })).toBe('br')
    expect(selectStaticShellEncoding({ 'accept-encoding': 'gzip;q=0.9, br;q=0.5' })).toBe('gzip')
    expect(selectStaticShellEncoding({ 'accept-encoding': 'br;q=0, gzip;q=0' })).toBe('identity')
    expect(selectStaticShellEncoding({})).toBe('identity')
    expect(matchesIfNoneMatch('"abc-br"', '"abc-br"')).toBe(true)
    expect(matchesIfNoneMatch('W/"abc-br"', '"abc-br"')).toBe(true)
    expect(matchesIfNoneMatch('"other", "abc-br"', '"abc-br"')).toBe(true)
    expect(matchesIfNoneMatch('*', '"abc-br"')).toBe(true)
    expect(matchesIfNoneMatch('"abc-gzip"', '"abc-br"')).toBe(false)
  })

  it('serves /manager-host.css and /manager-standalone.js with ETag, 304, br, gzip, and security headers', async () => {
    const owner = {
      appId: 'codex',
      profileId: 'default',
      generation: 'gen-1',
      isCurrent: async () => true,
      request: async () => ({ status: 'unavailable' }),
    } as unknown as Parameters<typeof startManagerWeb>[0]
    const web = await startManagerWeb(owner)
    const parsed = new URL(web.origin)
    const port = Number(parsed.port)
    try {
      for (const assetPath of ['/manager-host.css', '/manager-standalone.js']) {
        const identity = await rawRequest({
          port,
          path: assetPath,
          headers: { host: parsed.host, 'accept-encoding': 'identity' },
        })
        expect(identity.status).toBe(200)
        expect(identity.headers['content-encoding']).toBeUndefined()
        expect(identity.headers['cache-control']).toBe('private, no-cache')
        expect(identity.headers.vary).toBe('Accept-Encoding')
        expect(identity.headers.etag).toMatch(/^"[a-f0-9]{64}"$/u)
        expect(identity.headers['content-security-policy']).toContain("script-src 'self'")
        expect(identity.headers['x-content-type-options']).toBe('nosniff')

        const br = await rawRequest({
          port,
          path: assetPath,
          headers: { host: parsed.host, 'accept-encoding': 'gzip, deflate, br' },
        })
        expect(br.status).toBe(200)
        expect(br.headers['content-encoding']).toBe('br')
        expect(br.headers['cache-control']).toBe('private, no-cache')
        expect(br.headers.vary).toBe('Accept-Encoding')
        expect(br.headers.etag).toMatch(/^"[a-f0-9]{64}-br"$/u)
        expect(br.body.byteLength).toBeLessThan(identity.body.byteLength)
        expect(brotliDecompressSync(br.body).equals(identity.body)).toBe(true)

        const notModified = await rawRequest({
          port,
          path: assetPath,
          headers: {
            host: parsed.host,
            'accept-encoding': 'gzip, deflate, br',
            'if-none-match': String(br.headers.etag),
          },
        })
        expect(notModified.status).toBe(304)
        expect(notModified.body.byteLength).toBe(0)
        expect(notModified.headers.etag).toBe(br.headers.etag)
        expect(notModified.headers['cache-control']).toBe('private, no-cache')
        expect(notModified.headers.vary).toBe('Accept-Encoding')
        expect(notModified.headers['content-security-policy']).toContain("script-src 'self'")

        const gz = await rawRequest({
          port,
          path: assetPath,
          headers: { host: parsed.host, 'accept-encoding': 'gzip' },
        })
        expect(gz.status).toBe(200)
        expect(gz.headers['content-encoding']).toBe('gzip')
        expect(gz.headers.etag).toMatch(/^"[a-f0-9]{64}-gzip"$/u)
        expect(gunzipSync(gz.body).equals(identity.body)).toBe(true)

        // Switching encoding with a different representation's ETag returns 200 fresh representation.
        const switched = await rawRequest({
          port,
          path: assetPath,
          headers: {
            host: parsed.host,
            'accept-encoding': 'gzip',
            'if-none-match': String(br.headers.etag),
          },
        })
        expect(switched.status).toBe(200)
        expect(switched.headers['content-encoding']).toBe('gzip')
      }

      // Dynamic HTML document remains strictly uncached (no-store).
      const html = await rawRequest({
        port,
        path: '/',
        headers: { host: parsed.host, 'accept-encoding': 'br, gzip' },
      })
      expect(html.status).toBe(200)
      expect(html.headers['cache-control']).toBe('no-store')
      expect(html.headers.etag).toBeUndefined()
    } finally {
      await web.close()
    }
  })
})

describe('Host ShellProjection, fail-closed permissionReview, and publicOrigin auth boundary', () => {
  it('evaluates permissionReview fail-closed across allow, ask, missing, deny, and undeclared points', () => {
    const profileId = 'default'
    const pluginId = 'conversations'
    const identitySource = 'https://plugins.example/conversations'
    const declared = new Set(['manager.settings.navigation-items', 'manager.content'])

    // Missing policies -> fail closed with permissionReview.
    const missing = evaluateShellPermissionState({
      profileId,
      pluginId,
      identitySource,
      declaredRenderPoints: declared,
      policies: [],
    })
    expect(missing.state).toBe('review')
    if (missing.state === 'review') {
      expect(missing.permissionReview.capability).toBe('ui.extension-points.render')
      expect(missing.permissionReview.fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/u)
    }

    // Only one point allowed -> still fail closed on the remaining point.
    const partial = evaluateShellPermissionState({
      profileId,
      pluginId,
      identitySource,
      declaredRenderPoints: declared,
      policies: [
        makeDomPolicy(profileId, identitySource, pluginId, 'manager.settings.navigation-items', 'allow-persistent'),
      ],
    })
    expect(partial.state).toBe('review')

    // Deny on either point -> denied (omitted).
    const denied = evaluateShellPermissionState({
      profileId,
      pluginId,
      identitySource,
      declaredRenderPoints: declared,
      policies: [
        makeDomPolicy(profileId, identitySource, pluginId, 'manager.settings.navigation-items', 'allow-persistent'),
        makeDomPolicy(profileId, identitySource, pluginId, 'manager.content', 'deny-persistent'),
      ],
    })
    expect(denied.state).toBe('denied')

    // Undeclared render point -> denied.
    const undeclared = evaluateShellPermissionState({
      profileId,
      pluginId,
      identitySource,
      declaredRenderPoints: new Set(['manager.settings.navigation-items']),
      policies: [
        makeDomPolicy(profileId, identitySource, pluginId, 'manager.settings.navigation-items', 'allow-persistent'),
        makeDomPolicy(profileId, identitySource, pluginId, 'manager.content', 'allow-persistent'),
      ],
    })
    expect(undeclared.state).toBe('denied')

    // Both points explicitly allow-persistent -> authorized.
    const allowed = evaluateShellPermissionState({
      profileId,
      pluginId,
      identitySource,
      declaredRenderPoints: declared,
      policies: [
        makeDomPolicy(profileId, identitySource, pluginId, 'manager.settings.navigation-items', 'allow-persistent'),
        makeDomPolicy(profileId, identitySource, pluginId, 'manager.content', 'allow-persistent'),
      ],
    })
    expect(allowed.state).toBe('authorized')
  })

  it('projects v17 static contributions and embeds JSON safely in local HTML while redacting on publicOrigin', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-shell-proj-'))
    const canonicalSource = 'https://plugins.example/conversations'
    try {
      const runtimeManifest = {
        schemaVersion: 17,
        id: 'conversations',
        name: 'Conversations',
        capabilities: [{
          name: 'ui.extension-points.render',
          required: true,
          scope: { extensionPoints: ['manager.settings.navigation-items', 'manager.content'] },
        }],
        contributions: {
          activation: 'on-route',
          managerNavigation: [{
            id: 'open-web',
            group: 'after-settings',
            navigationGroup: 'collaboration',
            order: 10,
            route: { id: 'web-chat' },
            title: { 'zh-CN': '对话', en: 'Conversations' },
            pageTitle: { 'zh-CN': '对话', en: 'Conversations' },
            icon: 'host:chat',
            contentInset: 'none',
          }],
          routes: [{
            id: 'web-chat',
            path: '/web-chat',
            page: 'web-chat',
            outlet: 'manager.content',
            title: { 'zh-CN': '对话', en: 'Conversations' },
          }],
        },
      }
      await seedPluginFixture({
        homeDir,
        profileId: 'default',
        pluginId: 'conversations',
        moduleGeneration: 'gen-conv-1',
        canonicalSource,
        runtimeManifest,
        policies: [
          makeDomPolicy(
            'default',
            canonicalSource,
            'conversations',
            'manager.settings.navigation-items',
            'allow-persistent',
          ),
          makeDomPolicy('default', canonicalSource, 'conversations', 'manager.content', 'allow-persistent'),
        ],
      })

      // Direct v17 projection check.
      const projectedEn = projectV17ManifestContributions({
        pluginId: 'conversations',
        contributions: runtimeManifest.contributions,
        locale: 'en-US',
      })
      expect(projectedEn.settingsNavigationItems[0]?.title).toBe('Conversations')
      expect(projectedEn.pages[0]?.contentInset).toBe('none')

      // Safe HTML escaping check (never breaks out of </script>).
      const escaped = embedShellProjectionInHtml(
        Buffer.from('<!doctype html><html><head></head><body></body></html>', 'utf8'),
        {
          version: 1,
          settingsNavigationItems: [{
            id: 'conversations:open-web',
            owner: 'conversations',
            group: 'after-settings',
            navigationGroup: 'collaboration',
            order: 10,
            disabled: false,
            title: '</script><img src=x>',
            description: '',
            pageTitle: 'Safe',
            pageDescription: '',
            icon: 'host:chat',
            route: { id: 'web-chat' },
          }],
          routes: [],
          pages: [],
        },
      ).toString('utf8')
      expect(escaped).not.toContain('</script><img')
      expect(escaped).toContain('\\u003c/script\\u003e')

      const gateway = { pid: process.pid, processStartedAt: '2026-01-01T00:00:00Z', instanceToken: '1'.repeat(64) }
      const owner = {
        appId: 'codex',
        profileId: 'default',
        homeDir,
        generation: 'gen-1',
        isCurrent: async () => true,
        request: async (op: Record<string, unknown>) => {
          if (op.kind === 'manager-renderer' && op.action === 'open') {
            return {
              status: 'ok',
              commands: true,
              channels: ['plugin-management'],
              handle: { rendererId: 'a'.repeat(64), grant: 'b'.repeat(64), ownerGeneration: 'gen-1' },
            }
          }
          return { status: 'ok' }
        },
      } as unknown as Parameters<typeof startManagerWeb>[0]

      // 1. Local loopback embeds ShellProjection in HTML with CSP script-src 'self'.
      const localWeb = await startManagerWeb(owner, { rendererGateway: gateway, homeDir })
      try {
        const localUrl = new URL(localWeb.origin)
        const htmlRes = await rawRequest({
          port: Number(localUrl.port),
          path: '/',
          headers: { host: localUrl.host, 'accept-language': 'zh-CN' },
        })
        expect(htmlRes.status).toBe(200)
        expect(htmlRes.headers['content-security-policy']).toContain("script-src 'self'")
        const html = htmlRes.body.toString('utf8')
        const match = /<script id="cordisx-shell-manifest" type="application\/json">([^<]+)<\/script>/u.exec(html)
        expect(match).not.toBeNull()
        const embedded = JSON.parse(match![1]!) as {
          settingsNavigationItems: Array<{ id: string; title: string; permissionReview?: unknown }>
          routes: Array<{ id: string; authorized: boolean }>
        }
        expect(embedded.settingsNavigationItems).toHaveLength(1)
        expect(embedded.settingsNavigationItems[0]?.id).toBe('conversations:open-web')
        expect(embedded.settingsNavigationItems[0]?.title).toBe('对话')
        expect(embedded.settingsNavigationItems[0]?.permissionReview).toBeUndefined()
        expect(embedded.routes[0]?.authorized).toBe(true)
      } finally {
        await localWeb.close()
      }

      // 2. Remote publicOrigin NEVER embeds plugin inventory in unauthenticated HTML;
      //    delivers shellProjection ONLY via authenticated /api/renderer/open.
      const remoteWeb = await startManagerWeb(owner, {
        rendererGateway: gateway,
        homeDir,
        publicOrigin: 'https://manager.example.test',
      })
      try {
        const localAddr = new URL(remoteWeb.localOrigin)
        const unauthHtml = await rawRequest({
          port: Number(localAddr.port),
          path: '/',
          headers: { host: 'manager.example.test', 'accept-language': 'en-US' },
        })
        expect(unauthHtml.status).toBe(200)
        const htmlText = unauthHtml.body.toString('utf8')
        expect(htmlText).not.toContain('cordisx-shell-manifest')
        expect(htmlText).not.toContain('conversations')

        const entryToken = new URL(remoteWeb.url).hash.slice(1)
        const sessionRes = await rawRequest({
          port: Number(localAddr.port),
          path: '/api/session',
          method: 'POST',
          headers: {
            host: 'manager.example.test',
            origin: 'https://manager.example.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ token: entryToken }),
        })
        const { token } = JSON.parse(sessionRes.body.toString('utf8')) as { token: string }
        const openRes = await rawRequest({
          port: Number(localAddr.port),
          path: '/api/renderer/open',
          method: 'POST',
          headers: {
            host: 'manager.example.test',
            origin: 'https://manager.example.test',
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            'accept-language': 'en-US',
          },
          body: JSON.stringify({}),
        })
        expect(openRes.status).toBe(200)
        const opened = JSON.parse(openRes.body.toString('utf8')) as {
          shellProjection?: { settingsNavigationItems: Array<{ id: string; title: string }> }
        }
        expect(opened.shellProjection?.settingsNavigationItems[0]?.id).toBe('conversations:open-web')
        expect(opened.shellProjection?.settingsNavigationItems[0]?.title).toBe('Conversations')
      } finally {
        await remoteWeb.close()
      }
    } finally {
      await rm(homeDir, { recursive: true, force: true })
    }
  })

  it('persists warm-boot (pluginId, moduleGeneration) shell cache for v13..v16 plugins and re-evaluates permissions fail-closed', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-shell-cache-'))
    try {
      await seedPluginFixture({
        homeDir,
        profileId: 'default',
        pluginId: 'legacy-app',
        moduleGeneration: 'gen-v13-1',
        runtimeManifest: {
          schemaVersion: 13,
          id: 'legacy-app',
          name: 'Legacy App',
          capabilities: [{
            name: 'ui.extension-points.render',
            required: true,
            scope: { extensionPoints: ['manager.settings.navigation-items', 'manager.content'] },
          }],
        },
        policies: [], // No allow-persistent -> must fail closed with permissionReview!
      })

      // Cold boot without cache -> nothing projected yet for v13 plugin.
      expect(await buildManagerShellProjection({ homeDir, profileId: 'default' })).toBeUndefined()

      // Mismatched moduleGeneration is rejected.
      expect(
        await updateManagerShellProjectionCache({
          homeDir,
          profileId: 'default',
          updates: [{
            pluginId: 'legacy-app',
            moduleGeneration: 'gen-wrong',
            settingsNavigationItems: [{
              id: 'legacy-app:home',
              owner: 'legacy-app',
              group: 'after-settings',
              navigationGroup: 'collaboration',
              order: 5,
              disabled: false,
              title: 'Legacy',
              description: '',
              pageTitle: 'Legacy',
              pageDescription: '',
              icon: 'host:chat',
              route: { id: 'home' },
            }],
            routes: [],
            pages: [],
          }],
        }),
      ).toBe(false)

      // Exact (pluginId, moduleGeneration) update persists; Host recomputes fail-closed permissionReview.
      expect(
        await updateManagerShellProjectionCache({
          homeDir,
          profileId: 'default',
          updates: [{
            pluginId: 'legacy-app',
            moduleGeneration: 'gen-v13-1',
            settingsNavigationItems: [{
              id: 'legacy-app:home',
              owner: 'legacy-app',
              group: 'after-settings',
              navigationGroup: 'collaboration',
              order: 5,
              disabled: false,
              title: 'Legacy',
              description: '',
              pageTitle: 'Legacy Page',
              pageDescription: '',
              icon: 'host:chat',
              route: { id: 'home' },
            }],
            routes: [{
              id: 'home',
              owner: 'legacy-app',
              qualifiedId: 'legacy-app:home',
              path: '/home',
              page: 'home',
              outlet: 'manager.content',
              valid: true,
            }],
            pages: [{
              id: 'home',
              owner: 'legacy-app',
              qualifiedId: 'legacy-app:home',
              title: 'Legacy Page',
              icon: 'host:chat',
            }],
          }],
        }),
      ).toBe(true)

      const warm = await buildManagerShellProjection({ homeDir, profileId: 'default' })
      expect(warm?.settingsNavigationItems).toHaveLength(1)
      expect(warm?.settingsNavigationItems[0]?.id).toBe('legacy-app:home')
      expect(warm?.settingsNavigationItems[0]?.permissionReview?.capability).toBe('ui.extension-points.render')
      expect(warm?.routes[0]?.authorized).toBe(false)
    } finally {
      await rm(homeDir, { recursive: true, force: true })
    }
  })
})
