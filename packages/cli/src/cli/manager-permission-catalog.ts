import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { loadHomeConfig } from '../config/home-config.js'
import { normalizePluginActivation } from '../launcher/plugin-activation.js'
import { separatedPackage } from '../launcher/plugin-package-storage.js'
import {
  type DiscoveredPluginCustomScope,
  type DiscoveredPluginPageScope,
  type DiscoveredPluginPermissionEntry,
  type DynamicPermissionCatalog,
  HOST_SYSTEM_CAPABILITIES,
  pluginAccessScope,
  pluginConfigReadScope,
  pluginConfigWriteScope,
  pluginCustomScope,
  pluginPageScope,
  pluginPermissionsManageScope,
} from '../rbac-policy.js'
import { projectV17ManifestContributions, resolveManifestLocalizedString } from './manager-shell-projection.js'

const DIGEST_PATTERN = /^sha256:([a-f0-9]{64})$/u
const LOCAL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,95}$/u

export interface DynamicPluginDiscoveryRecord {
  readonly pluginId: string
  readonly title?: string
  readonly version?: string
  readonly pages?: readonly {
    readonly pageId: string
    readonly title: string
    readonly placement?: 'app-rail' | 'settings'
    readonly routeId?: string
  }[]
  readonly customScopes?: readonly {
    readonly scopeId: string
    readonly label: string
    readonly labelEn?: string
    readonly description?: string
    readonly descriptionEn?: string
  }[]
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Pure builder turning dynamically discovered plugins + pages + custom scopes
 * into a canonical `DynamicPermissionCatalog` without hardcoding any plugin ID.
 */
export function buildDynamicPermissionCatalog(
  discoveredPlugins: readonly DynamicPluginDiscoveryRecord[],
): DynamicPermissionCatalog {
  const byId = new Map<string, DiscoveredPluginPermissionEntry>()

  for (const record of discoveredPlugins) {
    if (!LOCAL_ID_PATTERN.test(record.pluginId)) continue
    const pagesById = new Map<string, DiscoveredPluginPageScope>()
    for (const page of record.pages ?? []) {
      if (!page.pageId || !LOCAL_ID_PATTERN.test(page.pageId) || pagesById.has(page.pageId)) continue
      pagesById.set(
        page.pageId,
        Object.freeze({
          pageId: page.pageId,
          scope: pluginPageScope(record.pluginId, page.pageId),
          title: page.title.trim() || page.pageId,
          ...(page.placement ? { placement: page.placement } : {}),
          ...(page.routeId ? { routeId: page.routeId } : {}),
        }),
      )
    }

    const customById = new Map<string, DiscoveredPluginCustomScope>()
    for (const custom of record.customScopes ?? []) {
      if (!custom.scopeId || !LOCAL_ID_PATTERN.test(custom.scopeId) || customById.has(custom.scopeId)) continue
      customById.set(
        custom.scopeId,
        Object.freeze({
          scopeId: custom.scopeId,
          scope: pluginCustomScope(record.pluginId, custom.scopeId),
          label: custom.label.trim() || custom.scopeId,
          ...(custom.labelEn ? { labelEn: custom.labelEn.trim() } : {}),
          ...(custom.description ? { description: custom.description.trim() } : {}),
          ...(custom.descriptionEn ? { descriptionEn: custom.descriptionEn.trim() } : {}),
        }),
      )
    }

    byId.set(
      record.pluginId,
      Object.freeze({
        pluginId: record.pluginId,
        title: record.title?.trim() || record.pluginId,
        ...(record.version ? { version: record.version } : {}),
        accessScope: pluginAccessScope(record.pluginId),
        configReadScope: pluginConfigReadScope(record.pluginId),
        configWriteScope: pluginConfigWriteScope(record.pluginId),
        permissionsManageScope: pluginPermissionsManageScope(record.pluginId),
        pages: Object.freeze([...pagesById.values()]),
        customScopes: Object.freeze([...customById.values()]),
      }),
    )
  }

  const sortedPlugins = [...byId.values()].sort((a, b) => a.pluginId.localeCompare(b.pluginId))
  return Object.freeze({
    version: 1,
    generatedAt: new Date().toISOString(),
    systemCapabilities: HOST_SYSTEM_CAPABILITIES,
    plugins: Object.freeze(sortedPlugins),
  })
}

function extractDeclaredCustomScopes(
  contributions: Record<string, unknown> | undefined,
  locale: string,
): readonly {
  readonly scopeId: string
  readonly label: string
  readonly labelEn?: string
  readonly description?: string
  readonly descriptionEn?: string
}[] {
  const raw = contributions?.permissions ?? contributions?.permissionScopes
  if (!Array.isArray(raw)) return []
  const scopes: {
    readonly scopeId: string
    readonly label: string
    readonly labelEn?: string
    readonly description?: string
    readonly descriptionEn?: string
  }[] = []
  for (const item of raw.slice(0, 64)) {
    const obj = asObject(item)
    const id = typeof obj?.id === 'string'
      ? obj.id.trim()
      : typeof obj?.scopeId === 'string'
      ? obj.scopeId.trim()
      : ''
    if (!id || !LOCAL_ID_PATTERN.test(id)) continue
    const label = resolveManifestLocalizedString(obj?.label ?? obj?.title, locale) ?? id
    const labelEn = resolveManifestLocalizedString(obj?.labelEn ?? obj?.label ?? obj?.title, 'en')
    const description = resolveManifestLocalizedString(obj?.description, locale)
    const descriptionEn = resolveManifestLocalizedString(obj?.descriptionEn ?? obj?.description, 'en')
    scopes.push({
      scopeId: id,
      label,
      ...(labelEn ? { labelEn } : {}),
      ...(description ? { description } : {}),
      ...(descriptionEn ? { descriptionEn } : {}),
    })
  }
  return scopes
}

async function readStagedPluginManifest(homeDir: string, digest: `sha256:${string}`): Promise<
  {
    readonly title?: string
    readonly version?: string
    readonly contributions?: Record<string, unknown>
  } | undefined
> {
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
      if (actualDigest !== expectedDigest) return undefined
      const runtimeManifest = asObject(JSON.parse(runtimeBytes.toString('utf8')) as unknown)
      if (!runtimeManifest) return undefined
      const pkg = asObject(parsed.package)
      const title = typeof runtimeManifest.name === 'string'
        ? runtimeManifest.name
        : typeof pkg?.name === 'string'
        ? pkg.name
        : undefined
      const version = typeof pkg?.version === 'string' ? pkg.version : undefined
      const contributions = asObject(runtimeManifest.contributions)
      return {
        ...(title ? { title } : {}),
        ...(version ? { version } : {}),
        ...(contributions ? { contributions } : {}),
      }
    }
    const rawPackage = asObject(parsed)
    const runtimeManifest = asObject(rawPackage?.runtimeManifest)
    const title = typeof runtimeManifest?.name === 'string'
      ? runtimeManifest.name
      : typeof rawPackage?.name === 'string'
      ? rawPackage.name
      : undefined
    const version = typeof rawPackage?.version === 'string' ? rawPackage.version : undefined
    const contributions = asObject(runtimeManifest?.contributions)
    return {
      ...(title ? { title } : {}),
      ...(version ? { version } : {}),
      ...(contributions ? { contributions } : {}),
    }
  } catch {
    return undefined
  }
}

