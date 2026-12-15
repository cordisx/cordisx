import { type ApprovalReviewConfiguration, parseApprovalReviewConfiguration } from './approval-review-config.js'
import { parseSkillSource } from '../launcher/configured-skills.js'
import { type CodexCreationDefaults, parseCodexCreationDefaults } from '../codex-creation-settings.js'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, stat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseProfileModelOptions, PROFILE_MODEL_OPTION_KEYS } from './home-config-model-catalogs.js'
import {
  type CordisXPersistedPermissionPolicyRecord,
  isAgentCreatePolicy,
  normalizePersistedPermissionPolicyRecord,
  persistedPermissionRecordKey,
} from '../permission-persistence.js'
import { type HomeConfigProfileManagement, parseHomeConfigProfileManagement } from './home-config-management.js'
import { type HomeConfigEnvironmentVariable, parseHomeConfigEnvironmentVariables } from './home-config-environment.js'
import {
  DEFAULT_MARKETPLACE_TRUST_SOURCE,
  type HomeConfigMarketplaceSource,
  migrateMarketplaceConfigDocument,
  parseHomeConfigMarketplaceSources,
} from './home-config-marketplace.js'
import type { ManagedProviderRecord } from '../launcher/model-catalog/managed-provider-schema.js'
import {
  type ManagedServiceHostOptions,
  parseManagedServiceOptions,
} from '../launcher/managed-service-environment-policy.js'
import {
  type JsonValue,
  nonEmptyString,
  parseManagedServiceStartupConfig,
  portableId,
  record,
  rejectUnknownKeys,
} from './home-config-values.js'
import { parseIconThemePreference, parseManagedProviders } from './home-config-profile-private.js'
import { type HomeConfigModelServiceProvider, parseModelServiceProvider } from './home-config-model-service.js'
import { parseHomeConfigModelPreferences } from './home-config-model-preferences.js'
import type { ModelPreferencesMap } from '../model-service-contracts.js'
import { type HomeMcpConfig, parseHomeMcpConfig } from './home-config-mcp.js'
import { type HomeConfigPublisherGrantIssuer, parsePublisherGrantIssuer } from './home-config-issuers.js'
import { type ChatExecutionDefaults, parseChatExecutionDefaults } from '../chat-execution-settings.js'
import { captureHomeProfileInputs, fenceChangedHomeProfileInputs } from './home-profile-input-fence.js'
import { type HomeConfigPlugin, parseHomeConfigPlugin } from './home-config-plugin.js'
import {
  type HomeConfigAuth,
  type HomeConfigAuthProviderConfig,
  type HomeConfigWebAccess,
  parseHomeConfigAuth,
  parseHomeConfigWebAccess,
} from './home-config-web-auth.js'
import { parseHomeConfigUsagePricing } from './home-config-usage-pricing.js'
import type { HomeConfigUsagePricing } from '../usage-overview-contracts.js'
import { captureOwnedHomeServiceWriteCheck } from './profile-plugin-config-fence.js'
import { captureOwnedHomePermissionWriteCheck } from './owned-profile-permission-write.js'

export type { JsonValue } from './home-config-values.js'
export type {
  HomeConfigPlugin,
  HomeConfigPluginCandidate,
  HomeConfigPluginProfile,
  HomeConfigPluginService,
  HomeConfigPluginServiceCandidate,
  HomeConfigPluginServiceProfile,
  HomeConfigServiceApplies,
} from './home-config-plugin.js'
export type { HomeConfigPublisherGrantIssuer } from './home-config-issuers.js'
export type { HomeConfigModelServiceProvider, HomeConfigProviderProtocol } from './home-config-model-service.js'
export type { ManagedServiceHostOptions } from '../launcher/managed-service-environment-policy.js'
export type {
  HomeConfigAuth,
  HomeConfigAuthInstance,
  HomeConfigAuthOnboardingApprovalMode,
  HomeConfigAuthOnboardingMode,
  HomeConfigAuthOnboardingPolicy,
  HomeConfigAuthProviderConfig,
  HomeConfigWebAccess,
} from './home-config-web-auth.js'
export { DEFAULT_AUTH_ONBOARDING_POLICY, parseHomeConfigAuthOnboardingPolicy } from './home-config-web-auth.js'

export { redactedHomeConfig } from './home-config-profile-private.js'

