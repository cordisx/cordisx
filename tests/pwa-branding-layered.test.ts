import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BrandingIconStore,
  MAX_BRANDING_ICON_BYTES,
  validateBrandingIconUpload,
} from '../packages/cli/src/config/branding-icon-store.js'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import {
  type ConfigLayerProvider,
  HOST_BRANDING_CONFIG_NAMESPACE,
  LayeredConfigEngine,
  resolveLayeredConfig,
  validateUserLayerMutation,
} from '../packages/cli/src/config/layered-config.js'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

function createFakeOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-branding-1',
    pid: process.pid,
    processStartedAt: '2026-12-15T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok' }),
  }
}

async function makePng(size: number, color: { r: number; g: number; b: number }): Promise<Buffer> {
  return await sharp({
    create: { width: size, height: size, channels: 4, background: { ...color, alpha: 1 } },
  }).png().toBuffer()
}

async function makeWebp(size: number, color: { r: number; g: number; b: number }): Promise<Buffer> {
  return await sharp({
    create: { width: size, height: size, channels: 4, background: { ...color, alpha: 1 } },
  }).webp().toBuffer()
}

function pngDimensions(buffer: Buffer): { readonly width: number; readonly height: number } {
  expect(buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function createMockAuthRegistry(): AuthProviderRegistry {
  const registry = new AuthProviderRegistry()
  registry.register({
    id: 'mock-oauth',
    label: 'Mock OAuth',
    kind: 'oauth2',
    isEnabled: cfg => Boolean(cfg?.enabled),
    buildAuthorizeRedirect: async () => ({ redirectUrl: '/mock' }),
    handleCallback: async (_req, url) => ({
      ok: true,
      identity: {
        providerId: 'mock-oauth',
        subject: url.searchParams.get('subject') ?? 'sub_x',
        displayName: url.searchParams.get('name') ?? 'User',
      },
    }),
  })
  return registry
}

async function mintCookie(input: {
  readonly baseOrigin: string
  readonly homeDir: string
  readonly subject: string
  readonly displayName: string
  readonly role: 'admin' | 'member' | 'viewer'
}): Promise<{ readonly accountId: string; readonly cookie: string }> {
  const store = new ManagerAccountStore(input.homeDir)
  const created = await store.upsertExternalLogin({
    providerId: 'mock-oauth',
    subject: input.subject,
    displayName: input.displayName,
    allowSelfRegistration: true,
  })
  await store.updateAccount(created.account.accountId, { status: 'active', role: input.role })
  const res = await fetch(
    `${input.baseOrigin}/api/auth/providers/mock-oauth/callback?subject=${encodeURIComponent(input.subject)}&name=${
      encodeURIComponent(input.displayName)
    }`,
    { redirect: 'manual' },
  )
  const cookie = res.headers.getSetCookie().find(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c))
    ?.split(';')[0] ?? ''
  expect(cookie).toMatch(/^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u)
  return { accountId: created.account.accountId, cookie }
}

describe('Three-Layer Configurable PWA Branding (default -> platform -> [team] -> user)', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-pwa-branding-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(
      () => ({
        ...config,
        auth: { providers: { 'mock-oauth': { enabled: true } } },
      }),
      { env: { ...process.env, CORDISX_HOME: homeDir } },
    )
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('resolves host.branding across default -> platform -> team hook -> user and enforces lockedKeys', async () => {
    const platformIcon = '0123456789abcdef0123456789abcdef.png'
    const teamIcon = 'abcdef0123456789abcdef0123456789.webp'
    const userIcon = 'fedcba9876543210fedcba9876543210.svg'

    const resolved = resolveLayeredConfig({
      spec: HOST_BRANDING_CONFIG_NAMESPACE,
      platform: {
        values: { appName: 'Acme Studio', iconId: platformIcon },
        lockedKeys: ['iconId'],
      },
      team: {
        values: { appName: 'Acme Design', iconId: teamIcon },
      },
      user: {
        values: { appName: 'My Workspace', iconId: userIcon },
      },
    })

    // `iconId` is platform-locked -> team and user layers cannot override it.
    expect(resolved.effective.iconId).toBe(platformIcon)
    expect(resolved.provenance.iconId).toBe('platform')
    expect(resolved.locked.iconId).toBe(true)

    // `appName` is unlocked -> user overrides team -> platform -> default.
    expect(resolved.effective.appName).toBe('My Workspace')
    expect(resolved.provenance.appName).toBe('user')
    expect(resolved.locked.appName).toBe(false)

    // Locked key mutation rejected at validation layer.
    const lockedCheck = validateUserLayerMutation({
      spec: HOST_BRANDING_CONFIG_NAMESPACE,
      currentResolution: resolved,
      values: { iconId: userIcon },
    })
    expect(lockedCheck.ok).toBe(false)
    if (!lockedCheck.ok) {
      expect(lockedCheck.status).toBe(403)
      expect(lockedCheck.error).toBe('CONFIG_KEY_LOCKED')
    }

    // Invalid appName (> 64 chars or control chars) rejected.
    const tooLong = validateUserLayerMutation({
      spec: HOST_BRANDING_CONFIG_NAMESPACE,
      currentResolution: resolved,
      values: { appName: 'A'.repeat(65) },
    })
    expect(tooLong.ok).toBe(false)
    if (!tooLong.ok) expect(tooLong.error).toBe('INVALID_CONFIG_VALUE')

    // Reserved `team` slot resolves cleanly when configured on LayeredConfigEngine.
    const teamProvider: ConfigLayerProvider = {
      layer: 'team',
      read: ctx =>
        ctx.namespace === 'host.branding' && ctx.teamId === 'design'
          ? { values: { appName: 'Design Team App' }, lockedKeys: ['appName'] }
          : undefined,
    }
    const engine = new LayeredConfigEngine({ teamProvider })
    const teamResolved = await engine.resolve({
      namespace: 'host.branding',
      accountId: 'acc_12345678',
      teamId: 'design',
    })
    expect(teamResolved?.effective.appName).toBe('Design Team App')
    expect(teamResolved?.provenance.appName).toBe('team')
    expect(teamResolved?.locked.appName).toBe(true)
  })

  it('strictly validates icon uploads (PNG/WebP/safe SVG), blocks unsafe SVGs/oversize/MIME mismatch, and prevents path traversal', async () => {
    const validPng = await makePng(64, { r: 22, g: 119, b: 255 })
    const validWebp = await makeWebp(64, { r: 16, g: 185, b: 129 })
    const validSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#17191d"/><circle cx="32" cy="32" r="18" fill="#60a5fa"/></svg>',
      'utf8',
    )

    expect(validateBrandingIconUpload({ data: validPng, declaredContentType: 'image/png' }).ok).toBe(true)
    expect(validateBrandingIconUpload({ data: validWebp, declaredContentType: 'image/webp' }).ok).toBe(true)
    expect(validateBrandingIconUpload({ data: validSvg, declaredContentType: 'image/svg+xml' }).ok).toBe(true)

    // Oversized rejected with 413
    const oversized = validateBrandingIconUpload({
      data: Buffer.alloc(MAX_BRANDING_ICON_BYTES + 1, 0x41),
      declaredContentType: 'image/png',
    })
    expect(oversized.ok).toBe(false)
    if (!oversized.ok) {
      expect(oversized.status).toBe(413)
      expect(oversized.error).toBe('ICON_TOO_LARGE')
    }

    // Fake PNG / unsupported binary rejected
    const fakePng = validateBrandingIconUpload({
      data: Buffer.from('not-a-real-png-binary-payload', 'utf8'),
      declaredContentType: 'image/png',
    })
    expect(fakePng.ok).toBe(false)
    if (!fakePng.ok) expect(fakePng.error).toBe('UNSUPPORTED_ICON_FORMAT')

    // MIME mismatch (real PNG bytes claiming image/webp) rejected
    const mimeMismatch = validateBrandingIconUpload({
      data: validPng,
      declaredContentType: 'image/webp',
    })
    expect(mimeMismatch.ok).toBe(false)
    if (!mimeMismatch.ok) expect(mimeMismatch.error).toBe('MIME_MISMATCH')

    // Unsafe SVGs rejected
    const unsafeSvgs = [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle r="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;avascript:alert(1)"><rect width="10" height="10"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></body></foreignObject></svg>',
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&xxe;</svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/tracker.png"/></svg>',
    ]
    for (const payload of unsafeSvgs) {
      const check = validateBrandingIconUpload({
        data: Buffer.from(payload, 'utf8'),
        declaredContentType: 'image/svg+xml',
      })
      expect(check.ok, `Expected unsafe SVG to be rejected: ${payload}`).toBe(false)
      if (!check.ok) expect(check.error).toBe('UNSAFE_SVG')
    }

    // Strict path traversal checks on BrandingIconStore
    const iconStore = new BrandingIconStore(homeDir)
    expect(() => iconStore.filePathForPlatform('../escape.png')).toThrow()
    expect(() => iconStore.filePathForUser('../escape', '0123456789abcdef0123456789abcdef.png')).toThrow()
    expect(() => iconStore.filePathForUser('acc_alice_0001', '../../secret.png')).toThrow()

    // Persisted paths match exact spec layout with 0600 permissions
    const savedPlatform = await iconStore.savePlatformIcon({ data: validPng, declaredContentType: 'image/png' })
    expect(savedPlatform.ok).toBe(true)
    if (savedPlatform.ok) {
      const platformPath = iconStore.filePathForPlatform(savedPlatform.iconId)
      expect(platformPath).toBe(path.join(homeDir, 'branding', 'platform', savedPlatform.iconId))
      const st = await stat(platformPath)
      expect(st.mode & 0o777).toBe(0o600)
    }

    const savedUser = await iconStore.saveUserIcon('acc_alice_0001', {
      data: validSvg,
      declaredContentType: 'image/svg+xml',
    })
    expect(savedUser.ok).toBe(true)
    if (savedUser.ok) {
      const userPath = iconStore.filePathForUser('acc_alice_0001', savedUser.iconId)
      expect(userPath).toBe(path.join(homeDir, 'user-configs', 'acc_alice_0001', 'branding', savedUser.iconId))
      const st = await stat(userPath)
      expect(st.mode & 0o777).toBe(0o600)
    }
  })

  it('serves dynamic per-user vs unauthenticated /manifest.webmanifest, /api/branding, and /api/branding/icon with isolation, RBAC & locks', async () => {
    const owner = createFakeOwner(homeDir)
    const registry = createMockAuthRegistry()
    const web = await startManagerWeb(owner, {
      homeDir,
      authProviderRegistry: registry,
    })

    try {
      const admin = await mintCookie({
        baseOrigin: web.origin,
        homeDir,
        subject: 'sub_admin',
        displayName: 'Admin',
        role: 'admin',
      })
      const alice = await mintCookie({
        baseOrigin: web.origin,
        homeDir,
        subject: 'sub_alice',
        displayName: 'Alice',
        role: 'member',
      })
      const bob = await mintCookie({
        baseOrigin: web.origin,
        homeDir,
        subject: 'sub_bob',
        displayName: 'Bob',
        role: 'member',
      })

      // 1. Default unauthenticated manifest + built-in fallback icon
      const defaultManifestRes = await fetch(`${web.origin}/manifest.webmanifest`)
      expect(defaultManifestRes.status).toBe(200)
      expect(defaultManifestRes.headers.get('cache-control')).toBe('no-cache')
      expect(defaultManifestRes.headers.get('vary')).toContain('Cookie')
      const defaultManifest = await defaultManifestRes.json() as {
        readonly name: string
        readonly short_name: string
        readonly icons: readonly { readonly src: string }[]
      }
      expect(defaultManifest.name).toBe('CordisX')
      expect(defaultManifest.icons.map(i => i.src)).toEqual([
        '/pwa-icon-192.png',
        '/pwa-icon-512.png',
        '/pwa-icon-maskable-512.png',
      ])

      const fallbackIconRes = await fetch(`${web.origin}/api/branding/icon?scope=effective&size=192`)
      expect(fallbackIconRes.status).toBe(200)
      expect(fallbackIconRes.headers.get('content-type')).toBe('image/png')
      expect(fallbackIconRes.headers.get('vary')).toContain('Cookie')
      expect(pngDimensions(Buffer.from(await fallbackIconRes.arrayBuffer()))).toEqual({ width: 192, height: 192 })

      // Path traversal version param rejected
      const badVersionRes = await fetch(`${web.origin}/api/branding/icon?v=..%2Fsecret.png`)
      expect(badVersionRes.status).toBe(400)

      // 2. Non-admin member cannot upload platform icon
      const platformPng = await makePng(256, { r: 37, g: 99, b: 235 })
      const memberPlatformUpload = await fetch(`${web.origin}/api/branding/icon?scope=platform`, {
        method: 'POST',
        headers: {
          cookie: alice.cookie,
          origin: web.origin,
          'content-type': 'image/png',
        },
        body: new Uint8Array(platformPng),
      })
      expect(memberPlatformUpload.status).toBe(403)

      // 3. Admin uploads platform PNG icon and sets platform appName
      const adminUploadRes = await fetch(`${web.origin}/api/branding/icon?scope=platform`, {
        method: 'POST',
        headers: {
          cookie: admin.cookie,
          origin: web.origin,
          'content-type': 'image/png',
        },
        body: new Uint8Array(platformPng),
      })
      expect(adminUploadRes.status).toBe(200)
      const adminUploadJson = await adminUploadRes.json() as {
        readonly effective: { readonly appName: string; readonly iconId: string | null }
        readonly provenance: { readonly iconId: string }
        readonly builtInFallback: boolean
        readonly uploadedIconId: string
      }
      expect(adminUploadJson.effective.iconId).toBe(adminUploadJson.uploadedIconId)
      expect(adminUploadJson.provenance.iconId).toBe('platform')
      expect(adminUploadJson.builtInFallback).toBe(false)
      const platformIconId = adminUploadJson.uploadedIconId

      const adminNameRes = await fetch(`${web.origin}/api/config/platform/host.branding`, {
        method: 'PUT',
        headers: {
          cookie: admin.cookie,
          origin: web.origin,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ values: { appName: 'Platform Console' } }),
      })
      expect(adminNameRes.status).toBe(200)

      // Unauthenticated manifest now reflects platform branding with versioned icon URLs
      const unauthManifest = await (await fetch(`${web.origin}/manifest.webmanifest`)).json() as {
        readonly name: string
        readonly short_name: string
        readonly icons: readonly { readonly src: string; readonly sizes: string; readonly purpose: string }[]
      }
      expect(unauthManifest.name).toBe('Platform Console')
      expect(unauthManifest.short_name).toBe('Platform Console')
      expect(unauthManifest.icons).toEqual([
        {
          src: `/api/branding/icon?scope=effective&v=${encodeURIComponent(platformIconId)}&size=192&purpose=any`,
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: `/api/branding/icon?scope=effective&v=${encodeURIComponent(platformIconId)}&size=512&purpose=any`,
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: `/api/branding/icon?scope=effective&v=${encodeURIComponent(platformIconId)}&size=512&purpose=maskable`,
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
      ])

      // Versioned icon request gets immutable cache-control and exact resized dimensions
      const versioned192 = await fetch(
        `${web.origin}/api/branding/icon?scope=effective&v=${encodeURIComponent(platformIconId)}&size=192`,
      )
      expect(versioned192.status).toBe(200)
      expect(versioned192.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(pngDimensions(Buffer.from(await versioned192.arrayBuffer()))).toEqual({ width: 192, height: 192 })

      const versioned512Maskable = await fetch(
        `${web.origin}/api/branding/icon?scope=effective&v=${
          encodeURIComponent(platformIconId)
        }&size=512&purpose=maskable`,
      )
      expect(versioned512Maskable.status).toBe(200)
      expect(pngDimensions(Buffer.from(await versioned512Maskable.arrayBuffer()))).toEqual({ width: 512, height: 512 })

      // Unversioned icon request includes Vary: Cookie
      const unversionedIcon = await fetch(`${web.origin}/api/branding/icon?scope=effective`)
      expect(unversionedIcon.status).toBe(200)
      expect(unversionedIcon.headers.get('vary')).toContain('Cookie')

      // 4. Alice uploads her own SVG icon + custom appName (isolated from Bob and unauthenticated!)
      const aliceSvg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#10b981"/></svg>',
        'utf8',
      )
      const aliceUploadRes = await fetch(`${web.origin}/api/branding/icon?scope=user`, {
        method: 'POST',
        headers: {
          cookie: alice.cookie,
          origin: web.origin,
          'content-type': 'image/svg+xml',
        },
        body: new Uint8Array(aliceSvg),
      })
      expect(aliceUploadRes.status).toBe(200)
      const aliceUploadJson = await aliceUploadRes.json() as { readonly uploadedIconId: string }
      const aliceIconId = aliceUploadJson.uploadedIconId
      expect(aliceIconId.endsWith('.svg')).toBe(true)

      await fetch(`${web.origin}/api/config/user/host.branding`, {
        method: 'PUT',
        headers: {
          cookie: alice.cookie,
          origin: web.origin,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ values: { appName: 'Alice Studio' } }),
      })

      // Unsafe SVG upload rejected over HTTP with 400
      const unsafeUpload = await fetch(`${web.origin}/api/branding/icon?scope=user`, {
        method: 'POST',
        headers: {
          cookie: alice.cookie,
          origin: web.origin,
          'content-type': 'image/svg+xml',
        },
        body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      })
      expect(unsafeUpload.status).toBe(400)
      expect((await unsafeUpload.json() as { error: string }).error).toBe('UNSAFE_SVG')

      // Alice sees her own manifest & sandboxed SVG icon
      const aliceManifest = await (await fetch(`${web.origin}/manifest.webmanifest`, {
        headers: { cookie: alice.cookie },
      })).json() as {
        readonly name: string
        readonly icons: readonly { readonly src: string; readonly type: string }[]
      }
      expect(aliceManifest.name).toBe('Alice Studio')
      expect(aliceManifest.icons[0]?.type).toBe('image/svg+xml')
      expect(aliceManifest.icons[0]?.src).toContain(encodeURIComponent(aliceIconId))

      const aliceSvgRes = await fetch(
        `${web.origin}/api/branding/icon?scope=effective&v=${encodeURIComponent(aliceIconId)}`,
        { headers: { cookie: alice.cookie } },
      )
      expect(aliceSvgRes.status).toBe(200)
      expect(aliceSvgRes.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
      expect(aliceSvgRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")

      // Bob is completely isolated from Alice and sees platform defaults
      const bobBranding = await (await fetch(`${web.origin}/api/branding`, {
        headers: { cookie: bob.cookie },
      })).json() as {
        readonly effective: { readonly appName: string; readonly iconId: string | null }
        readonly provenance: { readonly appName: string; readonly iconId: string }
        readonly canManagePlatform: boolean
      }
      expect(bobBranding.effective).toEqual({ appName: 'Platform Console', iconId: platformIconId })
      expect(bobBranding.provenance).toEqual({ appName: 'platform', iconId: 'platform' })
      expect(bobBranding.canManagePlatform).toBe(false)

      // 5. Admin locks `iconId` at platform layer -> Bob cannot upload user icon & Alice's override is ignored!
      const lockRes = await fetch(`${web.origin}/api/config/platform/host.branding`, {
        method: 'PUT',
        headers: {
          cookie: admin.cookie,
          origin: web.origin,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ lockedKeys: ['iconId'] }),
      })
      expect(lockRes.status).toBe(200)

      const bobLockedUpload = await fetch(`${web.origin}/api/branding/icon?scope=user`, {
        method: 'POST',
        headers: {
          cookie: bob.cookie,
          origin: web.origin,
          'content-type': 'image/png',
        },
        body: new Uint8Array(platformPng),
      })
      expect(bobLockedUpload.status).toBe(403)
      expect((await bobLockedUpload.json() as { error: string }).error).toBe('CONFIG_KEY_LOCKED')

      const aliceAfterLock = await (await fetch(`${web.origin}/api/branding`, {
        headers: { cookie: alice.cookie },
      })).json() as {
        readonly effective: { readonly appName: string; readonly iconId: string | null }
        readonly locked: { readonly appName: boolean; readonly iconId: boolean }
      }
      expect(aliceAfterLock.effective.iconId).toBe(platformIconId)
      expect(aliceAfterLock.locked.iconId).toBe(true)
      expect(aliceAfterLock.effective.appName).toBe('Alice Studio')
    } finally {
      await web.close()
    }
  })
})
