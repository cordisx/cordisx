import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  brandingIconExtensionFromId,
  type BrandingIconScope,
  type BrandingIconStore,
  MAX_BRANDING_ICON_BYTES,
} from '../config/branding-icon-store.js'
import {
  BRANDING_ICON_ID_PATTERN,
  type ConfigLayerName,
  HOST_BRANDING_CONFIG_NAMESPACE,
  type LayeredConfigEngine,
  resolveLayeredConfig,
} from '../config/layered-config.js'
import {
  isValidUserConfigAccountId,
  type PlatformConfigLayerStore,
  type UserConfigLayerStore,
} from '../config/layered-config-store.js'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import { isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import { managerWebJson, managerWebObject } from './manager-web-http.js'

const MAX_JSON_UPLOAD_BYTES = Math.ceil((MAX_BRANDING_ICON_BYTES * 4) / 3) + 64 * 1024
const SAFE_VERSION_PARAM = /^[A-Za-z0-9._-]{1,128}$/u

export interface ResolvedBrandingValues {
  readonly appName: string
  readonly iconId: string | null
}

export interface BrandingApiResponse {
  readonly namespace: 'host.branding'
  readonly effective: ResolvedBrandingValues
  readonly provenance: Readonly<{ readonly appName: ConfigLayerName; readonly iconId: ConfigLayerName }>
  readonly locked: Readonly<{ readonly appName: boolean; readonly iconId: boolean }>
  readonly lockedKeys: readonly string[]
  readonly layers: {
    readonly default: Readonly<Record<string, unknown>>
    readonly platform: Readonly<Record<string, unknown>>
    readonly team: Readonly<Record<string, unknown>>
    readonly user: Readonly<Record<string, unknown>>
  }
  readonly iconUrl: string
  readonly appleTouchIconUrl: string
  readonly builtInFallback: boolean
  readonly canManagePlatform: boolean
}

export async function resolveHostBranding(input: {
  readonly engine?: LayeredConfigEngine
  readonly accountId?: string
  readonly teamId?: string
  readonly canManagePlatform?: boolean
}): Promise<BrandingApiResponse> {
  const resolved = input.engine
    ? await input.engine.resolve<Readonly<Record<string, unknown>>>({
      namespace: 'host.branding',
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.teamId ? { teamId: input.teamId } : {}),
    })
    : undefined

  const fallback = resolved ?? resolveLayeredConfig({ spec: HOST_BRANDING_CONFIG_NAMESPACE })
  const rawAppName = fallback.effective.appName
  const appName = typeof rawAppName === 'string' && rawAppName.trim().length > 0 ? rawAppName.trim() : 'CordisX'
  const rawIconId = fallback.effective.iconId
  const iconId = typeof rawIconId === 'string' && BRANDING_ICON_ID_PATTERN.test(rawIconId) ? rawIconId : null

  const iconUrl = iconId
    ? `/api/branding/icon?scope=effective&v=${encodeURIComponent(iconId)}`
    : '/pwa-icon-192.png'
  const appleTouchIconUrl = iconId
    ? `/api/branding/icon?scope=effective&size=180&v=${encodeURIComponent(iconId)}`
    : '/apple-touch-icon.png'

  return {
    namespace: 'host.branding',
    effective: { appName, iconId },
    provenance: {
      appName: fallback.provenance.appName ?? 'default',
      iconId: fallback.provenance.iconId ?? 'default',
    },
    locked: {
      appName: fallback.locked.appName === true,
      iconId: fallback.locked.iconId === true,
    },
    lockedKeys: fallback.lockedKeys,
    layers: fallback.layers,
    iconUrl,
    appleTouchIconUrl,
    builtInFallback: iconId === null,
    canManagePlatform: input.canManagePlatform === true,
  }
}

