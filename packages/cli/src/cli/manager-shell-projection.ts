import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { BrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import { CORDISX_CAPABILITY_CATALOG_VERSION } from '../capability-risk-catalog.js'
import type { CordisXOutletName } from '../contracts.js'
import { loadServicePermissionPolicies } from '../launcher/permission-rpc.js'
import { normalizePluginActivation } from '../launcher/plugin-activation.js'
import { separatedPackage } from '../launcher/plugin-package-storage.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V3, type CordisXPermissionPolicyRecordV3 } from '../permission-contracts.js'
import { domPermissionAuthorizationKeyV3, permissionRecordKeyV3 } from '../permission-model-v3.js'
import { type CordisXPersistedPermissionPolicyRecord, isPermissionPolicyRecordV3 } from '../permission-persistence.js'
import type { ManagerSettingsNavigationItemSnapshot } from '../renderer/manager.js'
import { sortManagerSettingsNavigationItems } from '../renderer/manager-settings-navigation.js'
import { managerRouteSource } from './manager-route-source.js'
import {
  isShellProjectionEmpty,
  parseShellBrandIcon,
  parseShellNavigationItem,
  parseShellPage,
  parseShellRoute,
  parseShellRouteReference,
  SHELL_MANIFEST_ELEMENT_ID,
  type ShellCachePluginUpdate,
  type ShellProjection,
  type ShellProjectionPage,
  type ShellProjectionPlugin,
  type ShellProjectionRoute,
} from '../independent-manager/shell-projection-contract.js'

const DIGEST_PATTERN = /^sha256:([a-f0-9]{64})$/u
const LOCAL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,95}$/u
const GENERATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const SAFE_OUTLETS = new Set<CordisXOutletName>([
  'manager.content',
  'manager.settings.content',
  'main',
  'session.content',
  'app',
])
const SAFE_VISUAL_GROUPS = new Set(['resources', 'development', 'collaboration', 'external-accounts', 'other'])
const MAX_CACHE_ENTRIES = 64

interface PersistedShellCacheEntry {
  readonly pluginId: string
  readonly moduleGeneration: string
  readonly settingsNavigationItems: readonly Omit<ManagerSettingsNavigationItemSnapshot, 'permissionReview'>[]
  readonly routes: readonly Omit<ShellProjectionRoute, 'authorized'>[]
  readonly pages: readonly ShellProjectionPage[]
}

interface PersistedShellCacheFile {
  readonly version: 1
  readonly entries: Readonly<Record<string, PersistedShellCacheEntry>>
}

interface PluginPackageShellMetadata {
  readonly identitySource: string
  readonly declaredRenderPoints?: ReadonlySet<string>
  readonly v17Contributions?: Record<string, unknown>
}

export type ShellPermissionEvaluation =
  | { readonly state: 'authorized' }
  | {
    readonly state: 'review'
    readonly permissionReview: Readonly<{
      readonly capability: 'ui.extension-points.render'
      readonly fingerprint: string
    }>
  }
  | { readonly state: 'denied' }

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function shellCachePath(homeDir: string, profileId: string): string {
  return path.join(homeDir, 'state', 'profiles', profileId, 'manager-shell-projection-cache.json')
}

function activeActivationPath(homeDir: string, profileId: string): string {
  return path.join(homeDir, 'state', 'profiles', profileId, 'plugins', 'active.json')
}

/** Parse primary browser locale from Accept-Language, defaulting to zh-CN (matching manager-standalone.html). */
export function resolveShellRequestLocale(acceptLanguage: string | string[] | undefined): string {
  const header = Array.isArray(acceptLanguage) ? acceptLanguage[0] : acceptLanguage
  if (typeof header !== 'string' || header.trim() === '') return 'zh-CN'
  const first = header.split(',')[0]?.split(';')[0]?.trim()
  if (!first || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(first)) return 'zh-CN'
  return first
}