export {
  DEFAULT_MARKETPLACE_TRUST_SOURCE,
  type HomeConfigMarketplaceSource,
  type HomeConfigMarketplaceSourceLocal,
} from './home-config-marketplace.js'

export type {
  HomeConfigHiddenMarketplaceEntry,
  HomeConfigMarketplaceSourceSelection,
  HomeConfigProfileManagement,
  HomeConfigProfileManagementMigrations,
} from './home-config-management.js'

export type HomeDataMode = 'shared' | 'host-isolated'

/** Host-owned, profile-scoped icon-theme preference. Opaque handles are never durable. */
export interface HomeConfigIconThemePreference {
  readonly revision: number
  readonly providerId: `builtin:${string}` | `plugin:${string}:${string}`
  readonly namespace: string
  readonly providerVersion: string
  readonly providerGeneration: string
}

/** Launcher-owned gateway process; declares and runs a CLIProxyAPI connection. */
export interface HomeConfigCliProxyProvider {
  readonly id: string
  readonly kind: 'cli-proxy-api'
  readonly displayName: string
  readonly baseUrl: string
  readonly apiKeyEnv: string
  readonly codexExecutable?: string
  readonly dataDir?: string
  readonly enabled?: boolean
  readonly timeoutMs?: number
}

export type HomeConfigProvider = HomeConfigCliProxyProvider | HomeConfigModelServiceProvider
export interface HomeConfigProfile {
  readonly displayName: string
  /** Captured by all new chats in this profile; changing it never rewrites an existing chat. */
  readonly chatExecution?: ChatExecutionDefaults
  readonly chatCreation?: CodexCreationDefaults
  readonly approvalReview?: ApprovalReviewConfiguration
  readonly dataMode: HomeDataMode
  /** Launch-scoped default for new native conversation drafts. */
  readonly defaultModelProvider?: string
  readonly configModelCatalogs?: Readonly<Record<string, string>>
  readonly dynamicModelCatalog?: boolean
  readonly nativeModelDiscovery?: boolean
  readonly selectorIcons?: import('../model-selector-branding.js').ModelSelectorIconOverrides
  readonly providerBindings?: readonly import('./home-config-model-catalogs.js').HomeConfigProviderBinding[]
  /** Host-private managed Provider records, including credentials. */
  readonly managedProviders?: readonly ManagedProviderRecord[]
  readonly iconTheme?: HomeConfigIconThemePreference
  readonly management?: HomeConfigProfileManagement
  /** Host-only launch configuration for installed manifest-v15 managed backends, keyed by plugin id. */
  readonly managedServiceStartupConfig?: Readonly<Record<string, JsonValue>>
  /** Host-owned runtime options for managed services (such as Aiden trace opt-out), keyed by plugin id. */
  readonly managedServiceOptions?: Readonly<Record<string, ManagedServiceHostOptions>>
}

export interface HomeConfigApp {
  readonly defaultProfile: string
  readonly profiles: Readonly<Record<string, HomeConfigProfile>>
}

export interface HomeConfig {
  readonly version: 1
  readonly defaultApp: string
  readonly mcp?: HomeMcpConfig
  readonly environmentVariables: readonly HomeConfigEnvironmentVariable[]
  readonly providers: readonly HomeConfigProvider[]
  readonly modelPreferences?: ModelPreferencesMap
  readonly modelPreferencesRevision?: number
  readonly plugins: readonly HomeConfigPlugin[]
  readonly permissions: readonly CordisXPersistedPermissionPolicyRecord[]
  readonly publisherGrantIssuers: readonly HomeConfigPublisherGrantIssuer[]
  readonly marketplaceSources: readonly HomeConfigMarketplaceSource[]
  /** Git skill source references installed for launched clients. */
  readonly skills?: readonly string[]
  /** Deployer-configurable LAN/public Web Manager access listener and canonical origin. */
  readonly webAccess?: HomeConfigWebAccess
  /** Host Web authentication settings (such as Feishu OAuth). */
  readonly auth?: HomeConfigAuth
  /** Optional official model pricing overrides and platform-specific usage cost rules. */
  readonly usagePricing?: HomeConfigUsagePricing
  readonly apps: Readonly<Record<string, HomeConfigApp>>
}

export interface HomeConfigPathOptions {
  readonly configPath?: string
  readonly env?: NodeJS.ProcessEnv
  readonly homedir?: string
}

