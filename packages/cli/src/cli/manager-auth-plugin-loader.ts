import { access, readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  AUTH_PROVIDER_ID_PATTERN,
  type AuthProviderPluginExportV1,
  type AuthProviderPluginManifestV1,
  type AuthProviderPluginV1,
  CORDISX_AUTH_PROVIDER_CONTRACT_V1,
  isAuthProviderPluginV1,
} from '../auth-provider-contract.js'
import { loadHomeConfig } from '../config/home-config.js'
import {
  defaultAuthProviderRegistry,
  ManagerAuthProviderRegistry,
  type RegisteredAuthProvider,
} from './manager-auth-providers.js'

interface DiscoveredAuthPluginCandidate {
  readonly pluginId: string
  readonly providerId?: string
  readonly entryPath: string
  readonly source: 'bundled' | 'home-dir' | 'config' | 'explicit'
}

export interface DiscoverAuthProviderPluginsOptions {
  readonly registry: ManagerAuthProviderRegistry
  readonly homeDir?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly pluginDirs?: readonly string[] | undefined
  readonly includeBundled?: boolean | undefined
}

export interface DiscoveredAuthPluginSummary {
  readonly pluginId: string
  readonly providerId: string
  readonly entryPath: string
  readonly source: DiscoveredAuthPluginCandidate['source']
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

function resolveContainedPath(rootDir: string, relativePath: string): string | undefined {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedTarget = path.resolve(resolvedRoot, relativePath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined
  return resolvedTarget
}

async function parseAuthProviderManifest(
  packageDir: string,
): Promise<{ readonly pluginId: string; readonly providerId?: string; readonly entry: string } | undefined> {
  const manifestPath = path.join(packageDir, 'cordisx.plugin.json')
  if (await pathExists(manifestPath)) {
    try {
      const raw = asRecord(JSON.parse(await readFile(manifestPath, 'utf8')))
      const authMeta = asRecord(raw?.authProvider)
      if (
        raw?.kind === 'auth-provider'
        && authMeta?.contract === CORDISX_AUTH_PROVIDER_CONTRACT_V1
        && typeof authMeta.entry === 'string'
        && authMeta.entry.trim().length > 0
      ) {
        const pluginId = typeof raw.id === 'string' && raw.id.trim().length > 0
          ? raw.id.trim()
          : path.basename(packageDir)
        const providerId = typeof authMeta.providerId === 'string' && AUTH_PROVIDER_ID_PATTERN.test(authMeta.providerId)
          ? authMeta.providerId
          : undefined
        return {
          pluginId,
          ...(providerId ? { providerId } : {}),
          entry: authMeta.entry.trim(),
        }
      }
    } catch {
      return undefined
    }
  }

  const pkgPath = path.join(packageDir, 'package.json')
  if (await pathExists(pkgPath)) {
    try {
      const pkg = asRecord(JSON.parse(await readFile(pkgPath, 'utf8')))
      const cordisxMeta = asRecord(pkg?.cordisx)
      const authMeta = asRecord(cordisxMeta?.authProvider)
      if (authMeta?.contract === CORDISX_AUTH_PROVIDER_CONTRACT_V1) {
        const entry = typeof authMeta.entry === 'string' && authMeta.entry.trim().length > 0
          ? authMeta.entry.trim()
          : typeof pkg?.main === 'string' && pkg.main.trim().length > 0
          ? pkg.main.trim()
          : './dist/index.js'
        const pluginId = typeof authMeta.id === 'string' && authMeta.id.trim().length > 0
          ? authMeta.id.trim()
          : typeof pkg?.name === 'string' && pkg.name.trim().length > 0
          ? pkg.name.trim()
          : path.basename(packageDir)
        const providerId = typeof authMeta.providerId === 'string' && AUTH_PROVIDER_ID_PATTERN.test(authMeta.providerId)
          ? authMeta.providerId
          : undefined
        return {
          pluginId,
          ...(providerId ? { providerId } : {}),
          entry,
        }
      }
    } catch {
      return undefined
    }
  }

  return undefined
}

async function resolvePackageEntryFile(packageDir: string, entryRelative: string): Promise<string | undefined> {
  const direct = resolveContainedPath(packageDir, entryRelative)
  if (direct && await pathExists(direct)) return direct
  // Source-checkout fallback before workspace `dist/` has been compiled (e.g. direct tsx/vitest runs).
  if (entryRelative.replace(/^\.\//u, '').startsWith('dist/')) {
    const srcRelative = entryRelative
      .replace(/^\.\/dist\//u, './src/')
      .replace(/^dist\//u, './src/')
      .replace(/\.js$/u, '.ts')
    const srcCandidate = resolveContainedPath(packageDir, srcRelative)
    if (srcCandidate && await pathExists(srcCandidate)) return srcCandidate
  }
  return undefined
}

async function scanDirectoryForAuthPlugins(
  rootDir: string,
  source: DiscoveredAuthPluginCandidate['source'],
): Promise<DiscoveredAuthPluginCandidate[]> {
  if (!await pathExists(rootDir)) return []
  const candidates: DiscoveredAuthPluginCandidate[] = []
  const directManifest = await parseAuthProviderManifest(rootDir)
  if (directManifest) {
    const entryPath = await resolvePackageEntryFile(rootDir, directManifest.entry)
    if (entryPath) {
      candidates.push({
        pluginId: directManifest.pluginId,
        ...(directManifest.providerId ? { providerId: directManifest.providerId } : {}),
        entryPath,
        source,
      })
    }
    return candidates
  }

  let entries
  try {
    entries = (await readdir(rootDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return candidates
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const childDir = path.join(rootDir, entry.name)
    if (entry.name.startsWith('@')) {
      let scopedEntries
      try {
        scopedEntries = (await readdir(childDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
      } catch {
        continue
      }
      for (const scoped of scopedEntries) {
        if (!scoped.isDirectory() && !scoped.isSymbolicLink()) continue
        const scopedDir = path.join(childDir, scoped.name)
        const manifest = await parseAuthProviderManifest(scopedDir)
        if (!manifest) continue
        const entryPath = await resolvePackageEntryFile(scopedDir, manifest.entry)
        if (entryPath) {
          candidates.push({
            pluginId: manifest.pluginId,
            ...(manifest.providerId ? { providerId: manifest.providerId } : {}),
            entryPath,
            source,
          })
        }
      }
      continue
    }
    const manifest = await parseAuthProviderManifest(childDir)
    if (!manifest) continue
    const entryPath = await resolvePackageEntryFile(childDir, manifest.entry)
    if (entryPath) {
      candidates.push({
        pluginId: manifest.pluginId,
        ...(manifest.providerId ? { providerId: manifest.providerId } : {}),
        entryPath,
        source,
      })
    }
  }
  return candidates
}

/** Resolve default bundled auth provider plugin roots (packaged dist or monorepo sibling workspaces). */
export function resolveBundledAuthProviderRoots(): readonly string[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  const srcOrDistRoot = path.resolve(moduleDir, '../..')
  const cliRoot = path.basename(srcOrDistRoot) === 'dist' ? path.dirname(srcOrDistRoot) : srcOrDistRoot
  const packagedRoot = path.join(cliRoot, 'dist', 'bundled-auth-providers')
  const workspacePackagesRoot = path.resolve(cliRoot, '..')
  return [packagedRoot, workspacePackagesRoot]
}

async function resolveConfiguredPluginEntry(
  rawEntry: string,
  homeDir: string | undefined,
): Promise<{ readonly entryPath?: string; readonly packageDir?: string }> {
  const trimmed = rawEntry.trim()
  if (!trimmed || trimmed.startsWith('cordisx:')) return {}
  let targetPath: string
  if (trimmed.startsWith('file://')) {
    try {
      targetPath = fileURLToPath(trimmed)
    } catch {
      return {}
    }
  } else if (path.isAbsolute(trimmed)) {
    targetPath = trimmed
  } else if (homeDir) {
    targetPath = path.resolve(homeDir, trimmed)
  } else {
    return {}
  }

  if (!await pathExists(targetPath)) return {}
  const targetStat = await stat(targetPath).catch(() => undefined)
  if (!targetStat) return {}
  if (targetStat.isDirectory()) {
    const manifest = await parseAuthProviderManifest(targetPath)
    if (!manifest) return { packageDir: targetPath }
    const entryPath = await resolvePackageEntryFile(targetPath, manifest.entry)
    return { ...(entryPath ? { entryPath } : {}), packageDir: targetPath }
  }
  if (/\.(?:mjs|cjs|js|mts|ts)$/u.test(targetPath)) {
    return { entryPath: targetPath, packageDir: path.dirname(targetPath) }
  }
  return {}
}

/** Load and validate a single `cordisx.auth-provider/v1` plugin from a package directory or module file. */
export async function loadAuthProviderPluginFromPath(targetPath: string): Promise<AuthProviderPluginV1> {
  const targetStat = await stat(targetPath)
  let entryPath = targetPath
  if (targetStat.isDirectory()) {
    const manifest = await parseAuthProviderManifest(targetPath)
    if (!manifest) {
      throw new Error(`No cordisx.auth-provider/v1 manifest found in ${targetPath}`)
    }
    const resolved = await resolvePackageEntryFile(targetPath, manifest.entry)
    if (!resolved) {
      throw new Error(`Auth provider entry ${manifest.entry} not found in ${targetPath}`)
    }
    entryPath = resolved
  }

  const mod = await import(pathToFileURL(entryPath).href) as Record<string, unknown>
  const exported = (mod.cordisxAuthProvider ?? mod.default) as AuthProviderPluginExportV1 | undefined
  const instance = typeof exported === 'function' ? exported() : exported
  if (!isAuthProviderPluginV1(instance)) {
    throw new Error(`Module ${entryPath} does not export a valid cordisx.auth-provider/v1 provider`)
  }
  return instance
}

/**
 * Discover and register auth provider plugins into `registry` via the public `cordisx.auth-provider/v1` contract.
 *
 * Discovery order (later overrides earlier; disabled entries in `HomeConfig.plugins` suppress bundled defaults):
 * 1. Bundled default auth provider packages (`dist/bundled-auth-providers/` or workspace sibling packages)
 * 2. Installed packages under `<CORDISX_HOME>/auth-providers/`
 * 3. Explicit `pluginDirs` passed by host/tests
 * 4. Enabled auth provider plugin entries declared in `HomeConfig.plugins`
 */
export async function discoverAndRegisterAuthProviders(
  options: DiscoverAuthProviderPluginsOptions,
): Promise<readonly DiscoveredAuthPluginSummary[]> {
  const disabledIds = new Set<string>()
  const candidates: DiscoveredAuthPluginCandidate[] = []

  const configPluginCandidates: DiscoveredAuthPluginCandidate[] = []
  if (options.homeDir) {
    try {
      const homeConfig = await loadHomeConfig({
        env: { ...(options.env ?? process.env), CORDISX_HOME: options.homeDir },
      })
      for (const plugin of homeConfig.plugins) {
        const resolved = await resolveConfiguredPluginEntry(plugin.entry, options.homeDir)
        const manifest = resolved.packageDir ? await parseAuthProviderManifest(resolved.packageDir) : undefined
        if (plugin.enabled === false) {
          disabledIds.add(plugin.id)
          if (manifest?.pluginId) disabledIds.add(manifest.pluginId)
          if (manifest?.providerId) disabledIds.add(manifest.providerId)
          continue
        }
        if (resolved.entryPath && (manifest !== undefined || /\.(?:mjs|js|ts|mts)$/u.test(resolved.entryPath))) {
          configPluginCandidates.push({
            pluginId: manifest?.pluginId ?? plugin.id,
            ...(manifest?.providerId ? { providerId: manifest.providerId } : {}),
            entryPath: resolved.entryPath,
            source: 'config',
          })
        }
      }
    } catch {
      // Ignore unreadable or uninitialized home config during discovery.
    }
  }

  if (options.includeBundled !== false) {
    const [packagedRoot, workspaceRoot] = resolveBundledAuthProviderRoots()
    const packagedCandidates = await scanDirectoryForAuthPlugins(packagedRoot!, 'bundled')
    if (packagedCandidates.length > 0) {
      candidates.push(...packagedCandidates)
    } else if (workspaceRoot) {
      candidates.push(...await scanDirectoryForAuthPlugins(workspaceRoot, 'bundled'))
    }
  }

  if (options.homeDir) {
    candidates.push(
      ...await scanDirectoryForAuthPlugins(path.join(options.homeDir, 'auth-providers'), 'home-dir'),
    )
  }

  for (const dir of options.pluginDirs ?? []) {
    candidates.push(...await scanDirectoryForAuthPlugins(dir, 'explicit'))
  }

  candidates.push(...configPluginCandidates)

  const registered: DiscoveredAuthPluginSummary[] = []
  const seenEntries = new Set<string>()
  for (const candidate of candidates) {
    if (disabledIds.has(candidate.pluginId) || (candidate.providerId && disabledIds.has(candidate.providerId))) {
      continue
    }
    if (seenEntries.has(candidate.entryPath)) continue
    seenEntries.add(candidate.entryPath)
    try {
      const provider = await loadAuthProviderPluginFromPath(candidate.entryPath)
      if (disabledIds.has(provider.id)) continue
      options.registry.register(provider)
      registered.push({
        pluginId: candidate.pluginId,
        providerId: provider.id,
        entryPath: candidate.entryPath,
        source: candidate.source,
      })
    } catch {
      // Non-auth plugins in HomeConfig.plugins or unreadable packages are skipped safely.
    }
  }

  return registered
}

/**
 * Create a per-controller auth provider registry facade + lazy discovery loader.
 * Keeps discovered plugins isolated per `homeDir` while honoring programmatic `registerAuthProvider()` calls.
 */
export function createControllerAuthProviderRegistry(options: {
  readonly authProviderRegistry?: ManagerAuthProviderRegistry | undefined
  readonly authProviderPluginDirs?: readonly string[] | undefined
  readonly discoverAuthPlugins?: boolean | undefined
  readonly homeDir?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
}): {
  readonly registry: ManagerAuthProviderRegistry
  readonly ensureLoaded: () => Promise<void>
} {
  const discoveredRegistry = new ManagerAuthProviderRegistry()
  const shouldDiscoverPlugins = options.discoverAuthPlugins
    ?? (options.authProviderRegistry === undefined || (options.authProviderPluginDirs?.length ?? 0) > 0)
  const registry: ManagerAuthProviderRegistry = options.authProviderRegistry ?? {
    register: provider => defaultAuthProviderRegistry.register(provider),
    unregister: providerId =>
      defaultAuthProviderRegistry.unregister(providerId) || discoveredRegistry.unregister(providerId),
    get: (providerId: string): RegisteredAuthProvider | undefined =>
      defaultAuthProviderRegistry.get(providerId) ?? discoveredRegistry.get(providerId),
    list: (): readonly RegisteredAuthProvider[] => {
      const merged = new Map<string, RegisteredAuthProvider>()
      for (const provider of discoveredRegistry.list()) merged.set(provider.id, provider)
      for (const provider of defaultAuthProviderRegistry.list()) merged.set(provider.id, provider)
      return [...merged.values()]
    },
  } as ManagerAuthProviderRegistry

  let ready: Promise<void> | undefined
  const ensureLoaded = (): Promise<void> => {
    if (!shouldDiscoverPlugins) return Promise.resolve()
    if (!ready) {
      const targetRegistry = options.authProviderRegistry ?? discoveredRegistry
      ready = discoverAndRegisterAuthProviders({
        registry: targetRegistry,
        homeDir: options.homeDir,
        env: options.env,
        pluginDirs: options.authProviderPluginDirs,
        includeBundled: options.authProviderRegistry === undefined || options.discoverAuthPlugins === true,
      }).then(() => undefined)
    }
    return ready
  }
  void ensureLoaded()
  return { registry, ensureLoaded }
}

export type { AuthProviderPluginManifestV1 }