/** Resolve a v17 PluginManifestLocalizedStringV17 (`string | Record<locale, string>`) for a target locale. */
export function resolveManifestLocalizedString(value: unknown, locale: string): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 && trimmed.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(trimmed)
      ? trimmed
      : undefined
  }
  const map = asObject(value)
  if (!map) return undefined
  const entries = Object.entries(map).filter(([, text]) =>
    typeof text === 'string' && text.trim().length > 0 && text.trim().length <= 200
    && !/[\u0000-\u001f\u007f]/u.test(text)
  ) as [string, string][]
  if (entries.length === 0) return undefined
  const normalizedTarget = locale.toLowerCase()
  const exact = entries.find(([key]) => key.toLowerCase() === normalizedTarget)
  if (exact) return exact[1].trim()
  const baseLang = normalizedTarget.split('-')[0]!
  const langMatch = entries.find(([key]) =>
    key.toLowerCase() === baseLang || key.toLowerCase().startsWith(`${baseLang}-`)
  )
  if (langMatch) return langMatch[1].trim()
  const zhFallback = baseLang === 'zh' ? entries.find(([key]) => key.toLowerCase() === 'zh-cn') : undefined
  if (zhFallback) return zhFallback[1].trim()
  const enFallback = entries.find(([key]) => key.toLowerCase() === 'en' || key.toLowerCase().startsWith('en-'))
  if (enFallback) return enFallback[1].trim()
  return entries[0]![1].trim()
}

function domPolicyLookupKey(profileId: string, source: string, pluginId: string, pointId: string) {
  const key = domPermissionAuthorizationKeyV3({
    profileId,
    identity: { source, pluginId },
    pointId,
    catalogVersion: CORDISX_CAPABILITY_CATALOG_VERSION,
  })
  const recordKey = permissionRecordKeyV3({
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V3,
    schemaVersion: 3,
    key,
    policy: 'ask',
  })
  return { key, recordKey }
}

/**
 * Fail-closed Host pre-evaluation of `ui.extension-points.render` policies for
 * `manager.settings.navigation-items` and `manager.content`.
 */
export function evaluateShellPermissionState(input: {
  readonly profileId: string
  readonly pluginId: string
  readonly identitySource: string
  readonly declaredRenderPoints?: ReadonlySet<string>
  readonly policies: readonly CordisXPersistedPermissionPolicyRecord[]
}): ShellPermissionEvaluation {
  const { profileId, pluginId, identitySource, declaredRenderPoints, policies } = input
  if (
    declaredRenderPoints !== undefined
    && (!declaredRenderPoints.has('manager.settings.navigation-items') || !declaredRenderPoints.has('manager.content'))
  ) {
    return { state: 'denied' }
  }
  const v3ByKey = new Map<string, CordisXPermissionPolicyRecordV3>()
  for (const record of policies) {
    if (!isPermissionPolicyRecordV3(record)) continue
    v3ByKey.set(permissionRecordKeyV3(record), record)
  }
  const navTarget = domPolicyLookupKey(profileId, identitySource, pluginId, 'manager.settings.navigation-items')
  const contentTarget = domPolicyLookupKey(profileId, identitySource, pluginId, 'manager.content')
  const navPolicy = v3ByKey.get(navTarget.recordKey)?.policy
  const contentPolicy = v3ByKey.get(contentTarget.recordKey)?.policy
  if (navPolicy === 'deny-persistent' || contentPolicy === 'deny-persistent') {
    return { state: 'denied' }
  }
  if (navPolicy === 'allow-persistent' && contentPolicy === 'allow-persistent') {
    return { state: 'authorized' }
  }
  const pendingKey = navPolicy !== 'allow-persistent' ? navTarget.key : contentTarget.key
  return {
    state: 'review',
    permissionReview: Object.freeze({
      capability: 'ui.extension-points.render' as const,
      fingerprint: pendingKey.securityFingerprint,
    }),
  }
}

