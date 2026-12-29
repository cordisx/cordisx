import {
  CONVERSATIONS_UI_CONFIG_NAMESPACE,
  type ConversationsStatusDockLayoutValue,
  DEFAULT_CONVERSATIONS_STATUS_DOCK_LAYOUT,
  HOST_MODEL_PREFERENCES_CONFIG_NAMESPACE,
} from './layered-config-namespaces.js'
import {
  HOST_SHORTCUTS_CONFIG_NAMESPACE,
  HOST_SHORTCUTS_NAMESPACE,
  isValidShortcutCatalogMap,
  isValidShortcutOverridesMap,
  normalizeShortcutCatalogMap,
  normalizeShortcutOverridesMap,
} from './layered-config-shortcuts.js'
import {
  DEFAULT_PANE_OBSERVABILITY_CONFIG,
  flattenPaneObservabilityPatch,
  HOST_PANE_OBSERVABILITY_CONFIG_NAMESPACE,
  HOST_PANE_OBSERVABILITY_NAMESPACE,
  isValidPaneStorageBaseDir,
  isValidPaneStorageSubdir,
  PANE_OBSERVABILITY_KEYS,
  type PaneActivityLogConfig,
  type PaneObservabilityConfig,
  type PaneObservabilityConfigKey,
  type PaneRecordingConfig,
  type PaneRecordingFps,
  type PaneRecordingMode,
  type PaneRecordingQuality,
  type PaneStorageConfig,
  unflattenPaneObservabilityConfig,
} from './layered-config-pane-observability.js'

export {
  CONVERSATIONS_UI_CONFIG_NAMESPACE,
  type ConversationsStatusDockLayoutValue,
  DEFAULT_CONVERSATIONS_STATUS_DOCK_LAYOUT,
  DEFAULT_PANE_OBSERVABILITY_CONFIG,
  flattenPaneObservabilityPatch,
  HOST_MODEL_PREFERENCES_CONFIG_NAMESPACE,
  HOST_PANE_OBSERVABILITY_CONFIG_NAMESPACE,
  HOST_PANE_OBSERVABILITY_NAMESPACE,
  HOST_SHORTCUTS_CONFIG_NAMESPACE,
  HOST_SHORTCUTS_NAMESPACE,
  isValidPaneStorageBaseDir,
  isValidPaneStorageSubdir,
  isValidShortcutCatalogMap,
  isValidShortcutOverridesMap,
  normalizeShortcutCatalogMap,
  normalizeShortcutOverridesMap,
  PANE_OBSERVABILITY_KEYS,
  type PaneActivityLogConfig,
  type PaneObservabilityConfig,
  type PaneObservabilityConfigKey,
  type PaneRecordingConfig,
  type PaneRecordingFps,
  type PaneRecordingMode,
  type PaneRecordingQuality,
  type PaneStorageConfig,
  unflattenPaneObservabilityConfig,
}

/**
 * Multi-layer configuration engine: `default -> platform -> [team slot] -> user`.
 *
 * Design invariants:
 * - Deterministic merge returning effective values, per-key provenance, and per-key lock state.
 * - `platform` layer may declare `lockedKeys` to prevent `team` and `user` layers from overriding them.
 * - `team` is a standard reserved extension slot (`ConfigLayerProvider` + `teamId?: string` hook),
 *   implemented as a no-op by default so org/team layers plug in with zero rewrite.
 * - Per-key `scope` metadata (`platform-only` | `user-overridable` | `user-only`) prevents
 *   non-admins from mutating system/network/OAuth secrets while enabling safe personal UI/model overrides.
 */

export type ConfigLayerName = 'default' | 'platform' | 'team' | 'user'
export const CONFIG_LAYER_ORDER: readonly ConfigLayerName[] = Object.freeze(['default', 'platform', 'team', 'user'])

export type ConfigKeyScope = 'platform-only' | 'user-overridable' | 'user-only'

export const CONFIG_NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,95}$/u
export const CONFIG_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u
export const MAX_LAYER_KEYS = 256

export interface LayeredConfigKeySpec<T = unknown> {
  readonly defaultValue: T
  readonly scope: ConfigKeyScope
  readonly validate?: (value: unknown) => boolean
  readonly normalize?: (value: unknown) => T
}

