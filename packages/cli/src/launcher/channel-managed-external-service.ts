import { randomBytes } from 'node:crypto'
import type { HomeConfig } from '../config/home-config.js'
import type { ChannelExternalRuntime } from './channel-external-records.js'
import type { ChannelMemoryModelConnection } from './channel-user-memory-model.js'
import { AGY_NATIVE_PROVIDER } from './channel-agy-native.js'
import { validateChannelServiceHeaders } from './channel-claude-route.js'

/** Project an already-admitted Responses gateway into DSH for this worker only. */
export async function channelManagedExternalServices(input: {
  config: HomeConfig
  runtime: ChannelExternalRuntime
  selections: readonly { providerId: string; model: string }[]
  managed?: (id: string) => boolean
  connect?: ChannelMemoryModelConnection
  beforeConnect?: () => Promise<boolean>
}) {
  let config = input.config
  const leases: { dispose(): void }[] = []
  const acquired = new Map<string, {
    apiKeyEnv: string
    models: string[]
    baseUrl: string
    bearer: string
    extraHeaders: Readonly<Record<string, string>>
  }>()
  try {
    for (const selection of input.selections) {
      if (input.runtime === 'agy' && selection.providerId === AGY_NATIVE_PROVIDER) continue
      if (input.config.providers.some(item => item.id === selection.providerId)) continue
      if (input.runtime !== 'dsh' || !input.managed?.(selection.providerId) || !input.connect) {
        throw new Error('MODEL_SERVICE_UNAVAILABLE')
      }
      // A gateway lease validates that this exact provider/model is still admitted.
      if (input.beforeConnect && !await input.beforeConnect()) throw new Error('EXTERNAL_AUTHORITY_CHANGED')
      const signal = AbortSignal.timeout(15_000)
      const pending = input.connect(selection.providerId, selection.model, signal)
      let claimed = false
      void pending.then(connection => {
        if (!claimed && signal.aborted) connection.dispose()
      }, () => {})
      const connection = await Promise.race([
        pending,
        new Promise<never>((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('MODEL_SERVICE_UNAVAILABLE')), { once: true })
        ),
      ])
      claimed = true
      leases.push(connection)
      if (input.beforeConnect && !await input.beforeConnect()) throw new Error('EXTERNAL_AUTHORITY_CHANGED')
      const headers = Object.entries(connection.headers)
      const authHeaders = headers.filter(([name]) => name.toLowerCase() === 'authorization')
      const auth = authHeaders.length === 1
        ? /^Bearer ([^\r\n]+)$/u.exec(authHeaders[0]![1])
        : undefined
      const extraHeaders = Object.fromEntries(headers.filter(([name]) => name.toLowerCase() !== 'authorization'))
      try {
        validateChannelServiceHeaders(extraHeaders)
      } catch {
        throw new Error('MODEL_SERVICE_UNAVAILABLE')
      }
      if (connection.protocols && !connection.protocols.includes('openai-responses')) {
        throw new Error('MODEL_SERVICE_UNAVAILABLE')
      }
      const url = new URL(connection.baseUrl)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
        throw new Error('MODEL_SERVICE_UNAVAILABLE')
      }
      // DSH requires a nonempty provider key. An owner-admitted, unauthenticated
      // loopback gateway may receive this non-secret placeholder; never apply it
      // to a remote or differently authenticated connection.
      const localNoAuth = headers.length === 0 && url.protocol === 'http:'
        && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      if (!auth && !localNoAuth) throw new Error('MODEL_SERVICE_UNAVAILABLE')
      const bearer = auth?.[1] ?? 'cordisx-local-gateway'
      const prior = acquired.get(selection.providerId)
      if (prior) {
        if (
          prior.baseUrl !== connection.baseUrl || prior.bearer !== bearer
          || JSON.stringify(prior.extraHeaders) !== JSON.stringify(extraHeaders)
        ) {
          throw new Error('MODEL_SERVICE_UNAVAILABLE')
        }
        if (!prior.models.includes(selection.model)) prior.models.push(selection.model)
        continue
      }
      const apiKeyEnv = `CORDISX_ACP_GATEWAY_${randomBytes(12).toString('hex').toUpperCase()}`
      acquired.set(selection.providerId, {
        apiKeyEnv,
        models: [selection.model],
        baseUrl: connection.baseUrl,
        bearer,
        extraHeaders,
      })
      config = {
        ...config,
        environmentVariables: [...config.environmentVariables, { name: apiKeyEnv, value: bearer, enabled: true }],
      }
    }
    if (acquired.size) {
      config = {
        ...config,
        providers: [
          ...config.providers,
          ...[...acquired.entries()].map(([id, item]) => ({
            id,
            kind: 'model-service' as const,
            displayName: id,
            baseUrl: item.baseUrl,
            apiKeyEnv: item.apiKeyEnv,
            protocols: ['openai-responses' as const],
            models: { dsh: item.models },
            ...(Object.keys(item.extraHeaders).length
              ? { runtimeOptions: { codex: { http_headers: item.extraHeaders } } }
              : {}),
          })),
        ],
      }
    }
    return {
      config,
      ephemeralKeyEnvs: new Set([...acquired.values()].map(item => item.apiKeyEnv)),
      dispose: () => {
        for (const lease of leases.splice(0)) lease.dispose()
      },
    }
  } catch (error) {
    for (const lease of leases) lease.dispose()
    throw error
  }
}
