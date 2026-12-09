import path from 'node:path'
import { loadHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import {
  type PluginManagementRpcEndpoint,
  type PluginManagementRpcOperation,
  pluginManagementRpcPaths,
  readPluginManagementRpcEndpoint,
  requestPluginManagementRpc,
  usesNamespacedManagementRpc,
} from '../launcher/management-rpc.js'
import { processIdentityStatus } from './supervisor-state.js'

/** A sandbox mailbox is not local-administrator authority. */
export async function managerOwnerIsLocal(
  endpoint: PluginManagementRpcEndpoint,
  namespaced: typeof usesNamespacedManagementRpc = usesNamespacedManagementRpc,
  identify: typeof processIdentityStatus = processIdentityStatus,
): Promise<boolean> {
  if (await namespaced(endpoint)) return false
  return await identify(endpoint.pid, endpoint.processStartedAt) === 'alive'
}

/** Attach to the existing profile owner. Never start or replace an owner here. */
export async function resolveManagerProfile(profile?: string, env: NodeJS.ProcessEnv = process.env) {
  const configPath = resolveHomeConfigPath({ env })
  const config = await loadHomeConfig(configPath)
  const profileId = profile ?? config.apps[config.defaultApp]?.defaultProfile
  if (!profileId || !Object.values(config.apps).some(app => app.profiles[profileId])) {
    throw new Error('PROFILE_UNAVAILABLE')
  }
  return { configPath, config, profileId, homeDir: path.dirname(configPath) }
}

export async function openManagerOwner(profile?: string, env: NodeJS.ProcessEnv = process.env) {
  const { configPath, config, profileId, homeDir } = await resolveManagerProfile(profile, env)
  const candidates = await Promise.all(
    Object.entries(config.apps).flatMap(([appId, app]) => {
      if (!app.profiles[profileId]) return []
      return [(async () => {
        const paths = pluginManagementRpcPaths(path.dirname(configPath), appId, profileId)
        const endpoint = await readPluginManagementRpcEndpoint(paths)
        if (!endpoint) return undefined
        if (
          endpoint.appId !== appId || endpoint.profileId !== profileId
          || path.resolve(endpoint.configPath) !== path.resolve(configPath)
        ) throw new Error('MANAGER_OWNER_SCOPE_MISMATCH')
        // The sandbox mailbox explicitly does not confer local administrator authority.
        if (!await managerOwnerIsLocal(endpoint)) return undefined
        return { appId, paths, endpoint }
      })()]
    }),
  )
  const active = candidates.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== undefined)
  if (active.length === 0) throw new Error('MANAGER_OWNER_NOT_RUNNING')
  if (active.length !== 1) throw new Error('MANAGER_OWNER_AMBIGUOUS')
  const { appId, paths, endpoint } = active[0]!
  // The initial local-owner check has already verified this process's start
  // time. A running process cannot have its own PID reused, so repeating ps
  // for the in-process service Manager adds latency without new evidence.
  const sameProcess = endpoint.pid === process.pid
  const alive = async () =>
    sameProcess || await processIdentityStatus(endpoint.pid, endpoint.processStartedAt) === 'alive'
  const matches = (current: PluginManagementRpcEndpoint | undefined) =>
    current?.generation === endpoint.generation && current.token === endpoint.token
    && current.pid === endpoint.pid && current.processStartedAt === endpoint.processStartedAt
    && current.appId === appId && current.profileId === profileId
    && path.resolve(current.configPath) === path.resolve(configPath)
  return {
    appId,
    profileId,
    homeDir,
    generation: endpoint.generation,
    pid: endpoint.pid,
    processStartedAt: endpoint.processStartedAt,
    ...(endpoint.managerConsoleOrigins === undefined ? {} : { managerConsoleOrigins: endpoint.managerConsoleOrigins }),
    async isCurrent(): Promise<boolean> {
      const current = await readPluginManagementRpcEndpoint(paths)
      return matches(current) && await alive()
    },
    async request(
      operation: PluginManagementRpcOperation,
      options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
    ): Promise<unknown> {
      if (options?.signal?.aborted) throw new Error('MANAGER_SESSION_REVOKED')
      const current = await readPluginManagementRpcEndpoint(paths)
      if (options?.signal?.aborted) throw new Error('MANAGER_SESSION_REVOKED')
      if (!matches(current)) {
        throw new Error('MANAGER_OWNER_CHANGED')
      }
      if (!await alive()) {
        throw new Error('MANAGER_OWNER_UNAVAILABLE')
      }
      if (options?.signal?.aborted) throw new Error('MANAGER_SESSION_REVOKED')
      return await requestPluginManagementRpc(paths, endpoint, operation, options)
    },
  }
}

export type ManagerOwner = Awaited<ReturnType<typeof openManagerOwner>>