export interface LayeredConfigNamespaceSpec {
  readonly namespace: string
  readonly keys: Readonly<Record<string, LayeredConfigKeySpec>>
  /** Allow extensible keys not statically listed (e.g. plugin UI preferences). */
  readonly allowDynamicKeys?: boolean
  readonly defaultDynamicScope?: ConfigKeyScope
}

export interface ConfigLayerContext {
  readonly namespace: string
  readonly accountId?: string
  readonly teamId?: string
}

export interface ConfigLayerData {
  readonly values: Readonly<Record<string, unknown>>
  readonly lockedKeys?: readonly string[]
}

/** Standard pluggable provider contract for any configuration layer (including the reserved `team` slot). */
export interface ConfigLayerProvider {
  readonly layer: ConfigLayerName
  read(ctx: ConfigLayerContext): Promise<ConfigLayerData | undefined> | ConfigLayerData | undefined
}

export interface LayeredConfigResolution<
  T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly namespace: string
  readonly effective: T
  readonly provenance: Readonly<Record<string, ConfigLayerName>>
  readonly locked: Readonly<Record<string, boolean>>
  readonly scopes: Readonly<Record<string, ConfigKeyScope>>
  readonly layers: {
    readonly default: Readonly<Record<string, unknown>>
    readonly platform: Readonly<Record<string, unknown>>
    readonly team: Readonly<Record<string, unknown>>
    readonly user: Readonly<Record<string, unknown>>
  }
  readonly lockedKeys: readonly string[]
}

export type LayeredConfigMutationValidation =
  | { readonly ok: true; readonly normalized: Readonly<Record<string, unknown>> }
  | {
    readonly ok: false
    readonly status: 400 | 403
    readonly error:
      | 'INVALID_CONFIG_KEY'
      | 'INVALID_CONFIG_VALUE'
      | 'PLATFORM_ONLY_KEY'
      | 'CONFIG_KEY_LOCKED'
      | 'USER_ONLY_KEY'
    readonly key: string
    readonly message: string
  }

const SAFE_PREF_ID = /^[\w@][\w@.:/-]{0,159}$/u
export const BRANDING_ICON_ID_PATTERN = /^[a-f0-9]{16,64}\.(?:png|webp|svg)$/u
export const MAX_BRANDING_APP_NAME_LENGTH = 64

function isValidBrandingAppName(value: unknown): boolean {
  if (typeof value !== 'string') return false
  if (/[\r\n\u0000-\u001f\u007f]/u.test(value)) return false
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= MAX_BRANDING_APP_NAME_LENGTH
}

function normalizeBrandingAppName(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'CordisX'
}

function isStringArray(value: unknown, maxItems = 64): value is readonly string[] {
  return Array.isArray(value)
    && value.length <= maxItems
    && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 160 && SAFE_PREF_ID.test(item))
}

function normalizeStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([])
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !SAFE_PREF_ID.test(item) || seen.has(item)) continue
    seen.add(item)
    result.push(item)
    if (result.length >= 64) break
  }
  return Object.freeze(result)
}

function isSafeJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 8) return false
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) {
    return value.length <= 256 && value.every(entry => isSafeJsonValue(entry, depth + 1))
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    return entries.length <= 128
      && entries.every(([k, v]) =>
        k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && isSafeJsonValue(v, depth + 1)
      )
  }
  return false
}

/** Canonical Host UI preferences namespace (`host.ui`). */
export const HOST_UI_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: 'host.ui',
  keys: Object.freeze({
    theme: Object.freeze({
      defaultValue: 'system',
      scope: 'user-overridable' as const,
      validate: (value: unknown) => value === 'system' || value === 'light' || value === 'dark',
    }),
    appRailPosition: Object.freeze({
      defaultValue: 'left',
      scope: 'user-overridable' as const,
      validate: (value: unknown) => value === 'left' || value === 'top' || value === 'bottom',
    }),
    defaultLanding: Object.freeze({
      defaultValue: 'last-visited',
      scope: 'user-overridable' as const,
      validate: (value: unknown) =>
        typeof value === 'string'
        && (value === 'last-visited' || value === 'settings' || SAFE_PREF_ID.test(value)),
    }),
    compactSidebarDefault: Object.freeze({
      defaultValue: false,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    appRailOrder: Object.freeze({
      defaultValue: Object.freeze([] as readonly string[]),
      scope: 'user-overridable' as const,
      validate: (value: unknown) => isStringArray(value),
      normalize: normalizeStringArray,
    }),
    appRailFolded: Object.freeze({
      defaultValue: Object.freeze([] as readonly string[]),
      scope: 'user-overridable' as const,
      validate: (value: unknown) => isStringArray(value),
      normalize: normalizeStringArray,
    }),
  }),
})

