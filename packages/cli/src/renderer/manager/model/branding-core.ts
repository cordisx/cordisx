import { useEffect } from 'react'

export type BrandingLayerName = 'default' | 'platform' | 'team' | 'user'
export type BrandingKey = 'appName' | 'iconId'
export type BrandingMutationScope = 'user' | 'platform'

export interface ManagerBrandingValues {
  readonly appName: string
  readonly iconId: string | null
}

export interface ManagerBrandingState {
  readonly synced: boolean
  readonly canManagePlatform: boolean
  readonly effective: ManagerBrandingValues
  readonly provenance: Readonly<Record<BrandingKey, BrandingLayerName>>
  readonly locked: Readonly<Record<BrandingKey, boolean>>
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
}

const BRANDING_ICON_ID_PATTERN = /^[a-f0-9]{16,64}\.(?:png|webp|svg)$/u

export const DEFAULT_MANAGER_BRANDING: ManagerBrandingState = Object.freeze({
  synced: false,
  canManagePlatform: false,
  effective: Object.freeze({
    appName: 'CordisX',
    iconId: null,
  }),
  provenance: Object.freeze({
    appName: 'default',
    iconId: 'default',
  }),
  locked: Object.freeze({
    appName: false,
    iconId: false,
  }),
  lockedKeys: Object.freeze([]),
  layers: Object.freeze({
    default: Object.freeze({ appName: 'CordisX', iconId: null }),
    platform: Object.freeze({}),
    team: Object.freeze({}),
    user: Object.freeze({}),
  }),
  iconUrl: '/pwa-icon-192.png',
  appleTouchIconUrl: '/apple-touch-icon.png',
  builtInFallback: true,
})

const listeners = new Set<() => void>()
let cachedBranding: ManagerBrandingState = DEFAULT_MANAGER_BRANDING
let hydratedWindows = new WeakSet<Window>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

export function getManagerBrandingSnapshot(): ManagerBrandingState {
  return cachedBranding
}