interface ShellCacheSnapshotEntry {
  readonly pluginId: string
  readonly moduleGeneration: string
  readonly settingsNavigationItems?: readonly {
    readonly id?: string
    readonly title?: string
    readonly placement?: 'app-rail' | 'settings'
    readonly route?: { readonly id?: string }
  }[]
  readonly routes?: readonly { readonly id?: string; readonly page?: string; readonly title?: string }[]
  readonly pages?: readonly { readonly id?: string; readonly title?: string }[]
}

async function readShellCacheEntries(
  homeDir: string,
  profileId: string,
): Promise<Map<string, ShellCacheSnapshotEntry>> {
  const result = new Map<string, ShellCacheSnapshotEntry>()
  const cachePath = path.join(homeDir, 'state', 'profiles', profileId, 'manager-shell-projection-cache.json')
  try {
    const raw = JSON.parse(await readFile(cachePath, 'utf8')) as unknown
    const doc = asObject(raw)
    if (!doc || doc.version !== 1) return result
    const entries = asObject(doc.entries)
    if (!entries) return result
    for (const [key, value] of Object.entries(entries)) {
      const entry = asObject(value) as ShellCacheSnapshotEntry | undefined
      if (entry && typeof entry.pluginId === 'string' && entry.pluginId === key) {
        result.set(key, entry)
      }
    }
  } catch {
    // Cache is optional; missing or unreadable cache simply falls back to manifest discovery.
  }
  return result
}