/** Canonical Host model defaults namespace (`host.models`). */
export const HOST_MODELS_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: 'host.models',
  keys: Object.freeze({
    defaultProvider: Object.freeze({
      defaultValue: '',
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'string' && value.length <= 128,
    }),
    defaultModel: Object.freeze({
      defaultValue: '',
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'string' && value.length <= 160,
    }),
  }),
})

/** Canonical Host platform-only namespace (`host.platform`) for deployment-level controls. */
export const HOST_PLATFORM_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: 'host.platform',
  keys: Object.freeze({
    publicOrigin: Object.freeze({
      defaultValue: '',
      scope: 'platform-only' as const,
      validate: (value: unknown) => typeof value === 'string' && value.length <= 512,
    }),
    allowSelfRegistration: Object.freeze({
      defaultValue: true,
      scope: 'platform-only' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    oauthCallbackBase: Object.freeze({
      defaultValue: '',
      scope: 'platform-only' as const,
      validate: (value: unknown) => typeof value === 'string' && value.length <= 512,
    }),
  }),
})

/** Canonical Host PWA & Web branding namespace (`host.branding`). */
export const HOST_BRANDING_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: 'host.branding',
  keys: Object.freeze({
    appName: Object.freeze({
      defaultValue: 'CordisX',
      scope: 'user-overridable' as const,
      validate: isValidBrandingAppName,
      normalize: normalizeBrandingAppName,
    }),
    iconId: Object.freeze({
      defaultValue: null as string | null,
      scope: 'user-overridable' as const,
      validate: (value: unknown) =>
        value === null || (typeof value === 'string' && BRANDING_ICON_ID_PATTERN.test(value)),
    }),
  }),
})

/** Canonical Host execution & restart recovery namespace (`host.execution`). */
export interface HostExecutionConfig extends Readonly<Record<string, unknown>> {
  readonly restartAutoResumeEnabled: boolean
  readonly restartAutoResumeTtlMinutes: number
  readonly restartAutoResumeMaxAttempts: number
}

function isIntegerInRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

export const HOST_EXECUTION_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: 'host.execution',
  keys: Object.freeze({
    restartAutoResumeEnabled: Object.freeze({
      defaultValue: false,
      scope: 'platform-only' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    restartAutoResumeTtlMinutes: Object.freeze({
      defaultValue: 15,
      scope: 'platform-only' as const,
      validate: (value: unknown) => isIntegerInRange(value, 1, 120),
    }),
    restartAutoResumeMaxAttempts: Object.freeze({
      defaultValue: 2,
      scope: 'platform-only' as const,
      validate: (value: unknown) => isIntegerInRange(value, 1, 5),
    }),
  }),
})

export const BUILTIN_LAYERED_CONFIG_NAMESPACES: ReadonlyMap<string, LayeredConfigNamespaceSpec> = new Map([
  [HOST_UI_CONFIG_NAMESPACE.namespace, HOST_UI_CONFIG_NAMESPACE],
  [HOST_MODELS_CONFIG_NAMESPACE.namespace, HOST_MODELS_CONFIG_NAMESPACE],
  [HOST_MODEL_PREFERENCES_CONFIG_NAMESPACE.namespace, HOST_MODEL_PREFERENCES_CONFIG_NAMESPACE],
  [CONVERSATIONS_UI_CONFIG_NAMESPACE.namespace, CONVERSATIONS_UI_CONFIG_NAMESPACE],
  [HOST_PLATFORM_CONFIG_NAMESPACE.namespace, HOST_PLATFORM_CONFIG_NAMESPACE],
  [HOST_EXECUTION_CONFIG_NAMESPACE.namespace, HOST_EXECUTION_CONFIG_NAMESPACE],
  [HOST_BRANDING_CONFIG_NAMESPACE.namespace, HOST_BRANDING_CONFIG_NAMESPACE],
  [HOST_PANE_OBSERVABILITY_CONFIG_NAMESPACE.namespace, HOST_PANE_OBSERVABILITY_CONFIG_NAMESPACE],
  [HOST_SHORTCUTS_CONFIG_NAMESPACE.namespace, HOST_SHORTCUTS_CONFIG_NAMESPACE],
])