function extractDeclaredRenderPoints(runtimeManifest: Record<string, unknown>): ReadonlySet<string> {
  const points = new Set<string>()
  const capabilities = runtimeManifest.capabilities
  if (!Array.isArray(capabilities)) return points
  for (const capability of capabilities) {
    const cap = asObject(capability)
    if (!cap || cap.name !== 'ui.extension-points.render') continue
    const scope = asObject(cap.scope)
    if (!scope || !Array.isArray(scope.extensionPoints)) continue
    for (const point of scope.extensionPoints) {
      if (typeof point === 'string') points.add(point)
    }
  }
  return points
}

async function readStagedPackageShellMetadata(
  homeDir: string,
  digest: `sha256:${string}`,
): Promise<PluginPackageShellMetadata | undefined> {
  const match = DIGEST_PATTERN.exec(digest)
  if (!match?.[1]) return undefined
  const hex = match[1]
  const directory = path.join(homeDir, 'packages', 'sha256', hex)
  try {
    const manifestText = await readFile(path.join(directory, 'manifest.json'), 'utf8')
    const parsed = JSON.parse(manifestText) as unknown
    if (separatedPackage(parsed)) {
      const runtimeBytes = await readFile(path.join(directory, 'runtime-manifest.json'))
      const actualDigest = `sha256:${createHash('sha256').update(runtimeBytes).digest('hex')}`
      const expectedDigest = parsed.contract === 'cordisx.launcher-staged-package/v2'
        ? parsed.package.runtimeManifest.digest
        : parsed.runtimeObject.storedDigest
      if (
        parsed.contract !== 'cordisx.launcher-staged-package/v2'
        && parsed.runtimeObject.sourceDigest !== parsed.package.runtimeManifest.digest
      ) return undefined
      if (actualDigest !== expectedDigest) return undefined
      const runtimeManifest = asObject(JSON.parse(runtimeBytes.toString('utf8')) as unknown)
      if (!runtimeManifest) return undefined
      const canonicalSource = typeof parsed.package.canonicalSource === 'string'
        ? parsed.package.canonicalSource
        : undefined
      const identitySource = canonicalSource ?? `file:///cordisx-store/sha256/${hex}/entry.js`
      const contributions = runtimeManifest.schemaVersion === 17 ? asObject(runtimeManifest.contributions) : undefined
      return {
        identitySource,
        declaredRenderPoints: extractDeclaredRenderPoints(runtimeManifest),
        ...(contributions === undefined ? {} : { v17Contributions: contributions }),
      }
    }
    const rawPackage = asObject(parsed)
    if (!rawPackage) return undefined
    const canonicalSource = typeof rawPackage.canonicalSource === 'string' ? rawPackage.canonicalSource : undefined
    const identitySource = canonicalSource ?? `file:///cordisx-store/sha256/${hex}/entry.js`
    const runtimeManifest = asObject(rawPackage.runtimeManifest)
    if (!runtimeManifest) return { identitySource }
    const contributions = runtimeManifest.schemaVersion === 17 ? asObject(runtimeManifest.contributions) : undefined
    return {
      identitySource,
      declaredRenderPoints: extractDeclaredRenderPoints(runtimeManifest),
      ...(contributions === undefined ? {} : { v17Contributions: contributions }),
    }
  } catch {
    return undefined
  }
}

