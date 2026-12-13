import { type BrandIconV1, cloneBrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import type { CordisXJsonScalar, CordisXOutletName, CordisXRouteReference } from '../contracts.js'
import type {
  ManagerPluginSnapshot,
  ManagerSettingsNavigationItemSnapshot,
  ManagerSnapshot,
} from '../renderer/manager.js'
import { sortManagerSettingsNavigationItems } from '../renderer/manager-settings-navigation.js'
import type { NavigationPageSnapshot, RouteSnapshot } from '../renderer/navigation.js'

export const SHELL_MANIFEST_ELEMENT_ID = 'cordisx-shell-manifest'
const SESSION_STORAGE_PREFIX = 'cordisx.manager.shell-projection.v1:'
const SESSION_PROFILE_PREFIX = 'cordisx.manager.shell-projection-profile.v1:'

const SAFE_ID = /^[a-z0-9][a-z0-9._:-]{0,160}$/u
const SAFE_LOCAL_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/u
const SAFE_ROUTE_ID = /^[\w@][\w@.:/-]{0,160}$/u
const SAFE_HOST_ICON = /^host:[a-z0-9][a-z0-9._:-]{0,95}$/u
const SAFE_SOURCE_KEY = /^[a-f0-9]{64}$/u
const SAFE_FINGERPRINT = /^sha256:[a-f0-9]{64}$/u
const SAFE_PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const SAFE_GENERATION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const SAFE_PARAM_KEY = /^[a-zA-Z][a-zA-Z\d_]{0,63}$/u
const SAFE_OUTLETS = new Set<CordisXOutletName>([
  'manager.content',
  'manager.settings.content',
  'main',
  'session.content',
  'app',
])
const SAFE_VISUAL_GROUPS = new Set(['resources', 'development', 'collaboration', 'external-accounts', 'other'])
const MAX_NAV_ITEMS = 32
const MAX_ROUTES = 128
const MAX_PAGES = 128
const MAX_PLUGINS = 64

export interface ShellProjectionRoute {
  readonly id: string
  readonly owner: string
  readonly qualifiedId: string
  readonly path: string
  readonly page?: string
  readonly outlet: CordisXOutletName
  readonly title?: string
  readonly authorized: boolean
  readonly valid: boolean
}

export interface ShellProjectionPage {
  readonly id: string
  readonly owner: string
  readonly qualifiedId: string
  readonly title?: string
  readonly icon?: BrandIconV1
  readonly contentInset?: 'standard' | 'none'
}

export interface ShellProjectionPlugin {
  readonly id: string
  readonly navigationSourceKey?: string
}

export interface ShellProjection {
  readonly version: 1
  readonly profileId?: string
  readonly settingsNavigationItems: readonly ManagerSettingsNavigationItemSnapshot[]
  readonly routes: readonly ShellProjectionRoute[]
  readonly pages: readonly ShellProjectionPage[]
  readonly plugins?: readonly ShellProjectionPlugin[]
}

export interface ShellCachePluginUpdate {
  readonly pluginId: string
  readonly moduleGeneration: string
  readonly settingsNavigationItems: readonly Omit<ManagerSettingsNavigationItemSnapshot, 'permissionReview'>[]
  readonly routes: readonly Omit<ShellProjectionRoute, 'authorized'>[]
  readonly pages: readonly ShellProjectionPage[]
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function boundedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
    return undefined
  }
  return value
}

export function parseShellBrandIcon(value: unknown): BrandIconV1 | undefined {
  if (typeof value === 'string') {
    return SAFE_HOST_ICON.test(value) ? value as BrandIconV1 : undefined
  }
  try {
    return cloneBrandIconV1(value)
  } catch {
    return undefined
  }
}

export function parseShellRouteReference(value: unknown): CordisXRouteReference | undefined {
  const object = asObject(value)
  if (!object || typeof object.id !== 'string' || !SAFE_ROUTE_ID.test(object.id)) return undefined
  if (object.params === undefined) return Object.freeze({ id: object.id })
  const rawParams = asObject(object.params)
  if (!rawParams) return undefined
  const keys = Object.keys(rawParams)
  if (keys.length > 20) return undefined
  const params: Record<string, CordisXJsonScalar> = {}
  for (const key of keys) {
    if (!SAFE_PARAM_KEY.test(key)) return undefined
    const raw = rawParams[key]
    if (
      raw !== null
      && typeof raw !== 'boolean'
      && !(typeof raw === 'number' && Number.isFinite(raw))
      && !(typeof raw === 'string' && raw.length <= 1024 && !/[\u0000-\u001f\u007f]/u.test(raw))
    ) return undefined
    params[key] = raw
  }
  return Object.freeze({ id: object.id, params: Object.freeze(params) })
}

