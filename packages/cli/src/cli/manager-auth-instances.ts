import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  AUTH_PROVIDER_ID_PATTERN,
  type AuthProviderConfigFieldDescriptorV1,
  type AuthProviderKind,
  type AuthProviderProtocolV1,
} from '../auth-provider-contract.js'
import { type HomeConfig, updateHomeConfigAtomic } from '../config/home-config.js'
import {
  configuredPublicOrigins,
  DEFAULT_AUTH_ONBOARDING_POLICY,
  type HomeConfigAuth,
  type HomeConfigAuthInstance,
  type HomeConfigAuthOnboardingPolicy,
  type HomeConfigAuthProviderConfig,
  type HomeConfigWebAccess,
  parseHomeConfigAuthOnboardingPolicy,
  parseHomeConfigAuthProviderConfig,
  parseHomeConfigWebAccess,
} from '../config/home-config-web-auth.js'
import { BUILTIN_ROLE_DEFINITIONS, ROLE_ID_PATTERN } from '../rbac-policy.js'
import { buildAuthProviderHostContext } from './manager-auth-host-context.js'
import type { AuthProviderRegistry, RegisteredAuthProvider } from './manager-auth-providers.js'
import type { ManagerRbacStore } from './manager-rbac-store.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'

export interface DescribedAuthProviderType {
  readonly type: string
  readonly id: string
  readonly label: string
  readonly labelEn?: string
  readonly defaultDisplayName: string
  readonly defaultDisplayNameEn?: string
  readonly protocol: AuthProviderProtocolV1
  readonly description?: string
  readonly descriptionEn?: string
  readonly icon?: string
  readonly badgeColor?: string
  readonly fields: readonly AuthProviderConfigFieldDescriptorV1[]
  readonly configFields: readonly AuthProviderConfigFieldDescriptorV1[]
}

export interface DescribedAuthInstance {
  readonly id: string
  readonly type: string
  readonly typeLabel: string
  readonly typeLabelEn?: string
  readonly displayName: string
  readonly displayNameEn?: string
  readonly label: string
  readonly labelEn?: string
  readonly protocol: AuthProviderProtocolV1
  readonly kind: AuthProviderKind
  readonly icon?: string
  readonly badgeColor?: string
  readonly enabled: boolean
  readonly allowRegistration: boolean
  readonly defaultRoleId?: string
  readonly ready: boolean
  readonly configured: boolean
  readonly statusNote?: string
  readonly statusNoteEn?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly callbackUrl: string
  readonly startUrl: string
  readonly fields?: readonly AuthProviderConfigFieldDescriptorV1[]
  readonly configFields?: readonly AuthProviderConfigFieldDescriptorV1[]
  readonly config?: HomeConfigAuthProviderConfig
}

export interface AuthInstanceContextOptions {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly authProviderRegistry: AuthProviderRegistry
  readonly ensureAuthProvidersLoaded?: () => Promise<void>
  readonly getPublicOrigin: () => string | undefined
  readonly requestOrigin: string
  readonly webAccess?: HomeConfigWebAccess | undefined
  readonly authProviderFetch?: (input: string, init?: RequestInit) => Promise<Response>
  readonly authProviderApiBaseUrl?: string
  readonly cookieSuffix?: string
  readonly rbacStore?: ManagerRbacStore | undefined
  readonly env?: NodeJS.ProcessEnv
}

async function listOnboardingRoles(rbacStore?: ManagerRbacStore) {
  const roles = rbacStore ? await rbacStore.listRoles() : BUILTIN_ROLE_DEFINITIONS
  return roles
    .filter(role => role.id !== 'admin')
    .map(role => ({
      id: role.id,
      label: role.label,
      ...(role.labelEn ? { labelEn: role.labelEn } : {}),
    }))
}