/** Reserved no-op `team` layer provider so future org/team layers plug in cleanly with zero rewrite. */
export const NOOP_TEAM_LAYER_PROVIDER: ConfigLayerProvider = Object.freeze({
  layer: 'team',
  read: () => undefined,
})

const PLUGIN_NAMESPACE_PATTERN = /^plugin:[a-z0-9][a-z0-9._-]{0,95}$/u

export function resolveNamespaceSpec(
  namespace: string,
  registry: ReadonlyMap<string, LayeredConfigNamespaceSpec> = BUILTIN_LAYERED_CONFIG_NAMESPACES,
): LayeredConfigNamespaceSpec | undefined {
  if (!CONFIG_NAMESPACE_PATTERN.test(namespace)) return undefined
  const registered = registry.get(namespace)
  if (registered) return registered
  if (PLUGIN_NAMESPACE_PATTERN.test(namespace)) {
    return {
      namespace,
      keys: Object.freeze({}),
      allowDynamicKeys: true,
      defaultDynamicScope: 'user-overridable',
    }
  }
  return undefined
}

function normalizeAndValidateKeyValue(
  spec: LayeredConfigNamespaceSpec,
  key: string,
  value: unknown,
): { readonly ok: true; readonly value: unknown; readonly scope: ConfigKeyScope } | {
  readonly ok: false
  readonly reason: 'unknown-key' | 'invalid-value'
} {
  if (!CONFIG_KEY_PATTERN.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
    return { ok: false, reason: 'unknown-key' }
  }
  const keySpec = spec.keys[key]
  if (!keySpec) {
    if (!spec.allowDynamicKeys) return { ok: false, reason: 'unknown-key' }
    if (!isSafeJsonValue(value)) return { ok: false, reason: 'invalid-value' }
    return { ok: true, value, scope: spec.defaultDynamicScope ?? 'user-overridable' }
  }
  if (keySpec.validate && !keySpec.validate(value)) {
    return { ok: false, reason: 'invalid-value' }
  }
  if (!keySpec.validate && !isSafeJsonValue(value)) {
    return { ok: false, reason: 'invalid-value' }
  }
  return {
    ok: true,
    value: keySpec.normalize ? keySpec.normalize(value) : value,
    scope: keySpec.scope,
  }
}

/**
 * Deterministically resolve a configuration namespace across all 4 ordered layers:
 * `default -> platform -> team -> user`.
 */
export function resolveLayeredConfig<
  T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
