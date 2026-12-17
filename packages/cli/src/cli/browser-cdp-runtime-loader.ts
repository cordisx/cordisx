import { access, readdir, readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extractApiKeyFromRequest } from '../auth/api-keys.js'
import { loadHomeConfig } from '../config/home-config.js'
import type { MeshCapabilityHandler, MeshDeviceEndpointRegistration } from '../mesh/capabilities.js'
import { invokeNodeCapabilityViaMesh } from '../mesh/http-routes-capabilities.js'
import { emitPaneVisualEffect } from '../pane-effects/effects-hub.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import type { BrowserCdpObservabilityHooksLike } from '../pane-observability/index.js'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import { isPrincipalExpired, type ManagerPrincipal } from './manager-auth-principal.js'

export const BROWSER_CDP_PLUGIN_ID = 'browser-cdp' as const
export const BROWSER_CDP_PACKAGE_NAME = '@cordisx/plugin-browser-cdp' as const
export const BROWSER_CDP_API_PREFIX = '/api/browser-cdp' as const
export const BROWSER_CDP_WS_PATH = '/api/browser-cdp/stream' as const

export interface BrowserCdpMeshRegistryAdapterLike {
  readonly localNodeId?: string | undefined
  registerMeshDeviceEndpoint(endpoint: MeshDeviceEndpointRegistration): (() => void) | void
  unregisterMeshDeviceEndpoint(id: string): boolean | void
  registerMeshCapabilityHandler?(handler: MeshCapabilityHandler): (() => void) | void
  unregisterMeshCapabilityHandler?(capabilityId: string): boolean | void
  invokeRemoteNodeCapability?(input: {
    readonly nodeId: string
    readonly capabilityId: string
    readonly action: string
    readonly params: Readonly<Record<string, unknown>>
  }): Promise<unknown>
}

export interface BrowserCdpWsUpgradeAuthResultLike {
  readonly principal: ManagerPrincipal
  readonly policy: EvaluatedPermissionPolicy
}

export interface BrowserCdpWebSocketControllerLike {
  close(): Promise<void>
}

export interface BrowserCdpPluginHostLike {
  readonly service?: unknown
  handleHttp(input: {
    readonly request: IncomingMessage
    readonly response: ServerResponse
    readonly url: URL
    readonly principal: ManagerPrincipal
    readonly policy: EvaluatedPermissionPolicy
  }): Promise<boolean>
  attachWebSocket(
    server: Server,
    authenticateUpgrade: (
      request: IncomingMessage,
      url: URL,
    ) => Promise<BrowserCdpWsUpgradeAuthResultLike | undefined>,
  ): BrowserCdpWebSocketControllerLike
  close(): Promise<void>
}

export interface BrowserCdpPluginModuleLike {
  readonly createBrowserCdpPluginHost?: (options?: Readonly<Record<string, unknown>>) => BrowserCdpPluginHostLike
}

export type BrowserCdpDiscoverySource =
  | 'config'
  | 'home-dir'
  | 'explicit'
  | 'bundled'
  | 'workspace'
  | 'node-modules'

export interface DiscoveredBrowserCdpPlugin {
  readonly entryPath: string
  readonly source: BrowserCdpDiscoverySource
}

export interface LoadBrowserCdpRuntimeOptions {
  readonly homeDir?: string | undefined
  readonly profileId?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly meshService?: MeshNodeService | undefined
  readonly pluginDirs?: readonly string[] | undefined
  readonly discoverPlugin?: boolean | undefined
  readonly includeInstalledPackage?: boolean | undefined
  readonly hostOptions?: Readonly<Record<string, unknown>> | undefined
  readonly observabilityHooks?: BrowserCdpObservabilityHooksLike | undefined
}