/** Project static v17 manifest `contributions` (`managerNavigation`, `routes`) into shell descriptors. */
export function projectV17ManifestContributions(input: {
  readonly pluginId: string
  readonly contributions: Record<string, unknown>
  readonly locale: string
}): {
  readonly settingsNavigationItems: readonly Omit<ManagerSettingsNavigationItemSnapshot, 'permissionReview'>[]
  readonly routes: readonly Omit<ShellProjectionRoute, 'authorized'>[]
  readonly pages: readonly ShellProjectionPage[]
} {
  const { pluginId, contributions, locale } = input
  const routes: Omit<ShellProjectionRoute, 'authorized'>[] = []
  const routeById = new Map<string, Omit<ShellProjectionRoute, 'authorized'>>()
  if (Array.isArray(contributions.routes)) {
    for (const raw of contributions.routes.slice(0, 128)) {
      const entry = asObject(raw)
      if (!entry || typeof entry.id !== 'string' || !LOCAL_ID_PATTERN.test(entry.id)) continue
      if (typeof entry.path !== 'string' || !entry.path.startsWith('/') || entry.path.length > 512) continue
      const outlet = entry.outlet === undefined ? 'manager.content' : entry.outlet
      if (typeof outlet !== 'string' || !SAFE_OUTLETS.has(outlet as CordisXOutletName)) continue
      const page = typeof entry.page === 'string' && LOCAL_ID_PATTERN.test(entry.page) ? entry.page : undefined
      const title = entry.title === undefined ? undefined : resolveManifestLocalizedString(entry.title, locale)
      const projected: Omit<ShellProjectionRoute, 'authorized'> = Object.freeze({
        id: entry.id,
        owner: pluginId,
        qualifiedId: `${pluginId}:${entry.id}`,
        path: entry.path,
        ...(page === undefined ? {} : { page }),
        outlet: outlet as CordisXOutletName,
        ...(title === undefined ? {} : { title }),
        valid: true,
      })
      routes.push(projected)
      routeById.set(entry.id, projected)
    }
  }
  const settingsNavigationItems: Omit<ManagerSettingsNavigationItemSnapshot, 'permissionReview'>[] = []
  const pagesById = new Map<string, ShellProjectionPage>()
  if (Array.isArray(contributions.managerNavigation)) {
    for (const raw of contributions.managerNavigation.slice(0, 32)) {
      const entry = asObject(raw)
      if (!entry || typeof entry.id !== 'string' || !LOCAL_ID_PATTERN.test(entry.id)) continue
      const routeRef = parseShellRouteReference(entry.route)
      if (!routeRef) continue
      const title = resolveManifestLocalizedString(entry.title, locale)
      if (!title) continue
      const pageTitle = entry.pageTitle === undefined
        ? title
        : resolveManifestLocalizedString(entry.pageTitle, locale) ?? title
      const group = entry.group === 'before-settings' ? 'before-settings' : 'after-settings'
      const navigationGroup = typeof entry.navigationGroup === 'string' && SAFE_VISUAL_GROUPS.has(entry.navigationGroup)
        ? entry.navigationGroup as ManagerSettingsNavigationItemSnapshot['navigationGroup']
        : 'other'
      const order = typeof entry.order === 'number' && Number.isInteger(entry.order)
          && entry.order >= -100_000 && entry.order <= 100_000
        ? entry.order
        : 0
      const icon: BrandIconV1 = parseShellBrandIcon(entry.icon) ?? 'host:plugins'
      const contentInset = entry.contentInset === 'none' || entry.contentInset === 'standard'
        ? entry.contentInset
        : undefined
      const placement = entry.placement === 'settings' || entry.placement === 'app-rail'
        ? entry.placement
        : undefined
      const settingsGroup = entry.settingsGroup === undefined
        ? undefined
        : resolveManifestLocalizedString(entry.settingsGroup, locale)
      settingsNavigationItems.push(Object.freeze({
        id: `${pluginId}:${entry.id}`,
        owner: pluginId,
        group,
        navigationGroup,
        ...(placement === undefined ? {} : { placement }),
        ...(settingsGroup === undefined ? {} : { settingsGroup }),
        order,
        disabled: false,
        title,
        description: '',
        pageTitle,
        pageDescription: '',
        icon,
        route: routeRef,
      }))
      const linkedRoute = routeById.get(routeRef.id)
      const pageId = linkedRoute?.page ?? routeRef.id
      if (!pagesById.has(pageId)) {
        pagesById.set(
          pageId,
          Object.freeze({
            id: pageId,
            owner: pluginId,
            qualifiedId: `${pluginId}:${pageId}`,
            title: pageTitle,
            icon,
            ...(contentInset === undefined ? {} : { contentInset }),
          }),
        )
      }
    }
  }
  for (const route of routes) {
    const pageId = route.page ?? route.id
    if (!pagesById.has(pageId)) {
      pagesById.set(
        pageId,
        Object.freeze({
          id: pageId,
          owner: pluginId,
          qualifiedId: `${pluginId}:${pageId}`,
          ...(route.title === undefined ? {} : { title: route.title }),
        }),
      )
    }
  }
  return {
    settingsNavigationItems: Object.freeze(settingsNavigationItems),
    routes: Object.freeze(routes),
    pages: Object.freeze([...pagesById.values()]),
  }
}