export function parseShellNavigationItem(
  value: unknown,
  allowPermissionReview: boolean,
): ManagerSettingsNavigationItemSnapshot | undefined {
  const raw = asObject(value)
  if (!raw) return undefined
  if (typeof raw.id !== 'string' || !SAFE_ID.test(raw.id)) return undefined
  if (typeof raw.owner !== 'string' || !SAFE_LOCAL_ID.test(raw.owner)) return undefined
  if (raw.group !== 'before-settings' && raw.group !== 'after-settings') return undefined
  if (typeof raw.navigationGroup !== 'string' || !SAFE_VISUAL_GROUPS.has(raw.navigationGroup)) return undefined
  if (typeof raw.order !== 'number' || !Number.isFinite(raw.order) || raw.order < -100_000 || raw.order > 100_000) {
    return undefined
  }
  if (typeof raw.disabled !== 'boolean') return undefined
  const title = boundedText(raw.title, 200)
  const description = boundedText(raw.description ?? '', 500)
  const pageTitle = boundedText(raw.pageTitle ?? title, 200)
  const pageDescription = boundedText(raw.pageDescription ?? '', 500)
  if (!title || description === undefined || !pageTitle || pageDescription === undefined) return undefined
  const disabledReason = raw.disabledReason === undefined ? undefined : boundedText(raw.disabledReason, 300)
  if (raw.disabledReason !== undefined && disabledReason === undefined) return undefined
  const icon = parseShellBrandIcon(raw.icon)
  const route = parseShellRouteReference(raw.route)
  if (!icon || !route) return undefined
  if (raw.placement !== undefined && raw.placement !== 'app-rail' && raw.placement !== 'settings') return undefined
  const placement = raw.placement
  const settingsGroup = raw.settingsGroup === undefined ? undefined : boundedText(raw.settingsGroup, 100)
  if (raw.settingsGroup !== undefined && settingsGroup === undefined) return undefined
  let permissionReview: ManagerSettingsNavigationItemSnapshot['permissionReview']
  if (allowPermissionReview && raw.permissionReview !== undefined) {
    const review = asObject(raw.permissionReview)
    if (
      !review
      || review.capability !== 'ui.extension-points.render'
      || typeof review.fingerprint !== 'string'
      || !SAFE_FINGERPRINT.test(review.fingerprint)
    ) return undefined
    permissionReview = Object.freeze({
      capability: 'ui.extension-points.render' as const,
      fingerprint: review.fingerprint,
    })
  }
  return Object.freeze({
    id: raw.id,
    owner: raw.owner,
    group: raw.group,
    navigationGroup: raw.navigationGroup as ManagerSettingsNavigationItemSnapshot['navigationGroup'],
    ...(placement === undefined ? {} : { placement }),
    ...(settingsGroup === undefined ? {} : { settingsGroup }),
    order: raw.order,
    disabled: raw.disabled,
    ...(disabledReason === undefined ? {} : { disabledReason }),
    title,
    description,
    pageTitle,
    pageDescription,
    icon,
    route,
    ...(permissionReview === undefined ? {} : { permissionReview }),
  })
}

export function parseShellRoute(value: unknown): ShellProjectionRoute | undefined {
  const raw = asObject(value)
  if (!raw) return undefined
  if (typeof raw.id !== 'string' || !SAFE_ROUTE_ID.test(raw.id)) return undefined
  if (typeof raw.owner !== 'string' || !SAFE_LOCAL_ID.test(raw.owner)) return undefined
  if (typeof raw.qualifiedId !== 'string' || !SAFE_ID.test(raw.qualifiedId)) return undefined
  const routePath = boundedText(raw.path, 512)
  if (!routePath || !routePath.startsWith('/')) return undefined
  if (typeof raw.outlet !== 'string' || !SAFE_OUTLETS.has(raw.outlet as CordisXOutletName)) return undefined
  const page = raw.page === undefined ? undefined : boundedText(raw.page, 160)
  if (raw.page !== undefined && !page) return undefined
  const title = raw.title === undefined ? undefined : boundedText(raw.title, 200)
  if (raw.title !== undefined && title === undefined) return undefined
  const authorized = raw.authorized === true
  const valid = raw.valid !== false
  return Object.freeze({
    id: raw.id,
    owner: raw.owner,
    qualifiedId: raw.qualifiedId,
    path: routePath,
    ...(page === undefined ? {} : { page }),
    outlet: raw.outlet as CordisXOutletName,
    ...(title === undefined ? {} : { title }),
    authorized,
    valid,
  })
}