/**
 * Dynamically discover all currently active/installed & configured plugins, their pages/routes,
 * and any plugin-declared custom scopes to construct the live permission catalog.
 */
export async function discoverDynamicPermissionCatalog(input: {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly locale?: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<DynamicPermissionCatalog> {
  const { homeDir, profileId } = input
  if (!homeDir) return buildDynamicPermissionCatalog([])
  const locale = input.locale ?? 'zh-CN'
  const discovered = new Map<string, {
    title?: string
    version?: string
    pages: Map<string, { pageId: string; title: string; placement?: 'app-rail' | 'settings'; routeId?: string }>
    customScopes: Map<
      string,
      { scopeId: string; label: string; labelEn?: string; description?: string; descriptionEn?: string }
    >
  }>()

  const ensurePlugin = (pluginId: string) => {
    let entry = discovered.get(pluginId)
    if (!entry) {
      entry = { pages: new Map(), customScopes: new Map() }
      discovered.set(pluginId, entry)
    }
    return entry
  }

  const shellCache = await readShellCacheEntries(homeDir, profileId)

  // 1. Discover installed/active plugins from profile activation state + staged manifests
  const activePath = path.join(homeDir, 'state', 'profiles', profileId, 'plugins', 'active.json')
  try {
    const activeRaw = JSON.parse(await readFile(activePath, 'utf8')) as unknown
    const active = normalizePluginActivation(activeRaw)
    if (active.profileId === profileId) {
      for (const plugin of active.plugins) {
        if (!plugin.enabled) continue
        const bucket = ensurePlugin(plugin.id)
        if (plugin.version) bucket.version = plugin.version
        const staged = await readStagedPluginManifest(homeDir, plugin.digest)
        if (staged?.title) bucket.title = staged.title
        if (staged?.version) bucket.version = staged.version
        if (staged?.contributions) {
          const projected = projectV17ManifestContributions({
            pluginId: plugin.id,
            contributions: staged.contributions,
            locale,
          })
          for (const nav of projected.settingsNavigationItems) {
            const localId = nav.id.startsWith(`${plugin.id}:`) ? nav.id.slice(plugin.id.length + 1) : nav.id
            if (LOCAL_ID_PATTERN.test(localId)) {
              bucket.pages.set(localId, {
                pageId: localId,
                title: nav.title,
                ...(nav.placement ? { placement: nav.placement } : {}),
                routeId: nav.route.id,
              })
            }
          }
          for (const page of projected.pages) {
            if (LOCAL_ID_PATTERN.test(page.id) && !bucket.pages.has(page.id)) {
              bucket.pages.set(page.id, {
                pageId: page.id,
                title: page.title ?? page.id,
              })
            }
          }
          for (const custom of extractDeclaredCustomScopes(staged.contributions, locale)) {
            bucket.customScopes.set(custom.scopeId, custom)
          }
        }
        const cached = shellCache.get(plugin.id)
        if (cached && cached.moduleGeneration === plugin.moduleGeneration) {
          for (const nav of cached.settingsNavigationItems ?? []) {
            if (typeof nav.id !== 'string') continue
            const localId = nav.id.startsWith(`${plugin.id}:`) ? nav.id.slice(plugin.id.length + 1) : nav.id
            if (LOCAL_ID_PATTERN.test(localId) && !bucket.pages.has(localId)) {
              bucket.pages.set(localId, {
                pageId: localId,
                title: nav.title?.trim() || localId,
                ...(nav.placement ? { placement: nav.placement } : {}),
                ...(nav.route?.id ? { routeId: nav.route.id } : {}),
              })
            }
          }
          for (const page of cached.pages ?? []) {
            if (typeof page.id === 'string' && LOCAL_ID_PATTERN.test(page.id) && !bucket.pages.has(page.id)) {
              bucket.pages.set(page.id, {
                pageId: page.id,
                title: page.title?.trim() || page.id,
              })
            }
          }
        }
      }
    }
  } catch {
    // Profile may have no active.json yet.
  }

  // 2. Discover enabled configured plugins from HomeConfig (`config.json`)
  try {
    const homeConfig = await loadHomeConfig({
      env: { ...(input.env ?? process.env), CORDISX_HOME: homeDir },
    })
    for (const plugin of homeConfig.plugins) {
      if (!plugin.enabled) continue
      const bucket = ensurePlugin(plugin.id)
      const rawPlugin = asObject(plugin)
      const manifestObj = asObject(rawPlugin?.manifest)
      if (!bucket.title && typeof manifestObj?.name === 'string') {
        bucket.title = manifestObj.name
      }
      const contributions = asObject(manifestObj?.contributions)
      if (contributions) {
        const projected = projectV17ManifestContributions({
          pluginId: plugin.id,
          contributions,
          locale,
        })
        for (const nav of projected.settingsNavigationItems) {
          const localId = nav.id.startsWith(`${plugin.id}:`) ? nav.id.slice(plugin.id.length + 1) : nav.id
          if (LOCAL_ID_PATTERN.test(localId) && !bucket.pages.has(localId)) {
            bucket.pages.set(localId, {
              pageId: localId,
              title: nav.title,
              ...(nav.placement ? { placement: nav.placement } : {}),
              routeId: nav.route.id,
            })
          }
        }
        for (const custom of extractDeclaredCustomScopes(contributions, locale)) {
          if (!bucket.customScopes.has(custom.scopeId)) bucket.customScopes.set(custom.scopeId, custom)
        }
      }
      const cached = shellCache.get(plugin.id)
      if (cached) {
        for (const nav of cached.settingsNavigationItems ?? []) {
          if (typeof nav.id !== 'string') continue
          const localId = nav.id.startsWith(`${plugin.id}:`) ? nav.id.slice(plugin.id.length + 1) : nav.id
          if (LOCAL_ID_PATTERN.test(localId) && !bucket.pages.has(localId)) {
            bucket.pages.set(localId, {
              pageId: localId,
              title: nav.title?.trim() || localId,
              ...(nav.placement ? { placement: nav.placement } : {}),
              ...(nav.route?.id ? { routeId: nav.route.id } : {}),
            })
          }
        }
      }
    }
  } catch {
    // Missing or unreadable config.json is safe to ignore here.
  }

  // 3. Also include any remaining cached plugin entries (e.g. dev/runtime plugins)
  for (const [pluginId, cached] of shellCache.entries()) {
    if (!LOCAL_ID_PATTERN.test(pluginId)) continue
    const bucket = ensurePlugin(pluginId)
    for (const nav of cached.settingsNavigationItems ?? []) {
      if (typeof nav.id !== 'string') continue
      const localId = nav.id.startsWith(`${pluginId}:`) ? nav.id.slice(pluginId.length + 1) : nav.id
      if (LOCAL_ID_PATTERN.test(localId) && !bucket.pages.has(localId)) {
        bucket.pages.set(localId, {
          pageId: localId,
          title: nav.title?.trim() || localId,
          ...(nav.placement ? { placement: nav.placement } : {}),
          ...(nav.route?.id ? { routeId: nav.route.id } : {}),
        })
      }
    }
    for (const page of cached.pages ?? []) {
      if (typeof page.id === 'string' && LOCAL_ID_PATTERN.test(page.id) && !bucket.pages.has(page.id)) {
        bucket.pages.set(page.id, {
          pageId: page.id,
          title: page.title?.trim() || page.id,
        })
      }
    }
  }

  const records: DynamicPluginDiscoveryRecord[] = []
  for (const [pluginId, bucket] of discovered.entries()) {
    records.push({
      pluginId,
      ...(bucket.title ? { title: bucket.title } : {}),
      ...(bucket.version ? { version: bucket.version } : {}),
      pages: [...bucket.pages.values()],
      customScopes: [...bucket.customScopes.values()],
    })
  }
  return buildDynamicPermissionCatalog(records)
}