export interface HomeConfigWriteOptions extends HomeConfigPathOptions {
  /** Maximum time spent waiting for another writer before failing. */
  readonly lockTimeoutMs?: number
  /** Delay between attempts to acquire the writer lock. */
  readonly lockRetryMs?: number
  /** Age at which an unreleased writer lock is diagnosed as stale. */
  readonly lockStaleMs?: number
}

const DEFAULT_LOCK_TIMEOUT_MS = 2_000
const DEFAULT_LOCK_RETRY_MS = 25
const DEFAULT_LOCK_STALE_MS = 30_000
function parseProvider(value: unknown, index: number): HomeConfigProvider {
  const label = `config.providers[${index}]`
  const provider = record(value, label)
  const id = nonEmptyString(provider.id, `${label}.id`)
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(id)) throw new Error(`${label}.id is invalid: ${id}`)
  if (provider.kind === 'model-service') {
    return parseModelServiceProvider(provider, label, { record, rejectUnknownKeys, nonEmptyString })
  }
  rejectUnknownKeys(provider, [
    'id',
    'kind',
    'displayName',
    'baseUrl',
    'apiKeyEnv',
    'codexExecutable',
    'dataDir',
    'enabled',
    'timeoutMs',
  ], label)
  if (provider.kind !== 'cli-proxy-api') {
    throw new Error(`${label}.kind must be cli-proxy-api or model-service`)
  }
  const displayName = nonEmptyString(provider.displayName, `${label}.displayName`)
  const baseUrl = nonEmptyString(provider.baseUrl, `${label}.baseUrl`)
  const apiKeyEnv = nonEmptyString(provider.apiKeyEnv, `${label}.apiKeyEnv`)
  if (provider.enabled !== undefined && typeof provider.enabled !== 'boolean') {
    throw new Error(`${label}.enabled must be a boolean`)
  }
  if (provider.timeoutMs !== undefined && !Number.isInteger(provider.timeoutMs)) {
    throw new Error(`${label}.timeoutMs must be an integer`)
  }
  return {
    id,
    kind: 'cli-proxy-api',
    displayName,
    baseUrl,
    apiKeyEnv,
    ...(provider.codexExecutable === undefined
      ? {}
      : { codexExecutable: nonEmptyString(provider.codexExecutable, `${label}.codexExecutable`) }),
    ...(provider.dataDir === undefined ? {} : { dataDir: nonEmptyString(provider.dataDir, `${label}.dataDir`) }),
    ...(provider.enabled === undefined ? {} : { enabled: provider.enabled }),
    ...(provider.timeoutMs === undefined ? {} : { timeoutMs: provider.timeoutMs as number }),
  }
}

function parseProfile(value: unknown, label: string): HomeConfigProfile {
  const profile = record(value, label)
  rejectUnknownKeys(profile, [
    'displayName',
    'dataMode',
    ...PROFILE_MODEL_OPTION_KEYS,
    'managedProviders',
    'iconTheme',
    'management',
    'managedServiceStartupConfig',
    'managedServiceOptions',
    'chatExecution',
    'chatCreation',
    'approvalReview',
  ], label)
  const displayName = nonEmptyString(profile.displayName, `${label}.displayName`)
  if (profile.dataMode !== 'shared' && profile.dataMode !== 'host-isolated' && profile.dataMode !== 'isolated') {
    throw new Error(`${label}.dataMode must be shared or host-isolated`)
  }
  // `isolated` was the v1 spelling for an opt-in private Host root. Reading it
  // does not rewrite the file; later writes use the explicit current spelling.
  const modelOptions = parseProfileModelOptions(profile, label)
  const managedProviders = parseManagedProviders(profile.managedProviders, `${label}.managedProviders`)
  const iconTheme = parseIconThemePreference(profile.iconTheme)
  const management = profile.management === undefined
    ? undefined
    : parseHomeConfigProfileManagement(profile.management, `${label}.management`)
  const chatExecution = parseChatExecutionDefaults(profile.chatExecution)
  const chatCreation = parseCodexCreationDefaults(profile.chatCreation)
  const approvalReview = parseApprovalReviewConfiguration(profile.approvalReview)
  return {
    displayName,
    ...(chatExecution === undefined ? {} : { chatExecution }),
    ...(chatCreation === undefined ? {} : { chatCreation }),
    ...(approvalReview === undefined ? {} : { approvalReview }),
    dataMode: profile.dataMode === 'isolated' ? 'host-isolated' : profile.dataMode,
    ...modelOptions,
    ...(managedProviders.length === 0 ? {} : { managedProviders }),
    ...(iconTheme === undefined ? {} : { iconTheme }),
    ...(management === undefined ? {} : { management }),
    ...(profile.managedServiceStartupConfig === undefined ? {} : {
      managedServiceStartupConfig: parseManagedServiceStartupConfig(
        profile.managedServiceStartupConfig,
        `${label}.managedServiceStartupConfig`,
      ),
    }),
    ...(profile.managedServiceOptions === undefined ? {} : {
      managedServiceOptions: parseManagedServiceOptions(
        profile.managedServiceOptions,
        `${label}.managedServiceOptions`,
      ),
    }),
  }
}