export function parseShellPage(value: unknown): ShellProjectionPage | undefined {
  const raw = asObject(value)
  if (!raw) return undefined
  if (typeof raw.id !== 'string' || !SAFE_ROUTE_ID.test(raw.id)) return undefined
  if (typeof raw.owner !== 'string' || !SAFE_LOCAL_ID.test(raw.owner)) return undefined
  if (typeof raw.qualifiedId !== 'string' || !SAFE_ID.test(raw.qualifiedId)) return undefined
  const title = raw.title === undefined ? undefined : boundedText(raw.title, 200)
  if (raw.title !== undefined && title === undefined) return undefined
  const icon = raw.icon === undefined ? undefined : parseShellBrandIcon(raw.icon)
  if (raw.icon !== undefined && icon === undefined) return undefined
  const contentInset = raw.contentInset === undefined
    ? undefined
    : raw.contentInset === 'standard' || raw.contentInset === 'none'
    ? raw.contentInset
    : undefined
  if (raw.contentInset !== undefined && contentInset === undefined) return undefined
  return Object.freeze({
    id: raw.id,
    owner: raw.owner,
    qualifiedId: raw.qualifiedId,
    ...(title === undefined ? {} : { title }),
    ...(icon === undefined ? {} : { icon }),
    ...(contentInset === undefined ? {} : { contentInset }),
  })
}

export function parseShellProjection(value: unknown): ShellProjection | undefined {
  const raw = asObject(value)
  if (!raw || raw.version !== 1) return undefined
  if (!Array.isArray(raw.settingsNavigationItems) || raw.settingsNavigationItems.length > MAX_NAV_ITEMS) {
    return undefined
  }
  if (!Array.isArray(raw.routes) || raw.routes.length > MAX_ROUTES) return undefined
  if (!Array.isArray(raw.pages) || raw.pages.length > MAX_PAGES) return undefined
  let profileId: string | undefined
  if (raw.profileId !== undefined) {
    if (typeof raw.profileId !== 'string' || !SAFE_PROFILE_ID.test(raw.profileId)) return undefined
    profileId = raw.profileId
  }
  const settingsNavigationItems: ManagerSettingsNavigationItemSnapshot[] = []
  for (const entry of raw.settingsNavigationItems) {
    const parsed = parseShellNavigationItem(entry, true)
    if (parsed) settingsNavigationItems.push(parsed)
  }
  const routes: ShellProjectionRoute[] = []
  for (const entry of raw.routes) {
    const parsed = parseShellRoute(entry)
    if (parsed) routes.push(parsed)
  }
  const pages: ShellProjectionPage[] = []
  for (const entry of raw.pages) {
    const parsed = parseShellPage(entry)
    if (parsed) pages.push(parsed)
  }
  let plugins: ShellProjectionPlugin[] | undefined
  if (raw.plugins !== undefined) {
    if (!Array.isArray(raw.plugins) || raw.plugins.length > MAX_PLUGINS) return undefined
    plugins = []
    for (const entry of raw.plugins) {
      const plugin = asObject(entry)
      if (!plugin || typeof plugin.id !== 'string' || !SAFE_LOCAL_ID.test(plugin.id)) continue
      const key = plugin.navigationSourceKey
      if (key !== undefined && (typeof key !== 'string' || !SAFE_SOURCE_KEY.test(key))) continue
      plugins.push(Object.freeze({
        id: plugin.id,
        ...(key === undefined ? {} : { navigationSourceKey: key }),
      }))
    }
  }
  return Object.freeze({
    version: 1 as const,
    ...(profileId === undefined ? {} : { profileId }),
    settingsNavigationItems: sortManagerSettingsNavigationItems(settingsNavigationItems),
    routes: Object.freeze(routes),
    pages: Object.freeze(pages),
    ...(plugins === undefined ? {} : { plugins: Object.freeze(plugins) }),
  })
}