export function describeProviderTypes(
  registry: AuthProviderRegistry,
): readonly DescribedAuthProviderType[] {
  return registry.list().map((driver: RegisteredAuthProvider) => {
    const fields = driver.configFields ?? []
    const defaultDisplayName = driver.defaultDisplayName ?? driver.displayName
    const defaultDisplayNameEn = driver.defaultDisplayNameEn ?? driver.displayNameEn
    return {
      type: driver.id,
      id: driver.id,
      label: driver.displayName,
      ...(driver.displayNameEn ? { labelEn: driver.displayNameEn } : {}),
      defaultDisplayName,
      ...(defaultDisplayNameEn ? { defaultDisplayNameEn } : {}),
      protocol: driver.protocol,
      ...(driver.description ? { description: driver.description } : {}),
      ...(driver.descriptionEn ? { descriptionEn: driver.descriptionEn } : {}),
      ...(driver.icon ? { icon: driver.icon } : {}),
      ...(driver.badgeColor ? { badgeColor: driver.badgeColor } : {}),
      fields,
      configFields: fields,
    }
  })
}

/**
 * Project concrete auth instances from `HomeConfig.auth`.
 * - Uses `auth.instances` when explicitly persisted.
 * - Otherwise auto-migrates/projects legacy `auth.providers[id]` entries (plus always-enabled programmatic test drivers).
 */
export function resolveConfiguredAuthInstances(
  auth: HomeConfigAuth | undefined,
  registry: AuthProviderRegistry,
): readonly HomeConfigAuthInstance[] {
  if (auth?.instances !== undefined) {
    return [...auth.instances]
  }
  const result: HomeConfigAuthInstance[] = []
  const seen = new Set<string>()
  for (const [legacyId, rawCfg] of Object.entries(auth?.providers ?? {})) {
    const rawType = typeof rawCfg.type === 'string' && AUTH_PROVIDER_ID_PATTERN.test(rawCfg.type)
      ? rawCfg.type
      : legacyId
    const driver = registry.get(rawType)
    const customName = typeof rawCfg.displayName === 'string' && rawCfg.displayName.trim()
      ? rawCfg.displayName.trim()
      : undefined
    const displayName = customName ?? driver?.displayName ?? legacyId
    result.push({
      id: legacyId,
      type: driver?.id ?? rawType,
      displayName,
      enabled: rawCfg.enabled === true,
      allowRegistration: rawCfg.allowRegistration === false
        ? false
        : rawCfg.allowSelfRegistration === false
        ? false
        : true,
      ...(typeof rawCfg.defaultRoleId === 'string' && AUTH_PROVIDER_ID_PATTERN.test(rawCfg.defaultRoleId)
        ? { defaultRoleId: rawCfg.defaultRoleId }
        : {}),
      config: rawCfg,
    })
    seen.add(legacyId)
  }
  for (const driver of registry.list()) {
    if (seen.has(driver.id)) continue
    if (driver.isEnabled(undefined)) {
      result.push({
        id: driver.id,
        type: driver.id,
        displayName: driver.displayName,
        enabled: true,
        config: { enabled: true },
      })
      seen.add(driver.id)
    }
  }
  return result
}

export function effectiveInstanceDriverConfig(
  instance: HomeConfigAuthInstance,
): HomeConfigAuthProviderConfig {
  return {
    ...(instance.config ?? {}),
    enabled: instance.enabled,
  }
}

export function findAuthInstanceForRoute(
  instanceId: string,
  auth: HomeConfigAuth | undefined,
  registry: AuthProviderRegistry,
): {
  readonly instance: HomeConfigAuthInstance
  readonly driver: RegisteredAuthProvider
  readonly effectiveConfig: HomeConfigAuthProviderConfig
} | undefined {
  const configured = resolveConfiguredAuthInstances(auth, registry)
  const matched = configured.find(item => item.id === instanceId)
  if (matched) {
    const driver = registry.get(matched.type)
    if (!driver) return undefined
    return {
      instance: matched,
      driver,
      effectiveConfig: effectiveInstanceDriverConfig(matched),
    }
  }
  const directDriver = registry.get(instanceId)
  if (!directDriver) return undefined
  const legacyCfg = auth?.providers?.[instanceId]
  const fallbackInstance: HomeConfigAuthInstance = {
    id: instanceId,
    type: directDriver.id,
    displayName: directDriver.displayName,
    enabled: directDriver.isEnabled(legacyCfg),
    ...(legacyCfg ? { config: legacyCfg } : {}),
  }
  return {
    instance: fallbackInstance,
    driver: directDriver,
    effectiveConfig: legacyCfg ?? { enabled: fallbackInstance.enabled },
  }
}

