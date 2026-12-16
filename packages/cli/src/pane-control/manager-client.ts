import { API_KEY_HEADER_NAME } from '../auth/api-key-contracts.js'
import { loadHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import { managerRendererGatewayPaths } from '../cli/manager-renderer-gateway.js'
import { rootFromConfigPath } from '../cli/run-support.js'
import { readSupervisorState } from '../cli/supervisor-state.js'
import type { FetchLike } from '../mesh/index.js'

export interface ManagerApiClientOptions {
  readonly homeDir?: string
  readonly profileId?: string
  readonly env?: NodeJS.ProcessEnv
  readonly homedir?: string
  readonly managerOrigin?: string
  readonly apiKey?: string
  readonly fetch?: FetchLike
}

export class ManagerApiHttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'ManagerApiHttpError'
    this.status = status
    this.code = code
  }
}

export function resolveDefaultConversationId(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const cleanedExplicit = explicit?.trim()
  if (cleanedExplicit) return cleanedExplicit
  const fromConv = env.CORDISX_CONVERSATION_ID?.trim()
  if (fromConv) return fromConv
  const fromThread = env.CORDISX_THREAD_ID?.trim()
  if (fromThread) return fromThread
  return undefined
}

export async function resolveManagerApiOrigin(options: ManagerApiClientOptions): Promise<string> {
  const env = options.env ?? process.env
  const explicit = options.managerOrigin?.trim()
    || env.CORDISX_MANAGER_ORIGIN?.trim()
    || env.CORDISX_MANAGER_URL?.trim()
  if (explicit) return explicit.replace(/\/+$/u, '')

  const homeDir = options.homeDir ?? rootFromConfigPath(
    resolveHomeConfigPath({
      env,
      ...(options.homedir === undefined ? {} : { homedir: options.homedir }),
    }),
  )
  const profileId = options.profileId?.trim() || 'default'

  const state = await readSupervisorState(managerRendererGatewayPaths(homeDir, profileId)).catch(() => undefined)
  if (state?.managerPublicOrigin) {
    return state.managerPublicOrigin.replace(/\/+$/u, '')
  }

  const config = await loadHomeConfig({ env: { ...env, CORDISX_HOME: homeDir } }).catch(() => undefined)
  if (config?.webAccess?.publicOrigin) {
    return config.webAccess.publicOrigin.replace(/\/+$/u, '')
  }
  if (config?.webAccess?.enabled && config.webAccess.port) {
    const host = config.webAccess.bindHost && config.webAccess.bindHost !== '0.0.0.0'
      ? config.webAccess.bindHost
      : '127.0.0.1'
    return `http://${host}:${config.webAccess.port}`
  }

  return 'http://127.0.0.1:19646'
}

export interface ManagerApiClient {
  readonly origin: string
  request<T>(input: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
    readonly pathname: string
    readonly body?: Record<string, unknown>
  }): Promise<T>
}

export async function createManagerApiClient(options: ManagerApiClientOptions = {}): Promise<ManagerApiClient> {
  const env = options.env ?? process.env
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const origin = await resolveManagerApiOrigin(options)
  const apiKey = options.apiKey?.trim() || env.CORDISX_API_KEY?.trim() || undefined
  let cachedSessionToken: string | undefined

  const resolveAuthHeaders = async (): Promise<Record<string, string>> => {
    if (apiKey) {
      return {
        [API_KEY_HEADER_NAME]: apiKey,
      }
    }
    if (!cachedSessionToken) {
      let sessRes: Response
      try {
        sessRes = await fetchImpl(`${origin}/api/session`, {
          method: 'POST',
          headers: {
            origin,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ direct: true, resume: true }),
        })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new ManagerApiHttpError(
          `Cannot reach CordisX Web Manager at ${origin} (${detail}). Start CordisX first or pass --manager <url> with CORDISX_API_KEY.`,
          503,
          'MANAGER_UNREACHABLE',
        )
      }
      if (!sessRes.ok) {
        const errBody = (await sessRes.json().catch(() => ({}))) as { error?: string; message?: string }
        throw new ManagerApiHttpError(
          errBody.message
            ?? errBody.error
            ?? `Failed to authenticate to CordisX Manager at ${origin} (HTTP ${sessRes.status}). Set CORDISX_API_KEY or pass --api-key.`,
          sessRes.status,
          errBody.error ?? 'UNAUTHORIZED',
        )
      }
      const sessJson = (await sessRes.json()) as { token?: string }
      if (!sessJson.token) {
        throw new ManagerApiHttpError(
          `CordisX Manager at ${origin} did not return a session token`,
          401,
          'UNAUTHORIZED',
        )
      }
      cachedSessionToken = sessJson.token
    }
    return {
      origin,
      authorization: `Bearer ${cachedSessionToken}`,
    }
  }

  return {
    origin,
    async request<T>(input: {
      readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
      readonly pathname: string
      readonly body?: Record<string, unknown>
    }): Promise<T> {
      const authHeaders = await resolveAuthHeaders()
      const hasBody = input.method === 'POST' || input.method === 'PUT' || input.method === 'PATCH'
      let response: Response
      try {
        response = await fetchImpl(`${origin}${input.pathname}`, {
          method: input.method,
          headers: {
            ...authHeaders,
            ...(hasBody ? { 'content-type': 'application/json' } : {}),
          },
          ...(hasBody ? { body: JSON.stringify(input.body ?? {}) } : {}),
        })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new ManagerApiHttpError(
          `Request to ${origin}${input.pathname} failed (${detail})`,
          503,
          'MANAGER_UNREACHABLE',
        )
      }
      if (!response.ok) {
        const errBody = (await response.json().catch(() => ({}))) as {
          error?: string
          message?: string
          reason?: string
        }
        throw new ManagerApiHttpError(
          errBody.message ?? errBody.reason ?? errBody.error ?? `HTTP ${response.status}`,
          response.status,
          errBody.error ?? `HTTP_${response.status}`,
        )
      }
      return (await response.json()) as T
    },
  }
}