async function readShellCacheFile(homeDir: string, profileId: string): Promise<Map<string, PersistedShellCacheEntry>> {
  const result = new Map<string, PersistedShellCacheEntry>()
  const filePath = shellCachePath(homeDir, profileId)
  try {
    const info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256 * 1024) return result
    const parsed = asObject(JSON.parse(await readFile(filePath, 'utf8')) as unknown)
    if (!parsed || parsed.version !== 1) return result
    const rawEntries = asObject(parsed.entries)
    if (!rawEntries) return result
    for (const [key, value] of Object.entries(rawEntries)) {
      if (result.size >= MAX_CACHE_ENTRIES) break
      const entry = asObject(value)
      if (!entry) continue
      if (typeof entry.pluginId !== 'string' || !LOCAL_ID_PATTERN.test(entry.pluginId) || entry.pluginId !== key) {
        continue
      }
      if (typeof entry.moduleGeneration !== 'string' || !GENERATION_PATTERN.test(entry.moduleGeneration)) continue
      if (
        !Array.isArray(entry.settingsNavigationItems) || !Array.isArray(entry.routes) || !Array.isArray(entry.pages)
      ) {
        continue
      }
      const nav: Omit<ManagerSettingsNavigationItemSnapshot, 'permissionReview'>[] = []
      for (const item of entry.settingsNavigationItems.slice(0, 32)) {
        const parsedItem = parseShellNavigationItem(item, false)
        if (parsedItem && parsedItem.owner === entry.pluginId) nav.push(parsedItem)
      }
      const routes: Omit<ShellProjectionRoute, 'authorized'>[] = []
      for (const route of entry.routes.slice(0, 128)) {
        const parsedRoute = parseShellRoute({ ...asObject(route), authorized: false })
        if (parsedRoute && parsedRoute.owner === entry.pluginId) {
          const { authorized: _ignored, ...rest } = parsedRoute
          void _ignored
          routes.push(rest)
        }
      }
      const pages: ShellProjectionPage[] = []
      for (const page of entry.pages.slice(0, 128)) {
        const parsedPage = parseShellPage(page)
        if (parsedPage && parsedPage.owner === entry.pluginId) pages.push(parsedPage)
      }
      result.set(entry.pluginId, {
        pluginId: entry.pluginId,
        moduleGeneration: entry.moduleGeneration,
        settingsNavigationItems: nav,
        routes,
        pages,
      })
    }
  } catch { /* Missing or corrupt cache falls back cleanly to empty. */ }
  return result
}

async function writeShellCacheFile(
  homeDir: string,
  profileId: string,
  entries: ReadonlyMap<string, PersistedShellCacheEntry>,
): Promise<void> {
  const filePath = shellCachePath(homeDir, profileId)
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const payload: PersistedShellCacheFile = {
    version: 1,
    entries: Object.fromEntries(entries),
  }
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  let published = false
  try {
    await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    await chmod(tempPath, 0o600)
    await rename(tempPath, filePath)
    published = true
  } finally {
    if (!published) await unlink(tempPath).catch(() => undefined)
  }
}

/**
 * Validate and persist per-(pluginId, moduleGeneration) shell navigation/route
 * metadata for enabled active plugins. Never persists client permission claims.
 */