function parseApp(value: unknown, label: string): HomeConfigApp {
  const app = record(value, label)
  rejectUnknownKeys(app, ['defaultProfile', 'profiles'], label)
  const defaultProfile = portableId(app.defaultProfile, `${label}.defaultProfile`)
  const rawProfiles = record(app.profiles, `${label}.profiles`)
  const profiles: Record<string, HomeConfigProfile> = Object.create(null) as Record<string, HomeConfigProfile>
  for (const [profileId, rawProfile] of Object.entries(rawProfiles)) {
    portableId(profileId, `${label}.profiles profile id`)
    profiles[profileId] = parseProfile(rawProfile, `${label}.profiles.${profileId}`)
  }
  if (!Object.hasOwn(profiles, defaultProfile)) {
    throw new Error(`${label}.defaultProfile references missing profile: ${defaultProfile}`)
  }
  return { defaultProfile, profiles }
}

/** Strictly validate and normalize a version-1 CordisX home configuration. */
export function parseHomeConfig(value: unknown): HomeConfig {
  const config = migrateMarketplaceConfigDocument(record(value, 'config')).document
  rejectUnknownKeys(config, [
    'version',
    'defaultApp',
    'mcp',
    'environmentVariables',
    'providers',
    'modelPreferences',
    'modelPreferencesRevision',
    'plugins',
    'permissions',
    'publisherGrantIssuers',
    'marketplaceSources',
    'skills',
    'webAccess',
    'auth',
    'usagePricing',
    'apps',
  ], 'config')
  if (config.version !== 1) throw new Error('config.version must be 1')
  const defaultApp = portableId(config.defaultApp, 'config.defaultApp')
  const environmentVariables = parseHomeConfigEnvironmentVariables(config.environmentVariables)
  if (config.providers !== undefined && !Array.isArray(config.providers)) {
    throw new Error('config.providers must be an array')
  }
  const seenProviders = new Set<string>()
  const providers = (config.providers ?? []).map((value, index) => {
    const provider = parseProvider(value, index)
    if (seenProviders.has(provider.id)) throw new Error(`duplicate provider id: ${provider.id}`)
    seenProviders.add(provider.id)
    return provider
  })
  if (!Array.isArray(config.plugins)) throw new Error('config.plugins must be an array')
  const seenPlugins = new Set<string>()
  const plugins = config.plugins.map((value, index) => {
    const plugin = parseHomeConfigPlugin(value, index)
    if (seenPlugins.has(plugin.id)) throw new Error(`duplicate plugin id: ${plugin.id}`)
    seenPlugins.add(plugin.id)
    return plugin
  })
  if (config.permissions !== undefined && !Array.isArray(config.permissions)) {
    throw new Error('config.permissions must be an array')
  }
  const seenPermissions = new Set<string>()
  const permissions = (config.permissions ?? []).map((value, index) => {
    const policy = normalizePersistedPermissionPolicyRecord(value, `config.permissions[${index}]`)
    if (isAgentCreatePolicy(policy)) throw new Error('Agent creation policies belong to the service ledger')
    const key = persistedPermissionRecordKey(policy)
    if (seenPermissions.has(key)) throw new Error(`duplicate permission policy key at config.permissions[${index}]`)
    seenPermissions.add(key)
    return policy
  })
  if (config.publisherGrantIssuers !== undefined && !Array.isArray(config.publisherGrantIssuers)) {
    throw new Error('config.publisherGrantIssuers must be an array')
  }
  const publisherGrantIssuers = (config.publisherGrantIssuers ?? []).map(parsePublisherGrantIssuer)
  const seenIssuerKeys = new Set<string>()
  for (const issuer of publisherGrantIssuers) {
    const key = `${issuer.environment}:${issuer.id}:${issuer.keyId}`
    if (seenIssuerKeys.has(key)) throw new Error(`duplicate PublisherGrant issuer key: ${key}`)
    seenIssuerKeys.add(key)
  }
  if (
    config.skills !== undefined && (!Array.isArray(config.skills)
      || config.skills.some((source: unknown) => typeof source !== 'string' || !source.trim()))
  ) {
    throw new Error('config.skills must be an array of nonempty Git source strings')
  }
  const skills = config.skills as string[] | undefined
  for (const source of skills ?? []) parseSkillSource(source)
  const marketplaceSources = parseHomeConfigMarketplaceSources(config.marketplaceSources)
  const seenMarketplaceSources = new Set(marketplaceSources.map(source => source.url))
  const rawApps = record(config.apps, 'config.apps')
  const apps: Record<string, HomeConfigApp> = Object.create(null) as Record<string, HomeConfigApp>
  for (const [appId, rawApp] of Object.entries(rawApps)) {
    portableId(appId, 'config.apps app id')
    apps[appId] = parseApp(rawApp, `config.apps.${appId}`)
  }
  if (!Object.hasOwn(apps, defaultApp)) throw new Error(`config.defaultApp references missing app: ${defaultApp}`)
  for (const [appId, app] of Object.entries(apps)) {
    for (const [profileId, profile] of Object.entries(app.profiles)) {
      for (const source of profile.management?.sources ?? []) {
        if (!seenMarketplaceSources.has(source.url)) {
          throw new Error(
            `config.apps.${appId}.profiles.${profileId}.management.sources references missing Marketplace source: ${source.url}`,
          )
        }
      }
    }
  }
  const modelPreferences = parseHomeConfigModelPreferences(config.modelPreferences, 'config.modelPreferences')
  let modelPreferencesRevision: number | undefined
  if (config.modelPreferencesRevision !== undefined) {
    if (!Number.isSafeInteger(config.modelPreferencesRevision) || (config.modelPreferencesRevision as number) < 0) {
      throw new Error('config.modelPreferencesRevision must be a non-negative safe integer')
    }
    modelPreferencesRevision = config.modelPreferencesRevision as number
  }
  const webAccess = config.webAccess === undefined
    ? undefined
    : parseHomeConfigWebAccess(config.webAccess, 'config.webAccess')
  const auth = config.auth === undefined
    ? undefined
    : parseHomeConfigAuth(config.auth, 'config.auth')
  const usagePricing = parseHomeConfigUsagePricing(config.usagePricing, 'config.usagePricing')
  return {
    version: 1,
    defaultApp,
    ...(config.mcp === undefined ? {} : { mcp: parseHomeMcpConfig(config.mcp)! }),
    environmentVariables,
    providers,
    ...(modelPreferences === undefined ? {} : { modelPreferences }),
    ...(modelPreferencesRevision === undefined ? {} : { modelPreferencesRevision }),
    plugins,
    permissions,
    publisherGrantIssuers,
    marketplaceSources,
    ...(skills === undefined ? {} : { skills }),
    ...(webAccess === undefined ? {} : { webAccess }),
    ...(auth === undefined ? {} : { auth }),
    ...(usagePricing === undefined ? {} : { usagePricing }),
    apps,
  }
}