>(input: {
  readonly spec: LayeredConfigNamespaceSpec
  readonly platform?: ConfigLayerData
  readonly team?: ConfigLayerData
  readonly user?: ConfigLayerData
}): LayeredConfigResolution<T> {
  const { spec } = input
  const allKeys = new Set<string>(Object.keys(spec.keys))
  if (spec.allowDynamicKeys) {
    for (const source of [input.platform?.values, input.team?.values, input.user?.values]) {
      if (!source) continue
      for (const key of Object.keys(source)) {
        if (CONFIG_KEY_PATTERN.test(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
          allKeys.add(key)
        }
      }
    }
  }

  const defaultValues: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const platformValues: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const teamValues: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const userValues: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const effective: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const provenance: Record<string, ConfigLayerName> = Object.create(null) as Record<string, ConfigLayerName>
  const locked: Record<string, boolean> = Object.create(null) as Record<string, boolean>
  const scopes: Record<string, ConfigKeyScope> = Object.create(null) as Record<string, ConfigKeyScope>

  const platformLockedSet = new Set<string>(
    (input.platform?.lockedKeys ?? []).filter(key => CONFIG_KEY_PATTERN.test(key) && allKeys.has(key)),
  )
  const teamLockedSet = new Set<string>(
    (input.team?.lockedKeys ?? []).filter(key => CONFIG_KEY_PATTERN.test(key) && allKeys.has(key)),
  )

  for (const key of allKeys) {
    const keySpec = spec.keys[key]
    const scope: ConfigKeyScope = keySpec?.scope ?? spec.defaultDynamicScope ?? 'user-overridable'
    scopes[key] = scope

    // Layer 1: default
    if (keySpec && Object.hasOwn(keySpec, 'defaultValue')) {
      defaultValues[key] = keySpec.defaultValue
      effective[key] = keySpec.defaultValue
      provenance[key] = 'default'
    }

    // Layer 2: platform (skipped for `user-only` keys)
    if (scope !== 'user-only' && input.platform?.values && Object.hasOwn(input.platform.values, key)) {
      const check = normalizeAndValidateKeyValue(spec, key, input.platform.values[key])
      if (check.ok) {
        platformValues[key] = check.value
        effective[key] = check.value
        provenance[key] = 'platform'
      }
    }

    const lockedByPlatform = scope === 'platform-only' || platformLockedSet.has(key)

    // Layer 3: team (reserved standard extension slot; skipped when platform-only or locked by platform)
    if (
      !lockedByPlatform
      && scope !== 'user-only'
      && input.team?.values
      && Object.hasOwn(input.team.values, key)
    ) {
      const check = normalizeAndValidateKeyValue(spec, key, input.team.values[key])
      if (check.ok) {
        teamValues[key] = check.value
        effective[key] = check.value
        provenance[key] = 'team'
      }
    }

    const lockedForUser = lockedByPlatform || teamLockedSet.has(key)
    locked[key] = lockedForUser

    // Layer 4: user (only for user-overridable / user-only keys that are NOT locked)
    if (
      !lockedForUser
      && (scope === 'user-overridable' || scope === 'user-only')
      && input.user?.values
      && Object.hasOwn(input.user.values, key)
    ) {
      const check = normalizeAndValidateKeyValue(spec, key, input.user.values[key])
      if (check.ok) {
        userValues[key] = check.value
        effective[key] = check.value
        provenance[key] = 'user'
      }
    }
  }

  return Object.freeze({
    namespace: spec.namespace,
    effective: Object.freeze({ ...effective }) as T,
    provenance: Object.freeze({ ...provenance }),
    locked: Object.freeze({ ...locked }),
    scopes: Object.freeze({ ...scopes }),
    layers: Object.freeze({
      default: Object.freeze({ ...defaultValues }),
      platform: Object.freeze({ ...platformValues }),
      team: Object.freeze({ ...teamValues }),
      user: Object.freeze({ ...userValues }),
    }),
    lockedKeys: Object.freeze([...platformLockedSet].sort()),
  })
}

/** Validate a user-layer patch against schema scope & current platform/team locks. */
export function validateUserLayerMutation(input: {
  readonly spec: LayeredConfigNamespaceSpec
  readonly currentResolution: LayeredConfigResolution
  readonly values: Readonly<Record<string, unknown>>
}): LayeredConfigMutationValidation {
  const entries = Object.entries(input.values)
  if (entries.length > MAX_LAYER_KEYS) {
    return {
      ok: false,
      status: 400,
      error: 'INVALID_CONFIG_KEY',
      key: '*',
      message: 'Too many configuration keys in a single update',
    }
  }
  const normalized: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, rawValue] of entries) {
    const check = normalizeAndValidateKeyValue(input.spec, key, rawValue)
    if (!check.ok) {
      return {
        ok: false,
        status: 400,
        error: check.reason === 'unknown-key' ? 'INVALID_CONFIG_KEY' : 'INVALID_CONFIG_VALUE',
        key,
        message: check.reason === 'unknown-key'
          ? `Unknown configuration key "${key}" in namespace "${input.spec.namespace}"`
          : `Invalid value for configuration key "${key}"`,
      }
    }
    if (check.scope === 'platform-only') {
      return {
        ok: false,
        status: 403,
        error: 'PLATFORM_ONLY_KEY',
        key,
        message: `Configuration key "${key}" is platform-only and cannot be overridden by users`,
      }
    }
    if (input.currentResolution.locked[key] === true) {
      return {
        ok: false,
        status: 403,
        error: 'CONFIG_KEY_LOCKED',
        key,
        message: `Configuration key "${key}" is locked by platform policy`,
      }
    }
    normalized[key] = check.value
  }
  return { ok: true, normalized: Object.freeze({ ...normalized }) }
}