export async function updateManagerShellProjectionCache(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly updates: readonly unknown[]
}): Promise<boolean> {
  const { homeDir, profileId, updates } = input
  if (!Array.isArray(updates) || updates.length === 0 || updates.length > MAX_CACHE_ENTRIES) return false
  let activeById: Map<string, string>
  try {
    const activeRaw = JSON.parse(await readFile(activeActivationPath(homeDir, profileId), 'utf8')) as unknown
    const active = normalizePluginActivation(activeRaw)
    if (active.profileId !== profileId) return false
    activeById = new Map(
      active.plugins.filter(plugin => plugin.enabled).map(plugin => [plugin.id, plugin.moduleGeneration]),
    )
  } catch {
    return false
  }
  if (activeById.size === 0) return false
  const existing = await readShellCacheFile(homeDir, profileId)
  let changed = false
  for (const raw of updates) {
    const update = asObject(raw) as Partial<ShellCachePluginUpdate> | undefined
    if (!update || typeof update.pluginId !== 'string' || typeof update.moduleGeneration !== 'string') continue
    if (activeById.get(update.pluginId) !== update.moduleGeneration) continue
    if (
      !Array.isArray(update.settingsNavigationItems)
      || !Array.isArray(update.routes)
      || !Array.isArray(update.pages)
    ) continue
    const nav: Omit<ManagerSettingsNavigationItemSnapshot, 'permissionReview'>[] = []
    for (const item of update.settingsNavigationItems.slice(0, 32)) {
      const parsedItem = parseShellNavigationItem(item, false)
      if (parsedItem && parsedItem.owner === update.pluginId) nav.push(parsedItem)
    }
    const routes: Omit<ShellProjectionRoute, 'authorized'>[] = []
    for (const route of update.routes.slice(0, 128)) {
      const parsedRoute = parseShellRoute({ ...asObject(route), authorized: false })
      if (parsedRoute && parsedRoute.owner === update.pluginId) {
        const { authorized: _ignored, ...rest } = parsedRoute
        void _ignored
        routes.push(rest)
      }
    }
    const pages: ShellProjectionPage[] = []
    for (const page of update.pages.slice(0, 128)) {
      const parsedPage = parseShellPage(page)
      if (parsedPage && parsedPage.owner === update.pluginId) pages.push(parsedPage)
    }
    if (nav.length === 0 && routes.length === 0 && pages.length === 0) continue
    const nextEntry: PersistedShellCacheEntry = {
      pluginId: update.pluginId,
      moduleGeneration: update.moduleGeneration,
      settingsNavigationItems: nav,
      routes,
      pages,
    }
    const prior = existing.get(update.pluginId)
    if (JSON.stringify(prior) !== JSON.stringify(nextEntry)) {
      existing.set(update.pluginId, nextEntry)
      changed = true
    }
  }
  // Prune uninstalled or disabled plugins from persisted cache.
  for (const cachedId of [...existing.keys()]) {
    const activeGen = activeById.get(cachedId)
    if (!activeGen || existing.get(cachedId)?.moduleGeneration !== activeGen) {
      existing.delete(cachedId)
      changed = true
    }
  }
  if (changed) {
    await writeShellCacheFile(homeDir, profileId, existing)
  }
  return changed
}

/**
 * Build a lightweight, non-secret ShellProjection from static v17 manifest
 * contributions and persisted per-(pluginId, moduleGeneration) cache entries,
 * always fail-closed against current profile permissionPolicies.
 */