/** Return a new deterministic configuration for first launch or non-interactive setup. */
export function createDefaultHomeConfig(): HomeConfig {
  return {
    version: 1,
    defaultApp: 'codex',
    environmentVariables: [],
    providers: [],
    plugins: [],
    permissions: [],
    publisherGrantIssuers: [],
    marketplaceSources: [{ url: DEFAULT_MARKETPLACE_TRUST_SOURCE, enabled: true, trusted: true }],
    apps: {
      codex: {
        defaultProfile: 'default',
        profiles: {
          default: {
            displayName: 'Default',
            dataMode: 'shared',
          },
        },
      },
    },
  }
}

/** Resolve the exact Marketplace definitions selected by one Host profile. */
export function resolveHomeConfigMarketplaceSources(
  config: HomeConfig,
  profileId: string,
  appId = 'codex',
): readonly HomeConfigMarketplaceSource[] {
  const app = config.apps[appId]
  if (app === undefined) throw new Error(`Unknown CordisX app: ${appId}`)
  const profile = app.profiles[profileId]
  if (profile === undefined) throw new Error(`Unknown CordisX profile: ${profileId}`)
  if (profile.management === undefined) return config.marketplaceSources
  const definitions = new Map(config.marketplaceSources.map(source => [source.url, source]))
  return profile.management.sources.map(selection => {
    const source = definitions.get(selection.url)
    if (source === undefined) throw new Error(`Marketplace source definition is missing: ${selection.url}`)
    return { ...source, enabled: selection.enabled }
  })
}