/** Validate a platform-layer patch against schema scope & key rules. */
export function validatePlatformLayerMutation(input: {
  readonly spec: LayeredConfigNamespaceSpec
  readonly values: Readonly<Record<string, unknown>>
}): LayeredConfigMutationValidation {
  const entries = Object.entries(input.values)
  if (entries.length > MAX_LAYER_KEYS) {
    return {
      ok: false,
      status: 400,
      error: 'INVALID_CONFIG_KEY',
      key: '*',
      message: 'Too many configuration keys in a single update',
    }
  }
  const normalized: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, rawValue] of entries) {
    const check = normalizeAndValidateKeyValue(input.spec, key, rawValue)
    if (!check.ok) {
      return {
        ok: false,
        status: 400,
        error: check.reason === 'unknown-key' ? 'INVALID_CONFIG_KEY' : 'INVALID_CONFIG_VALUE',
        key,
        message: check.reason === 'unknown-key'
          ? `Unknown configuration key "${key}" in namespace "${input.spec.namespace}"`
          : `Invalid value for configuration key "${key}"`,
      }
    }
    if (check.scope === 'user-only') {
      return {
        ok: false,
        status: 400,
        error: 'USER_ONLY_KEY',
        key,
        message: `Configuration key "${key}" is user-only and cannot be set at platform layer`,
      }
    }
    normalized[key] = check.value
  }
  return { ok: true, normalized: Object.freeze({ ...normalized }) }
}

/** Reusable multi-layer config engine orchestrating `default -> platform -> [team] -> user`. */
export class LayeredConfigEngine {
  private readonly namespaces = new Map<string, LayeredConfigNamespaceSpec>(BUILTIN_LAYERED_CONFIG_NAMESPACES)
  private platformProvider?: ConfigLayerProvider
  private teamProvider: ConfigLayerProvider
  private userProvider?: ConfigLayerProvider

  constructor(options?: {
    readonly namespaces?: readonly LayeredConfigNamespaceSpec[]
    readonly platformProvider?: ConfigLayerProvider
    readonly teamProvider?: ConfigLayerProvider
    readonly userProvider?: ConfigLayerProvider
  }) {
    for (const spec of options?.namespaces ?? []) {
      this.registerNamespace(spec)
    }
    if (options?.platformProvider) this.platformProvider = options.platformProvider
    this.teamProvider = options?.teamProvider ?? NOOP_TEAM_LAYER_PROVIDER
    if (options?.userProvider) this.userProvider = options.userProvider
  }

  registerNamespace(spec: LayeredConfigNamespaceSpec): void {
    if (!CONFIG_NAMESPACE_PATTERN.test(spec.namespace)) {
      throw new Error(`Invalid config namespace: ${spec.namespace}`)
    }
    this.namespaces.set(spec.namespace, spec)
  }

  registerLayerProvider(provider: ConfigLayerProvider): void {
    if (provider.layer === 'platform') this.platformProvider = provider
    else if (provider.layer === 'team') this.teamProvider = provider
    else if (provider.layer === 'user') this.userProvider = provider
  }

  getNamespaceSpec(namespace: string): LayeredConfigNamespaceSpec | undefined {
    return resolveNamespaceSpec(namespace, this.namespaces)
  }

  async resolve<T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
    ctx: ConfigLayerContext,
  ): Promise<LayeredConfigResolution<T> | undefined> {
    const spec = this.getNamespaceSpec(ctx.namespace)
    if (!spec) return undefined
    const [platform, team, user] = await Promise.all([
      this.platformProvider?.read(ctx),
      this.teamProvider.read(ctx),
      ctx.accountId ? this.userProvider?.read(ctx) : undefined,
    ])
    return resolveLayeredConfig<T>({
      spec,
      ...(platform ? { platform } : {}),
      ...(team ? { team } : {}),
      ...(user ? { user } : {}),
    })
  }
}
