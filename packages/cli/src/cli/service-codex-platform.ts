import { createHash } from 'node:crypto'
import path from 'node:path'
import type { CordisXPlatformAdapter } from '../renderer/platform/platform-service.js'
import type { CodexAppServerRpc } from '../providers/codex-app-server.js'
import type { CodexProviderConfig, LocalCodexProviderConfig } from '../providers/contracts.js'
import { ProviderFleet } from '../providers/fleet.js'
import type { NativeBridgeMethod } from '../launcher/native-submission-control-server.js'

type Provider = {
  readonly providerId: string
  readonly defaultModelId?: string
  readonly models: readonly { readonly id: string; readonly label: string }[]
}
type Backend = {
  readonly models: (operation: string, value: unknown) => Promise<unknown>
  readonly nativeRequest: (method: NativeBridgeMethod, params: Readonly<Record<string, unknown>>) => Promise<unknown>
}
const methods = new Set([
  'thread/list',
  'thread/read',
  'thread/start',
  'thread/fork',
  'thread/resume',
  'thread/archive',
  'thread/unarchive',
  'thread/delete',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
])

/** A service-owned Platform router borrowing the Channel's already-running Codex backend. */
export function createServiceCodexPlatform(input: {
  readonly backend: Backend
  readonly stateDirectory: string
  readonly generation: string
}): CordisXPlatformAdapter & { close(): Promise<void> } {
  let fleet: ProviderFleet | undefined
  let providerIds = ''
  let transition = Promise.resolve()
  let closed = false

  const catalog = async (): Promise<readonly Provider[]> => {
    const result = await input.backend.models('list', {}) as { providers?: unknown }
    if (!Array.isArray(result.providers) || result.providers.length > 128) {
      throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
    }
    const providers = result.providers as Provider[]
    if (
      providers.some(provider =>
        !provider || typeof provider.providerId !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(provider.providerId)
        || !Array.isArray(provider.models) || provider.models.length > 10_000
        || provider.models.some(model => !model || typeof model.id !== 'string' || typeof model.label !== 'string')
      )
      || new Set(providers.map(provider => provider.providerId)).size !== providers.length
    ) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
    return providers
  }
  const connection = async (config: CodexProviderConfig): Promise<CodexAppServerRpc> => ({
    generation: `${input.generation}:${createHash('sha256').update(config.id).digest('hex').slice(0, 16)}`,
    async request<Result>(method: string, params: unknown): Promise<Result> {
      if (closed || !params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      }
      if (method === 'model/list') {
        const provider = (await catalog()).find(item => item.providerId === config.id)
        if (!provider) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
        return {
          data: provider.models.map(model => ({
            id: model.id,
            model: model.id,
            displayName: model.label,
            hidden: false,
            isDefault: model.id === provider.defaultModelId,
          })),
          nextCursor: null,
        } as Result
      }
      if (!methods.has(method)) throw new Error('SERVICE_RUNTIME_METHOD_UNAVAILABLE')
      return await input.backend.nativeRequest(
        method as NativeBridgeMethod,
        params as Record<string, unknown>,
      ) as Result
    },
    async close() {/* The service owns the shared backend. */},
  })
  const ensure = async (): Promise<ProviderFleet> => {
    let result!: ProviderFleet
    const task = transition.then(async () => {
      if (closed) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      const providers = await catalog()
      const key = JSON.stringify(providers.map(provider => provider.providerId).sort())
      if (!fleet || key !== providerIds) {
        const configs: LocalCodexProviderConfig[] = providers.map(provider => ({
          id: provider.providerId,
          kind: 'local-codex',
          displayName: provider.providerId,
          sourceProviderId: provider.providerId,
          codexExecutable: 'codex',
          codexHome: path.join(input.stateDirectory, createHash('sha256').update(provider.providerId).digest('hex')),
          enabled: true,
          timeoutMs: 30_000,
        }))
        if (!fleet) fleet = await ProviderFleet.create(configs, { startServer: connection })
        else {
          const replacement = await fleet.reconfigure(configs)
          await replacement.finalize()
        }
        providerIds = key
      }
      if (closed) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      result = fleet
    })
    transition = task.catch(() => undefined)
    await task
    return result
  }
  return {
    status: () => {
      const status = fleet?.status()
      return status
        ? {
          ...status,
          hostId: 'cordisx-service',
          hostName: 'CordisX Service',
          supportedCapabilities: status.supportedCapabilities.filter(value =>
            value !== 'turns.introduce' && value !== 'approvals.decide'
          ),
        }
        : {
          hostId: 'cordisx-service',
          hostName: 'CordisX Service',
          mode: 'unavailable',
          supportedCapabilities: [],
          diagnostics: [],
          secondConnectionCreated: false,
          rawBridgeExposed: false,
        }
    },
    listModels: async value => await (await ensure()).listModels(value),
    listTasks: async value => await (await ensure()).listTasks(value),
    readTask: async value => await (await ensure()).readTask(value),
    createTask: async value => await (await ensure()).createTask(value),
    controlTask: async value => await (await ensure()).controlTask(value),
    submitTurn: async value => await (await ensure()).submitTurn(value),
    controlTurn: async value => await (await ensure()).controlTurn(value),
    withExactProviderGeneration: async (providerId, operation) =>
      await (await ensure()).withExactProviderGeneration(providerId, operation),
    close: async () => {
      closed = true
      await transition
      await fleet?.close()
    },
  }
}