export async function buildManagerShellProjection(input: {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly locale?: string
}): Promise<ShellProjection | undefined> {
  const { homeDir, profileId } = input
  if (!homeDir) return undefined
  const locale = input.locale ?? 'zh-CN'
  let activePlugins: ReturnType<typeof normalizePluginActivation>['plugins']
  try {
    const activeRaw = JSON.parse(await readFile(activeActivationPath(homeDir, profileId), 'utf8')) as unknown
    const active = normalizePluginActivation(activeRaw)
    if (active.profileId !== profileId) return undefined
    activePlugins = active.plugins.filter(plugin => plugin.enabled)
  } catch {
    return undefined
  }
  if (activePlugins.length === 0) return undefined
  const [cache, policies] = await Promise.all([
    readShellCacheFile(homeDir, profileId),
    loadServicePermissionPolicies(path.join(homeDir, 'config.json'), profileId).catch(
      (): readonly CordisXPersistedPermissionPolicyRecord[] => [],
    ),
  ])
  const settingsNavigationItems: ManagerSettingsNavigationItemSnapshot[] = []
  const routes: ShellProjectionRoute[] = []
  const pages: ShellProjectionPage[] = []
  const plugins: ShellProjectionPlugin[] = []
  for (const active of activePlugins) {
    const metadata = await readStagedPackageShellMetadata(homeDir, active.digest)
    if (!metadata) continue
    let sourceItems: readonly Omit<ManagerSettingsNavigationItemSnapshot, 'permissionReview'>[] = []
    let sourceRoutes: readonly Omit<ShellProjectionRoute, 'authorized'>[] = []
    let sourcePages: readonly ShellProjectionPage[] = []
    if (metadata.v17Contributions !== undefined) {
      const projected = projectV17ManifestContributions({
        pluginId: active.id,
        contributions: metadata.v17Contributions,
        locale,
      })
      sourceItems = projected.settingsNavigationItems
      sourceRoutes = projected.routes
      sourcePages = projected.pages
    }
    if (sourceItems.length === 0 && sourceRoutes.length === 0 && sourcePages.length === 0) {
      const cached = cache.get(active.id)
      if (cached && cached.moduleGeneration === active.moduleGeneration) {
        sourceItems = cached.settingsNavigationItems
        sourceRoutes = cached.routes
        sourcePages = cached.pages
      }
    }
    if (sourceItems.length === 0 && sourceRoutes.length === 0 && sourcePages.length === 0) continue
    const permission = evaluateShellPermissionState({
      profileId,
      pluginId: active.id,
      identitySource: metadata.identitySource,
      ...(metadata.declaredRenderPoints === undefined ? {} : { declaredRenderPoints: metadata.declaredRenderPoints }),
      policies,
    })
    if (permission.state === 'denied') continue
    const authorized = permission.state === 'authorized'
    for (const item of sourceItems) {
      settingsNavigationItems.push(Object.freeze({
        ...item,
        ...(permission.state === 'review' ? { permissionReview: permission.permissionReview } : {}),
      }))
    }
    for (const route of sourceRoutes) {
      routes.push(Object.freeze({
        ...route,
        authorized: route.outlet === 'manager.content' ? authorized : false,
      }))
    }
    for (const page of sourcePages) {
      pages.push(page)
    }
    plugins.push(Object.freeze({
      id: active.id,
      navigationSourceKey: managerRouteSource(profileId, active.id, metadata.identitySource),
    }))
  }
  const projection: ShellProjection = Object.freeze({
    version: 1 as const,
    profileId,
    settingsNavigationItems: sortManagerSettingsNavigationItems(settingsNavigationItems),
    routes: Object.freeze(routes),
    pages: Object.freeze(pages),
    plugins: Object.freeze(plugins),
  })
  return isShellProjectionEmpty(projection) ? undefined : projection
}

function escapeJsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

/**
 * Safely embed a non-secret ShellProjection inside a CSP `script-src 'self'`
 * compliant `<script type="application/json">` data block for local loopback HTML.
 */
export function embedShellProjectionInHtml(html: Buffer, projection: ShellProjection | undefined): Buffer {
  if (isShellProjectionEmpty(projection)) return html
  const text = html.toString('utf8')
  const headCloseIndex = text.indexOf('</head>')
  if (headCloseIndex < 0) return html
  const tag = `  <script id="${SHELL_MANIFEST_ELEMENT_ID}" type="application/json">${
    escapeJsonForHtmlScript(projection)
  }</script>\n`
  return Buffer.from(`${text.slice(0, headCloseIndex)}${tag}${text.slice(headCloseIndex)}`, 'utf8')
}
