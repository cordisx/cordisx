import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AuthProviderChannelAppCredentialsV1, AuthProviderHostContextV1 } from '../auth-provider-contract.js'
import { type HomeConfig, loadHomeConfig } from '../config/home-config.js'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function resolveHostSecretRef(
  secretRef: string,
  env: Readonly<Record<string, string | undefined>>,
  configuredEnvVars?: readonly { readonly name: string; readonly value?: string }[],
): string | undefined {
  if (!secretRef.startsWith('host-secret:env/')) return undefined
  const varName = secretRef.slice('host-secret:env/'.length).trim()
  if (!varName) return undefined
  return resolveHostSecretEnv(varName, env, configuredEnvVars)
}

export function resolveHostSecretEnv(
  varName: string,
  env: Readonly<Record<string, string | undefined>>,
  configuredEnvVars?: readonly { readonly name: string; readonly value?: string }[],
): string | undefined {
  const normalized = varName.trim()
  if (!normalized) return undefined
  for (const name of [normalized, `CORDISX_${normalized}`]) {
    const fromEnv = env[name]?.trim()
    if (fromEnv) return fromEnv
    const fromConfig = configuredEnvVars?.find(item => item.name === name)?.value?.trim()
    if (fromConfig) return fromConfig
  }
  return undefined
}

/**
 * Provider-agnostic Host helper to read server-side channel adapter credentials
 * under `<CORDISX_HOME>` for any requested `adapterIds` without exposing secrets to browsers.
 */
export async function readChannelAdapterAppCredentials(input: {
  readonly homeDir: string | undefined
  readonly profileId?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly adapterIds: readonly string[]
  readonly homeConfig?: HomeConfig | undefined
}): Promise<AuthProviderChannelAppCredentialsV1 | undefined> {
  if (!input.homeDir || input.adapterIds.length === 0) return undefined
  const profileId = input.profileId ?? 'default'
  const env = input.env ?? process.env
  const wanted = new Set(input.adapterIds.map(id => id.trim().toLowerCase()).filter(Boolean))
  if (wanted.size === 0) return undefined

  try {
    const config = input.homeConfig
      ?? await loadHomeConfig({ env: { ...env, CORDISX_HOME: input.homeDir } })
    const channelPlugin = config.plugins.find(plugin => plugin.id === 'channel')
    const runtimeService = asRecord(asRecord(channelPlugin?.services)?.runtime)
    const profiles = asRecord(runtimeService?.profiles)
    const profileEntry = asRecord(profiles?.[profileId]) ?? asRecord(profiles?.default)
    const runtimeCfg = asRecord(profileEntry?.config)
    const connections = Array.isArray(runtimeCfg?.connections) ? runtimeCfg.connections : []
    for (const rawConn of connections) {
      const conn = asRecord(rawConn)
      if (!conn || conn.enabled === false) continue
      const ref = asRecord(conn.ref)
      const rawAdapterId = ref?.adapterId ?? conn.adapterId
      const adapterId = typeof rawAdapterId === 'string' ? rawAdapterId.trim().toLowerCase() : ''
      if (!adapterId || !wanted.has(adapterId)) continue
      const appId = typeof ref?.accountId === 'string'
        ? ref.accountId.trim()
        : typeof conn.accountId === 'string'
        ? conn.accountId.trim()
        : ''
      if (!appId) continue
      const secretRef = typeof conn.secretRef === 'string' ? conn.secretRef.trim() : ''
      const appSecret = secretRef
        ? resolveHostSecretRef(
          secretRef,
          env,
          config.environmentVariables as readonly { name: string; value?: string }[],
        )
        : undefined
      if (appSecret) return { adapterId, appId, appSecret }
    }
  } catch {
    // Fall through to credential file candidates.
  }

  const candidates = [
    path.join(input.homeDir, 'state', 'profiles', profileId, 'channel-credentials.json'),
    path.join(input.homeDir, 'state', 'profiles', profileId, 'plugins', 'channel', 'credentials.json'),
    path.join(input.homeDir, 'state', 'channel-credentials.json'),
  ]
  for (const filePath of candidates) {
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = asRecord(JSON.parse(raw))
      if (!parsed) continue
      const accounts = Array.isArray(parsed.accounts)
        ? parsed.accounts
        : Array.isArray(parsed.entries)
        ? parsed.entries
        : undefined
      if (accounts) {
        for (const entry of accounts) {
          const item = asRecord(entry)
          if (!item || item.enabled === false) continue
          const rawAdapterId = item.adapterId ?? item.platform
          const adapterId = typeof rawAdapterId === 'string' ? rawAdapterId.trim().toLowerCase() : ''
          if (!adapterId || !wanted.has(adapterId)) continue
          const appId = typeof item.accountId === 'string'
            ? item.accountId
            : typeof item.appId === 'string'
            ? item.appId
            : undefined
          const appSecret = typeof item.secret === 'string'
            ? item.secret
            : typeof item.appSecret === 'string'
            ? item.appSecret
            : undefined
          if (appId && appSecret) return { adapterId, appId, appSecret }
        }
      }
      for (const adapterId of wanted) {
        const section = asRecord(parsed[adapterId])
        if (
          section && typeof section.appId === 'string' && typeof section.appSecret === 'string'
          && section.appId && section.appSecret
        ) {
          return { adapterId, appId: section.appId, appSecret: section.appSecret }
        }
      }
      if (
        typeof parsed.appId === 'string' && typeof parsed.appSecret === 'string'
        && parsed.appId && parsed.appSecret
      ) {
        const firstAdapter = [...wanted][0]!
        return { adapterId: firstAdapter, appId: parsed.appId, appSecret: parsed.appSecret }
      }
    } catch {
      // Ignore missing or unreadable candidate files.
    }
  }
  return undefined
}

/** Build a provider-agnostic `AuthProviderHostContextV1` for invoking auth provider lifecycle hooks. */
export function buildAuthProviderHostContext(input: {
  readonly providerId: string
  readonly instanceId?: string
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly publicOrigin: string
  readonly secure: boolean
  readonly cookieSuffix?: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  readonly apiBaseUrl?: string
  readonly homeConfig?: HomeConfig | undefined
}): AuthProviderHostContextV1 {
  const configuredEnvVars = input.homeConfig?.environmentVariables as
    | readonly { readonly name: string; readonly value?: string }[]
    | undefined
  const effectiveInstanceId = input.instanceId ?? input.providerId
  return {
    homeDir: input.homeDir,
    profileId: input.profileId,
    publicOrigin: input.publicOrigin,
    callbackUrl: `${input.publicOrigin}/api/auth/providers/${encodeURIComponent(effectiveInstanceId)}/callback`,
    secure: input.secure,
    instanceId: effectiveInstanceId,
    ...(input.cookieSuffix ? { cookieSuffix: input.cookieSuffix } : {}),
    env: input.env,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.apiBaseUrl ? { apiBaseUrl: input.apiBaseUrl } : {}),
    resolveChannelAppCredentials: adapterIds =>
      readChannelAdapterAppCredentials({
        homeDir: input.homeDir,
        profileId: input.profileId,
        env: input.env,
        adapterIds,
        homeConfig: input.homeConfig,
      }),
    resolveSecretEnv: envName => resolveHostSecretEnv(envName, input.env, configuredEnvVars),
  }
}