/** Resolve `${CORDISX_HOME || ~/.cordisx}/config.json` without consulting the cwd. */
export function resolveHomeConfigPath(options: HomeConfigPathOptions = {}): string {
  if (options.configPath !== undefined) return path.resolve(options.configPath)
  const env = options.env ?? process.env
  const configuredHome = env.CORDISX_HOME?.trim()
  if (configuredHome !== undefined && configuredHome !== '' && !path.isAbsolute(configuredHome)) {
    throw new Error('CORDISX_HOME must be an absolute path')
  }
  const root = configuredHome === undefined || configuredHome === ''
    ? path.join(options.homedir ?? os.homedir(), '.cordisx')
    : configuredHome
  return path.resolve(root, 'config.json')
}

function normalizeOptions(options: string | HomeConfigWriteOptions | undefined): HomeConfigWriteOptions {
  return typeof options === 'string' ? { configPath: options } : (options ?? {})
}

async function readConfigDocument(configPath: string, label: string): Promise<unknown> {
  let text: string
  try {
    const pathStat = await lstat(configPath)
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
      throw new Error(`${label} target must be a regular file, not a symbolic link or directory: ${configPath}`)
    }
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    const handle = await open(configPath, constants.O_RDONLY | noFollow)
    try {
      const openedStat = await handle.stat()
      if (!openedStat.isFile()) {
        throw new Error(`${label} target must be a regular file: ${configPath}`)
      }
      if (pathStat.dev !== openedStat.dev || pathStat.ino !== openedStat.ino) {
        throw new Error(`${label} target changed while being opened: ${configPath}`)
      }
      text = await handle.readFile('utf8')
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error
    if (error instanceof Error && error.message.startsWith(`${label} target `)) throw error
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`${label} target must not be a symbolic link: ${configPath}`, { cause: error })
    }
    throw new Error(`failed to read ${label} at ${configPath}`, { cause: error })
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new Error(`invalid JSON in ${label} at ${configPath}`, { cause: error })
  }
}

function validateConfigDocument<Value>(
  value: unknown,
  configPath: string,
  label: string,
  parse: (value: unknown) => Value,
): Value {
  try {
    return parse(value)
  } catch (error) {
    throw new Error(`invalid ${label} at ${configPath}: ${(error as Error).message}`, { cause: error })
  }
}

/** Read one existing Host-owned JSON document through the shared no-follow fence and its owning parser. */
export async function loadValidatedConfigDocument<Value>(
  configPath: string,
  label: string,
  parse: (value: unknown) => Value,
): Promise<Value> {
  const absolutePath = path.resolve(configPath)
  return validateConfigDocument(await readConfigDocument(absolutePath, label), absolutePath, label, parse)
}