export function isShellProjectionEmpty(projection: ShellProjection | undefined): boolean {
  return projection === undefined
    || (projection.settingsNavigationItems.length === 0
      && projection.routes.length === 0
      && projection.pages.length === 0)
}

/** Read a CSP-safe `<script id="cordisx-shell-manifest" type="application/json">` block from the document. */
export function readDocumentShellProjection(document: Document): ShellProjection | undefined {
  const element = document.getElementById(SHELL_MANIFEST_ELEMENT_ID)
  if (!element || element.tagName.toLowerCase() !== 'script') return undefined
  if (element.getAttribute('type') !== 'application/json') return undefined
  const text = element.textContent?.trim()
  if (!text || text.length > 256 * 1024) return undefined
  try {
    return parseShellProjection(JSON.parse(text) as unknown)
  } catch {
    return undefined
  }
}

/** Read non-sensitive cached rail metadata from tab-scoped sessionStorage keyed by origin & profile. */
export function readSessionShellProjection(
  storage: Storage | undefined,
  origin: string | undefined,
  profileId?: string,
): ShellProjection | undefined {
  if (!storage || !origin) return undefined
  try {
    const resolvedProfile = profileId ?? storage.getItem(`${SESSION_PROFILE_PREFIX}${origin}`) ?? undefined
    if (!resolvedProfile || !SAFE_PROFILE_ID.test(resolvedProfile)) return undefined
    const raw = storage.getItem(`${SESSION_STORAGE_PREFIX}${origin}:${resolvedProfile}`)
    if (!raw || raw.length > 256 * 1024) return undefined
    const parsed = parseShellProjection(JSON.parse(raw) as unknown)
    if (!parsed) return undefined
    if (parsed.profileId !== undefined && parsed.profileId !== resolvedProfile) return undefined
    return parsed
  } catch {
    return undefined
  }
}

export function writeSessionShellProjection(
  storage: Storage | undefined,
  origin: string | undefined,
  profileId: string,
  projection: ShellProjection,
): void {
  if (!storage || !origin || !SAFE_PROFILE_ID.test(profileId)) return
  try {
    const tagged: ShellProjection = { ...projection, profileId }
    storage.setItem(`${SESSION_PROFILE_PREFIX}${origin}`, profileId)
    storage.setItem(`${SESSION_STORAGE_PREFIX}${origin}:${profileId}`, JSON.stringify(tagged))
  } catch { /* sessionStorage may be unavailable or full */ }
}

export function clearSessionShellProjection(
  storage: Storage | undefined,
  origin: string | undefined,
): void {
  if (!storage || !origin) return
  try {
    const profileKey = `${SESSION_PROFILE_PREFIX}${origin}`
    const profileId = storage.getItem(profileKey)
    if (profileId) storage.removeItem(`${SESSION_STORAGE_PREFIX}${origin}:${profileId}`)
    storage.removeItem(profileKey)
  } catch { /* sessionStorage may be unavailable */ }
}

function shellRouteToSnapshot(route: ShellProjectionRoute): RouteSnapshot {
  return Object.freeze({
    owner: route.owner,
    id: route.id,
    qualifiedId: route.qualifiedId,
    definition: Object.freeze({
      id: route.id,
      path: route.path,
      page: route.page ?? route.id,
      outlet: route.outlet,
    }),
    productMetadata: Object.freeze({
      ...(route.title === undefined ? {} : { title: route.title }),
      diagnostics: Object.freeze([]),
    }),
    valid: route.valid,
    authorized: route.authorized,
    pointPolicy: route.authorized ? 'allow' : 'inherit',
    effectivePointPolicy: route.authorized ? 'allow' : 'deny',
  })
}

function shellPageToSnapshot(page: ShellProjectionPage): NavigationPageSnapshot {
  return Object.freeze({
    owner: page.owner,
    id: page.id,
    qualifiedId: page.qualifiedId,
    metadata: Object.freeze({
      id: page.id,
      title: Object.freeze({ key: page.id, fallback: page.title ?? page.id }),
      ...(page.icon === undefined ? {} : { icon: page.icon }),
      ...(page.contentInset === undefined ? {} : { contentInset: page.contentInset }),
    }),
    productMetadata: Object.freeze({
      ...(page.title === undefined ? {} : { title: page.title }),
      diagnostics: Object.freeze([]),
    }),
  })
}