export function subscribeManagerBranding(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetManagerBrandingClientCache(): void {
  cachedBranding = DEFAULT_MANAGER_BRANDING
  hydratedWindows = new WeakSet()
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function normalizeLayerName(value: unknown): BrandingLayerName {
  return value === 'platform' || value === 'team' || value === 'user' ? value : 'default'
}

export function parseManagerBrandingPayload(raw: unknown): ManagerBrandingState {
  const payload = asRecord(raw)
  if (!payload) return DEFAULT_MANAGER_BRANDING
  const effectiveObj = asRecord(payload.effective)
  const rawName = effectiveObj?.appName
  const appName = typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : 'CordisX'
  const rawIconId = effectiveObj?.iconId
  const iconId = typeof rawIconId === 'string' && BRANDING_ICON_ID_PATTERN.test(rawIconId) ? rawIconId : null

  const provenanceObj = asRecord(payload.provenance)
  const lockedObj = asRecord(payload.locked)
  const layersObj = asRecord(payload.layers)

  const iconUrl = typeof payload.iconUrl === 'string' && payload.iconUrl.startsWith('/')
    ? payload.iconUrl
    : iconId
    ? `/api/branding/icon?scope=effective&v=${encodeURIComponent(iconId)}`
    : '/pwa-icon-192.png'
  const appleTouchIconUrl = typeof payload.appleTouchIconUrl === 'string' && payload.appleTouchIconUrl.startsWith('/')
    ? payload.appleTouchIconUrl
    : iconId
    ? `/api/branding/icon?scope=effective&size=180&v=${encodeURIComponent(iconId)}`
    : '/apple-touch-icon.png'

  return Object.freeze({
    synced: true,
    canManagePlatform: payload.canManagePlatform === true,
    effective: Object.freeze({ appName, iconId }),
    provenance: Object.freeze({
      appName: normalizeLayerName(provenanceObj?.appName),
      iconId: normalizeLayerName(provenanceObj?.iconId),
    }),
    locked: Object.freeze({
      appName: lockedObj?.appName === true,
      iconId: lockedObj?.iconId === true,
    }),
    lockedKeys: Array.isArray(payload.lockedKeys)
      ? Object.freeze(payload.lockedKeys.filter((k): k is string => typeof k === 'string'))
      : Object.freeze([]),
    layers: Object.freeze({
      default: Object.freeze({ ...(asRecord(layersObj?.default) ?? { appName: 'CordisX', iconId: null }) }),
      platform: Object.freeze({ ...(asRecord(layersObj?.platform) ?? {}) }),
      team: Object.freeze({ ...(asRecord(layersObj?.team) ?? {}) }),
      user: Object.freeze({ ...(asRecord(layersObj?.user) ?? {}) }),
    }),
    iconUrl,
    appleTouchIconUrl,
    builtInFallback: typeof payload.builtInFallback === 'boolean' ? payload.builtInFallback : iconId === null,
  })
}

function iconMimeForBranding(iconId: string | null): string {
  if (!iconId) return 'image/png'
  if (iconId.endsWith('.svg')) return 'image/svg+xml'
  if (iconId.endsWith('.webp')) return 'image/webp'
  return 'image/png'
}

/** Synchronize browser favicon, apple-touch-icon, web-app title meta, and document.title. */
export function applyDocumentBranding(
  doc: Document | null | undefined,
  branding: Pick<ManagerBrandingState, 'effective' | 'iconUrl' | 'appleTouchIconUrl'>,
): void {
  if (!doc) return
  const appName = branding.effective.appName || 'CordisX'
  if (doc.title !== appName) {
    doc.title = appName
  }
  const head = doc.head
  if (!head) return

  let appTitleMeta = head.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]')
  if (!appTitleMeta) {
    appTitleMeta = doc.createElement('meta')
    appTitleMeta.setAttribute('name', 'apple-mobile-web-app-title')
    head.appendChild(appTitleMeta)
  }
  appTitleMeta.setAttribute('content', appName)

  const iconMime = iconMimeForBranding(branding.effective.iconId)
  let faviconLink = head.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (!faviconLink) {
    faviconLink = doc.createElement('link')
    faviconLink.setAttribute('rel', 'icon')
    head.appendChild(faviconLink)
  }
  faviconLink.setAttribute('type', iconMime)
  if (iconMime === 'image/svg+xml') {
    faviconLink.removeAttribute('sizes')
  } else {
    faviconLink.setAttribute('sizes', '192x192')
  }
  faviconLink.setAttribute('href', branding.iconUrl)

  let appleTouchLink = head.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')
  if (!appleTouchLink) {
    appleTouchLink = doc.createElement('link')
    appleTouchLink.setAttribute('rel', 'apple-touch-icon')
    appleTouchLink.setAttribute('sizes', '180x180')
    head.appendChild(appleTouchLink)
  }
  appleTouchLink.setAttribute('href', branding.appleTouchIconUrl)
}

export function canFetchManagerBranding(win: Window | null | undefined): win is Window {
  if (!win || typeof win.fetch !== 'function') return false
  const protocol = win.location?.protocol
  return protocol === 'http:' || protocol === 'https:'
}

export function commitManagerBranding(next: ManagerBrandingState, win?: Window | null): ManagerBrandingState {
  cachedBranding = next
  applyDocumentBranding(win?.document, next)
  emitChange()
  return next
}

export async function fetchAndApplyManagerBranding(win: Window | null | undefined): Promise<void> {
  if (!canFetchManagerBranding(win)) return
  try {
    const res = await win.fetch('/api/branding', { credentials: 'same-origin' })
    if (!res.ok) return
    const payload = await res.json() as unknown
    commitManagerBranding(parseManagerBrandingPayload(payload), win)
  } catch {
    // Offline or embedded non-web host keeps built-in default branding.
  }
}

export function ensureManagerBrandingHydrated(win: Window | null | undefined): void {
  if (!canFetchManagerBranding(win) || hydratedWindows.has(win)) return
  hydratedWindows.add(win)
  void fetchAndApplyManagerBranding(win)
}

/** Imperatively mount branding head sync on a window; returns an unsubscribe cleanup. */
export function mountManagerBrandingHeadSync(win: Window | null | undefined): () => void {
  if (!win) return () => {}
  ensureManagerBrandingHydrated(win)
  if (cachedBranding.synced) {
    applyDocumentBranding(win.document, cachedBranding)
  }
  return subscribeManagerBranding(() => {
    if (cachedBranding.synced) applyDocumentBranding(win.document, cachedBranding)
  })
}

/** Lightweight read-only head sync hook for eager Manager shell without pulling mutation helpers. */
export function useManagerBrandingHeadSync(win: Window | null | undefined): void {
  useEffect(() => mountManagerBrandingHeadSync(win), [win])
}
