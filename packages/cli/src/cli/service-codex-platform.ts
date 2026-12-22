import { SessionExecutionNotDispatched } from '../launcher/headless-session-policy-fence.js'
import { classifyCodexPreDispatchRpcError } from '../providers/codex-rpc-error-classification.js'
import { nativeImageSupport } from '../providers/model-image-support.js'
import {
  ServiceSshWorkspaces,
  type ServiceSshWorkspacesOptions,
  type SshWorkspacesSnapshot,
} from './service-ssh-workspaces.js'
import {
  listTasksWithMeshAliases,
  readFleetTaskWithMeshAlias,
  serviceRuntimeModelCatalog,
  withMeshExactProviderGeneration as withMeshExact,
} from './service-runtime-model-catalog.js'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type {
  CordisXExactProviderAdapter,
  CordisXPlatformAdapter,
  CordisXPlatformMutationFence,
} from '../renderer/platform/platform-service.js'
import type {
  CordisXPlatformCapability,
  CordisXSessionSummary,
  CordisXTaskControlInput,
  CordisXTurnControlInput,
  CordisXTurnSubmitInput,
} from '../contracts.js'
import type { CordisXExternalProviderAvailabilityStatus } from '../capability-availability-contracts.js'
import type { CodexAppServerRpc } from '../providers/codex-app-server.js'
import type {
  AnyLocalRuntimeConfig,
  CodexProviderConfig,
  LocalCodexProviderConfig,
  LocalPlatformRuntimeConfig,
} from '../providers/contracts.js'
import { ProviderFleet } from '../providers/fleet.js'
import { acquireAcpOwner } from '../providers/local-acp-owner.js'
import { readPersistedLocalAcpSessions, retainedLocalAcpRuntimes } from '../providers/local-acp-retained.js'
import {
  acquireNativeCliAcpOwner,
  nativeAidenRuntime,
  nativeClaudeCodeRuntime,
} from '../providers/native-cli-acp-provider.js'
import type { ServiceApprovalRegistry } from '../launcher/service-approval-registry.js'
import type { ChannelMemoryModelConnection } from '../launcher/channel-user-memory-model.js'
import { loadHomeConfig } from '../config/home-config.js'
import { channelExternalServices } from '../launcher/channel-external-catalog.js'
import { failure } from '../providers/fleet-results.js'
import type { NativeBridgeMethod } from '../launcher/native-submission-control-server.js'
import { channelExternalRuntimeLabel, isChannelExternalSession } from '../launcher/channel-external-records.js'
import type {
  CordisXPlatformContinuationDisclosureV1,
  CordisXPlatformContinuationResultV1,
} from '../platform-continuation.js'
import type { PlatformContinuationHostActor } from '../launcher/platform-conversation-continuation.js'
import type { CordisXPlatformResult } from '../platform-contracts.js'
import {
  createServiceCodexPlatformContinuation,
  type ServicePlatformContinuationAuthority,
} from './service-codex-platform-continuation.js'
import { ServiceExternalTaskPages, type ServiceExternalTasks } from './service-external-tasks.js'
import {
  createCodexLocalHistoryHooks,
  createReadOnlyLocalHistoryAdapter,
  enrichReadWithChannelTask,
  listServicePlatformTasks,
  mergeLocalHistoryStatus,
  readTaskWithLocalHistoryFallback,
  wrapExactAdapterWithLocalHistory,
} from './service-local-history-router.js'
import { type LocalHistoryDiscoveryOptions, LocalMultiRuntimeHistoryCatalog } from '../local-history/index.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import { projectPlatformModelListResponse } from '../launcher/model-preferences-store.js'
import { createServiceCodexCatalog, type ServiceCodexCatalogProvider as Provider } from './service-codex-catalog.js'
import { LocalRuntimeRealtimeAttachments, notifyTaskControlCatalogChange } from './service-codex-realtime.js'
import {
  collectServicePlatformProviderStatuses,
  RecentLiveSummaryStore,
  SERVICE_CODEX_NATIVE_METHODS as methods,
  ServicePlatformFleetListeners,
} from './service-codex-platform-providers.js'

export type { ServicePlatformContinuationAuthority } from './service-codex-platform-continuation.js'