export function generateUniqueAuthInstanceId(type: string, existingIds: ReadonlySet<string>): string {
  if (!existingIds.has(type)) return type
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${type}-${n}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `${type}-${Date.now()}`
}

/** Resolve the active origin for OAuth callbacks, accepting `requestOrigin` only when allowlisted. */
export function resolveActivePublicOrigin(input: {
  readonly requestOrigin: string
  readonly getPublicOrigin: () => string | undefined
  readonly webAccess?: HomeConfigWebAccess | undefined
}): string {
  const allowed = configuredPublicOrigins(input.webAccess)
  let normalizedRequestOrigin: string | undefined
  try {
    normalizedRequestOrigin = new URL(input.requestOrigin).origin
  } catch {
    normalizedRequestOrigin = undefined
  }
  const primary = input.getPublicOrigin() ?? input.webAccess?.publicOrigin
  let normalizedPrimary: string | undefined
  if (primary) {
    try {
      normalizedPrimary = new URL(primary).origin
    } catch {
      normalizedPrimary = undefined
    }
  }
  if (
    normalizedRequestOrigin
    && (allowed.includes(normalizedRequestOrigin)
      || (normalizedPrimary !== undefined && normalizedPrimary === normalizedRequestOrigin))
  ) {
    return normalizedRequestOrigin
  }
  return primary ?? input.requestOrigin
}

export async function describeConfiguredAuthInstances(input: {
  readonly request: IncomingMessage
  readonly auth: AuthInstanceContextOptions
  readonly secure: boolean
  readonly cfg: {
    readonly fullConfig?: HomeConfig
    readonly webAccess?: HomeConfigWebAccess
    readonly auth?: HomeConfigAuth
  }
  readonly includeConfig: boolean
}): Promise<readonly DescribedAuthInstance[]> {
  await input.auth.ensureAuthProvidersLoaded?.()
  const publicOrigin = resolveActivePublicOrigin({
    requestOrigin: input.auth.requestOrigin,
    getPublicOrigin: input.auth.getPublicOrigin,
    webAccess: input.cfg.webAccess ?? input.auth.webAccess,
  })
  const instances = resolveConfiguredAuthInstances(input.cfg.auth, input.auth.authProviderRegistry)

  return await Promise.all(
    instances.map(async (instance): Promise<DescribedAuthInstance> => {
      const driver = input.auth.authProviderRegistry.get(instance.type)
      const callbackUrl = `${publicOrigin}/api/auth/providers/${encodeURIComponent(instance.id)}/callback`
      const startUrl = `/api/auth/providers/${encodeURIComponent(instance.id)}/start`
      if (!driver) {
        return {
          id: instance.id,
          type: instance.type,
          typeLabel: instance.type,
          displayName: instance.displayName,
          label: instance.displayName,
          protocol: 'custom',
          kind: 'custom',
          enabled: instance.enabled,
          allowRegistration: instance.allowRegistration !== false,
          ...(instance.defaultRoleId ? { defaultRoleId: instance.defaultRoleId } : {}),
          ready: false,
          configured: false,
          statusNote: `未安装或未启用认证类型插件：${instance.type}`,
          statusNoteEn: `Auth provider plugin not loaded: ${instance.type}`,
          summary: `未安装或未启用认证类型插件：${instance.type}`,
          summaryEn: `Auth provider plugin not loaded: ${instance.type}`,
          callbackUrl,
          startUrl,
          ...(input.includeConfig ? { config: effectiveInstanceDriverConfig(instance) } : {}),
        }
      }

      const driverConfig = effectiveInstanceDriverConfig(instance)
      const hostCtx = buildAuthProviderHostContext({
        providerId: driver.id,
        instanceId: instance.id,
        homeDir: input.auth.homeDir,
        profileId: input.auth.profileId,
        publicOrigin,
        secure: input.secure,
        ...(input.auth.cookieSuffix ? { cookieSuffix: input.auth.cookieSuffix } : {}),
        env: input.auth.env ?? process.env,
        ...(input.auth.authProviderFetch ? { fetchImpl: input.auth.authProviderFetch } : {}),
        ...(input.auth.authProviderApiBaseUrl ? { apiBaseUrl: input.auth.authProviderApiBaseUrl } : {}),
        ...(input.cfg.fullConfig ? { homeConfig: input.cfg.fullConfig } : {}),
      })
      const enabled = instance.enabled && driver.isEnabled(driverConfig)
      const status = await driver.getStatus(driverConfig, hostCtx)
      const fields = status.configFields ?? driver.configFields
      const effectiveDisplayName = instance.displayName.trim()
        || status.displayName?.trim()
        || driver.displayName
      const effectiveDisplayNameEn = instance.displayName === driver.displayName
        ? (status.displayNameEn?.trim() || driver.displayNameEn || effectiveDisplayName)
        : effectiveDisplayName
      return {
        id: instance.id,
        type: driver.id,
        typeLabel: driver.displayName,
        ...(driver.displayNameEn ? { typeLabelEn: driver.displayNameEn } : {}),
        displayName: effectiveDisplayName,
        displayNameEn: effectiveDisplayNameEn,
        label: effectiveDisplayName,
        labelEn: effectiveDisplayNameEn,
        protocol: driver.protocol,
        kind: driver.kind,
        ...(driver.icon ? { icon: driver.icon } : {}),
        ...(driver.badgeColor ? { badgeColor: driver.badgeColor } : {}),
        enabled,
        allowRegistration: instance.allowRegistration !== false && driverConfig.allowSelfRegistration !== false,
        ...(instance.defaultRoleId ? { defaultRoleId: instance.defaultRoleId } : {}),
        ready: status.configured,
        configured: status.configured,
        ...(status.summary ? { statusNote: status.summary, summary: status.summary } : {}),
        ...(status.summaryEn ? { statusNoteEn: status.summaryEn, summaryEn: status.summaryEn } : {}),
        callbackUrl: status.callbackUrl ?? callbackUrl,
        startUrl,
        ...(fields ? { fields, configFields: fields } : {}),
        ...(input.includeConfig ? { config: driverConfig } : {}),
      }
    }),
  )
}