export interface LoadedBrowserCdpRuntime {
  readonly host: BrowserCdpPluginHostLike
  readonly entryPath: string
  readonly source: BrowserCdpDiscoverySource
  handleHttp(input: {
    readonly request: IncomingMessage
    readonly response: ServerResponse
    readonly url: URL
    readonly principal: ManagerPrincipal
    readonly policy: EvaluatedPermissionPolicy
  }): Promise<boolean>
  attachWebSocket(
    server: Server,
    authenticateUpgrade: (
      request: IncomingMessage,
      url: URL,
    ) => Promise<BrowserCdpWsUpgradeAuthResultLike | undefined>,
  ): BrowserCdpWebSocketControllerLike
  close(): Promise<void>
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

async function resolvePackageEntryFile(packageDir: string, entryRelative: string): Promise<string | undefined> {
  const direct = resolveContainedPath(packageDir, entryRelative)
  if (direct && await pathExists(direct)) return direct
  // Source-checkout fallback before workspace `dist/` has been compiled (e.g. vitest/tsx runs).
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

async function parseBrowserCdpManifest(
  packageDir: string,
): Promise<{ readonly pluginId: string; readonly entry: string } | undefined> {
  const manifestPath = path.join(packageDir, 'cordisx.plugin.json')
  if (await pathExists(manifestPath)) {
    try {
      const raw = asRecord(JSON.parse(await readFile(manifestPath, 'utf8')))
      const meshMeta = asRecord(raw?.meshDeviceProvider)
      const routesMeta = asRecord(raw?.serverRoutes)
      const isBrowserCdp = raw?.id === BROWSER_CDP_PLUGIN_ID
        || raw?.name === BROWSER_CDP_PACKAGE_NAME
        || meshMeta?.capabilityId === BROWSER_CDP_PLUGIN_ID
      if (isBrowserCdp) {
        const entry = typeof routesMeta?.entry === 'string' && routesMeta.entry.trim()
          ? routesMeta.entry.trim()
          : typeof meshMeta?.entry === 'string' && meshMeta.entry.trim()
          ? meshMeta.entry.trim()
          : './dist/index.js'
        return { pluginId: BROWSER_CDP_PLUGIN_ID, entry }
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
      const pluginMeta = asRecord(cordisxMeta?.plugin)
      if (pkg?.name === BROWSER_CDP_PACKAGE_NAME || pluginMeta?.id === BROWSER_CDP_PLUGIN_ID) {
        const entry = typeof pluginMeta?.entry === 'string' && pluginMeta.entry.trim()
          ? pluginMeta.entry.trim()
          : typeof pkg?.main === 'string' && pkg.main.trim()
          ? pkg.main.trim()
          : './dist/index.js'
        return { pluginId: BROWSER_CDP_PLUGIN_ID, entry }
      }
    } catch {
      return undefined
    }
  }

  return undefined
}

async function scanDirectoryForBrowserCdpPlugin(
  rootDir: string,
  source: BrowserCdpDiscoverySource,
): Promise<DiscoveredBrowserCdpPlugin | undefined> {
  if (!await pathExists(rootDir)) return undefined

  const direct = await parseBrowserCdpManifest(rootDir)
  if (direct) {
    const entryPath = await resolvePackageEntryFile(rootDir, direct.entry)
    if (entryPath) return { entryPath, source }
  }

  let entries
  try {
    entries = (await readdir(rootDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return undefined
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
        const manifest = await parseBrowserCdpManifest(scopedDir)
        if (!manifest) continue
        const entryPath = await resolvePackageEntryFile(scopedDir, manifest.entry)
        if (entryPath) return { entryPath, source }
      }
      continue
    }
    const manifest = await parseBrowserCdpManifest(childDir)
    if (!manifest) continue
    const entryPath = await resolvePackageEntryFile(childDir, manifest.entry)
    if (entryPath) return { entryPath, source }
  }

  return undefined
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
    const manifest = await parseBrowserCdpManifest(targetPath)
    if (!manifest) return { packageDir: targetPath }
    const entryPath = await resolvePackageEntryFile(targetPath, manifest.entry)
    return { ...(entryPath ? { entryPath } : {}), packageDir: targetPath }
  }
  if (/\.(?:mjs|cjs|js|mts|ts)$/u.test(targetPath)) {
    return { entryPath: targetPath, packageDir: path.dirname(targetPath) }
  }
  return {}
}

async function isDisabledInProfileActiveState(homeDir: string, profileId: string): Promise<boolean> {
  const activePath = path.join(homeDir, 'state', 'profiles', profileId, 'plugins', 'active.json')
  try {
    const parsed = asRecord(JSON.parse(await readFile(activePath, 'utf8')))
    const plugins = Array.isArray(parsed?.plugins) ? parsed.plugins : []
    for (const raw of plugins) {
      const rec = asRecord(raw)
      if ((rec?.id === BROWSER_CDP_PLUGIN_ID || rec?.id === BROWSER_CDP_PACKAGE_NAME) && rec?.enabled === false) {
        return true
      }
    }
  } catch {
    // Missing or unreadable active.json does not disable plugin discovery.
  }
  return false
}

function resolveDefaultPackageCandidates(): readonly {
  readonly dir: string
  readonly source: BrowserCdpDiscoverySource
}[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  const srcOrDistRoot = path.resolve(moduleDir, '../..')
  const cliRoot = path.basename(srcOrDistRoot) === 'dist' ? path.dirname(srcOrDistRoot) : srcOrDistRoot
  const candidates: { readonly dir: string; readonly source: BrowserCdpDiscoverySource }[] = [
    { dir: path.join(cliRoot, 'dist', 'bundled-pane-runtimes', '@cordisx', 'plugin-browser-cdp'), source: 'bundled' },
    { dir: path.join(cliRoot, 'dist', 'bundled-plugins', '@cordisx', 'plugin-browser-cdp'), source: 'bundled' },
    { dir: path.resolve(cliRoot, '..', 'plugin-browser-cdp'), source: 'workspace' },
  ]
  try {
    const req = createRequire(import.meta.url)
    const resolvedPkg = req.resolve(`${BROWSER_CDP_PACKAGE_NAME}/package.json`)
    candidates.push({ dir: path.dirname(resolvedPkg), source: 'node-modules' })
  } catch {
    // Optional package not installed in node_modules.
  }
  return candidates
}

/**
 * Discover an installed/enabled `@cordisx/plugin-browser-cdp` server entry.
 * Respects explicit disablement in `HomeConfig.plugins` or profile `active.json`,
 * and returns `undefined` cleanly when the plugin is not installed.
 */
export async function discoverBrowserCdpPluginEntry(
  options: Pick<
    LoadBrowserCdpRuntimeOptions,
    'homeDir' | 'profileId' | 'env' | 'pluginDirs' | 'includeInstalledPackage'
  >,
): Promise<DiscoveredBrowserCdpPlugin | undefined> {
  let configCandidate: DiscoveredBrowserCdpPlugin | undefined
  if (options.homeDir) {
    if (options.profileId && await isDisabledInProfileActiveState(options.homeDir, options.profileId)) {
      return undefined
    }
    try {
      const homeConfig = await loadHomeConfig({
        env: { ...(options.env ?? process.env), CORDISX_HOME: options.homeDir },
      })
      for (const plugin of homeConfig.plugins) {
        const resolved = await resolveConfiguredPluginEntry(plugin.entry, options.homeDir)
        const manifest = resolved.packageDir ? await parseBrowserCdpManifest(resolved.packageDir) : undefined
        const matches = plugin.id === BROWSER_CDP_PLUGIN_ID
          || plugin.id === BROWSER_CDP_PACKAGE_NAME
          || manifest !== undefined
        if (!matches) continue
        if (plugin.enabled === false) {
          return undefined
        }
        if (resolved.entryPath) {
          configCandidate = { entryPath: resolved.entryPath, source: 'config' }
        }
      }
    } catch {
      // Missing or uninitialized HomeConfig is safe to ignore.
    }
  }

  if (configCandidate) return configCandidate

  for (const dir of options.pluginDirs ?? []) {
    const found = await scanDirectoryForBrowserCdpPlugin(dir, 'explicit')
    if (found) return found
  }

  if (options.homeDir) {
    const fromHome = await scanDirectoryForBrowserCdpPlugin(path.join(options.homeDir, 'plugins'), 'home-dir')
    if (fromHome) return fromHome
  }

  if (options.includeInstalledPackage !== false) {
    for (const candidate of resolveDefaultPackageCandidates()) {
      const found = await scanDirectoryForBrowserCdpPlugin(candidate.dir, candidate.source)
      if (found) return found
    }
  }

  return undefined
}

/**
 * Create a `#860`-compliant `MeshRegistryAdapter` bound directly to a `MeshNodeService` instance.
 * Registers the `browser-cdp` capability handler and abstract browser device endpoints onto
 * `meshService.capabilities` and forwards remote browser invocations via `invokeNodeCapabilityViaMesh`.
 */
export function createMeshRegistryAdapterForNodeService(
  meshService: MeshNodeService,
): BrowserCdpMeshRegistryAdapterLike {
  return {
    get localNodeId(): string | undefined {
      return meshService.getSelfNodeIdSync()
    },
    registerMeshDeviceEndpoint(endpoint: MeshDeviceEndpointRegistration) {
      return meshService.capabilities.registerDeviceEndpoint(endpoint)
    },
    unregisterMeshDeviceEndpoint(id: string) {
      return meshService.capabilities.unregisterDeviceEndpoint(id)
    },
    registerMeshCapabilityHandler(handler: MeshCapabilityHandler) {
      return meshService.capabilities.registerHandler(handler)
    },
    unregisterMeshCapabilityHandler(capabilityId: string) {
      return meshService.capabilities.unregisterHandler(capabilityId)
    },
    async invokeRemoteNodeCapability(input) {
      const invoked = await invokeNodeCapabilityViaMesh({
        service: meshService,
        nodeId: input.nodeId,
        capabilityId: input.capabilityId,
        action: input.action,
        params: input.params,
      })
      if (!invoked.ok) {
        const error = new Error(invoked.reason) as Error & { code: string; status: number }
        error.code = invoked.code
        error.status = invoked.status
        throw error
      }
      return invoked.data.result
    },
  }
}

/**
 * Automatically load and wire `@cordisx/plugin-browser-cdp` into `MeshNodeService.capabilities`
 * and Manager Web HTTP/WS routes when installed and enabled on the host.
 * Gracefully returns `undefined` when not installed or disabled.
 */
export async function loadInstalledBrowserCdpRuntime(
  options: LoadBrowserCdpRuntimeOptions = {},
): Promise<LoadedBrowserCdpRuntime | undefined> {
  if (options.discoverPlugin === false) return undefined

  const discovered = await discoverBrowserCdpPluginEntry(options)
  if (!discovered) return undefined

  const mod = await import(pathToFileURL(discovered.entryPath).href) as BrowserCdpPluginModuleLike
  if (typeof mod.createBrowserCdpPluginHost !== 'function') {
    return undefined
  }

  const meshAdapter = options.meshService
    ? createMeshRegistryAdapterForNodeService(options.meshService)
    : undefined
  const profileStorePath = options.homeDir
    ? path.join(options.homeDir, 'plugins', BROWSER_CDP_PLUGIN_ID, 'profiles.json')
    : undefined

  const host = mod.createBrowserCdpPluginHost({
    ...(profileStorePath ? { profileStorePath } : {}),
    ...(meshAdapter ? { meshAdapter } : {}),
    ...(options.observabilityHooks ? { observabilityHooks: options.observabilityHooks } : {}),
    onVisualEffect: emitPaneVisualEffect,
    ...(options.hostOptions ?? {}),
  })

  return {
    host,
    entryPath: discovered.entryPath,
    source: discovered.source,
    handleHttp: input => host.handleHttp(input),
    attachWebSocket: (server, authenticateUpgrade) => host.attachWebSocket(server, authenticateUpgrade),
    close: () => host.close(),
  }
}

export function attachBrowserCdpManagerWebSocket(input: {
  readonly runtime: LoadedBrowserCdpRuntime
  readonly server: Server
  readonly getExpectedOrigin: (request: IncomingMessage) => string
  readonly authenticateApiKey: (request: IncomingMessage) => Promise<
    | { readonly ok: true; readonly principal: ManagerPrincipal; readonly policy: EvaluatedPermissionPolicy }
    | { readonly ok: false; readonly error: string }
    | undefined
  >
  readonly extractSessionToken: (request: IncomingMessage, pathname?: string) => string
  readonly getSessionPrincipal: (token: string) => ManagerPrincipal | undefined
  readonly getValidGrantPrincipal: (token: string) => ManagerPrincipal | undefined
  readonly verifyActivePrincipal: (principal: ManagerPrincipal) => Promise<boolean>
  readonly resolvePolicy: (principal: ManagerPrincipal) => Promise<EvaluatedPermissionPolicy>
}): BrowserCdpWebSocketControllerLike {
  return input.runtime.attachWebSocket(input.server, async (request, url) => {
    const expectedOrigin = input.getExpectedOrigin(request)
    const hasApiKeyHeader = extractApiKeyFromRequest(request) !== undefined
    const origin = request.headers.origin
    if (origin !== undefined && origin !== expectedOrigin && !(hasApiKeyHeader && !request.headers.cookie)) {
      return undefined
    }

    const apiKeyAuth = await input.authenticateApiKey(request)
    if (apiKeyAuth) {
      if (!apiKeyAuth.ok) return undefined
      if (!await input.verifyActivePrincipal(apiKeyAuth.principal)) return undefined
      return { principal: apiKeyAuth.principal, policy: apiKeyAuth.policy }
    }

    const token = input.extractSessionToken(request, url.pathname)
    if (!token) return undefined
    const principal = input.getSessionPrincipal(token) ?? input.getValidGrantPrincipal(token)
    if (!principal || isPrincipalExpired(principal)) return undefined
    if (!await input.verifyActivePrincipal(principal)) return undefined
    const policy = await input.resolvePolicy(principal)
    return { principal, policy }
  })
}

export interface ManagerWebBrowserCdpBridge {
  readonly ignoreStreamPathnames: readonly string[] | undefined
  handleHttp(input: {
    readonly request: IncomingMessage
    readonly response: ServerResponse
    readonly url: URL
    readonly principal: ManagerPrincipal
    readonly policy: EvaluatedPermissionPolicy
  }): Promise<boolean>
  attachServer(
    server: Server,
    getExpectedOrigin: (request: IncomingMessage) => string,
  ): void
  close(): Promise<void>
}

/**
 * Convenience bridge used by `startManagerWeb` to keep Browser CDP plugin lifecycle,
 * HTTP dispatch (`/api/browser-cdp/*`), and WS upgrade auth (`/api/browser-cdp/stream`)
 * cleanly encapsulated outside `manager-web.ts`.
 */
export async function createManagerWebBrowserCdpBridge(input: {
  readonly homeDir?: string | undefined
  readonly profileId?: string | undefined
  readonly options: {
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly meshService?: MeshNodeService | undefined
    readonly browserCdpPluginDirs?: readonly string[] | undefined
    readonly discoverBrowserCdpPlugin?: boolean | undefined
    readonly browserCdpHostOptions?: Readonly<Record<string, unknown>> | undefined
  }
  readonly authController: {
    authenticateApiKey(request: IncomingMessage): Promise<
      | { readonly ok: true; readonly principal: ManagerPrincipal; readonly policy: EvaluatedPermissionPolicy }
      | { readonly ok: false; readonly error: string }
      | undefined
    >
    extractSessionToken(request: IncomingMessage, pathname?: string): string
    getValidAuthGrant(token: string): { readonly principal: ManagerPrincipal } | undefined
    verifyActivePrincipal(principal: ManagerPrincipal): Promise<boolean>
    resolvePolicy(principal: ManagerPrincipal): Promise<EvaluatedPermissionPolicy>
  }
  readonly getSessionPrincipal: (token: string) => ManagerPrincipal | undefined
  readonly observabilityHooks?: BrowserCdpObservabilityHooksLike | undefined
}): Promise<ManagerWebBrowserCdpBridge> {
  const runtime = await loadInstalledBrowserCdpRuntime({
    homeDir: input.homeDir,
    profileId: input.profileId,
    env: input.options.env,
    meshService: input.options.meshService,
    pluginDirs: input.options.browserCdpPluginDirs,
    discoverPlugin: input.options.discoverBrowserCdpPlugin,
    hostOptions: input.options.browserCdpHostOptions,
    observabilityHooks: input.observabilityHooks,
  }).catch(() => undefined)
  return {
    ignoreStreamPathnames: runtime ? [BROWSER_CDP_WS_PATH] : undefined,
    async handleHttp(ctx) {
      if (!ctx.url.pathname.startsWith(BROWSER_CDP_API_PREFIX)) return false
      if (!runtime) {
        ctx.response.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        ctx.response.end(JSON.stringify({ error: 'NOT_FOUND' }))
        return true
      }
      return await runtime.handleHttp(ctx)
    },
    attachServer(server, getExpectedOrigin) {
      if (!runtime) return
      attachBrowserCdpManagerWebSocket({
        runtime,
        server,
        getExpectedOrigin,
        authenticateApiKey: req => input.authController.authenticateApiKey(req),
        extractSessionToken: (req, pathname) => input.authController.extractSessionToken(req, pathname),
        getSessionPrincipal: input.getSessionPrincipal,
        getValidGrantPrincipal: token => input.authController.getValidAuthGrant(token)?.principal,
        verifyActivePrincipal: principal => input.authController.verifyActivePrincipal(principal),
        resolvePolicy: principal => input.authController.resolvePolicy(principal),
      })
    },
    async close() {
      await runtime?.close().catch(() => undefined)
    },
  }
}