/** Atomically materialize a validated Host-owned document only when it is absent. */
export async function materializeValidatedConfigDocument<Value>(
  configPath: string,
  label: string,
  initial: unknown,
  parse: (value: unknown) => Value,
  options: ConfigDocumentWriteOptions = {},
): Promise<{ readonly status: 'existing' | 'created'; readonly value: Value }> {
  const absolutePath = path.resolve(configPath)
  const lock = await acquireLock(absolutePath, options, label)
  try {
    try {
      const existing = await readConfigDocument(absolutePath, label)
      return { status: 'existing', value: validateConfigDocument(existing, absolutePath, label, parse) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const value = validateConfigDocument(initial, absolutePath, label, parse)
    await publishAtomic(absolutePath, initial, label)
    return { status: 'created', value }
  } finally {
    await lock.release()
  }
}

async function readValidated(configPath: string): Promise<HomeConfig> {
  return await loadValidatedConfigDocument(configPath, 'home config', parseHomeConfig)
}

/** Load an existing home configuration without creating or mutating it. */
export async function loadHomeConfig(options?: string | HomeConfigPathOptions): Promise<HomeConfig> {
  const normalized = typeof options === 'string' ? { configPath: options } : (options ?? {})
  return readValidated(resolveHomeConfigPath(normalized))
}

interface PrivateDirectoryPolicy {
  readonly allowTightenExisting: boolean
  /** Explicit CORDISX_HOME must be owned before CordisX changes its mode. */
  readonly requireCurrentUserOwnership: boolean
}

async function ensurePrivateDirectory(directory: string, policy: PrivateDirectoryPolicy): Promise<void> {
  let created: string | undefined
  try {
    created = await mkdir(directory, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new Error(`failed to create CordisX home directory: ${directory}`, { cause: error })
  }
  const metadata = await lstat(directory)
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`CordisX home must be a real directory, not a symbolic link: ${directory}`)
  }
  if (created !== undefined) {
    if (process.platform !== 'win32') await chmod(directory, 0o700)
    return
  }
  if (process.platform !== 'win32' && (metadata.mode & 0o077) !== 0) {
    if (policy.allowTightenExisting) {
      if (policy.requireCurrentUserOwnership) {
        const uid = process.getuid?.()
        if (uid === undefined || metadata.uid !== uid) {
          throw new Error(
            `CordisX home must be owned by the current user before CordisX can make it private: ${directory}`,
          )
        }
      }
      await chmod(directory, 0o700)
      return
    }
    throw new Error(`CordisX home must already be private (0700): ${directory}`)
  }
}

/** Validate or create the selected CordisX home without creating config.json. */
export async function ensureCordisXHomeDirectory(options: HomeConfigPathOptions = {}): Promise<string> {
  const directory = path.dirname(resolveHomeConfigPath(options))
  await ensurePrivateDirectory(directory, privateDirectoryPolicy(options))
  return directory
}

function privateDirectoryPolicy(options: HomeConfigWriteOptions): PrivateDirectoryPolicy {
  if (options.configPath !== undefined) {
    return { allowTightenExisting: false, requireCurrentUserOwnership: false }
  }
  const env = options.env ?? process.env
  const override = env.CORDISX_HOME?.trim()
  if (override === undefined || override === '') {
    return { allowTightenExisting: true, requireCurrentUserOwnership: false }
  }
  return { allowTightenExisting: true, requireCurrentUserOwnership: true }
}

function positiveDuration(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a non-negative number`)
  return value
}

async function acquireLock(configPath: string, options: HomeConfigWriteOptions, label = 'home config'): Promise<{
  readonly release: () => Promise<void>
}> {
  const lockPath = `${configPath}.lock`
  const timeoutMs = positiveDuration(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS, 'lockTimeoutMs')
  const retryMs = positiveDuration(options.lockRetryMs, DEFAULT_LOCK_RETRY_MS, 'lockRetryMs')
  const staleMs = positiveDuration(options.lockStaleMs, DEFAULT_LOCK_STALE_MS, 'lockStaleMs')
  const startedAt = Date.now()
  for (;;) {
    try {
      const handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
      try {
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`)
        await handle.sync()
      } catch (error) {
        await handle.close().catch(() => undefined)
        await unlink(lockPath).catch(() => undefined)
        throw error
      }
      let released = false
      return {
        release: async () => {
          if (released) return
          released = true
          await handle.close()
          await unlink(lockPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error
          })
        },
      }
    } catch (error) {
      const fsError = error as NodeJS.ErrnoException
      if (fsError.code !== 'EEXIST') throw error
      try {
        const lockStat = await stat(lockPath)
        const ageMs = Math.max(0, Date.now() - lockStat.mtimeMs)
        if (ageMs >= staleMs) {
          throw new Error(`${label} lock appears stale (${Math.round(ageMs)}ms old): ${lockPath}`)
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw statError
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`timed out waiting for ${label} lock: ${lockPath}`)
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs))
    }
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let handle
  try {
    handle = await open(directory, constants.O_RDONLY)
    await handle.sync()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EISDIR' && code !== 'EPERM') throw error
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function publishAtomic(configPath: string, config: unknown, label = 'home config'): Promise<void> {
  const directory = path.dirname(configPath)
  const temporaryPath = path.join(directory, `.${path.basename(configPath)}.${process.pid}.${randomUUID()}.tmp`)
  const handle = await open(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
  let published = false
  try {
    await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    try {
      const targetStat = await lstat(configPath)
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error(`refusing to replace non-regular ${label} target: ${configPath}`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await rename(temporaryPath, configPath)
    published = true
    await chmod(configPath, 0o600)
    await syncDirectory(directory)
  } finally {
    await handle.close().catch(() => undefined)
    if (!published) await unlink(temporaryPath).catch(() => undefined)
  }
}

export interface ConfigDocumentWriteOptions {
  readonly lockTimeoutMs?: number
  readonly lockRetryMs?: number
  readonly lockStaleMs?: number
}

/**
 * Atomically update one already-existing Host-owned JSON document with its own
 * parser. This deliberately does not apply HomeConfig defaults or semantics.
 */
export async function updateConfigDocumentAtomic(
  configPath: string,
  label: string,
  validate: (value: unknown) => void,
  updater: (current: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>,
  options: ConfigDocumentWriteOptions = {},
): Promise<Record<string, unknown>> {
  const absolutePath = path.resolve(configPath)
  const lock = await acquireLock(absolutePath, options, label)
  try {
    const current = await readConfigDocument(absolutePath, label)
    validate(current)
    const source = record(current, label)
    const updated = await updater(source)
    validate(updated)
    await publishAtomic(absolutePath, updated, label)
    return updated
  } finally {
    await lock.release()
  }
}

/**
 * Load the validated home configuration, creating deterministic defaults once
 * when it is absent. Existing invalid content is never replaced.
 */
export async function ensureHomeConfig(options?: string | HomeConfigWriteOptions): Promise<HomeConfig> {
  const normalized = normalizeOptions(options)
  const configPath = resolveHomeConfigPath(normalized)
  await ensureCordisXHomeDirectory(normalized)
  const lock = await acquireLock(configPath, normalized)
  try {
    try {
      const document = await readConfigDocument(configPath, 'home config')
      const migration = migrateMarketplaceConfigDocument(record(document, 'config'))
      const existing = validateConfigDocument(migration.document, configPath, 'home config', parseHomeConfig)
      if (migration.migrated) await publishAtomic(configPath, existing)
      await chmod(configPath, 0o600)
      return existing
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const initial = createDefaultHomeConfig()
    await publishAtomic(configPath, initial)
    return initial
  } finally {
    await lock.release()
  }
}

/**
 * Serialize a read-modify-write operation across CordisX processes. The
 * updater may be asynchronous; its result is strictly revalidated before the
 * original file is atomically replaced.
 */
export async function updateHomeConfigAtomic(
  updater: (current: HomeConfig) => HomeConfig | Promise<HomeConfig>,
  options?: string | HomeConfigWriteOptions,
): Promise<HomeConfig> {
  const normalized = normalizeOptions(options)
  const configPath = resolveHomeConfigPath(normalized)
  await ensureCordisXHomeDirectory(normalized)
  const lock = await acquireLock(configPath, normalized)
  try {
    let current: HomeConfig
    try {
      current = await readValidated(configPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      current = createDefaultHomeConfig()
    }
    const checkOwnedServiceWrite = captureOwnedHomeServiceWriteCheck(configPath, current)
    const checkOwnedPermissionWrite = captureOwnedHomePermissionWriteCheck(configPath, current)
    const previousInputs = captureHomeProfileInputs(current)
    const updated = parseHomeConfig(await updater(current))
    checkOwnedServiceWrite(updated)
    checkOwnedPermissionWrite(updated)
    const releaseProfileInputs = await fenceChangedHomeProfileInputs(
      configPath,
      previousInputs,
      updated,
    )
    try {
      await publishAtomic(configPath, updated)
      return updated
    } finally {
      await releaseProfileInputs()
    }
  } finally {
    await lock.release()
  }
}

/** Read the complete existing document while excluding normal CordisX config writers. */
export async function withLockedExistingHomeConfig<T>(
  configPath: string,
  action: (raw: unknown) => Promise<T>,
): Promise<T> {
  const absolutePath = path.resolve(configPath)
  const lock = await acquireLock(absolutePath, {}, 'home config')
  try {
    const raw = await readConfigDocument(absolutePath, 'home config')
    validateConfigDocument(raw, absolutePath, 'home config', parseHomeConfig)
    return await action(raw)
  } finally {
    await lock.release()
  }
}