function sanitizeInstanceConfigPayload(
  rawConfig: unknown,
  label: string,
): HomeConfigAuthProviderConfig {
  const parsed = parseHomeConfigAuthProviderConfig(rawConfig, label)
  const cleaned: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, value] of Object.entries(parsed)) {
    if (key === '__callbackUrl') continue
    cleaned[key] = value
  }
  return cleaned
}

/**
 * Handle admin CRUD endpoints for concrete auth instances:
 * - `POST /api/auth/providers/instances`
 * - `PATCH|PUT /api/auth/providers/instances/:id`
 * - `DELETE /api/auth/providers/instances/:id`
 */
export async function handleAuthInstanceCrudRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly auth: AuthInstanceContextOptions
  readonly secure: boolean
}): Promise<boolean> {
  const { request, response, url, auth, secure } = input
  const isCollection = url.pathname === '/api/auth/providers/instances'
  const itemMatch = /^\/api\/auth\/providers\/instances\/([^/]+)$/u.exec(url.pathname)
  if (!isCollection && !itemMatch) return false

  if (!auth.homeDir) {
    managerWebJson(response, 503, { error: 'HOME_CONFIG_UNAVAILABLE' })
    return true
  }
  await auth.ensureAuthProvidersLoaded?.()
  const env = { ...(auth.env ?? process.env), CORDISX_HOME: auth.homeDir }

  if (isCollection) {
    if (request.method !== 'POST') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const body = managerWebObject(await managerWebBody(request))
    if (!body) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const rawType = typeof body.type === 'string' ? body.type.trim().toLowerCase() : ''
    const driver = rawType ? auth.authProviderRegistry.get(rawType) : undefined
    if (!driver) {
      managerWebJson(response, 400, {
        error: 'UNKNOWN_PROVIDER_TYPE',
        message: `Unknown auth provider type: ${rawType || '(empty)'}`,
      })
      return true
    }
    const rawDisplayName = body.displayName === undefined
      ? (driver.defaultDisplayName ?? driver.displayName)
      : typeof body.displayName === 'string'
      ? body.displayName.trim()
      : ''
    if (!rawDisplayName || rawDisplayName.length > 64) {
      managerWebJson(response, 400, {
        error: 'INVALID_REQUEST',
        message: 'displayName must be a non-empty string up to 64 characters',
      })
      return true
    }
    const explicitId = typeof body.id === 'string' && body.id.trim() ? body.id.trim().toLowerCase() : undefined
    if (explicitId !== undefined && !AUTH_PROVIDER_ID_PATTERN.test(explicitId)) {
      managerWebJson(response, 400, {
        error: 'INVALID_REQUEST',
        message: `Invalid instance id: ${explicitId}`,
      })
      return true
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: 'enabled must be a boolean' })
      return true
    }
    if (body.allowRegistration !== undefined && typeof body.allowRegistration !== 'boolean') {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: 'allowRegistration must be a boolean' })
      return true
    }
    let defaultRoleId: string | undefined
    if (body.defaultRoleId !== undefined && body.defaultRoleId !== null && body.defaultRoleId !== '') {
      const rawRole = typeof body.defaultRoleId === 'string' ? body.defaultRoleId.trim() : ''
      if (!AUTH_PROVIDER_ID_PATTERN.test(rawRole)) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: `Invalid defaultRoleId: ${rawRole}` })
        return true
      }
      defaultRoleId = rawRole
    }
    let parsedConfig: HomeConfigAuthProviderConfig = {}
    if (body.config !== undefined) {
      try {
        parsedConfig = sanitizeInstanceConfigPayload(body.config, 'instance.config')
      } catch (error) {
        managerWebJson(response, 400, {
          error: 'INVALID_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid instance config',
        })
        return true
      }
    }

    let createdId = ''
    let conflict = false
    const updated = await updateHomeConfigAtomic((current: HomeConfig) => {
      const existing = resolveConfiguredAuthInstances(current.auth, auth.authProviderRegistry)
      const existingIds = new Set(existing.map(item => item.id))
      if (explicitId !== undefined && existingIds.has(explicitId)) {
        conflict = true
        return current
      }
      const nextId = explicitId ?? generateUniqueAuthInstanceId(driver.id, existingIds)
      createdId = nextId
      const nextInstance: HomeConfigAuthInstance = {
        id: nextId,
        type: driver.id,
        displayName: rawDisplayName,
        enabled: body.enabled === true,
        allowRegistration: body.allowRegistration !== false,
        ...(defaultRoleId ? { defaultRoleId } : {}),
        config: parsedConfig,
      }
      return {
        ...current,
        auth: {
          ...current.auth,
          instances: [...existing, nextInstance],
        },
      }
    }, { env })

    if (conflict) {
      managerWebJson(response, 409, {
        error: 'INSTANCE_ID_CONFLICT',
        message: `Auth instance "${explicitId}" already exists`,
      })
      return true
    }
    const described = await describeConfiguredAuthInstances({
      request,
      auth,
      secure,
      cfg: {
        fullConfig: updated,
        ...(updated.webAccess ? { webAccess: updated.webAccess } : {}),
        ...(updated.auth ? { auth: updated.auth } : {}),
      },
      includeConfig: true,
    })
    const created = described.find(item => item.id === createdId)
    managerWebJson(response, 201, {
      instance: created,
      instances: described,
      providerTypes: describeProviderTypes(auth.authProviderRegistry),
    })
    return true
  }

  const targetId = decodeURIComponent(itemMatch![1]!).trim()
  if (!AUTH_PROVIDER_ID_PATTERN.test(targetId)) {
    managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
    return true
  }

  if (request.method === 'PATCH' || request.method === 'PUT') {
    const body = managerWebObject(await managerWebBody(request))
    if (!body) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    let nextDisplayName: string | undefined
    if (body.displayName !== undefined) {
      const trimmed = typeof body.displayName === 'string' ? body.displayName.trim() : ''
      if (!trimmed || trimmed.length > 64) {
        managerWebJson(response, 400, {
          error: 'INVALID_REQUEST',
          message: 'displayName must be a non-empty string up to 64 characters',
        })
        return true
      }
      nextDisplayName = trimmed
    }
    let nextEnabled: boolean | undefined
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: 'enabled must be a boolean' })
        return true
      }
      nextEnabled = body.enabled
    }
    let nextAllowRegistration: boolean | undefined
    if (body.allowRegistration !== undefined) {
      if (typeof body.allowRegistration !== 'boolean') {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: 'allowRegistration must be a boolean' })
        return true
      }
      nextAllowRegistration = body.allowRegistration
    }
    let nextDefaultRoleId: string | null | undefined
    if (body.defaultRoleId !== undefined) {
      if (body.defaultRoleId === null || body.defaultRoleId === '') {
        nextDefaultRoleId = null
      } else {
        const rawRole = typeof body.defaultRoleId === 'string' ? body.defaultRoleId.trim() : ''
        if (!AUTH_PROVIDER_ID_PATTERN.test(rawRole)) {
          managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: `Invalid defaultRoleId: ${rawRole}` })
          return true
        }
        nextDefaultRoleId = rawRole
      }
    }
    let nextConfig: HomeConfigAuthProviderConfig | undefined
    if (body.config !== undefined) {
      try {
        nextConfig = sanitizeInstanceConfigPayload(body.config, `instances.${targetId}.config`)
      } catch (error) {
        managerWebJson(response, 400, {
          error: 'INVALID_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid instance config',
        })
        return true
      }
    }

    let found = false
    const updated = await updateHomeConfigAtomic((current: HomeConfig) => {
      const existing = resolveConfiguredAuthInstances(current.auth, auth.authProviderRegistry)
      const index = existing.findIndex(item => item.id === targetId)
      if (index < 0) return current
      found = true
      const currentItem = existing[index]!
      const resolvedDefaultRoleId = nextDefaultRoleId === null
        ? undefined
        : nextDefaultRoleId !== undefined
        ? nextDefaultRoleId
        : currentItem.defaultRoleId
      const resolvedAllowRegistration = nextAllowRegistration ?? currentItem.allowRegistration ?? true
      const updatedItem: HomeConfigAuthInstance = {
        id: currentItem.id,
        type: currentItem.type,
        displayName: nextDisplayName ?? currentItem.displayName,
        enabled: nextEnabled ?? currentItem.enabled,
        allowRegistration: resolvedAllowRegistration,
        ...(resolvedDefaultRoleId ? { defaultRoleId: resolvedDefaultRoleId } : {}),
        config: nextConfig !== undefined ? nextConfig : (currentItem.config ?? {}),
      }
      const nextInstances = existing.map((item, idx) => idx === index ? updatedItem : item)
      let nextLegacyProviders = current.auth?.providers
      if (nextLegacyProviders && Object.hasOwn(nextLegacyProviders, targetId)) {
        nextLegacyProviders = {
          ...nextLegacyProviders,
          [targetId]: {
            ...updatedItem.config,
            enabled: updatedItem.enabled,
            allowSelfRegistration: resolvedAllowRegistration,
            displayName: updatedItem.displayName,
            ...(resolvedDefaultRoleId ? { defaultRoleId: resolvedDefaultRoleId } : {}),
          },
        }
      }
      return {
        ...current,
        auth: {
          ...current.auth,
          ...(nextLegacyProviders ? { providers: nextLegacyProviders } : {}),
          instances: nextInstances,
        },
      }
    }, { env })

    if (!found) {
      managerWebJson(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    const described = await describeConfiguredAuthInstances({
      request,
      auth,
      secure,
      cfg: {
        fullConfig: updated,
        ...(updated.webAccess ? { webAccess: updated.webAccess } : {}),
        ...(updated.auth ? { auth: updated.auth } : {}),
      },
      includeConfig: true,
    })
    const instance = described.find(item => item.id === targetId)
    managerWebJson(response, 200, {
      instance,
      instances: described,
      providerTypes: describeProviderTypes(auth.authProviderRegistry),
    })
    return true
  }

  if (request.method === 'DELETE') {
    let found = false
    let blockedLastEnabled = false
    const updated = await updateHomeConfigAtomic((current: HomeConfig) => {
      const existing = resolveConfiguredAuthInstances(current.auth, auth.authProviderRegistry)
      const target = existing.find(item => item.id === targetId)
      if (!target) return current
      found = true
      const remaining = existing.filter(item => item.id !== targetId)
      const otherEnabledCount = remaining.filter(item => item.enabled).length
      if (current.webAccess?.enabled === true && target.enabled && otherEnabledCount === 0) {
        blockedLastEnabled = true
        return current
      }
      let nextLegacyProviders = current.auth?.providers
      if (nextLegacyProviders && Object.hasOwn(nextLegacyProviders, targetId)) {
        const copy: Record<string, HomeConfigAuthProviderConfig> = { ...nextLegacyProviders }
        delete copy[targetId]
        nextLegacyProviders = copy
      }
      return {
        ...current,
        auth: {
          ...current.auth,
          ...(nextLegacyProviders ? { providers: nextLegacyProviders } : {}),
          instances: remaining,
        },
      }
    }, { env })

    if (!found) {
      managerWebJson(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    if (blockedLastEnabled) {
      managerWebJson(response, 409, {
        error: 'LAST_ENABLED_AUTH_PROVIDER',
        message: '对外访问启用时不能删除最后一个已启用的登录方式，请先停用该登录方式或启用其他登录方式。',
      })
      return true
    }
    const described = await describeConfiguredAuthInstances({
      request,
      auth,
      secure,
      cfg: {
        fullConfig: updated,
        ...(updated.webAccess ? { webAccess: updated.webAccess } : {}),
        ...(updated.auth ? { auth: updated.auth } : {}),
      },
      includeConfig: true,
    })
    managerWebJson(response, 200, {
      deleted: true,
      id: targetId,
      instances: described,
      providerTypes: describeProviderTypes(auth.authProviderRegistry),
    })
    return true
  }

  managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
  return true
}

/** Handle admin `GET|PUT|POST /api/auth/settings` with multi-instance `providerTypes` + `instances` + legacy `providers` alias. */
export async function handleAuthSettingsRoute(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly auth: AuthInstanceContextOptions
  readonly secure: boolean
  readonly loadCfg: () => Promise<{
    readonly fullConfig?: HomeConfig
    readonly webAccess?: HomeConfigWebAccess
    readonly auth?: HomeConfigAuth
  }>
}): Promise<boolean> {
  const { request, response, auth, secure, loadCfg } = input
  if (request.method === 'GET') {
    const cfg = await loadCfg()
    const [instances, onboardingRoles] = await Promise.all([
      describeConfiguredAuthInstances({ request, auth, secure, cfg, includeConfig: true }),
      listOnboardingRoles(auth.rbacStore),
    ])
    managerWebJson(response, 200, {
      webAccess: cfg.webAccess ?? { enabled: false, bindHost: '0.0.0.0', port: 19646 },
      providerTypes: describeProviderTypes(auth.authProviderRegistry),
      instances,
      providers: instances,
      onboardingPolicy: cfg.auth?.onboardingPolicy ?? DEFAULT_AUTH_ONBOARDING_POLICY,
      onboardingRoles,
    })
    return true
  }
  if (request.method === 'PUT' || request.method === 'POST') {
    if (!auth.homeDir) {
      managerWebJson(response, 503, { error: 'HOME_CONFIG_UNAVAILABLE' })
      return true
    }
    const rawBody = managerWebObject(await managerWebBody(request))
    if (!rawBody) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    let nextWebAccess: HomeConfigWebAccess | undefined
    let nextProviders: Record<string, HomeConfigAuthProviderConfig> | undefined
    let nextOnboardingPolicy: HomeConfigAuthOnboardingPolicy | undefined
    try {
      if (rawBody.webAccess !== undefined) nextWebAccess = parseHomeConfigWebAccess(rawBody.webAccess)
      if (rawBody.providers !== undefined) {
        const map = managerWebObject(rawBody.providers)
        if (!map) throw new Error('providers must be an object map')
        nextProviders = Object.create(null) as Record<string, HomeConfigAuthProviderConfig>
        for (const [providerId, rawCfg] of Object.entries(map)) {
          if (!AUTH_PROVIDER_ID_PATTERN.test(providerId)) {
            throw new Error(`Invalid provider id: ${providerId}`)
          }
          nextProviders[providerId] = parseHomeConfigAuthProviderConfig(rawCfg, `providers.${providerId}`)
        }
      }
      if (rawBody.onboardingPolicy !== undefined) {
        nextOnboardingPolicy = parseHomeConfigAuthOnboardingPolicy(rawBody.onboardingPolicy, 'onboardingPolicy')
      }
    } catch (error) {
      managerWebJson(response, 400, {
        error: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : 'Invalid auth settings',
      })
      return true
    }
    if (
      nextOnboardingPolicy !== undefined && auth.rbacStore
      && !['member', 'viewer'].includes(nextOnboardingPolicy.defaultRoleId)
    ) {
      const knownRole = ROLE_ID_PATTERN.test(nextOnboardingPolicy.defaultRoleId)
        ? await auth.rbacStore.getRole(nextOnboardingPolicy.defaultRoleId)
        : undefined
      if (!knownRole) {
        managerWebJson(response, 400, { error: 'UNKNOWN_ROLE', message: '默认角色组不存在。' })
        return true
      }
    }
    await auth.ensureAuthProvidersLoaded?.()
    const updated = await updateHomeConfigAtomic(
      (current: HomeConfig) => {
        let nextAuth = current.auth
        if (nextProviders !== undefined) {
          const mergedLegacy = { ...current.auth?.providers, ...nextProviders }
          if (current.auth?.instances !== undefined) {
            const existingInstances = resolveConfiguredAuthInstances(current.auth, auth.authProviderRegistry)
            const byId = new Map(existingInstances.map(item => [item.id, item]))
            for (const [id, cfg] of Object.entries(nextProviders)) {
              const prev = byId.get(id)
              const driver = auth.authProviderRegistry.get(prev?.type ?? id)
              byId.set(id, {
                id,
                type: prev?.type ?? driver?.id ?? id,
                displayName: (typeof cfg.displayName === 'string' && cfg.displayName.trim())
                  || prev?.displayName
                  || driver?.displayName
                  || id,
                enabled: cfg.enabled === true,
                allowRegistration: cfg.allowRegistration === false
                  ? false
                  : cfg.allowSelfRegistration === false
                  ? false
                  : (prev?.allowRegistration ?? true),
                ...(prev?.defaultRoleId ? { defaultRoleId: prev.defaultRoleId } : {}),
                config: cfg,
              })
            }
            nextAuth = { ...nextAuth, providers: mergedLegacy, instances: [...byId.values()] }
          } else {
            nextAuth = { ...nextAuth, providers: mergedLegacy }
          }
        }
        if (nextOnboardingPolicy !== undefined) {
          nextAuth = { ...nextAuth, onboardingPolicy: nextOnboardingPolicy }
        }
        return {
          ...current,
          ...(nextWebAccess !== undefined ? { webAccess: nextWebAccess } : {}),
          ...(nextAuth !== undefined ? { auth: nextAuth } : {}),
        }
      },
      { env: { ...(auth.env ?? process.env), CORDISX_HOME: auth.homeDir } },
    )
    const [instances, onboardingRoles] = await Promise.all([
      describeConfiguredAuthInstances({
        request,
        auth,
        secure,
        cfg: {
          fullConfig: updated,
          ...(updated.webAccess ? { webAccess: updated.webAccess } : {}),
          ...(updated.auth ? { auth: updated.auth } : {}),
        },
        includeConfig: true,
      }),
      listOnboardingRoles(auth.rbacStore),
    ])
    managerWebJson(response, 200, {
      webAccess: updated.webAccess ?? { enabled: false },
      providerTypes: describeProviderTypes(auth.authProviderRegistry),
      instances,
      providers: instances,
      onboardingPolicy: updated.auth?.onboardingPolicy ?? DEFAULT_AUTH_ONBOARDING_POLICY,
      onboardingRoles,
    })
    return true
  }
  managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
  return true
}