function shellPluginToSnapshot(plugin: ShellProjectionPlugin): ManagerPluginSnapshot {
  return Object.freeze({
    id: plugin.id,
    source: '',
    name: plugin.id,
    ...(plugin.navigationSourceKey === undefined ? {} : { navigationSourceKey: plugin.navigationSourceKey }),
    inject: Object.freeze([]),
    config: undefined,
    configuration: Object.freeze({
      namespace: plugin.id,
      schemaKind: 'none' as const,
      applies: 'live' as const,
      writable: false,
      revision: 0,
      lastGoodRevision: 0,
      value: undefined,
      fields: Object.freeze([]),
      secrets: Object.freeze([]),
    }),
    status: 'active' as const,
  })
}

/** Merge a non-secret ShellProjection into the unprivileged StartingManager snapshot. */
export function applyShellProjectionToSnapshot(
  base: ManagerSnapshot,
  projection: ShellProjection | undefined,
): ManagerSnapshot {
  if (!projection) return base
  return {
    ...base,
    plugins: (projection.plugins ?? []).map(shellPluginToSnapshot),
    settingsNavigationItems: projection.settingsNavigationItems,
    navigation: {
      routes: projection.routes.map(shellRouteToSnapshot),
      pages: projection.pages.map(shellPageToSnapshot),
      outlets: base.navigation.outlets,
    },
  }
}

/** Project non-sensitive shell metadata from a live runtime ManagerSnapshot for caching. */
export function extractShellProjectionFromSnapshot(
  snapshot: ManagerSnapshot,
  profileId?: string,
): ShellProjection {
  const settingsNavigationItems = sortManagerSettingsNavigationItems(snapshot.settingsNavigationItems ?? [])
  const routes: ShellProjectionRoute[] = []
  for (const route of snapshot.navigation.routes) {
    if (route.definition.outlet !== 'manager.content') continue
    routes.push(Object.freeze({
      id: route.id,
      owner: route.owner,
      qualifiedId: route.qualifiedId,
      path: route.definition.path,
      page: route.definition.page,
      outlet: route.definition.outlet,
      ...(route.productMetadata.title === undefined ? {} : { title: route.productMetadata.title }),
      authorized: route.authorized,
      valid: route.valid,
    }))
    if (routes.length >= MAX_ROUTES) break
  }
  const pages: ShellProjectionPage[] = []
  for (const page of snapshot.navigation.pages) {
    pages.push(Object.freeze({
      id: page.id,
      owner: page.owner,
      qualifiedId: page.qualifiedId,
      ...(page.productMetadata.title === undefined ? {} : { title: page.productMetadata.title }),
      ...(page.metadata.icon === undefined ? {} : { icon: page.metadata.icon }),
      ...(page.metadata.contentInset === undefined ? {} : { contentInset: page.metadata.contentInset }),
    }))
    if (pages.length >= MAX_PAGES) break
  }
  const relevantOwners = new Set<string>([
    ...settingsNavigationItems.map(item => item.owner),
    ...routes.map(route => route.owner),
  ])
  const plugins: ShellProjectionPlugin[] = []
  for (const plugin of snapshot.plugins) {
    if (!relevantOwners.has(plugin.id)) continue
    plugins.push(Object.freeze({
      id: plugin.id,
      ...(plugin.navigationSourceKey === undefined ? {} : { navigationSourceKey: plugin.navigationSourceKey }),
    }))
    if (plugins.length >= MAX_PLUGINS) break
  }
  return Object.freeze({
    version: 1 as const,
    ...(profileId === undefined ? {} : { profileId }),
    settingsNavigationItems,
    routes: Object.freeze(routes),
    pages: Object.freeze(pages),
    plugins: Object.freeze(plugins),
  })
}