export function buildDynamicWebManifest(branding: Pick<BrandingApiResponse, 'effective'>): Record<string, unknown> {
  const appName = branding.effective.appName || 'CordisX'
  const iconId = branding.effective.iconId

  let icons: readonly Record<string, string>[]
  if (!iconId) {
    icons = [
      { src: '/pwa-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/pwa-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/pwa-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ]
  } else {
    const ext = brandingIconExtensionFromId(iconId)
    const encoded = encodeURIComponent(iconId)
    if (ext === 'svg') {
      icons = [
        {
          src: `/api/branding/icon?scope=effective&v=${encoded}&purpose=any`,
          sizes: 'any',
          type: 'image/svg+xml',
          purpose: 'any',
        },
        {
          src: `/api/branding/icon?scope=effective&v=${encoded}&purpose=maskable`,
          sizes: 'any',
          type: 'image/svg+xml',
          purpose: 'maskable',
        },
      ]
    } else {
      const mimeType = ext === 'webp' ? 'image/webp' : 'image/png'
      icons = [
        {
          src: `/api/branding/icon?scope=effective&v=${encoded}&size=192&purpose=any`,
          sizes: '192x192',
          type: mimeType,
          purpose: 'any',
        },
        {
          src: `/api/branding/icon?scope=effective&v=${encoded}&size=512&purpose=any`,
          sizes: '512x512',
          type: mimeType,
          purpose: 'any',
        },
        {
          src: `/api/branding/icon?scope=effective&v=${encoded}&size=512&purpose=maskable`,
          sizes: '512x512',
          type: mimeType,
          purpose: 'maskable',
        },
      ]
    }
  }

  return {
    id: '/',
    name: appName,
    short_name: appName,
    description: 'CordisX Manager & Multi-Runtime Conversations',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    display_override: ['window-controls-overlay', 'standalone'],
    background_color: '#17191d',
    theme_color: '#17191d',
    icons,
  }
}

async function readBuiltinIconAsset(input: {
  readonly assetsRoots: readonly URL[]
  readonly size?: 180 | 192 | 512
  readonly purpose?: 'any' | 'maskable'
}): Promise<Buffer | undefined> {
  const filename = input.size === 180
    ? 'apple-touch-icon.png'
    : input.purpose === 'maskable'
    ? 'pwa-icon-maskable-512.png'
    : input.size === 512
    ? 'pwa-icon-512.png'
    : 'pwa-icon-192.png'
  for (const root of input.assetsRoots) {
    try {
      return await readFile(new URL(filename, root))
    } catch {
      // Try next fallback root
    }
  }
  return undefined
}

function parseRequestedSize(raw: string | null): 180 | 192 | 512 | undefined {
  if (raw === '180') return 180
  if (raw === '192') return 192
  if (raw === '512') return 512
  return undefined
}

function parseRequestedPurpose(raw: string | null): 'any' | 'maskable' {
  return raw === 'maskable' ? 'maskable' : 'any'
}

function matchesIconVersion(v: string | null, iconId: string): boolean {
  if (!v) return false
  if (v === iconId) return true
  const dotIndex = iconId.lastIndexOf('.')
  return dotIndex > 0 && v === iconId.slice(0, dotIndex)
}

async function readBoundedBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | 'TOO_LARGE'> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    total += chunk.length
    if (total > maxBytes) return 'TOO_LARGE'
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/**
 * Handle public/optional-auth branding read routes:
 * - `GET/HEAD /manifest.webmanifest`
 * - `GET/HEAD /api/branding`
 * - `GET/HEAD /api/branding/icon`
 */
export async function handlePublicBrandingRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly assetsRoots: readonly URL[]
  readonly engine?: LayeredConfigEngine
  readonly iconStore?: BrandingIconStore
  readonly resolveOptionalPrincipal: (request: IncomingMessage) => ManagerPrincipal | undefined
  readonly resolvePolicy?: (principal: ManagerPrincipal) => Promise<EvaluatedPermissionPolicy>
}): Promise<boolean> {
  const { request, response, url, assetsRoots, engine, iconStore } = input
  const method = (request.method ?? 'GET').toUpperCase()
  const isRead = method === 'GET' || method === 'HEAD'

  if (url.pathname === '/manifest.webmanifest') {
    if (!isRead) {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const principal = input.resolveOptionalPrincipal(request)
    const accountId = principal && !isGuestPrincipal(principal) ? principal.accountId : undefined
    const teamId = url.searchParams.get('teamId')?.trim() || undefined
    const branding = await resolveHostBranding({
      ...(engine ? { engine } : {}),
      ...(accountId ? { accountId } : {}),
      ...(teamId ? { teamId } : {}),
    })
    const manifest = buildDynamicWebManifest(branding)
    const body = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    response.setHeader('cache-control', 'no-cache')
    response.setHeader('vary', 'Cookie')
    response.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8' })
    response.end(method === 'HEAD' ? undefined : body)
    return true
  }

  if (url.pathname === '/api/branding') {
    if (!isRead) {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const principal = input.resolveOptionalPrincipal(request)
    const activeAccount = principal && !isGuestPrincipal(principal) ? principal : undefined
    const teamId = url.searchParams.get('teamId')?.trim() || undefined
    let canManagePlatform = false
    if (activeAccount && input.resolvePolicy) {
      const policy = await input.resolvePolicy(activeAccount)
      canManagePlatform = policy.isAdmin || policy.can('host.settings.platform')
    }
    const branding = await resolveHostBranding({
      ...(engine ? { engine } : {}),
      ...(activeAccount ? { accountId: activeAccount.accountId } : {}),
      ...(teamId ? { teamId } : {}),
      canManagePlatform,
    })
    response.setHeader('cache-control', 'no-store')
    response.setHeader('vary', 'Cookie')
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    response.end(method === 'HEAD' ? undefined : JSON.stringify(branding))
    return true
  }

  if (url.pathname === '/api/branding/icon' && isRead) {
    const scopeParam = url.searchParams.get('scope')?.trim() || 'effective'
    if (scopeParam !== 'effective' && scopeParam !== 'platform' && scopeParam !== 'user' && scopeParam !== 'default') {
      managerWebJson(response, 400, { error: 'INVALID_SCOPE' })
      return true
    }
    const versionParam = url.searchParams.get('v')
    if (versionParam !== null && (!SAFE_VERSION_PARAM.test(versionParam) || versionParam.includes('..'))) {
      managerWebJson(response, 400, { error: 'INVALID_ICON_VERSION' })
      return true
    }
    const requestedSize = parseRequestedSize(url.searchParams.get('size'))
    const requestedPurpose = parseRequestedPurpose(url.searchParams.get('purpose'))
    const principal = input.resolveOptionalPrincipal(request)
    const accountId = principal && !isGuestPrincipal(principal) ? principal.accountId : undefined
    const teamId = url.searchParams.get('teamId')?.trim() || undefined

    let resolvedIconId: string | null = null
    let resolvedStoreScope: BrandingIconScope | undefined

    if (scopeParam !== 'default' && iconStore) {
      const branding = await resolveHostBranding({
        ...(engine ? { engine } : {}),
        ...(scopeParam === 'platform' ? {} : accountId ? { accountId } : {}),
        ...(teamId ? { teamId } : {}),
      })
      if (scopeParam === 'platform') {
        const raw = branding.layers.platform.iconId
        if (typeof raw === 'string' && BRANDING_ICON_ID_PATTERN.test(raw)) {
          resolvedIconId = raw
          resolvedStoreScope = 'platform'
        }
      } else if (scopeParam === 'user') {
        const raw = branding.layers.user.iconId
        if (accountId && typeof raw === 'string' && BRANDING_ICON_ID_PATTERN.test(raw)) {
          resolvedIconId = raw
          resolvedStoreScope = 'user'
        }
      } else if (branding.effective.iconId) {
        resolvedIconId = branding.effective.iconId
        resolvedStoreScope = branding.provenance.iconId === 'user' && accountId ? 'user' : 'platform'
      }
    }

    if (iconStore && resolvedIconId && resolvedStoreScope) {
      const stored = await iconStore.readIconResized({
        scope: resolvedStoreScope,
        iconId: resolvedIconId,
        ...(resolvedStoreScope === 'user' && accountId ? { accountId } : {}),
        ...(requestedSize ? { size: requestedSize } : {}),
        purpose: requestedPurpose,
      })
      if (stored) {
        const isVersionedMatch = matchesIconVersion(versionParam, stored.iconId)
        if (isVersionedMatch) {
          response.setHeader('cache-control', 'public, max-age=31536000, immutable')
        } else {
          response.setHeader('cache-control', 'no-cache')
          response.setHeader('vary', 'Cookie')
        }
        if (stored.ext === 'svg') {
          response.setHeader('content-security-policy', "default-src 'none'; sandbox")
        }
        response.setHeader('x-content-type-options', 'nosniff')
        response.writeHead(200, {
          'content-type': stored.contentType,
          'content-length': stored.data.byteLength,
        })
        response.end(method === 'HEAD' ? undefined : stored.data)
        return true
      }
    }

    // Fall back cleanly to built-in CordisX icon bytes.
    const builtin = await readBuiltinIconAsset({
      assetsRoots,
      ...(requestedSize ? { size: requestedSize } : {}),
      purpose: requestedPurpose,
    })
    if (!builtin) {
      managerWebJson(response, 503, { error: 'BRANDING_ASSET_UNAVAILABLE' })
      return true
    }
    response.setHeader('cache-control', versionParam ? 'no-cache' : 'private, max-age=3600')
    response.setHeader('vary', 'Cookie')
    response.setHeader('x-content-type-options', 'nosniff')
    response.writeHead(200, {
      'content-type': 'image/png',
      'content-length': builtin.byteLength,
    })
    response.end(method === 'HEAD' ? undefined : builtin)
    return true
  }

  return false
}

/**
 * Handle authenticated branding mutation routes:
 * - `POST   /api/branding/icon` (supports raw image binary OR JSON `{ dataBase64, contentType, scope }`)
 * - `DELETE /api/branding/icon` (clears user override or platform icon)
 */
export async function handleAuthenticatedBrandingRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly policy: EvaluatedPermissionPolicy
  readonly engine?: LayeredConfigEngine
  readonly platformStore?: PlatformConfigLayerStore
  readonly userStore?: UserConfigLayerStore
  readonly iconStore?: BrandingIconStore
}): Promise<boolean> {
  const { request, response, url, principal, policy, engine, platformStore, userStore, iconStore } = input
  if (url.pathname !== '/api/branding/icon') return false

  const method = (request.method ?? 'GET').toUpperCase()
  if (method !== 'POST' && method !== 'DELETE') {
    managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  if (isGuestPrincipal(principal)) {
    managerWebJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }

  if (!engine || !platformStore || !userStore || !iconStore) {
    managerWebJson(response, 503, { error: 'BRANDING_STORE_UNAVAILABLE' })
    return true
  }

  const canManagePlatform = policy.isAdmin || policy.can('host.settings.platform')
  const teamId = url.searchParams.get('teamId')?.trim() || undefined

  if (method === 'DELETE') {
    const scopeParam = url.searchParams.get('scope')?.trim() || 'user'
    if (scopeParam !== 'user' && scopeParam !== 'platform') {
      managerWebJson(response, 400, { error: 'INVALID_SCOPE' })
      return true
    }
    if (scopeParam === 'platform') {
      if (!canManagePlatform) {
        managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.settings.platform' })
        return true
      }
      await platformStore.setNamespace('host.branding', { unsetKeys: ['iconId'] })
    } else {
      if (!isValidUserConfigAccountId(principal.accountId)) {
        managerWebJson(response, 400, { error: 'INVALID_ACCOUNT_ID' })
        return true
      }
      const current = await resolveHostBranding({
        engine,
        accountId: principal.accountId,
        ...(teamId ? { teamId } : {}),
        canManagePlatform,
      })
      if (current.locked.iconId) {
        managerWebJson(response, 403, {
          error: 'CONFIG_KEY_LOCKED',
          key: 'iconId',
          message: 'Configuration key "iconId" is locked by platform policy',
        })
        return true
      }
      await userStore.deleteUserKey(principal.accountId, 'host.branding', 'iconId')
    }
    const updated = await resolveHostBranding({
      engine,
      accountId: principal.accountId,
      ...(teamId ? { teamId } : {}),
      canManagePlatform,
    })
    managerWebJson(response, 200, updated)
    return true
  }

  // POST /api/branding/icon
  const contentTypeHeader = request.headers['content-type'] ?? ''
  const isJsonUpload = contentTypeHeader.toLowerCase().startsWith('application/json')
  let scopeParam = url.searchParams.get('scope')?.trim() || 'user'
  let iconBytes: Buffer
  let declaredContentType: string | undefined

  if (isJsonUpload) {
    const rawBody = await readBoundedBody(request, MAX_JSON_UPLOAD_BYTES)
    if (rawBody === 'TOO_LARGE') {
      managerWebJson(response, 413, { error: 'ICON_TOO_LARGE', message: 'Icon upload exceeds maximum allowed size' })
      return true
    }
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = managerWebObject(JSON.parse(rawBody.toString('utf8')) as unknown)
    } catch {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    if (!parsed || typeof parsed.dataBase64 !== 'string' || parsed.dataBase64.length === 0) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: 'Missing dataBase64 icon payload' })
      return true
    }
    if (typeof parsed.scope === 'string' && parsed.scope.trim().length > 0) {
      scopeParam = parsed.scope.trim()
    }
    declaredContentType = typeof parsed.contentType === 'string' ? parsed.contentType : undefined
    iconBytes = Buffer.from(parsed.dataBase64, 'base64')
  } else {
    const rawBody = await readBoundedBody(request, MAX_BRANDING_ICON_BYTES + 1)
    if (rawBody === 'TOO_LARGE') {
      managerWebJson(response, 413, { error: 'ICON_TOO_LARGE', message: 'Icon upload exceeds maximum allowed size' })
      return true
    }
    iconBytes = rawBody
    declaredContentType = contentTypeHeader || undefined
  }

  if (scopeParam !== 'user' && scopeParam !== 'platform') {
    managerWebJson(response, 400, { error: 'INVALID_SCOPE' })
    return true
  }

  if (scopeParam === 'platform') {
    if (!canManagePlatform) {
      managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.settings.platform' })
      return true
    }
    const saved = await iconStore.savePlatformIcon({
      data: iconBytes,
      ...(declaredContentType ? { declaredContentType } : {}),
    })
    if (!saved.ok) {
      managerWebJson(response, saved.status, { error: saved.error, message: saved.message })
      return true
    }
    await platformStore.setNamespace('host.branding', { values: { iconId: saved.iconId } })
    const updated = await resolveHostBranding({
      engine,
      accountId: principal.accountId,
      ...(teamId ? { teamId } : {}),
      canManagePlatform,
    })
    managerWebJson(response, 200, { ...updated, uploadedIconId: saved.iconId })
    return true
  }

  // scope === 'user'
  if (!isValidUserConfigAccountId(principal.accountId)) {
    managerWebJson(response, 400, { error: 'INVALID_ACCOUNT_ID' })
    return true
  }
  const current = await resolveHostBranding({
    engine,
    accountId: principal.accountId,
    ...(teamId ? { teamId } : {}),
    canManagePlatform,
  })
  if (current.locked.iconId) {
    managerWebJson(response, 403, {
      error: 'CONFIG_KEY_LOCKED',
      key: 'iconId',
      message: 'Configuration key "iconId" is locked by platform policy',
    })
    return true
  }

  const saved = await iconStore.saveUserIcon(principal.accountId, {
    data: iconBytes,
    ...(declaredContentType ? { declaredContentType } : {}),
  })
  if (!saved.ok) {
    managerWebJson(response, saved.status, { error: saved.error, message: saved.message })
    return true
  }
  await userStore.setUserValues(principal.accountId, 'host.branding', { iconId: saved.iconId })
  const updated = await resolveHostBranding({
    engine,
    accountId: principal.accountId,
    ...(teamId ? { teamId } : {}),
    canManagePlatform,
  })
  managerWebJson(response, 200, { ...updated, uploadedIconId: saved.iconId })
  return true
}
