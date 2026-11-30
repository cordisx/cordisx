import { createHash } from 'node:crypto'
import path from 'node:path'
import type {
  CordisXExactProviderAdapter,
  CordisXPlatformAdapter,
  CordisXPlatformMutationFence,
} from '../renderer/platform/platform-service.js'
import type {
  CordisXPlatformCapability,
  CordisXTaskControlInput,
  CordisXTurnControlInput,
  CordisXTurnSubmitInput,
} from '../contracts.js'
import type { CodexAppServerRpc } from '../providers/codex-app-server.js'
import type { CodexProviderConfig, LocalCodexProviderConfig } from '../providers/contracts.js'
import { ProviderFleet } from '../providers/fleet.js'
import { failure } from '../providers/fleet-results.js'
import type { NativeBridgeMethod } from '../launcher/native-submission-control-server.js'
import { isChannelExternalSession } from '../launcher/channel-external-records.js'
import { ServiceExternalTaskPages, type ServiceExternalTasks } from './service-external-tasks.js'

type Provider = {
  readonly providerId: string
  readonly defaultModelId?: string
  readonly models: readonly { readonly id: string; readonly label: string }[]
}
type Backend = {
  readonly models: (operation: string, value: unknown) => Promise<unknown>
  readonly nativeRequest: (
    method: NativeBridgeMethod,
    params: Readonly<Record<string, unknown>>,
    beforeEffect?: () => boolean,
  ) => Promise<unknown>
  /** A backend replacement invalidates every adapter lease from the previous connection. */
  readonly instance?: () => string | undefined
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
  readonly externalTasks?: () => ServiceExternalTasks | undefined
  /** Profile setting for new service tasks; absent means ask for an escalation. */
  readonly taskApproval?: () => Promise<'inherit' | 'untrusted' | 'on-request' | 'never' | undefined>
}): CordisXPlatformAdapter & { close(): Promise<void> } {
  let fleet: ProviderFleet | undefined
  let providerIds = ''
  let fleetInstance: string | undefined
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
  const connection = async (config: CodexProviderConfig): Promise<CodexAppServerRpc> => {
    const instance = input.backend.instance?.()
    const current = () => !input.backend.instance || instance !== undefined && input.backend.instance() === instance
    if (!current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
    return {
      generation: `${input.generation}:${
        createHash('sha256').update(JSON.stringify([config.id, instance])).digest('hex').slice(0, 16)
      }`,
      async request<Result>(
        method: string,
        params: unknown,
        _signal?: AbortSignal,
        beforeEffect?: () => boolean,
      ): Promise<Result> {
        if (closed || !current() || !params || typeof params !== 'object' || Array.isArray(params)) {
          throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
        }
        if (method === 'model/list') {
          const provider = (await catalog()).find(item => item.providerId === config.id)
          if (!provider || !current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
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
        const effect = method !== 'thread/read' && method !== 'thread/list'
        try {
          let request = params as Record<string, unknown>
          if (method === 'thread/start' && request.sandbox === 'read-only' && request.approvalPolicy === 'never') {
            const selected = await input.taskApproval?.()
            if (!current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
            // Existing tasks.create grants did not authorize filesystem writes.
            // Keep the sandbox read-only and require a separate native approval
            // for escalation unless the user explicitly chose another policy.
            request = { ...request, approvalPolicy: !selected || selected === 'inherit' ? 'on-request' : selected }
          }
          if (beforeEffect && !beforeEffect()) throw new Error('PROVIDER_AUTHORIZATION_CHANGED')
          const result = (beforeEffect === undefined
            ? await input.backend.nativeRequest(method as NativeBridgeMethod, request)
            : await input.backend.nativeRequest(
              method as NativeBridgeMethod,
              request,
              () => current() && beforeEffect(),
            )) as Result
          if (!current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
          return result
        } catch (error) {
          if (effect) throw new Error('SERVICE_RUNTIME_RESULT_UNKNOWN')
          throw error
        }
      },
      async close() {/* The service owns the shared backend. */},
    }
  }
  const ensure = async (): Promise<ProviderFleet> => {
    let result!: ProviderFleet
    const task = transition.then(async () => {
      if (closed) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      const providers = await catalog()
      const instance = input.backend.instance?.()
      if (input.backend.instance && !instance) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      const current = () => !input.backend.instance || input.backend.instance() === instance
      const key = JSON.stringify([providers.map(provider => provider.providerId).sort(), instance])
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
        if (!fleet) {
          const candidate = await ProviderFleet.create(configs, { startServer: connection })
          if (!current() || closed) {
            await candidate.close()
            throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
          }
          fleet = candidate
        } else {
          const replacement = await fleet.reconfigure(configs)
          if (!current() || closed) {
            await replacement.rollback()
            throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
          }
          await replacement.finalize()
        }
        providerIds = key
        fleetInstance = instance
      }
      if (closed || !current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      result = fleet
    })
    transition = task.catch(() => undefined)
    await task
    return result
  }
  const external = input.externalTasks && new ServiceExternalTaskPages({
    owner: input.externalTasks,
    baseProviders: async () => (await catalog()).map(provider => provider.providerId),
    listBase: async value => await (await ensure()).listTasks(value),
  })
  const externalWriteUnavailable = () =>
    failure('adapter-read-only', 'This Channel runtime task cannot be changed here')
  const submitExternal = async (
    owner: ServiceExternalTasks | undefined,
    value: CordisXTurnSubmitInput,
    fence: CordisXPlatformMutationFence | undefined,
  ) => {
    if (!owner?.externalTaskSubmit || !fence || owner !== input.externalTasks?.()) return externalWriteUnavailable()
    return await owner.externalTaskSubmit(value, {
      source: fence.source,
      isCurrent: () => owner === input.externalTasks?.() && fence.isCurrent(),
    })
  }
  const controlExternal = async (
    owner: ServiceExternalTasks | undefined,
    value: CordisXTurnControlInput,
    fence: CordisXPlatformMutationFence | undefined,
  ) => {
    if (!owner?.externalTaskControl || !fence || owner !== input.externalTasks?.()) return externalWriteUnavailable()
    return await owner.externalTaskControl(value, {
      source: fence.source,
      isCurrent: () => owner === input.externalTasks?.() && fence.isCurrent(),
    })
  }
  const continueExternal = async (
    owner: ServiceExternalTasks | undefined,
    value: CordisXTaskControlInput,
    fence: CordisXPlatformMutationFence | undefined,
  ) => {
    if (!owner?.externalTaskContinue || !fence || owner !== input.externalTasks?.()) return externalWriteUnavailable()
    return await owner.externalTaskContinue(value, {
      source: fence.source,
      isCurrent: () => owner === input.externalTasks?.() && fence.isCurrent(),
    })
  }
  const unavailable = async () => failure('adapter-unavailable', 'The task provider is unavailable')
  const externalOnly: CordisXExactProviderAdapter = {
    listModels: unavailable,
    readTask: unavailable,
    createTask: unavailable,
    controlTask: unavailable,
    submitTurn: unavailable,
    controlTurn: unavailable,
  }
  const withExternal = (base: CordisXExactProviderAdapter, owner: ServiceExternalTasks | undefined) => ({
    ...base,
    readTask: async (value: Parameters<CordisXExactProviderAdapter['readTask']>[0]) => {
      if (!isChannelExternalSession(value.session.remoteSessionId)) return await base.readTask(value)
      if (!owner || owner !== input.externalTasks?.()) return unavailable()
      return await external?.read(value.session) ?? await unavailable()
    },
    controlTask: async (
      value: Parameters<CordisXExactProviderAdapter['controlTask']>[0],
      fence?: CordisXPlatformMutationFence,
    ) =>
      isChannelExternalSession(value.session.remoteSessionId)
        ? await continueExternal(owner, value, fence)
        : await base.controlTask(value, fence),
    submitTurn: async (
      value: Parameters<CordisXExactProviderAdapter['submitTurn']>[0],
      fence?: CordisXPlatformMutationFence,
    ) =>
      isChannelExternalSession(value.session.remoteSessionId)
        ? await submitExternal(owner, value, fence)
        : await base.submitTurn(value, fence),
    controlTurn: async (
      value: Parameters<CordisXExactProviderAdapter['controlTurn']>[0],
      fence?: CordisXPlatformMutationFence,
    ) =>
      isChannelExternalSession(value.session.remoteSessionId)
        ? await controlExternal(owner, value, fence)
        : await base.controlTurn(value, fence),
  })
  return {
    status: () => {
      const status = closed || input.backend.instance && (
            !input.backend.instance() || input.backend.instance() !== fleetInstance
          )
        ? undefined
        : fleet?.status()
      const owner = input.externalTasks?.()
      const externalCapabilities: CordisXPlatformCapability[] = []
      if (!closed && owner && owner.externalTaskSummaries().length > 0 && owner === input.externalTasks?.()) {
        externalCapabilities.push('tasks.content.read')
        if (owner.externalTaskContinue) externalCapabilities.push('tasks.control')
        if (owner.externalTaskSubmit) externalCapabilities.push('turns.submit')
        if (owner.externalTaskControl) externalCapabilities.push('turns.control')
      }
      const capabilities = [
        ...new Set([
          ...(status?.supportedCapabilities ?? []).filter(value =>
            value !== 'turns.introduce' && value !== 'approvals.decide'
          ),
          ...externalCapabilities,
        ]),
      ]
      const mode = externalCapabilities.length > 1
        ? 'read-write' as const
        : status?.mode !== undefined && status.mode !== 'unavailable'
        ? status.mode
        : externalCapabilities.length
        ? 'read-only' as const
        : 'unavailable' as const
      return status
        ? {
          ...status,
          hostId: 'cordisx-service',
          hostName: 'CordisX Service',
          mode,
          supportedCapabilities: capabilities,
        }
        : {
          hostId: 'cordisx-service',
          hostName: 'CordisX Service',
          mode,
          supportedCapabilities: capabilities,
          diagnostics: [],
          secondConnectionCreated: false,
          rawBridgeExposed: false,
        }
    },
    listModels: async value => await (await ensure()).listModels(value),
    listTasks: async value => external ? await external.list(value) : await (await ensure()).listTasks(value),
    readTask: async value => await external?.read(value.session) ?? await (await ensure()).readTask(value),
    createTask: async (value, fence) => {
      const fleet = await ensure()
      return fence
        ? await fleet.withExactProviderGeneration(value.model.providerId, adapter => adapter.createTask(value, fence))
        : await fleet.createTask(value)
    },
    controlTask: async (value, fence) => {
      if (isChannelExternalSession(value.session.remoteSessionId)) {
        return await continueExternal(input.externalTasks?.(), value, fence)
      }
      const fleet = await ensure()
      return fence
        ? await fleet.withExactProviderGeneration(
          value.session.providerId,
          adapter => adapter.controlTask(value, fence),
        )
        : await fleet.controlTask(value)
    },
    submitTurn: async (value, fence) => {
      if (isChannelExternalSession(value.session.remoteSessionId)) {
        return await submitExternal(input.externalTasks?.(), value, fence)
      }
      const fleet = await ensure()
      return fence
        ? await fleet.withExactProviderGeneration(value.session.providerId, adapter => adapter.submitTurn(value, fence))
        : await fleet.submitTurn(value)
    },
    controlTurn: async (value, fence) => {
      if (isChannelExternalSession(value.session.remoteSessionId)) {
        return await controlExternal(input.externalTasks?.(), value, fence)
      }
      const fleet = await ensure()
      return fence
        ? await fleet.withExactProviderGeneration(
          value.session.providerId,
          adapter => adapter.controlTurn(value, fence),
        )
        : await fleet.controlTurn(value)
    },
    withExactProviderGeneration: async (providerId, operation) => {
      const owner = input.externalTasks?.()
      const hasExternal = owner?.externalTaskSummaries().some(task => task.ref.providerId === providerId) === true
      let providers: readonly Provider[]
      try {
        providers = await catalog()
      } catch (error) {
        // Existing external tasks retain their own owner and do not need the
        // Codex catalog to be available. Non-external operations still fail.
        if (!hasExternal || owner !== input.externalTasks?.()) throw error
        return await operation(withExternal(externalOnly, owner))
      }
      if (providers.some(provider => provider.providerId === providerId)) {
        return await (await ensure()).withExactProviderGeneration(
          providerId,
          adapter => operation(withExternal(adapter, owner)),
        )
      }
      if (!hasExternal || owner !== input.externalTasks?.()) {
        return await (await ensure()).withExactProviderGeneration(providerId, operation)
      }
      return await operation(withExternal(externalOnly, owner))
    },
    close: async () => {
      closed = true
      external?.close()
      await transition
      await fleet?.close()
    },
  }
}
