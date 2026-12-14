import { issueNativeSessionHostToken } from './native-agent-session-rpc.js'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { access, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import type { CordisXConfig, CordisXConfigPlugin } from './config.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { HomeConfigIconThemePreference } from '../config/home-config.js'
import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import type { CordisXPluginBundleManagerSnapshotV1 } from '../plugin-bundle-contracts.js'
import type { ChannelManagerProjectionV1 } from '../renderer/channel-manager.js'
import {
  entityInstallationId,
  entityPluginGeneration,
  issueOwnerDocumentPrincipalToken,
  type OwnerDocumentPrincipalBinding,
} from './owner-document-rpc.js'
import type { PlaygroundSessionScenarioCatalogV1 } from '../playground/session-scenario-catalog.js'
import type { HostServiceCapabilityOwner } from '../service-capability-ownership.js'
import { assertNoPrivateReactBundle, cordisXReactVirtualModules } from './react-virtual-modules.js'
import { readPluginDocuments } from './plugin-documents.js'
import { resolveOwningPackageVersion } from './package-version.js'
import { resourceRegistryInstallSource } from './plugin-generation-artifact-server.js'
import { isStandaloneRuntimeGraph } from './standalone-runtime-graph.js'
import { isManagerBrowserOrigin } from '../independent-manager/manager-browser-origin.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../standalone-permission-contract.js'
import { createStandaloneMarketplaceTrustFilter } from './standalone-marketplace-trust.js'
import { buildStandaloneBootstrapConfig } from './standalone-bootstrap-config.js'
import type { StandaloneBootstrapConfigV1 } from './standalone-renderer-source.js'
import type { StandaloneRuntimeBundleCache } from './standalone-runtime-bundle.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V5 } from '../permission-contracts.js'
import { isChannelExactRequestDeclaration } from '../channel-exact-request-permissions.js'
import { isRuntimeExactRequestDeclaration } from '../runtime-exact-request-permissions.js'
import {
  isAgentPolicySessionDeclaration,
  isAgentRuntimePermission,
  validAgentRuntimeSessionId,
} from '../renderer/platform/platform-permission-types.js'

/** Owner-private, per-session admission; never populated from a browser request. */
export interface StandaloneOwnerAttachment {
  readonly rendererId: string
  readonly profileId: string
  readonly generation: string
  readonly managerOrigin: string
  /** The service owner supplies a coordinated policy handoff for installed graphs. */
  readonly installedPermissionPolicy?: boolean
  /** The selected configured Channel has its own coordinated policy handoff. */
  readonly configuredChannelPermissionPolicy?: boolean
  /** The owner selected these configured graphs for coordinated UI-policy review. */
  readonly configuredPluginPermissionPolicy?: readonly string[]
  /** Must recheck the current owner generation and live renderer session. */
  readonly isCurrent: () => boolean | Promise<boolean>
}

export interface BuildRendererBundleOptions {
  readonly serviceCapabilityOwners?: readonly HostServiceCapabilityOwner[]
  /** Use only explicit CordisX Playground seats; never inspect Codex DOM. */
  readonly playground?: boolean
  /** Host-private preview mode; normal launches retain the overlay presentation. */
  readonly managerPresentationMode?: 'workspace' | 'standalone'
  /** Only a live profile owner may supply this private assembly capability. */
  readonly standaloneOwner?: StandaloneOwnerAttachment
  /** Public half of this owner's short-lived Web certification channel. */
  readonly standaloneCertifiedPublicKey?: JsonWebKey
  readonly nativeAppVersion?: string
  readonly nativeModelSelectionCompatibility?: 'unsupported'
  readonly providerBridgeToken?: string
  readonly agentHistoryBridgeToken?: string
  readonly profileId?: string
  readonly appId?: string
  readonly iconThemePreference?: HomeConfigIconThemePreference
  readonly iconThemePreferenceBridgeToken?: string
  readonly configBridgeToken?: string
  /** Desktop-owner configuration writes for individually proved standalone packages. */
  readonly standaloneDesktopPackageConfig?: { readonly token: string; readonly plugins: readonly string[] }
  /** Host-private and emitted only by the explicit Playground launcher. */
  readonly playgroundAgentSessionStoreToken?: string
  /** Host-validated declarative scenarios emitted only by the explicit Playground launcher. */
  readonly playgroundSessionScenarios?: PlaygroundSessionScenarioCatalogV1
  readonly ownerDocumentAuthority?: { readonly secret: string; readonly profileId: string; readonly generation: string }
  /** Per-renderer opaque grants issued by the standalone service owner. */
  readonly standaloneOwnerDocumentBindings?: readonly OwnerDocumentPrincipalBinding[]
  readonly serviceConfigBridgeToken?: string
  readonly channelCredentialBridgeToken?: string
  readonly channelActionsBridgeToken?: string
  readonly agentContextBridgeToken?: string
  readonly generation?: string
  readonly pluginLifecycleBridgeToken?: string
  /** Host-private Manager bridge; never exposed through plugin Contexts. */
  readonly pluginManagement?: { readonly token: string; readonly profileId: string }
  readonly pluginBundleSnapshot?: CordisXPluginBundleManagerSnapshotV1
  readonly certifiedPermissionChannelToken?: string
  /** Host-only startup observation; never supplied to plugin Contexts. */
  readonly startupHostCapability?: { readonly token: string }
  readonly managedServiceUICapabilities?: readonly {
    readonly pluginId: string
    readonly pluginGeneration: string
    readonly token: string
    readonly startup?: boolean
  }[]
  readonly pluginActivation?: CordisXPluginActivationRecordV1
  readonly initialRegistryEpoch?: number
  readonly channelManager?: ChannelManagerProjectionV1
  readonly executionPlatform?: 'posix' | 'win32'
  readonly permission?: {
    readonly profileId: string
    readonly policies: readonly CordisXPersistedPermissionPolicyRecord[]
    readonly bridgeToken?: string
    readonly ownerSnapshot?: true
    readonly nativeOwnerReview?: true
  }
  readonly ownerPolicyVerification?: { readonly publicKey: string; readonly rendererId: string }
}

export interface RendererCompositionSource {
  /** An ESM composition module. The caller chooses whether boot is awaited. */
  readonly source: string
  /** Launch-specific module loaded by the cached production Host graph. */
  readonly hostGraphLaunchSource: string
  /** Secret-free identity for the stable Host graph cache. */
  readonly hostGraphStableIdentity: string
  /** Host-private composition data reused by alternative development transports. */
  readonly metadataSource: string
  readonly pluginsSource: string
  /** Files outside the ESM graph which must invalidate the composition. */
  readonly watchFiles: readonly string[]
  /** JSON-serializable per-session config for the immutable static standalone runtime entry. */
  readonly standaloneBootstrapConfig?: StandaloneBootstrapConfigV1
}

export interface ProductionRendererBundleAudit {
  readonly bytes: number
  readonly hasInlineSourceMap: boolean
}

async function assertStandaloneOwner(
  config: CordisXConfig,
  options: BuildRendererBundleOptions,
): Promise<boolean> {
  const owner = options.standaloneOwner
  if (
    options.standaloneOwnerDocumentBindings !== undefined
    && (options.managerPresentationMode !== 'standalone' || owner === undefined
      || options.ownerDocumentAuthority !== undefined)
  ) throw new Error('Standalone document bindings require an owner')
  if (
    options.standaloneDesktopPackageConfig !== undefined
    && (options.managerPresentationMode !== 'standalone' || options.playground === true || owner === undefined)
  ) throw new Error('Standalone package configuration requires an owner')
  if (options.managerPresentationMode !== 'standalone') {
    if (owner !== undefined) throw new Error('Standalone owner scope is only valid for the standalone Manager')
    return false
  }
  if (options.playground === true) {
    if (owner !== undefined) throw new Error('Standalone owner scope cannot be combined with Playground')
    return false
  }
  if (owner === undefined) {
    throw new Error('Standalone Manager runtime is not yet available outside the isolated UI Playground')
  }
  const activation = options.pluginActivation
  if (
    !/^[a-f0-9]{64}$/u.test(owner.rendererId)
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(owner.profileId)
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(owner.generation)
    || typeof owner.isCurrent !== 'function' || !isManagerBrowserOrigin(owner.managerOrigin)
    || options.profileId !== owner.profileId || options.generation !== owner.generation
    || options.permission?.profileId !== owner.profileId
    || options.permission.policies.some(policy => policy.key.profileId !== owner.profileId)
    || options.permission.bridgeToken !== undefined
      && options.permission.bridgeToken !== STANDALONE_PERMISSION_BINDING_MARKER
    || owner.installedPermissionPolicy === true
      && options.permission.bridgeToken !== STANDALONE_PERMISSION_BINDING_MARKER
    || owner.configuredChannelPermissionPolicy === true
      && options.permission.bridgeToken !== STANDALONE_PERMISSION_BINDING_MARKER
    || owner.configuredPluginPermissionPolicy !== undefined && (
        options.permission.bridgeToken !== STANDALONE_PERMISSION_BINDING_MARKER
        || !Array.isArray(owner.configuredPluginPermissionPolicy) || owner.configuredPluginPermissionPolicy.length > 256
        || new Set(owner.configuredPluginPermissionPolicy).size !== owner.configuredPluginPermissionPolicy.length
        || owner.configuredPluginPermissionPolicy.some(id => {
          const matches = config.plugins.filter(plugin => plugin.id === id)
          const plugin = matches[0]
          return id === 'channel' || matches.length !== 1 || !plugin?.enabled || plugin.package !== undefined
            || plugin.runtimeGraph === undefined || !isStandaloneRuntimeGraph(plugin.runtimeGraph, {
              origin: owner.managerOrigin,
              pluginId: plugin.id,
              generation: plugin.runtimeGraph.moduleGeneration,
            })
        })
      )
    || activation?.recordKind !== 'active' || !Array.isArray(activation.plugins)
    || activation.profileId !== owner.profileId
    || activation.runtimeGeneration !== owner.generation
    || !Number.isSafeInteger(options.initialRegistryEpoch) || (options.initialRegistryEpoch as number) < 0
    || options.pluginManagement !== undefined && options.pluginManagement.profileId !== owner.profileId
  ) throw new Error('Standalone Manager owner scope is invalid')
  const configuredPackages = config.plugins.filter(plugin => plugin.package !== undefined)
  for (const plugin of config.plugins) {
    if (
      plugin.standalonePolicySessions !== undefined && (
        !plugin.enabled || plugin.package === undefined || owner.installedPermissionPolicy !== true
        || !Array.isArray(plugin.standalonePolicySessions) || plugin.standalonePolicySessions.length > 48
        || !plugin.standalonePolicySessions.every(validAgentRuntimeSessionId)
        || new Set(plugin.standalonePolicySessions).size !== plugin.standalonePolicySessions.length
      )
    ) throw new Error('Standalone Manager Session policy projection is invalid')
    if (plugin.standalonePermissionManifest !== undefined) {
      if (
        plugin.standaloneUnavailable !== true || !plugin.enabled || plugin.package === undefined
        || owner.installedPermissionPolicy !== true
        || options.permission.bridgeToken !== STANDALONE_PERMISSION_BINDING_MARKER
      ) throw new Error('Standalone Manager unavailable permission projection is invalid')
      const manifest = normalizePluginManifest(plugin.standalonePermissionManifest, plugin.id)
      if (
        (manifest.schemaVersion !== 4 && manifest.schemaVersion !== 16 && manifest.schemaVersion !== 17)
        || manifest.services.length !== 0
      ) {
        throw new Error('Standalone Manager unavailable permission projection is invalid')
      }
      if (manifest.schemaVersion === 16 || manifest.schemaVersion === 17) {
        // Policy-only Agent declarations may name an owner-checked Session route but cannot execute a graph.
        if (
          manifest.capabilities.some(item =>
            isAgentRuntimePermission(item.name)
            && !isAgentPolicySessionDeclaration(item.name, item.scope as Record<string, unknown>)
          )
        ) throw new Error('Standalone Manager unavailable permission projection is invalid')
        normalizePluginManifest({
          $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V5,
          schemaVersion: 5,
          id: plugin.id,
          services: [],
          capabilities: manifest.capabilities.filter(item =>
            !isRuntimeExactRequestDeclaration(item) && !isChannelExactRequestDeclaration(item)
            && !isAgentRuntimePermission(item.name)
          ),
        }, plugin.id)
      }
    }
    if (
      plugin.standaloneUnavailable === true
      && (plugin.runtimeGraph !== undefined || plugin.enabled && plugin.package === undefined
        || plugin.config === null || typeof plugin.config !== 'object' || Array.isArray(plugin.config)
        || Object.keys(plugin.config).length !== 0 || plugin.manifest !== undefined
        || plugin.moduleFactorySource !== undefined || plugin.development !== undefined
        || plugin.distributionArtifact !== undefined)
    ) throw new Error('Standalone Manager unavailable plugin projection is invalid')
    if (plugin.enabled && plugin.standaloneUnavailable !== true && usesIsolatedWorker(plugin)) {
      throw new Error('Standalone Manager isolated worker projection is unavailable')
    }
    if (
      plugin.package === undefined && plugin.runtimeGraph !== undefined
      && !isStandaloneRuntimeGraph(plugin.runtimeGraph, {
        origin: owner.managerOrigin,
        pluginId: plugin.id,
        generation: plugin.runtimeGraph.moduleGeneration,
      })
    ) throw new Error('Standalone Manager plugin graph projection is unavailable')
  }
  if (configuredPackages.length !== activation.plugins.length) {
    throw new Error('Standalone Manager activation projection is incomplete')
  }
  const byId = new Map(configuredPackages.map(plugin => [plugin.id, plugin]))
  if (
    byId.size !== configuredPackages.length
    || new Set(activation.plugins.map(item => item.id)).size !== activation.plugins.length
  ) {
    throw new Error('Standalone Manager activation projection is invalid')
  }
  const desktopConfig = options.standaloneDesktopPackageConfig
  if (
    desktopConfig !== undefined && (
      desktopConfig.token !== 'renderer-binding-placeholder' || !Array.isArray(desktopConfig.plugins)
      || desktopConfig.plugins.length === 0 || desktopConfig.plugins.length > 256
      || new Set(desktopConfig.plugins).size !== desktopConfig.plugins.length
      || desktopConfig.plugins.some(id => {
        if (!/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(id)) return true
        const matches = config.plugins.filter(plugin => plugin.id === id)
        const plugin = matches[0]
        if (matches.length !== 1 || !plugin || plugin.standaloneUnavailable === true) return true
        if (plugin.package !== undefined) return !byId.has(id)
        const manifest = plugin.manifest
        return id === 'channel' || !plugin.enabled || !plugin.distributionArtifact || !plugin.runtimeGraph
          || !manifest || !('services' in manifest) || manifest.services.length !== 0
          || manifest.capabilities.length !== 0 || !isStandaloneRuntimeGraph(plugin.runtimeGraph, {
            origin: owner.managerOrigin,
            pluginId: plugin.id,
            generation: plugin.runtimeGraph.moduleGeneration,
          })
      })
    )
  ) throw new Error('Standalone package configuration projection is invalid')
  for (const item of activation.plugins) {
    const plugin = byId.get(item.id)
    if (
      !plugin || !plugin.package || plugin.enabled !== item.enabled || plugin.package.digest !== item.digest
      || plugin.package.version !== item.version || plugin.package.moduleGeneration !== item.moduleGeneration
      || JSON.stringify(plugin.package.dependencies) !== JSON.stringify(item.dependencies)
      || plugin.package.canonicalSource !== item.canonicalSource
    ) throw new Error('Standalone Manager activation projection is stale')
    if (
      plugin.enabled && plugin.standaloneUnavailable !== true && !isStandaloneRuntimeGraph(plugin.runtimeGraph, {
        origin: owner.managerOrigin,
        pluginId: plugin.id,
        generation: plugin.package.moduleGeneration,
      })
    ) throw new Error('Standalone Manager plugin graph projection is unavailable')
  }
  let current = false
  try {
    current = await owner.isCurrent() === true
  } catch { /* unavailable ownership never admits a renderer */ }
  if (!current) {
    throw new Error('Standalone Manager owner attachment is unavailable')
  }
  return true
}

function bundledArtifactGeneration(plugin: CordisXConfigPlugin, moduleSource: string): string {
  const digest = createHash('sha256')
    .update('cordisx.bundled-plugin-artifact.v1\0')
    .update(plugin.id)
    .update('\0')
    .update(moduleSource)
    .update('\0')
    .update(JSON.stringify({ config: plugin.config, manifest: plugin.manifest ?? null }))
    .digest('base64url')
  // This is an opaque, domain-separated generation token, not the package's
  // raw digest. Paths and source principals are never embedded or projected.
  return `artifact_${digest.slice(0, 40)}`
}

function usesIsolatedWorker(plugin: CordisXConfigPlugin): boolean {
  return plugin.manifest?.schemaVersion === 7
    || ((plugin.manifest?.schemaVersion === 5 || plugin.manifest?.schemaVersion === 6)
      && plugin.manifest.capabilities.some(capability =>
        capability.name === 'ui.host-dom.read' || capability.name === 'ui.host-dom.modify'
      ))
}

function isolatedWorkerArtifactSource(source: string): string {
  return `(() => {\n${source}\nglobalThis.__cordisxHostDomPluginModuleV1 = __cordisxPluginModule\n})()`
}

export interface RendererCompositionSourceOptions {
  /** Override the runtime import for development transports such as Vite. */
  readonly runtimeImport?: string
  /** Export the awaited runtime handle instead of fire-and-forget production boot. */
  readonly awaitBoot?: boolean
  /** Let a development module graph supply plugin namespaces without bundling them. */
  readonly omitPluginModules?: boolean
}

function importSpecifier(fromDirectory: string, absolutePath: string): string {
  const relative = path.relative(fromDirectory, absolutePath).replaceAll(path.sep, '/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

interface PluginReadmes {
  readonly default?: string
  readonly localized: Readonly<Record<string, string>>
  readonly files: readonly string[]
}

const README_FILE = /^README(?:\.([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*))?\.(?:md|markdown)$/iu

async function readPluginReadmesIn(directory: string): Promise<PluginReadmes> {
  try {
    const names = await readdir(directory)
    const matches = names.flatMap(name => {
      const match = README_FILE.exec(name)
      return match === null ? [] : [{ name, locale: match[1]?.toLocaleLowerCase() }]
    })
    const values = await Promise.all(matches.map(async ({ name, locale }) => ({
      file: path.join(directory, name),
      locale,
      source: await readFile(path.join(directory, name), 'utf8'),
    })))
    const fallback = values.find(value => value.locale === undefined)
    return {
      ...(fallback === undefined ? {} : { default: fallback.source }),
      localized: Object.fromEntries(
        values.flatMap(value => value.locale === undefined ? [] : [[value.locale, value.source]]),
      ),
      files: values.map(value => value.file),
    }
  } catch {
    return { localized: {}, files: [] }
  }
}

async function readPluginReadmes(entry: string): Promise<PluginReadmes> {
  const entryDirectory = path.dirname(entry)
  let directory = entryDirectory
  while (true) {
    const readmes = await readPluginReadmesIn(directory)
    if (readmes.files.length > 0) return readmes
    const packageRoot = await access(path.join(directory, 'package.json')).then(() => true).catch(() => false)
    if (packageRoot) return readmes
    const parent = path.dirname(directory)
    if (parent === directory) return { localized: {}, files: [] }
    directory = parent
  }
}

/**
 * Build the shared renderer composition module.
 *
 * Production esbuild and the Vite Playground both consume this source so the
 * development page cannot drift into a copied Host implementation.
 */
export async function buildRendererCompositionSource(
  config: CordisXConfig,
  options: BuildRendererBundleOptions = {},
  sourceOptions: RendererCompositionSourceOptions = {},
): Promise<RendererCompositionSource> {
  const attachedStandalone = await assertStandaloneOwner(config, options)
  if (attachedStandalone && (sourceOptions.omitPluginModules === true || sourceOptions.awaitBoot === true)) {
    throw new Error('Standalone Manager owner composition cannot use an implicit development bootstrap')
  }
  if (config.codex.agentLoopBackend === 'mock' && options.playground !== true) {
    throw new Error('config.codex.agentLoopBackend mock is available only in the explicit UI Playground')
  }
  const enabled = config.plugins.filter(plugin =>
    plugin.enabled && !(attachedStandalone && plugin.standaloneUnavailable)
  )
  for (const plugin of enabled) await access(plugin.entry)
  const [version, readmes, documentSets, pluginBundles] = await Promise.all([
    resolveOwningPackageVersion(import.meta.url, 'cordisx'),
    Promise.all(config.plugins.map(async plugin => {
      if (plugin.readmes !== undefined) {
        const { default: localizedDefault, ...localized } = plugin.readmes
        const fallback = plugin.readme ?? localizedDefault
        return {
          ...(fallback === undefined ? {} : { default: fallback }),
          localized,
          files: [],
        } satisfies PluginReadmes
      }
      if (plugin.readme !== undefined) {
        return { default: plugin.readme, localized: {}, files: [] } satisfies PluginReadmes
      }
      return await readPluginReadmes(plugin.entry)
    })),
    Promise.all(config.plugins.map(plugin =>
      plugin.documents === undefined
        ? readPluginDocuments(plugin.entry, plugin.id)
        : Promise.resolve({ documents: plugin.documents, files: [] })
    )),
    Promise.all(enabled.map(async plugin => {
      if (sourceOptions.omitPluginModules === true) {
        return {
          source: '',
          artifactGeneration: bundledArtifactGeneration(plugin, ''),
        }
      }
      if (plugin.runtimeGraph !== undefined && !usesIsolatedWorker(plugin)) {
        return {
          source: '',
          artifactGeneration: plugin.runtimeGraph.moduleGeneration,
        }
      }
      if (plugin.moduleFactorySource !== undefined) {
        return {
          source: plugin.moduleFactorySource,
          artifactGeneration: bundledArtifactGeneration(plugin, plugin.moduleFactorySource),
        }
      }
      const result = await build({
        entryPoints: [plugin.entry],
        bundle: true,
        format: 'iife',
        globalName: '__cordisxPluginModule',
        platform: 'browser',
        target: ['chrome120'],
        // This source is embedded in the production renderer payload.  An
        // inline map makes every plugin's original sources part of the CDP
        // injection, while Vite remains the development/debug transport.
        sourcemap: false,
        minifyWhitespace: true,
        minifySyntax: true,
        minifyIdentifiers: false,
        // Keep notices in the one injected artifact rather than creating an
        // unserved sidecar file for a write:false build.
        legalComments: 'inline',
        loader: { '.svg': 'text', '.css': 'text', '.png': 'dataurl' },
        jsx: 'automatic',
        jsxImportSource: 'cordisx/react',
        metafile: true,
        plugins: [cordisXReactVirtualModules(plugin.entry)],
        write: false,
        logLevel: 'silent',
      })
      if (result.metafile === undefined) {
        throw new Error(`esbuild produced no dependency metadata for plugin ${plugin.id}`)
      }
      assertNoPrivateReactBundle(result.metafile, `plugin ${plugin.id}`)
      const output = result.outputFiles[0]
      if (output === undefined) throw new Error(`esbuild produced no renderer bundle for plugin ${plugin.id}`)
      return {
        source: output.text,
        artifactGeneration: bundledArtifactGeneration(plugin, output.text),
      }
    })),
  ])

  const runtimeCandidates = [
    path.resolve(config.rootDir, 'packages/cli/src/renderer/runtime.ts'),
    path.resolve(config.rootDir, 'src/renderer/runtime.ts'),
    fileURLToPath(new URL('../renderer/runtime.ts', import.meta.url)),
    fileURLToPath(new URL('../renderer/runtime.js', import.meta.url)),
  ]
  let projectRuntime: string | undefined
  for (const candidate of runtimeCandidates) {
    projectRuntime = await access(candidate).then(() => candidate).catch(() => undefined)
    if (projectRuntime !== undefined) break
  }
  if (projectRuntime === undefined) throw new Error('CordisX renderer runtime could not be resolved')
  const runtimeImport = sourceOptions.runtimeImport ?? importSpecifier(config.rootDir, projectRuntime)
  const imports = [`import { installCordisX, installCordisXComposition } from ${JSON.stringify(runtimeImport)}`]
  const enabledIndexes = new Map(enabled.map((plugin, index) => [plugin.id, index]))
  const composition = `[${
    config.plugins.map((plugin, pluginIndex) => {
      const index = enabledIndexes.get(plugin.id)
      const isolatedWorker = index !== undefined && usesIsolatedWorker(plugin)
      const graphModule = index !== undefined && !isolatedWorker && sourceOptions.omitPluginModules !== true
        ? plugin.runtimeGraph
        : undefined
      const lazyGraphLoader = attachedStandalone && graphModule !== undefined && graphModule.stageSource !== undefined
      const moduleField = graphModule !== undefined
        ? lazyGraphLoader
          ? `, loadModule: () => (${graphModule.loadSource})`
          : `, module: __cordisxPluginGraphModules[${index}]`
        : index === undefined || isolatedWorker || sourceOptions.omitPluginModules === true
        ? ''
        : `, moduleFactory: (console) => { ${pluginBundles[index]!.source}\nreturn __cordisxPluginModule }`
      const isolatedArtifactField = index === undefined || !isolatedWorker || sourceOptions.omitPluginModules === true
        ? ''
        : `, isolatedArtifactSource: ${JSON.stringify(isolatedWorkerArtifactSource(pluginBundles[index]!.source))}`
      const artifactGenerationField = index === undefined || plugin.package !== undefined
        ? ''
        : `, artifactGeneration: ${JSON.stringify(pluginBundles[index]!.artifactGeneration)}`
      const configuredGraphField = attachedStandalone && plugin.package === undefined && graphModule !== undefined
        ? ', standaloneConfiguredGraph: true'
        : ''
      const unavailableField = attachedStandalone && plugin.standaloneUnavailable === true
        ? ', standaloneUnavailable: true'
        : ''
      const unavailablePermissionField = attachedStandalone && plugin.standalonePermissionManifest !== undefined
        ? `, standalonePermissionManifest: ${JSON.stringify(plugin.standalonePermissionManifest)}`
        : ''
      const policySessionsField = attachedStandalone && plugin.standalonePolicySessions !== undefined
        ? `, standalonePolicySessions: ${JSON.stringify(plugin.standalonePolicySessions)}`
        : ''
      const installedGraphField = attachedStandalone && plugin.package !== undefined && graphModule !== undefined
        ? ', standaloneInstalledGraph: true'
        : ''
      const readme = readmes[pluginIndex]
      const readmeField = readme?.default === undefined ? '' : `, readme: ${JSON.stringify(readme.default)}`
      const localizedReadmes = readme === undefined ? {} : {
        ...(readme.default === undefined ? {} : { default: readme.default }),
        ...readme.localized,
      }
      const readmesField = Object.keys(localizedReadmes).length === 0
        ? ''
        : `, readmes: ${JSON.stringify(localizedReadmes)}`
      const documentsField = documentSets[pluginIndex]?.documents.length
        ? `, documents: ${JSON.stringify(documentSets[pluginIndex]!.documents)}`
        : ''
      const routeSourceField = plugin.navigationSourceKey === undefined
        ? ''
        : `, navigationSourceKey: ${JSON.stringify(plugin.navigationSourceKey)}`
      const manifestField = plugin.manifest === undefined ? '' : `, manifest: ${JSON.stringify(plugin.manifest)}`
      const packageField = plugin.package === undefined ? '' : `, package: ${JSON.stringify(plugin.package)}`
      const distributionField = plugin.distributionArtifact === undefined
        ? ''
        : `, distributionArtifact: ${JSON.stringify(plugin.distributionArtifact)}`
      const developmentField = plugin.development === undefined
        ? ''
        : `, development: ${JSON.stringify(plugin.development)}`
      return `{ id: ${JSON.stringify(plugin.id)}, source: ${
        JSON.stringify(plugin.source ?? pathToFileURL(plugin.entry).href)
      }, enabled: ${plugin.enabled}, config: ${JSON.stringify(plugin.config)}, revision: ${
        plugin.revision ?? 0
      }${routeSourceField}${readmeField}${readmesField}${documentsField}${manifestField}${packageField}${distributionField}${developmentField}${artifactGenerationField}${configuredGraphField}${unavailableField}${unavailablePermissionField}${policySessionsField}${installedGraphField}${moduleField}${isolatedArtifactField} }`
    }).join(',')
  }]`
  const providers = [
    ...config.providers.filter(provider => provider.enabled).map(provider => ({
      id: provider.id,
      displayName: provider.displayName,
    })),
    ...(config.codex.agentLoopBackend === 'local-cli' ? [{ id: 'codex-local', displayName: 'Local Codex' }] : []),
  ]
  const nativeSessionBridgeToken = options.ownerDocumentAuthority === undefined
    ? undefined
    : issueNativeSessionHostToken(options.ownerDocumentAuthority)
  const ownerDocumentBindings = options.standaloneOwnerDocumentBindings ?? (options.ownerDocumentAuthority === undefined
    ? undefined
    : enabled.map((plugin, index) => {
      const source = plugin.source ?? pathToFileURL(plugin.entry).href
      const moduleGeneration = plugin.package?.moduleGeneration
        ?? pluginBundles[index]?.artifactGeneration
        ?? `${options.ownerDocumentAuthority!.generation}:${plugin.id}:bundled`
      return {
        source,
        pluginId: plugin.id,
        moduleGeneration,
        installationId: entityInstallationId(options.ownerDocumentAuthority!.profileId, plugin.id),
        pluginGeneration: entityPluginGeneration(moduleGeneration),
        token: issueOwnerDocumentPrincipalToken(options.ownerDocumentAuthority!.secret, {
          profileId: options.ownerDocumentAuthority!.profileId,
          generation: options.ownerDocumentAuthority!.generation,
          moduleGeneration,
          identity: { source, pluginId: plugin.id },
        }),
      }
    }))
  const permission = options.permission ?? { profileId: options.profileId ?? 'development', policies: [] }
  // A service declaration is insufficient. Bind only the active launcher provider
  // to the exact renderer artifact selected by this assembly.
  const serviceCapabilityOwners = options.generation === undefined ? [] : (options.serviceCapabilityOwners ?? [])
    .flatMap(owner => {
      const index = enabled.findIndex(plugin =>
        plugin.id === owner.pluginId
        && (plugin.source ?? pathToFileURL(plugin.entry).href) === owner.source
      )
      const plugin = enabled[index]
      if (
        !plugin || !plugin.manifest || !('services' in plugin.manifest)
        || !plugin.manifest.services?.some(service =>
          service.id === owner.serviceId && service.kind === owner.serviceKind
        )
      ) return []
      const moduleGeneration = plugin.package?.moduleGeneration ?? pluginBundles[index]?.artifactGeneration
      return moduleGeneration === undefined
        ? []
        : [{ ...owner, runtimeGeneration: options.generation!, moduleGeneration }]
    })
  if (options.playgroundSessionScenarios !== undefined && options.playground !== true) {
    throw new Error('Playground Session scenarios are available only in the explicit UI Playground')
  }
  const metadata = `{ version: ${JSON.stringify(version)}${
    attachedStandalone ? '' : `, workspaceCwd: ${JSON.stringify(config.rootDir)}`
  }, executionPlatform: ${
    JSON.stringify(options.executionPlatform ?? (process.platform === 'win32' ? 'win32' : 'posix'))
  }, providers: ${JSON.stringify(providers)}, profileId: ${JSON.stringify(permission.profileId)}, permissionPolicies: ${
    JSON.stringify(permission.policies)
  }${permission.ownerSnapshot === true ? ', ownerPermissionSnapshot: true' : ''}${
    permission.nativeOwnerReview === true ? ', nativeOwnerPermissionReview: true' : ''
  }${
    options.ownerPolicyVerification === undefined
      ? ''
      : `, ownerPolicyVerification: ${JSON.stringify(options.ownerPolicyVerification)}`
  }${options.playground === true ? ', hostKind: "playground"' : attachedStandalone ? ', hostKind: "standalone"' : ''}${
    attachedStandalone ? `, standaloneRendererId: ${JSON.stringify(options.standaloneOwner!.rendererId)}` : ''
  }${
    attachedStandalone && options.standaloneOwner!.installedPermissionPolicy === true
      ? ', standaloneInstalledPolicyReview: true'
      : ''
  }${
    attachedStandalone && options.standaloneOwner!.configuredChannelPermissionPolicy === true
      ? ', standaloneConfiguredPolicyReview: true'
      : ''
  }${
    attachedStandalone && (options.standaloneOwner!.configuredPluginPermissionPolicy?.length ?? 0) > 0
      ? `, standaloneConfiguredPluginPolicyReview: ${
        JSON.stringify(options.standaloneOwner!.configuredPluginPermissionPolicy)
      }`
      : ''
  }${
    options.managerPresentationMode === undefined
      ? ''
      : `, managerPresentationMode: ${JSON.stringify(options.managerPresentationMode)}`
  }${options.nativeAppVersion === undefined ? '' : `, nativeAppVersion: ${JSON.stringify(options.nativeAppVersion)}`}${
    !attachedStandalone && !options.playground && options.nativeModelSelectionCompatibility === 'unsupported'
      ? ', nativeModelSelectionCompatibility: "unsupported"'
      : ''
  }${config.codex.agentLoopBackend === 'mock' ? `, agentLoopBackend: "mock"` : ''}${
    options.appId === undefined ? '' : `, appId: ${JSON.stringify(options.appId)}`
  }${
    options.iconThemePreference === undefined
      ? ''
      : `, iconThemePreference: ${JSON.stringify(options.iconThemePreference)}`
  }${
    options.iconThemePreferenceBridgeToken === undefined
      ? ''
      : `, iconThemePreferenceBridgeToken: ${JSON.stringify(options.iconThemePreferenceBridgeToken)}`
  }${options.generation === undefined ? '' : `, generation: ${JSON.stringify(options.generation)}`}${
    options.providerBridgeToken === undefined
      ? ''
      : `, providerBridgeToken: ${JSON.stringify(options.providerBridgeToken)}`
  }${
    options.agentHistoryBridgeToken === undefined
      ? ''
      : `, agentHistoryBridgeToken: ${JSON.stringify(options.agentHistoryBridgeToken)}`
  }${
    options.configBridgeToken === undefined ? '' : `, configBridgeToken: ${JSON.stringify(options.configBridgeToken)}`
  }${
    options.standaloneDesktopPackageConfig === undefined
      ? ''
      : `, standaloneDesktopPackageConfig: ${JSON.stringify(options.standaloneDesktopPackageConfig)}`
  }${
    options.playgroundAgentSessionStoreToken === undefined
      ? ''
      : `, playgroundAgentSessionStoreToken: ${JSON.stringify(options.playgroundAgentSessionStoreToken)}`
  }${
    options.playgroundSessionScenarios === undefined
      ? ''
      : `, playgroundSessionScenarios: ${JSON.stringify(options.playgroundSessionScenarios)}`
  }${ownerDocumentBindings === undefined ? '' : `, ownerDocumentBindings: ${JSON.stringify(ownerDocumentBindings)}`}${
    nativeSessionBridgeToken === undefined
      ? ''
      : `, nativeSessionBridgeToken: ${JSON.stringify(nativeSessionBridgeToken)}`
  }${
    options.serviceConfigBridgeToken === undefined
      ? ''
      : `, serviceConfigBridgeToken: ${JSON.stringify(options.serviceConfigBridgeToken)}`
  }${
    options.channelCredentialBridgeToken === undefined
      ? ''
      : `, channelCredentialBridgeToken: ${JSON.stringify(options.channelCredentialBridgeToken)}`
  }${
    options.channelActionsBridgeToken === undefined
      ? ''
      : `, channelActionsBridgeToken: ${JSON.stringify(options.channelActionsBridgeToken)}`
  }${
    options.agentContextBridgeToken === undefined
      ? ''
      : `, agentContextBridgeToken: ${JSON.stringify(options.agentContextBridgeToken)}`
  }${
    options.pluginLifecycleBridgeToken === undefined
      ? ''
      : `, pluginLifecycleBridgeToken: ${JSON.stringify(options.pluginLifecycleBridgeToken)}`
  }${
    options.pluginManagement === undefined
      ? ''
      : `, pluginManagement: ${JSON.stringify(options.pluginManagement)}`
  }${
    options.pluginBundleSnapshot === undefined
      ? ''
      : `, pluginBundleSnapshot: ${JSON.stringify(options.pluginBundleSnapshot)}`
  }${
    options.certifiedPermissionChannelToken === undefined
      ? ''
      : `, certifiedPermissionChannelToken: ${JSON.stringify(options.certifiedPermissionChannelToken)}`
  }${
    options.managedServiceUICapabilities === undefined
      ? ''
      : `, managedServiceCapabilities: ${JSON.stringify(options.managedServiceUICapabilities)}`
  }${
    options.startupHostCapability === undefined
      ? ''
      : `, startupHostCapability: ${JSON.stringify(options.startupHostCapability)}`
  }${options.pluginActivation === undefined ? '' : `, pluginActivation: ${JSON.stringify(options.pluginActivation)}`}${
    options.initialRegistryEpoch === undefined
      ? ''
      : `, initialRegistryEpoch: ${JSON.stringify(options.initialRegistryEpoch)}`
  }${options.channelManager === undefined ? '' : `, channelManager: ${JSON.stringify(options.channelManager)}`}${
    serviceCapabilityOwners.length === 0 ? '' : `, serviceCapabilityOwners: ${JSON.stringify(serviceCapabilityOwners)}`
  }${
    permission.bridgeToken === undefined ? '' : `, permissionBridgeToken: ${JSON.stringify(permission.bridgeToken)}`
  } }`
  const runtimeGraphs = enabled.flatMap(plugin =>
    plugin.runtimeGraph === undefined || usesIsolatedWorker(plugin)
      ? []
      : [plugin.runtimeGraph]
  )
  const allStandaloneLazyGraphs = attachedStandalone && runtimeGraphs.length > 0
    && runtimeGraphs.every(graph => graph.stageSource !== undefined)
  const graphLoads = enabled.map(plugin =>
    plugin.runtimeGraph === undefined || usesIsolatedWorker(plugin)
      ? 'Promise.resolve(undefined)'
      : `(${plugin.runtimeGraph.loadSource})`
  )
  const graphLoadSource = runtimeGraphs.length === 0
    ? 'const __cordisxPluginGraphModules = []'
    : allStandaloneLazyGraphs
    ? runtimeGraphs.map(graph => `${graph.stageSource};`).join('\n')
    : `const __cordisxPluginGraphModules = await Promise.all([${graphLoads.join(',')}])`
  const graphPublishSource = runtimeGraphs.map(graph => `${graph.publishSource};`).join('\n')
  const graphRetireSource = runtimeGraphs.map(graph => `try { ${graph.retireSource}; } catch {}`).join('\n')
  const standaloneSignal = attachedStandalone ? ', undefined, signal' : ''
  const bootMetadata = attachedStandalone
    ? `{ ...${metadata}, standaloneReviewSession: verifySession, standaloneWriteUncertain: onResultUnknown, standalonePolicyAdopter: registerPolicyAdopter, standalonePermissionSigner: permissionSigner, standaloneCertifiedAdopter: registerCertifiedAdopter }`
    : metadata
  const boot = runtimeGraphs.length === 0
    ? `installCordisX(${composition}, ${bootMetadata}${standaloneSignal})`
    : `installCordisXComposition(async () => {
${graphLoadSource}
return ${composition}
}, ${bootMetadata}, () => {
${graphPublishSource}
}, () => {
${graphRetireSource}
}${standaloneSignal})`
  const compositionBoot = `const __cordisxCompositionBoot = ${boot}
globalThis.__cordisxCompositionBoot = __cordisxCompositionBoot`
  const registryBootstrap = attachedStandalone ? resourceRegistryInstallSource() : ''
  const hostGraphLaunchSource =
    `export async function bootCordisXComposition(installCordisX, installCordisXComposition, signal, verifySession, onResultUnknown, registerPolicyAdopter, permissionSigner, registerCertifiedAdopter) {
${registryBootstrap}
return await ${boot}
}
`
  const hostGraphStableIdentity = createHash('sha256')
    .update('cordisx.host-generation-composition.v1\0')
    .update(version)
    .update('\0')
    .update(runtimeImport)
    .update('\0')
    .update(composition)
    .update('\0')
    .update(JSON.stringify({
      workspaceCwd: config.rootDir,
      executionPlatform: options.executionPlatform ?? (process.platform === 'win32' ? 'win32' : 'posix'),
      providers,
      profileId: permission.profileId,
      playground: options.playground === true,
      attachedStandalone,
      managerPresentationMode: options.managerPresentationMode,
      standaloneCertifiedPublicKey: options.standaloneCertifiedPublicKey,
      agentLoopBackend: config.codex.agentLoopBackend,
      appId: options.appId,
      iconThemePreference: options.iconThemePreference,
    }))
    .digest('hex')
  const source = attachedStandalone
    ? `${imports.join('\n')}
export const certifiedWebPublicKey = ${JSON.stringify(options.standaloneCertifiedPublicKey ?? null)};
let __cordisxStandaloneStarted = false;
export function startStandaloneManagerComposition(signal, verifySession, onResultUnknown, registerPolicyAdopter, permissionSigner, registerCertifiedAdopter) {
  if (__cordisxStandaloneStarted || !signal || signal.aborted || typeof signal.addEventListener !== 'function') {
    throw new Error('Standalone Manager session is unavailable');
  }
  __cordisxStandaloneStarted = true;
  ${registryBootstrap};
  return Promise.resolve().then(() => {
    signal.throwIfAborted();
    return ${boot};
  }).catch(error => {
    globalThis.__cordisxPluginGenerationResourcesV1?.dispose();
    throw error;
  });
}
`
    : sourceOptions.awaitBoot === true
    ? `${
      imports.join('\n')
    }\n${registryBootstrap}\n${compositionBoot}\nexport const runtime = await __cordisxCompositionBoot\n`
    : `${
      imports.join('\n')
    }\n${registryBootstrap}\n${compositionBoot}\nvoid __cordisxCompositionBoot.catch(error => console.error('[cordisx] boot failed', error))\n`
  const standaloneBootstrapConfig: StandaloneBootstrapConfigV1 | undefined = attachedStandalone
      && sourceOptions.omitPluginModules !== true
      && enabled.every(plugin =>
        !usesIsolatedWorker(plugin) && plugin.runtimeGraph !== undefined
        && plugin.runtimeGraph.stageSource !== undefined
      )
    ? buildStandaloneBootstrapConfig({
      config,
      options,
      version,
      providers,
      permission,
      enabledIndexes,
      pluginBundles,
      readmes,
      documentSets,
      ownerDocumentBindings,
      nativeSessionBridgeToken,
      serviceCapabilityOwners,
    })
    : undefined
  if (attachedStandalone) await assertStandaloneOwner(config, options)
  return {
    source,
    hostGraphLaunchSource,
    hostGraphStableIdentity,
    metadataSource: metadata,
    pluginsSource: composition,
    watchFiles: [
      ...new Set([
        ...enabled.map(plugin => plugin.entry),
        ...enabled.flatMap(plugin => plugin.manifestFiles ?? []),
        ...readmes.flatMap(readme => readme.files),
        ...documentSets.flatMap(value => value.files),
      ]),
    ],
    ...(standaloneBootstrapConfig === undefined ? {} : { standaloneBootstrapConfig }),
  }
}

/** Resolve the same Host runtime for both prewarming and session composition. */
export function rendererRuntimeImport(): string {
  const runtimeExtension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
  return fileURLToPath(new URL(`../renderer/runtime.${runtimeExtension}`, import.meta.url))
}

/** Build the private launch against the exact immutable runtime and owner checks for this request. */
export async function buildStandaloneRendererParts(
  config: CordisXConfig,
  options: BuildRendererBundleOptions,
  standaloneRuntime: StandaloneRuntimeBundleCache,
) {
  if (options.standaloneOwner === undefined) throw new Error('Standalone runtime cache requires an owner')
  const runtimeImport = rendererRuntimeImport()
  const { source, standaloneBootstrapConfig } = await buildRendererCompositionSource(config, options, { runtimeImport })
  const parts = await standaloneRuntime.composeParts(source, runtimeImport, standaloneBootstrapConfig)
  await assertStandaloneOwner(config, options)
  return parts
}

/** Bundle the renderer host and every enabled plugin into one Cordis generation. */
export async function buildRendererBundle(
  config: CordisXConfig,
  options: BuildRendererBundleOptions = {},
  standaloneRuntime?: StandaloneRuntimeBundleCache,
): Promise<string> {
  // Config roots can be outside this checkout (for example shared-profile
  // launch tests). Keep the private Host runtime resolvable independently of
  // the configured plugin project; plugin source is already compiled above.
  if (standaloneRuntime !== undefined) {
    return (await buildStandaloneRendererParts(config, options, standaloneRuntime)).combined()
  }
  const runtimeExtension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
  const runtimeImport = rendererRuntimeImport()
  const { source } = await buildRendererCompositionSource(config, options, { runtimeImport })
  const trustFilter = options.standaloneOwner === undefined ? undefined : createStandaloneMarketplaceTrustFilter([
    fileURLToPath(new URL('../renderer/marketplace-trust.' + runtimeExtension, import.meta.url)),
    fileURLToPath(new URL('../permission-model-v4.' + runtimeExtension, import.meta.url)),
  ])

  const result = await build({
    stdin: { contents: source, resolveDir: config.rootDir, sourcefile: 'cordisx-composition.ts' },
    bundle: true,
    format: options.standaloneOwner === undefined ? 'iife' : 'esm',
    platform: 'browser',
    target: ['chrome120'],
    // Native production injection is one CDP payload.  Never put an inline
    // sourcemap in it: large maps can prevent the Desktop renderer from
    // reaching Page.addScriptToEvaluateOnNewDocument readiness.  Vite owns
    // development source maps and diagnostics independently.
    sourcemap: false,
    minifyWhitespace: true,
    minifySyntax: true,
    // Native mount/recovery diagnostics deliberately retain function names.
    minifyIdentifiers: false,
    legalComments: 'inline',
    ...(trustFilter === undefined ? {} : { plugins: [trustFilter.plugin] }),
    loader: { '.svg': 'text', '.css': 'text', '.png': 'dataurl' },
    write: false,
    logLevel: 'silent',
  })
  if (trustFilter && !trustFilter.applied()) throw new Error('Standalone Marketplace trust projection is unavailable')
  const output = result.outputFiles[0]
  if (output === undefined) throw new Error('esbuild produced no renderer bundle')
  if (options.standaloneOwner !== undefined) await assertStandaloneOwner(config, options)
  return output.text
}

/** Return bounded evidence without retaining a large renderer payload in a test worker. */
export async function auditProductionRendererBundle(
  config: CordisXConfig,
  options: BuildRendererBundleOptions = {},
): Promise<ProductionRendererBundleAudit> {
  const bundle = await buildRendererBundle(config, options)
  return {
    bytes: Buffer.byteLength(bundle),
    hasInlineSourceMap: bundle.includes('sourceMappingURL=data:'),
  }
}