/** Build per-(pluginId, moduleGeneration) updates for the Host-persisted shell cache (never trusting client permissions). */
export function extractShellCacheUpdates(
  snapshot: ManagerSnapshot,
  generations: ReadonlyMap<string, string>,
): readonly ShellCachePluginUpdate[] {
  const byOwner = new Map<string, {
    nav: Omit<ManagerSettingsNavigationItemSnapshot, 'permissionReview'>[]
    routes: Omit<ShellProjectionRoute, 'authorized'>[]
    pages: ShellProjectionPage[]
  }>()
  const ensure = (owner: string) => {
    let bucket = byOwner.get(owner)
    if (!bucket) {
      bucket = { nav: [], routes: [], pages: [] }
      byOwner.set(owner, bucket)
    }
    return bucket
  }
  for (const item of snapshot.settingsNavigationItems ?? []) {
    if (!generations.has(item.owner)) continue
    const { permissionReview: _stripped, ...rest } = item
    void _stripped
    ensure(item.owner).nav.push(rest)
  }
  for (const route of snapshot.navigation.routes) {
    if (route.definition.outlet !== 'manager.content' || !generations.has(route.owner)) continue
    ensure(route.owner).routes.push({
      id: route.id,
      owner: route.owner,
      qualifiedId: route.qualifiedId,
      path: route.definition.path,
      page: route.definition.page,
      outlet: route.definition.outlet,
      ...(route.productMetadata.title === undefined ? {} : { title: route.productMetadata.title }),
      valid: route.valid,
    })
  }
  for (const page of snapshot.navigation.pages) {
    if (!generations.has(page.owner)) continue
    ensure(page.owner).pages.push({
      id: page.id,
      owner: page.owner,
      qualifiedId: page.qualifiedId,
      ...(page.productMetadata.title === undefined ? {} : { title: page.productMetadata.title }),
      ...(page.metadata.icon === undefined ? {} : { icon: page.metadata.icon }),
      ...(page.metadata.contentInset === undefined ? {} : { contentInset: page.metadata.contentInset }),
    })
  }
  const updates: ShellCachePluginUpdate[] = []
  for (const [pluginId, bucket] of byOwner) {
    const moduleGeneration = generations.get(pluginId)
    if (!moduleGeneration || !SAFE_LOCAL_ID.test(pluginId) || !SAFE_GENERATION.test(moduleGeneration)) continue
    if (bucket.nav.length === 0 && bucket.routes.length === 0 && bucket.pages.length === 0) continue
    updates.push(Object.freeze({
      pluginId,
      moduleGeneration,
      settingsNavigationItems: Object.freeze(bucket.nav),
      routes: Object.freeze(bucket.routes),
      pages: Object.freeze(bucket.pages),
    }))
  }
  return Object.freeze(updates)
}

/** Sync live runtime nav/routes to tab sessionStorage and Host-persisted shell cache (best-effort). */
export function attachStandaloneShellCacheSync(input: {
  readonly runtime: {
    readonly snapshot?: () => ManagerSnapshot
    readonly subscribe?: (listener: () => void) => () => void
    readonly activePluginGeneration: () => {
      readonly plugins: readonly { readonly id: string; readonly enabled: boolean; readonly moduleGeneration: string }[]
    }
  }
  readonly storage: Storage | undefined
  readonly origin: string
  readonly profileId: string
  readonly postUpdates: (updates: readonly ShellCachePluginUpdate[]) => Promise<void>
}): () => void {
  if (typeof input.runtime.snapshot !== 'function') return () => {}
  let disposed = false
  let lastSessionPayload = ''
  let lastHostPayload = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = () => {
    if (disposed) return
    try {
      const snapshot = input.runtime.snapshot!()
      const projection = extractShellProjectionFromSnapshot(snapshot, input.profileId)
      const sessionPayload = JSON.stringify(projection)
      if (sessionPayload !== lastSessionPayload) {
        lastSessionPayload = sessionPayload
        writeSessionShellProjection(input.storage, input.origin, input.profileId, projection)
      }
      const active = input.runtime.activePluginGeneration()
      const generations = new Map<string, string>()
      for (const plugin of active.plugins) {
        if (plugin.enabled) generations.set(plugin.id, plugin.moduleGeneration)
      }
      const updates = extractShellCacheUpdates(snapshot, generations)
      if (updates.length > 0) {
        const hostPayload = JSON.stringify(updates)
        if (hostPayload !== lastHostPayload) {
          lastHostPayload = hostPayload
          void input.postUpdates(updates).catch(() => undefined)
        }
      }
    } catch { /* Best-effort warm-boot cache sync must never disrupt live runtime. */ }
  }
  flush()
  const unsubscribe = typeof input.runtime.subscribe === 'function'
    ? input.runtime.subscribe(() => {
      if (disposed || timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        flush()
      }, 150)
    })
    : undefined
  return () => {
    disposed = true
    if (timer !== undefined) clearTimeout(timer)
    unsubscribe?.()
  }
}