export interface ServiceCodexPlatformContinuationFacade {
  preview(
    actor: PlatformContinuationHostActor,
    input: unknown,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationDisclosureV1>>
  start(
    actor: PlatformContinuationHostActor,
    input: unknown,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
  reconcile(
    actor: PlatformContinuationHostActor,
    input: unknown,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
}

type Backend = {
  readonly models: (operation: string, value: { readonly includeSpeed?: boolean }) => Promise<unknown>
  readonly nativeRequest: (
    method: NativeBridgeMethod,
    params: Readonly<Record<string, unknown>>,
    beforeEffect?: () => boolean,
  ) => Promise<unknown>
  /** A backend replacement invalidates every adapter lease from the previous connection. */
  readonly instance?: () => string | undefined
  readonly executionChoices?: CodexAppServerRpc['executionChoices']
  readonly sessionActions?: CodexAppServerRpc['sessionActions']
  readonly exactArchiveLookup?: boolean
  readonly subscribeNotifications?: ((listener: (method: string, params: unknown) => void) => () => void) | undefined
}

/** A service-owned Platform router borrowing the Channel's already-running Codex backend. */
export function createServiceCodexPlatform(input: {
  readonly backend: Backend
  readonly stateDirectory: string
  readonly generation: string
  readonly externalTasks?: () => ServiceExternalTasks | undefined
  /** A separately owned native runtime, never a Channel binding or ambient tool grant. */
  readonly localRuntime?: LocalPlatformRuntimeConfig
  /** Host-owned environment for the local runtime; never exposed to the renderer. */
  readonly localRuntimeEnvironment?: NodeJS.ProcessEnv
  /** Host-owned model-service declarations used by the local ACP adapters. */
  readonly localRuntimeConfigPath?: string
  /** The service owner's already-admitted model gateway and its lifecycle leases. */
  readonly managedRuntime?: {
    readonly nativeCodexCredentialNames?: () => Promise<readonly string[]>
    readonly nativeCodexCatalog?: import('../launcher/headless-codex-backend.js').NativePlatformCatalog
    readonly catalog: () => Promise<readonly Provider[]>
    readonly owns: (id: string) => boolean
    readonly connect: ChannelMemoryModelConnection
  }
  /** The Host's authenticated owner approval view, never passed to a plugin. */
  readonly approvalRegistry?: Pick<ServiceApprovalRegistry, 'observe' | 'hasPending'>
  /** Profile setting for new service tasks; absent means ask for an escalation. */
  readonly taskApproval?: () => Promise<'inherit' | 'untrusted' | 'on-request' | 'never' | undefined>
  /** Host-owned identity, config, and permission authority for `Codex -> local AGY` `linked` continuation. */
  readonly webContinuation?: ReturnType<typeof import('./headless-web-continuation.js').headlessWebContinuation>
  readonly continuationOwner?: import('./service-continuation-source-owner.js').ServiceContinuationSourceOwner
  readonly continuation?: ServicePlatformContinuationAuthority
  readonly sshWorkspaces?: ServiceSshWorkspacesOptions
  readonly localHistory?: LocalMultiRuntimeHistoryCatalog
  readonly localHistoryOptions?: LocalHistoryDiscoveryOptions
  readonly nativeExternalRuntimes?: boolean
  readonly realtimeHub?: SessionRealtimeHub
  readonly onFleetReady?: (fleet: ProviderFleet) => Promise<void>
}): CordisXPlatformAdapter & {
  close(): Promise<void>
  sshWorkspaceStatuses(): SshWorkspacesSnapshot
  getFleet(): ProviderFleet | undefined
  providerStatuses(): readonly CordisXExternalProviderAvailabilityStatus[]
  ensureReady(): Promise<void>
  subscribeFleetReady(listener: (fleet: ProviderFleet) => Promise<void> | void): () => void
  readonly realtimeHub?: SessionRealtimeHub
  readonly reviewedExecution?: import('../session-execution-review.js').SessionExecutionReviewer
  readonly webContinuation?: import('./service-reviewed-continuation.js').ServiceWebContinuation
  readonly continuation?: ServiceCodexPlatformContinuationFacade
  readonly nativeContinuationToolCall?:
    import('./service-codex-platform-continuation.js').ServiceCodexPlatformContinuation['nativeToolCall']
} {
  let fleet: ProviderFleet | undefined
  let providerIds = ''
  const ownedLocalHistory = !input.localHistory && input.localHistoryOptions
    ? new LocalMultiRuntimeHistoryCatalog(input.localHistoryOptions)
    : undefined
  const localHistory = input.localHistory ?? ownedLocalHistory
  const paired = new ServiceSshWorkspaces(input.stateDirectory, input.localRuntimeEnvironment, input.sshWorkspaces)
  let fleetInstance: string | undefined
  let localRuntimeRegistered = false
  let localRuntimeConfigs: AnyLocalRuntimeConfig[] = []
  let retainedRuntimeScan: Promise<LocalPlatformRuntimeConfig[]> | undefined
  const approvalOwners = new Map<string, {
    release: () => Promise<void>
    detach: () => void
  }>()
  const managedOwners = new Map<string, {
    owner: Awaited<ReturnType<typeof acquireAcpOwner>>
    detach: () => void
  }>()
  const realtimeAttachments = new LocalRuntimeRealtimeAttachments()
  const fleetListeners = new ServicePlatformFleetListeners()
  let transition = Promise.resolve()
  let closed = false
  const recentLiveSummaries = new RecentLiveSummaryStore(input.realtimeHub)
  const rememberLiveSummary = (
    summary: Parameters<RecentLiveSummaryStore['remember']>[0],
    notifyCreated = false,
  ) => recentLiveSummaries.remember(summary, notifyCreated)

  const continuationAuthority = input.continuation ?? input.webContinuation?.authority
  const continuationService = continuationAuthority && input.localRuntime && input.backend.instance
      && typeof continuationAuthority.runWithSourceFence === 'function'
      && typeof continuationAuthority.isChannelSession === 'function'
      && typeof continuationAuthority.inspectCodexSourceConfiguration === 'function'
    ? createServiceCodexPlatformContinuation({
      stateDirectory: input.stateDirectory,
      localRuntime: input.localRuntime,
      ...(input.localRuntimeEnvironment ? { localRuntimeEnvironment: input.localRuntimeEnvironment } : {}),
      authority: continuationAuthority,
      ...(input.continuationOwner ? { sharedJournal: input.continuationOwner.openStore } : {}),
      isClosed: () => closed,
      backendInstance: () => input.backend.instance?.(),
      catalogProviders: () => catalog(),
      nativeRequest: (method, params, beforeEffect) => input.backend.nativeRequest(method, params, beforeEffect),
      findTarget: async target => {
        const currentFleet = await ensure()
        const local = localRuntimeConfigs.find(config => config.id === target.providerId)
        const providers = local ? [] : (await catalog()).filter(service => service.providerId === target.providerId)
        const remote = paired.available.filter(workspace => workspace.id === target.providerId)
        const page = await serviceRuntimeModelCatalog(
          currentFleet,
          providers,
          local ? [local] : [],
          remote,
          input.localRuntimeConfigPath,
          input.managedRuntime,
        )
        return page.ok ? page.value.targets.find(item => item.model.ref.modelId === target.modelId) : undefined
      },
      ...(input.externalTasks ? { externalTasks: input.externalTasks } : {}),
      ...(localHistory ? { localHistory } : {}),
      ensureReady: async () => {
        await ensure()
      },
    })
    : undefined

  const { catalog, withCatalogScope } = createServiceCodexCatalog({
    listModels: input.backend.models,
    ...(input.localRuntimeConfigPath ? { localRuntimeConfigPath: input.localRuntimeConfigPath } : {}),
  })
  const { liveControlActions: liveControlActionsFor, liveConnectionState: liveConnectionStateFor } =
    createCodexLocalHistoryHooks({
      isClosed: () => closed,
      getFleet: () => fleet,
      sessionActions: () => input.backend.sessionActions,
      isPairedWorkspace: id => paired.available.some(ws => ws.id === id),
      hasBackendInstance: () => !input.backend.instance || Boolean(input.backend.instance()),
      readThreadMetadata: threadId => input.backend.nativeRequest('thread/read', { threadId, includeTurns: false }),
    })
  const connection = async (config: CodexProviderConfig): Promise<CodexAppServerRpc> => {
    const instance = input.backend.instance?.()
    const current = () => !input.backend.instance || instance !== undefined && input.backend.instance() === instance
    if (!current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
    const subscribe = input.backend.subscribeNotifications
    return {
      providerBoundModelCatalog: true,
      runtimeImageSupport: async modelId => {
        if (!current()) return undefined
        const result = await nativeImageSupport(
          params => input.backend.nativeRequest('model/list', params),
          config.id,
          modelId,
        )
        return current() ? result : undefined
      },
      ...(input.backend.executionChoices && subscribe ? { executionChoices: input.backend.executionChoices } : {}),
      sessionActions: input.backend.sessionActions ?? [],
      exactArchiveLookup: input.backend.exactArchiveLookup === true,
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
          const provider = (await catalog(config.id === 'openai')).find(item => item.providerId === config.id)
          if (!provider || !current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
          return projectPlatformModelListResponse(provider) as Result
        }
        if (!methods.has(method)) throw new Error('SERVICE_RUNTIME_METHOD_UNAVAILABLE')
        const effect = method !== 'thread/read' && method !== 'thread/list'
        try {
          let request = params as Record<string, unknown>
          if (method === 'thread/start' && request.sandbox === 'read-only' && request.approvalPolicy === 'never') {
            const selected = await input.taskApproval?.()
            if (!current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
            // Keep the sandbox read-only and require native approval unless explicitly chosen.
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
          if (error instanceof SessionExecutionNotDispatched) throw error
          const preDispatch = classifyCodexPreDispatchRpcError(error)
          if (preDispatch) throw new SessionExecutionNotDispatched(preDispatch.kind, error)
          if (effect) throw new Error('SERVICE_RUNTIME_RESULT_UNKNOWN')
          throw error
        }
      },
      ...(subscribe
        ? {
          subscribeNotifications: (listener: (method: string, params: unknown) => void) =>
            subscribe((method, params) => {
              if (!closed && current()) listener(method, params)
            }),
        }
        : {}),
      async close() {/* The service owns the shared backend. */},
    }
  }
  const ensure = async (): Promise<ProviderFleet> => {
    let result!: ProviderFleet
    let fleetChanged = false
    const task = transition.then(async () => {
      if (closed) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      const providers = await catalog()
      const instance = input.backend.instance?.()
      if (input.backend.instance && !instance) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      const current = () => !input.backend.instance || input.backend.instance() === instance
      const localCandidates: AnyLocalRuntimeConfig[] = input.localRuntime ? [input.localRuntime] : []
      if (input.localRuntime && input.nativeExternalRuntimes) {
        const ownerRoot = path.dirname(input.localRuntime.stateDirectory)
        localCandidates.push(nativeClaudeCodeRuntime(ownerRoot), nativeAidenRuntime(ownerRoot))
      }
      if (input.localRuntime && input.localRuntimeConfigPath) {
        try {
          const homeConfig = await loadHomeConfig(input.localRuntimeConfigPath)
          for (const runtime of ['dsh', 'claude-code', 'agy'] as const) {
            for (const service of channelExternalServices(homeConfig, runtime)) {
              const id = `acp-${runtime}-${service.providerId}`
              if (providers.some(provider => provider.providerId === id)) continue
              localCandidates.push({
                id,
                displayName: channelExternalRuntimeLabel(runtime),
                kind: 'local-acp',
                enabled: true,
                stateDirectory: path.join(
                  path.dirname(input.localRuntime.stateDirectory),
                  `${runtime}-${createHash('sha256').update(service.providerId).digest('hex').slice(0, 24)}`,
                ),
                runtime,
                serviceId: service.providerId,
                configPath: input.localRuntimeConfigPath,
              })
            }
          }
          if (input.managedRuntime) {
            const configuredIds = new Set(homeConfig.providers.map(service => service.id))
            for (const service of await input.managedRuntime.catalog()) {
              if (
                configuredIds.has(service.providerId) || !input.managedRuntime.owns(service.providerId)
                || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,118}$/u.test(service.providerId)
                || !Array.isArray(service.models) || service.models.length === 0
              ) continue
              for (const runtime of ['dsh', 'agy'] as const) {
                const id = `acp-${runtime}-${service.providerId}`
                if (
                  localCandidates.some(candidate => candidate.id === id)
                  || (runtime === 'agy' && !service.models.some(model => !/[\r\n\0,]/u.test(model.id)))
                ) continue
                localCandidates.push({
                  id,
                  displayName: channelExternalRuntimeLabel(runtime),
                  kind: 'local-acp',
                  enabled: true,
                  stateDirectory: path.join(
                    path.dirname(input.localRuntime.stateDirectory),
                    `${runtime}-${createHash('sha256').update(service.providerId).digest('hex').slice(0, 24)}`,
                  ),
                  runtime,
                  serviceId: service.providerId,
                  configPath: input.localRuntimeConfigPath,
                })
              }
            }
          }
        } catch { /* Invalid optional runtime declarations must not hide Codex. */ }
        retainedRuntimeScan ??= retainedLocalAcpRuntimes({
          root: path.dirname(input.localRuntime.stateDirectory),
          configPath: input.localRuntimeConfigPath,
        })
        for (const retained of [...await retainedRuntimeScan, ...localRuntimeConfigs]) {
          if (retained.runtime && !localCandidates.some(candidate => candidate.id === retained.id)) {
            localCandidates.push(retained)
          }
        }
      }
      const admittedLocals = localCandidates.filter(local =>
        !providers.some(provider => provider.providerId === local.id)
      )
      const key = JSON.stringify([providers.map(provider => provider.providerId).sort(), admittedLocals, instance])
      if (!fleet || key !== providerIds) {
        fleetChanged = true
        const configs: CodexProviderConfig[] = providers.map((provider): LocalCodexProviderConfig => ({
          id: provider.providerId,
          kind: 'local-codex',
          displayName: provider.providerId,
          sourceProviderId: provider.providerId,
          codexExecutable: 'codex',
          codexHome: path.join(input.stateDirectory, createHash('sha256').update(provider.providerId).digest('hex')),
          enabled: true,
          timeoutMs: 30_000,
        }))
        // Do not shadow a model-service provider with the same public identity.
        const local = admittedLocals.find(candidate => candidate.id === input.localRuntime?.id)
        configs.push(...admittedLocals)
        if (!fleet) {
          const candidate = await ProviderFleet.create(configs, {
            startServer: connection,
            ...(input.localRuntimeEnvironment ? { appServer: { environment: input.localRuntimeEnvironment } } : {}),
          })
          if (!current() || closed) {
            await candidate.close()
            throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
          }
          fleet = candidate
        } else {
          await paired.close()
          const replacement = await fleet.reconfigure(configs)
          if (!current() || closed) {
            await replacement.rollback()
            throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
          }
          await replacement.finalize()
        }
        providerIds = key
        fleetInstance = instance
        localRuntimeRegistered = local !== undefined
          && fleet.providerStatuses().some(provider => provider.providerId === local.id && provider.state === 'ready')
        localRuntimeConfigs = admittedLocals.filter(candidate =>
          fleet!.providerStatuses().some(provider => provider.providerId === candidate.id && provider.state === 'ready')
        )
        await continuationService?.syncOwners(localRuntimeConfigs)
      }
      await paired.sync(fleet, new Set([...providers.map(p => p.providerId), ...admittedLocals.map(c => c.id)]))
      await input.onFleetReady?.(fleet)
      for (const [id, value] of managedOwners) {
        if (localRuntimeConfigs.some(config => config.id === id)) continue
        value.detach()
        await value.owner.release()
        managedOwners.delete(id)
      }
      for (const local of localRuntimeConfigs) {
        if (
          !input.managedRuntime || local.kind !== 'local-acp'
          || (local.runtime !== 'dsh' && local.runtime !== 'agy') || managedOwners.has(local.id)
        ) continue
        let owner: Awaited<ReturnType<typeof acquireAcpOwner>> | undefined
        try {
          owner = await acquireAcpOwner(local.stateDirectory, {
            ...process.env,
            ...input.localRuntimeEnvironment,
          }, { runtime: local.runtime, providerId: local.serviceId!, configPath: local.configPath! })
          const authority = input.managedRuntime
          const serviceId = local.serviceId!
          const detach = owner.setManagedBridge({
            owns: id => !closed && id === serviceId && authority.owns(id),
            models: async id => {
              if (closed || id !== serviceId || !authority.owns(id)) return []
              const service = (await authority.catalog()).find(provider => provider.providerId === id)
              if (closed || !authority.owns(id)) return []
              return service?.models ?? []
            },
            connect: async (id, model, signal) => {
              if (closed || id !== serviceId || !authority.owns(id)) throw new Error('MODEL_SERVICE_UNAVAILABLE')
              return await authority.connect(id, model, signal)
            },
          })
          managedOwners.set(local.id, { owner, detach })
        } catch {
          // No managed authority means this optional runtime cannot start.
          await owner?.release()
        }
      }
      for (const [id, value] of approvalOwners) {
        if (localRuntimeConfigs.some(config => config.id === id)) continue
        value.detach()
        await value.release()
        approvalOwners.delete(id)
      }
      for (const local of localRuntimeConfigs) {
        if (!input.approvalRegistry || approvalOwners.has(local.id)) continue
        const env = { ...process.env, ...input.localRuntimeEnvironment }
        const registry = input.approvalRegistry
        if (local.kind === 'native-cli-acp') {
          let lease: Awaited<ReturnType<typeof acquireNativeCliAcpOwner>> | undefined
          try {
            lease = await acquireNativeCliAcpOwner(local, env)
            const approvals = lease.owner.approvals
            const detach = lease.owner.setApprovalBridge(event => {
              registry.observe(event, async value => approvals.answer(value))
              const params = event.params && typeof event.params === 'object'
                ? event.params as Record<string, unknown>
                : undefined
              if (
                event.event === 'requested' && typeof event.reference === 'string'
                && typeof params?.threadId === 'string' && !registry.hasPending(event.reference)
              ) approvals.cancelRequest(params.threadId, event.reference)
            })
            approvalOwners.set(local.id, { release: lease.release, detach })
          } catch {
            await lease?.release()
          }
          continue
        }
        let owner: Awaited<ReturnType<typeof acquireAcpOwner>> | undefined
        try {
          owner = await acquireAcpOwner(
            local.stateDirectory,
            env,
            local.runtime
              ? { runtime: local.runtime, providerId: local.serviceId!, configPath: local.configPath! }
              : {},
          )
          const detach = owner.setApprovalBridge(event => {
            registry.observe(event, async value => owner!.runtime.approvals.answer(value))
            const params = event.params && typeof event.params === 'object'
              ? event.params as Record<string, unknown>
              : undefined
            if (
              event.event === 'requested' && typeof event.reference === 'string'
              && typeof params?.threadId === 'string' && !registry.hasPending(event.reference)
            ) owner!.runtime.approvals.cancelRequest(params.threadId, event.reference)
          })
          approvalOwners.set(local.id, { release: owner.release, detach })
        } catch {
          // Other providers remain available; ACP requests fail closed until an owner can attach.
          await owner?.release()
        }
      }
      await realtimeAttachments.sync(input.realtimeHub, localRuntimeConfigs, {
        ...process.env,
        ...input.localRuntimeEnvironment,
      })
      if (closed || !current()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
      result = fleet
    })
    transition = task.catch(() => undefined)
    await task
    if (fleetChanged) void fleetListeners.notify(result)
    return result
  }
  const external = input.externalTasks && new ServiceExternalTaskPages({
    owner: input.externalTasks,
    baseProviders: async () => {
      await ensure()
      return [
        ...(await catalog()).map(provider => provider.providerId),
        ...localRuntimeConfigs.map(local => local.id),
        ...paired.available.map(config => config.id),
        ...(fleet?.providerStatuses().filter(s => s.state === 'ready' && s.providerId.startsWith('mesh:'))
          .map(s => s.providerId) ?? []),
      ]
    },
    listBase: async value => await (await ensure()).listTasks(value),
  })
  const externalWriteUnavailable = () =>
    failure('adapter-read-only', 'This Channel runtime task cannot be changed here')
  const submitExternal = async (
    owner: ServiceExternalTasks | undefined,
    value: CordisXTurnSubmitInput,
    fence: CordisXPlatformMutationFence | undefined,
  ) => {
    if (value.files !== undefined) return externalWriteUnavailable()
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
  const channelSession = (
    ref: { readonly providerId: string; readonly remoteSessionId: string },
    owner: ServiceExternalTasks | undefined,
  ) => {
    if (!external || !isChannelExternalSession(ref.remoteSessionId)) return false
    if (!localRuntimeConfigs.some(local => local.id === ref.providerId)) return true
    // Both owners use ACP session IDs. A Channel record must match the full
    // provider/session reference before it can take precedence over the Fleet.
    return owner?.externalTaskSummaries().some(task =>
      task.ref.providerId === ref.providerId && task.ref.remoteSessionId === ref.remoteSessionId
    ) === true
  }
  const registerLocalFor = async (ref: { readonly providerId: string; readonly remoteSessionId: string }) => {
    const owner = input.externalTasks?.()
    const knownChannel =
      owner?.externalTaskSummaries().some(task =>
        task.ref.providerId === ref.providerId && task.ref.remoteSessionId === ref.remoteSessionId
      ) === true
    if (
      !knownChannel
      && (isChannelExternalSession(ref.remoteSessionId)
        || (input.nativeExternalRuntimes === true
          && (ref.providerId === 'claude-code-local' || ref.providerId === 'acp-aiden')))
    ) {
      await ensure().catch(() => undefined)
    }
  }
  const externalOnly: CordisXExactProviderAdapter = {
    listModels: unavailable,
    readTask: unavailable,
    createTask: unavailable,
    controlTask: unavailable,
    submitTurn: unavailable,
    controlTurn: unavailable,
  }
  const withExternal = (base: CordisXExactProviderAdapter, owner: ServiceExternalTasks | undefined) => {
    const historyWrapped = wrapExactAdapterWithLocalHistory(
      base,
      localHistory,
      () => fleet !== undefined,
      liveControlActionsFor,
      liveConnectionStateFor,
    )
    const baseCreate = input.webContinuation?.trackWebCreations(historyWrapped, () => input.backend.instance?.())
      ?? historyWrapped.createTask.bind(historyWrapped)
    return {
      ...historyWrapped,
      createTask: async (
        value: Parameters<CordisXExactProviderAdapter['createTask']>[0],
        fence?: CordisXPlatformMutationFence,
      ) => {
        const created = await baseCreate(value, fence)
        if (created.ok) rememberLiveSummary(created.value, true)
        return created
      },
      readTask: async (value: Parameters<CordisXExactProviderAdapter['readTask']>[0]) => {
        if (!channelSession(value.session, owner)) {
          const read = input.webContinuation?.trackWebReads(historyWrapped, () => input.backend.instance?.())
          const out = await (read ?? historyWrapped.readTask.bind(historyWrapped))(value)
          if (out.ok && out.value.historySource !== 'raw-transcript') {
            const {
              turns: _t,
              hasOlderTurns: _h,
              nextBeforeCursor: _n,
              totalTurnCount: _c,
              timelineIndex: _ti,
              contextSources: _cs,
              ...sum
            } = out.value
            rememberLiveSummary(sum)
          }
          return out
        }
        if (!owner || owner !== input.externalTasks?.()) return unavailable()
        return await external?.read(value.session) ?? await unavailable()
      },
      controlTask: async (
        value: Parameters<CordisXExactProviderAdapter['controlTask']>[0],
        fence?: CordisXPlatformMutationFence,
      ) =>
        channelSession(value.session, owner)
          ? await continueExternal(owner, value, fence)
          : await historyWrapped.controlTask(value, fence),
      submitTurn: async (
        value: Parameters<CordisXExactProviderAdapter['submitTurn']>[0],
        fence?: CordisXPlatformMutationFence,
      ) =>
        channelSession(value.session, owner)
          ? await submitExternal(owner, value, fence)
          : await historyWrapped.submitTurn(value, fence),
      controlTurn: async (
        value: Parameters<CordisXExactProviderAdapter['controlTurn']>[0],
        fence?: CordisXPlatformMutationFence,
      ) =>
        channelSession(value.session, owner)
          ? value.action === 'steer' && value.files
            ? {
              ok: false as const,
              error: { code: 'adapter-read-only' as const, message: 'This provider cannot steer with files' },
            }
            : await controlExternal(owner, value, fence)
          : await historyWrapped.controlTurn(value, fence),
    }
  }
  return {
    acceptsTurnFiles: true,
    acceptsSteerFiles: true,
    ...(input.backend.executionChoices
      ? {
        reviewedExecution: async (
          action: import('../session-execution-review.js').SessionExecutionReviewAction,
          current: () => boolean,
          actor: AbortSignal,
        ) => {
          if (closed || actor.aborted || !current() || channelSession(action.session, input.externalTasks?.())) {
            return { status: 'unavailable' as const }
          }
          const fleet = await ensure()
          return await fleet.withExactProviderGeneration(
            action.session.providerId,
            adapter =>
              adapter.reviewedExecution?.(action, current, actor)
                ?? Promise.resolve({ status: 'unavailable' as const }),
          )
        },
      }
      : {}),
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
      const baseCapabilities = [
        ...new Set([
          ...(status?.supportedCapabilities ?? []).filter(value =>
            value !== 'turns.introduce' && value !== 'approvals.decide'
          ),
          ...externalCapabilities,
        ]),
      ]
      const baseMode = externalCapabilities.length > 1
        ? 'read-write' as const
        : status?.mode !== undefined && status.mode !== 'unavailable'
        ? status.mode
        : externalCapabilities.length
        ? 'read-only' as const
        : 'unavailable' as const
      const { capabilities, mode } = mergeLocalHistoryStatus(localHistory, closed, baseCapabilities, baseMode)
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
    listModels: async value =>
      await withCatalogScope(async () => {
        const fleet = await ensure()
        if (!localRuntimeRegistered || !input.localRuntime || value.providerIds?.length) {
          return await fleet.listModels(value)
        }
        // Legacy model-list consumers do not select a runtime; skip optional ACP probes.
        const providers = (await catalog()).map(provider => provider.providerId)
        return providers.length
          ? await fleet.listModels({ ...value, providerIds: providers })
          : {
            ok: true,
            value: { contract: 'cordisx.platform-model-page/v1', schemaVersion: 1, providerIds: [], models: [] },
          }
      }),
    listRuntimeTargets: async () =>
      await withCatalogScope(async () =>
        serviceRuntimeModelCatalog(
          await ensure(),
          await catalog(),
          localRuntimeConfigs,
          paired.available,
          input.localRuntimeConfigPath,
          input.managedRuntime,
          input.localRuntimeEnvironment ? { ...process.env, ...input.localRuntimeEnvironment } : process.env,
        )
      ),
    listTasks: async value => {
      const persistedAcp = input.localRuntime?.stateDirectory
        ? await readPersistedLocalAcpSessions(path.dirname(input.localRuntime.stateDirectory))
        : undefined
      return await listServicePlatformTasks({
        localHistory,
        query: value,
        externalSummaries: () => {
          const combined = [
            ...(input.externalTasks?.()?.externalTaskSummaries() ?? []),
            ...recentLiveSummaries.values(),
            ...(persistedAcp?.sessions ?? []),
          ]
          const seen = new Set<string>()
          const deduped: CordisXSessionSummary[] = []
          for (const summary of combined) {
            const key = `${summary.ref.providerId}\0${summary.ref.remoteSessionId}`
            if (seen.has(key)) continue
            seen.add(key)
            deduped.push(summary)
          }
          return deduped
        },
        ...(persistedAcp?.shadowedAgyNativeIds.size
          ? { shadowedAgyNativeIds: persistedAcp.shadowedAgyNativeIds }
          : {}),
        activeMeshProviderIds: () =>
          fleet?.providerStatuses().filter(s => s.state === 'ready' && s.providerId.startsWith('mesh:'))
            .map(s => s.providerId) ?? [],
        warmFleetInBackground: () => void (!fleet && !closed && ensure().catch(() => undefined)),
        fallbackList: async q => await listTasksWithMeshAliases(await ensure(), external, q),
        projections: input.externalTasks?.()?.coordinatorTaskProjections?.(),
      })
    },
    readTask: async value => {
      input.realtimeHub?.rememberSessionProvider(value.session.remoteSessionId, value.session.providerId)
      await registerLocalFor(value.session)
      const projections = input.externalTasks?.()?.coordinatorTaskProjections?.()
      const res = channelSession(value.session, input.externalTasks?.())
        ? await external?.read(value.session) ?? await unavailable()
        : await readTaskWithLocalHistoryFallback({
          localHistory,
          request: value,
          fleetWarm: fleet !== undefined,
          liveRead: async req => await readFleetTaskWithMeshAlias(await ensure(), req.session),
          liveControlActions: liveControlActionsFor,
          liveConnectionState: liveConnectionStateFor,
        })
      return enrichReadWithChannelTask(res, projections)
    },
    createTask: async (value, fence) => {
      const fleet = await ensure()
      const created = fence
        ? await fleet.withExactProviderGeneration(value.model.providerId, adapter => adapter.createTask(value, fence))
        : await fleet.createTask(value)
      if (created.ok) rememberLiveSummary(created.value, true)
      return created
    },
    controlTask: async (value, fence) => {
      await registerLocalFor(value.session)
      const outcome = channelSession(value.session, input.externalTasks?.())
        ? await continueExternal(input.externalTasks?.(), value, fence)
        : await (async () => {
          const fleet = await ensure()
          return fence
            ? await fleet.withExactProviderGeneration(
              value.session.providerId,
              adapter => adapter.controlTask(value, fence),
            )
            : await fleet.controlTask(value)
        })()
      if (outcome.ok) {
        notifyTaskControlCatalogChange(input.realtimeHub, value, outcome.value)
        if (value.action === 'archive') {
          void input.externalTasks?.()?.markTaskArchived?.(value.session).catch(() => undefined)
        }
      }
      return outcome
    },
    submitTurn: async (value, fence) => {
      await registerLocalFor(value.session)
      if (channelSession(value.session, input.externalTasks?.())) {
        return await submitExternal(input.externalTasks?.(), value, fence)
      }
      const fleet = await ensure()
      return fence
        ? await fleet.withExactProviderGeneration(value.session.providerId, adapter => adapter.submitTurn(value, fence))
        : await fleet.submitTurn(value)
    },
    controlTurn: async (value, fence) => {
      await registerLocalFor(value.session)
      if (channelSession(value.session, input.externalTasks?.())) {
        if (value.action === 'steer' && value.files) {
          return { ok: false, error: { code: 'adapter-read-only', message: 'This provider cannot steer with files' } }
        }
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
      if (
        providerId === input.localRuntime?.id || providerId === 'claude-code-local' || providerId === 'acp-aiden'
        || providerId.startsWith('acp-dsh-') || providerId.startsWith('acp-claude-code-')
        || providerId.startsWith('acp-agy-')
      ) {
        let fleet: ProviderFleet
        try {
          fleet = await ensure()
        } catch (error) {
          if (hasExternal && owner === input.externalTasks?.()) {
            return await operation(withExternal(externalOnly, owner))
          }
          if (localHistory) return await operation(createReadOnlyLocalHistoryAdapter(localHistory))
          throw error
        }
        if (localRuntimeConfigs.some(local => local.id === providerId)) {
          return await fleet.withExactProviderGeneration(providerId, adapter => operation(withExternal(adapter, owner)))
        }
        if (localHistory) return await operation(createReadOnlyLocalHistoryAdapter(localHistory))
      }
      let providers: readonly Provider[]
      try {
        providers = await catalog()
      } catch (error) {
        // Existing external tasks and local disk history remain readable even when the Codex catalog is offline.
        if (hasExternal && owner === input.externalTasks?.()) {
          return await operation(withExternal(externalOnly, owner))
        }
        if (localHistory) return await operation(createReadOnlyLocalHistoryAdapter(localHistory))
        throw error
      }
      if (providers.some(provider => provider.providerId === providerId)) {
        return await (await ensure()).withExactProviderGeneration(
          providerId,
          adapter => operation(withExternal(adapter, owner)),
        )
      }
      if (!hasExternal || owner !== input.externalTasks?.()) {
        if (localHistory) {
          // Check paired SSH workspaces and Mesh peers first if connected, otherwise serve from local history.
          if (providerId.startsWith('mesh:') || paired.available.some(ws => ws.id === providerId)) {
            return await withMeshExact(await ensure(), providerId, operation, a => withExternal(a, owner))
          }
          return await operation(createReadOnlyLocalHistoryAdapter(localHistory))
        }
        return await withMeshExact(await ensure(), providerId, operation)
      }
      return await operation(withExternal(externalOnly, owner))
    },
    ...(continuationService
      ? {
        nativeContinuationToolCall: continuationService.nativeToolCall,
        ...(input.webContinuation
          ? { webContinuation: input.webContinuation.authority.bind(continuationService) }
          : {}),
        continuation: Object.freeze({
          preview: continuationService.preview,
          start: continuationService.start,
          reconcile: continuationService.reconcile,
        }),
      }
      : {}),
    ...(input.realtimeHub ? { realtimeHub: input.realtimeHub } : {}),
    ...(localHistory ? { localHistory } : {}),
    getFleet: () => fleet,
    providerStatuses: () =>
      collectServicePlatformProviderStatuses({
        closed,
        fleet,
        localRuntimeConfigs,
        localHistory,
      }),
    ensureReady: async () => {
      if (closed) return
      await localHistory?.ensureFresh().catch(() => undefined)
      await ensure().catch(() => undefined)
    },
    subscribeFleetReady: listener => fleetListeners.subscribe(listener),
    sshWorkspaceStatuses: () => paired.statuses(),
    close: async () => {
      closed = true
      fleetListeners.clear()
      await realtimeAttachments.close()
      ownedLocalHistory?.close()
      external?.close()
      await transition.catch(() => undefined)
      try {
        for (const { detach, release } of approvalOwners.values()) {
          detach()
          await release()
        }
        approvalOwners.clear()
        for (const { detach, owner } of managedOwners.values()) {
          detach()
          await owner.release()
        }
        managedOwners.clear()
        await continuationService?.close()
      } finally {
        try {
          await paired.close()
        } finally {
          await fleet?.close()
        }
      }
    },
  }
}
