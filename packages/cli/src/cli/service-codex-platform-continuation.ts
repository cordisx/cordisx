import { channelClaudeEffort } from '../launcher/channel-acp-effort.js'
import type { ContinuationConfiguration } from '../launcher/channel-continuation-config.js'
import { createPlatformCodexDestination } from './platform-codex-continuation-destination.js'
import { platformContinuationNativeTool } from './platform-continuation-native-tool.js'
import { supportsCreationSettings } from '../platform-creation-settings.js'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { isChannelExternalSession } from '../launcher/channel-external-records.js'
import type { NativeBridgeMethod } from '../launcher/native-submission-control-server.js'
import {
  PlatformContinuationHistoryReader,
  type PlatformHistoryReadAuthorityRequest,
} from '../launcher/platform-continuation-history.js'
import { platformContinuationSessionKey, PlatformContinuationStore } from '../launcher/platform-continuation-store.js'
import {
  type PlatformContinuationBackend,
  PlatformContinuationController,
  type PlatformContinuationHostActor,
  type PlatformContinuationInspectedSource,
  type PlatformContinuationResolvedTarget,
} from '../launcher/platform-conversation-continuation.js'
import type {
  CordisXContinuationHistoryCategoryV1,
  CordisXPlatformContinuationDisclosureV1,
  CordisXPlatformContinuationModelRefV1,
  CordisXPlatformContinuationResultV1,
  CordisXPlatformContinuationSessionRefV1,
} from '../platform-continuation.js'
import { validPlatformContinuationRequest } from '../platform-continuation.js'
import type { LocalMultiRuntimeHistoryCatalog } from '../local-history/index.js'
import type { CordisXPlatformResult, CordisXRuntimeModelTarget } from '../platform-contracts.js'
import type { AnyLocalRuntimeConfig, LocalPlatformRuntimeConfig } from '../providers/contracts.js'
import type { AcpContinuationHistoryBridge } from '../providers/local-acp-owner.js'
import { createContinuationCodexReader } from './service-continuation-codex-source.js'
import { ServiceContinuationAcpSources } from './service-continuation-acp-source.js'
import { ServiceContinuationAcpTargets } from './service-continuation-acp-targets.js'
import {
  readMultiRuntimeContinuationSource,
  ServiceContinuationNativeCliTargets,
} from './service-continuation-external-helper.js'
import type { ServiceExternalTasks } from './service-external-tasks.js'

/**
 * Host-owned identity, configuration, and permission proof for local cross-runtime
 * `linked` continuation. All non-Channel, source, and target authorization decisions
 * remain authoritative on the Host side and are re-verified on every history read.
 */
export interface ServicePlatformContinuationAuthority {
  /**
   * Hold a native source fence through creation and durable commit. An uncertain effect must
   * remain fenced through recovery; the Host owner may invoke `execute` at most once.
   */
  runWithSourceFence(
    input: {
      readonly actor: PlatformContinuationHostActor
      readonly source: CordisXPlatformContinuationSessionRefV1
      readonly operationId: string
    },
    execute: (isCurrent: () => boolean) => Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
  authorizeContinuation(
    actor: PlatformContinuationHostActor,
    input: {
      readonly source: CordisXPlatformContinuationSessionRefV1
      readonly target: CordisXPlatformContinuationModelRefV1
      readonly cwd: string
      readonly mode: 'linked'
    },
  ): Promise<
    | {
      readonly authorized: true
      readonly permissionRevision: string
      readonly authorizedCategories?: readonly CordisXContinuationHistoryCategoryV1[]
    }
    | { readonly authorized: false; readonly reason?: string }
  >
  authorizeHistoryRead(
    input: PlatformHistoryReadAuthorityRequest & { readonly receiverEffort?: string },
  ): Promise<boolean>
  /** Verify the actual local ACP worker's selected endpoint and credential in process before creation or reuse. */
  confirmWorkerRoute?(
    input: {
      destination: CordisXPlatformContinuationSessionRefV1
      operationId: string
      serviceId: string
      modelId: string
      baseUrl: string
      key: string
    },
  ): Promise<boolean>
  /** Verify that which target policies preserve this exact source's enforced constraints. */
  inspectCodexSourceConfiguration(
    threadId: string,
    thread: Record<string, unknown>,
  ): Promise<
    | {
      readonly configFingerprint: string
      readonly compatibleWithAgy: boolean
      readonly compatibleWithClaudeHistoryOnly?: boolean
      /** Present only when the Host can reproduce these exact native execution settings. */
      readonly codexConfiguration?: ContinuationConfiguration
    }
    | undefined
  >
  inspectAcpWebSource?(source: CordisXPlatformContinuationSessionRefV1, model: string): Promise<string | undefined>
  isChannelSession(source: CordisXPlatformContinuationSessionRefV1): Promise<boolean> | boolean
}

export interface ServiceCodexPlatformContinuation {
  syncOwners(configurations: readonly AnyLocalRuntimeConfig[]): Promise<void>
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
  nativeToolCall(value: unknown): Promise<Awaited<ReturnType<typeof platformContinuationNativeTool>>>
  close(): Promise<void>
}

interface SourceInspectionContext {
  readonly sourceRef: CordisXPlatformContinuationSessionRefV1
  readonly eligible: readonly string[]
  readonly codexConfiguration?: ContinuationConfiguration
}

function unavailable<Value>(message: string): CordisXPlatformResult<Value> {
  return { ok: false, error: { code: 'adapter-unavailable', message } }
}

/**
 * Wires the first practical continuation path: Platform Codex session -> local AGY (`agy-local`)
 * `linked` continuation with durable intent fencing, config verification, and active-turn MCP history reads.
 */
export function createServiceCodexPlatformContinuation(input: {
  readonly stateDirectory: string
  readonly localRuntime: LocalPlatformRuntimeConfig
  readonly localRuntimeEnvironment?: NodeJS.ProcessEnv
  readonly sharedJournal?: () => Promise<PlatformContinuationStore>
  readonly authority: ServicePlatformContinuationAuthority
  readonly isClosed: () => boolean
  readonly backendInstance: () => string | undefined
  readonly catalogProviders: () => Promise<readonly { readonly providerId: string }[]>
  readonly nativeRequest: (
    method: NativeBridgeMethod,
    params: Readonly<Record<string, unknown>>,
    beforeEffect?: () => boolean,
  ) => Promise<unknown>
  readonly findTarget: (target: CordisXPlatformContinuationModelRefV1) => Promise<CordisXRuntimeModelTarget | undefined>
  readonly externalTasks?: () => ServiceExternalTasks | undefined
  readonly localHistory?: LocalMultiRuntimeHistoryCatalog | undefined
  readonly ensureReady?: () => Promise<void>
}): ServiceCodexPlatformContinuation {
  const storePath = path.join(input.stateDirectory, 'platform-continuations.json')
  let storePromise: Promise<PlatformContinuationStore> | undefined
  let controller: PlatformContinuationController | undefined
  let historyReader: PlatformContinuationHistoryReader | undefined
  const owners = new ServiceContinuationAcpTargets()
  const nativeCliOwners = new ServiceContinuationNativeCliTargets()
  const ownerLifetime = new AbortController()
  const activeSourceCreations = new Set<string>()
  const activeSourceFences = new Map<string, () => boolean>()
  const sourceContexts = new WeakMap<PlatformContinuationInspectedSource, SourceInspectionContext>()
  const codexReceivers = new Map<string, {
    readonly session: CordisXPlatformContinuationSessionRefV1
    readonly operationId: string
    readonly backend: string
    readonly target: CordisXPlatformContinuationModelRefV1
    readonly cwd: string
    readonly confirmed: boolean
  }>()

  const isClosed = (): boolean => input.isClosed() || ownerLifetime.signal.aborted

  const readCodexReceiver = async (session: CordisXPlatformContinuationSessionRefV1, withTurns: boolean) => {
    const receiver = codexReceivers.get(platformContinuationSessionKey(session))
    if (!receiver?.confirmed || isClosed() || input.backendInstance() !== receiver.backend) return undefined
    try {
      const result = await input.nativeRequest('thread/read', {
        threadId: session.remoteSessionId,
        includeTurns: withTurns,
      })
      const value = result && typeof result === 'object' ? result as Record<string, unknown> : {}
      const thread = value.thread && typeof value.thread === 'object' && !Array.isArray(value.thread)
        ? value.thread as Record<string, unknown>
        : undefined
      if (
        !thread || input.backendInstance() !== receiver.backend || isClosed()
        || thread.id !== session.remoteSessionId || thread.modelProvider !== session.providerId
        || thread.model !== receiver.target.modelId || thread.cwd !== receiver.cwd
      ) return undefined
      return thread
    } catch {
      return undefined
    }
  }

  const codexTurnActive = async (session: CordisXPlatformContinuationSessionRefV1, turnId: string) => {
    const thread = await readCodexReceiver(session, true)
    const status = thread?.status && typeof thread.status === 'object'
      ? thread.status as Record<string, unknown>
      : undefined
    const turns = Array.isArray(thread?.turns) ? thread.turns : []
    return status?.type === 'active' && turns.some(value => {
      const turn = value && typeof value === 'object' ? value as Record<string, unknown> : {}
      return turn.id === turnId && turn.status === 'inProgress'
    })
  }

  const isChannelOwnedSource = async (
    source: CordisXPlatformContinuationSessionRefV1,
  ): Promise<boolean> => {
    if (typeof input.authority.isChannelSession !== 'function') return true
    const external = input.externalTasks?.()
    if (
      external?.externalTaskSummaries().some((task) =>
        task.ref.providerId === source.providerId && task.ref.remoteSessionId === source.remoteSessionId
      )
    ) {
      return true
    }
    if (await input.authority.isChannelSession(source)) return true
    return false
  }

  const openStore = async (): Promise<PlatformContinuationStore> => {
    if (isClosed()) throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
    if (input.sharedJournal) return await input.sharedJournal()
    if (!storePromise) {
      storePromise = (async () => {
        const opened = await PlatformContinuationStore.open(storePath)
        if (isClosed()) {
          await opened.close().catch(() => undefined)
          throw new Error('SERVICE_RUNTIME_UNAVAILABLE')
        }
        return opened
      })()
      void storePromise.catch(() => {
        storePromise = undefined
      })
    }
    return await storePromise
  }

  const acpSources = new ServiceContinuationAcpSources(owners, openStore, input.authority.inspectAcpWebSource)
  const readCodexThreadSnapshot = createContinuationCodexReader(input, isClosed)
  const usesClaudeGatewayFence = (source: CordisXPlatformContinuationSessionRefV1) =>
    isChannelExternalSession(source.remoteSessionId) && owners.get(source.providerId)?.runtime === 'claude-code'
  const readSource = async (source: CordisXPlatformContinuationSessionRefV1) => {
    if (usesClaudeGatewayFence(source)) return await acpSources.read(source)
    if (!isChannelExternalSession(source.remoteSessionId)) {
      const codex = await readCodexThreadSnapshot(source)
      if (codex) return codex
    }
    return await readMultiRuntimeContinuationSource({
      source,
      acpOwners: owners,
      nativeCliOwners,
      localHistory: input.localHistory,
      ...(input.authority.inspectAcpWebSource ? { inspectAcpWebSource: input.authority.inspectAcpWebSource } : {}),
    })
  }
  const authorizeHistoryRead = async (request: PlatformHistoryReadAuthorityRequest) => {
    const codex = codexReceivers.get(platformContinuationSessionKey(request.destination))
    if (codex) {
      if (
        request.target.providerId !== codex.target.providerId || request.target.modelId !== codex.target.modelId
        || !await readCodexReceiver(request.destination, false)
      ) return false
      return await input.authority.authorizeHistoryRead(request)
    }
    const nativeCli = nativeCliOwners.get(request.destination.providerId)
    if (nativeCli) {
      const receiver = nativeCli.owner.record(request.destination.remoteSessionId)
      if (
        !receiver || receiver.state !== 'ready'
        || request.target.providerId !== nativeCli.config.id || receiver.runtime !== nativeCli.runtime
        || receiver.serviceId !== nativeCli.serviceId || receiver.model !== request.target.modelId
      ) return false
      return await input.authority.authorizeHistoryRead({
        ...request,
        ...(receiver.effort ? { receiverEffort: receiver.effort } : {}),
      })
    }
    const route = owners.get(request.destination.providerId)
    const receiver = route?.owner.runtime.record(request.destination.remoteSessionId)
    if (
      !route || !receiver || receiver.state !== 'ready' || receiver.projectId !== undefined
      || request.target.providerId !== route.config.id || receiver.runtime !== route.runtime
      || receiver.providerId !== route.serviceId || receiver.model !== request.target.modelId
      || (route.runtime === 'claude-code' && receiver.continuationPolicy !== 'claude-history-only/v1')
    ) return false
    return await input.authority.authorizeHistoryRead({
      ...request,
      ...(receiver.effort ? { receiverEffort: receiver.effort } : {}),
    })
  }

  const ensureComponents = async () => {
    const store = await openStore()
    if (!historyReader) {
      historyReader = new PlatformContinuationHistoryReader({
        store,
        authorizeRead: authorizeHistoryRead,
        isTurnActive: async (session, turnId) => {
          if (isClosed()) return false
          if (codexReceivers.has(platformContinuationSessionKey(session))) {
            if (!await codexTurnActive(session, turnId)) return false
            const state = await store.load()
            const relation = store.relationFor(state, session)
            return !!relation && relation.mode === 'linked' && !!relation.historyCategories
              && await authorizeHistoryRead({
                actor: relation.actor,
                target: state.operations[relation.operationId]!.target,
                source: relation.source,
                destination: relation.destination,
                historyCategories: relation.historyCategories,
              })
          }
          const nativeCli = nativeCliOwners.get(session.providerId)?.owner
          const owner = owners.get(session.providerId)?.owner
          const running = nativeCli
            ? nativeCli.running(session.remoteSessionId, turnId)
            : Boolean(owner?.runtime.running(session.remoteSessionId, turnId))
          if (!running) return false
          const state = await store.load()
          const relation = store.relationFor(state, session)
          if (!relation || relation.mode !== 'linked' || !relation.historyCategories) return false
          return await authorizeHistoryRead({
            actor: relation.actor,
            target: state.operations[relation.operationId]!.target,
            source: relation.source,
            destination: relation.destination,
            historyCategories: relation.historyCategories,
          })
        },
        readSourceSnapshot: async (source) => {
          if (isClosed()) return undefined
          const channelOwned = await isChannelOwnedSource(source)
          if (channelOwned) {
            return { items: [], sourceVersion: '', isChannelOwned: true }
          }
          const snapshot = await readSource(source)
          if (!snapshot || snapshot.hasActiveOrUncertainWork) return undefined
          return {
            items: snapshot.turns.flatMap((turn) => turn.items),
            sourceVersion: snapshot.sourceVersion,
            ...('extraOmissions' in snapshot ? { extraOmissions: snapshot.extraOmissions } : {}),
            isChannelOwned: false,
          }
        },
      })
    }

    if (!controller) {
      const backend: PlatformContinuationBackend = {
        store,
        unverifiedSourceMessage: source =>
          isChannelExternalSession(source.remoteSessionId)
            ? 'The Host cannot verify the source worker, model route and text projection required for this ACP continuation.'
            : undefined,
        inspectSource: async (_actor, source) => {
          if (isClosed()) return undefined
          if (await isChannelOwnedSource(source)) {
            return {
              status: 'active',
              isChannelOwned: true,
              hasActiveOrUncertainWork: false,
              cwd: '',
              configFingerprint: '',
              sourceVersion: '',
              turns: [],
              supportsFork: false,
            }
          }
          if (!isChannelExternalSession(source.remoteSessionId) && !nativeCliOwners.get(source.providerId)) {
            const providers = await input.catalogProviders().catch(() => undefined)
            const inCatalog = providers?.some(provider => provider.providerId === source.providerId) === true
            const inLocalHistory = input.localHistory?.findSummary(source) !== undefined
            if (!inCatalog && !inLocalHistory) return undefined
          }
          const snapshot = await readSource(source)
          if (!snapshot) return undefined
          const inspected: PlatformContinuationInspectedSource = {
            status: snapshot.status,
            isChannelOwned: false,
            hasActiveOrUncertainWork: snapshot.hasActiveOrUncertainWork
              || activeSourceCreations.has(platformContinuationSessionKey(source)),
            cwd: snapshot.cwd,
            configFingerprint: snapshot.configFingerprint,
            sourceVersion: snapshot.sourceVersion,
            ...('extraOmissions' in snapshot ? { extraOmissions: snapshot.extraOmissions } : {}),
            turns: snapshot.turns,
            supportsFork: false,
            modelId: snapshot.modelId,
          }
          sourceContexts.set(inspected, {
            sourceRef: source,
            eligible: snapshot.eligible,
            ...('codexConfiguration' in snapshot && snapshot.codexConfiguration
              ? { codexConfiguration: snapshot.codexConfiguration }
              : {}),
          })
          return inspected
        },

        resolveTarget: async (
          actor,
          target,
          source,
          mode,
          settings,
        ): Promise<PlatformContinuationResolvedTarget | undefined> => {
          const model = await input.findTarget(target)
          const route = owners.get(target.providerId)
          const nativeCliRoute = nativeCliOwners.get(target.providerId)
          const activeAcpTarget = route ?? nativeCliRoute
          if (
            !model || model.model.ref.modelId !== target.modelId || model.model.ref.providerId !== target.providerId
          ) return undefined
          const baseDestination = {
            runtimeId: model.runtimeId,
            runtimeLabel: model.runtimeLabel,
            serviceId: model.serviceId,
            serviceLabel: model.serviceLabel,
          }
          if (mode === 'linked' && model.runtimeId === 'codex') {
            const sourceCtx = sourceContexts.get(source)
            if (!sourceCtx) return undefined
            const cfg = sourceCtx.codexConfiguration
            const effort = settings?.reasoningEffort
            if (!cfg || !sourceCtx.eligible.includes('codex')) {
              return {
                destination: baseDestination,
                supported: false,
                unsupportedCode: 'TARGET_CONTINUATION_UNAVAILABLE',
                preservesConfiguration: false,
                permissionRevision: '',
                targetConfigFingerprint: '',
              }
            }
            if (settings && !supportsCreationSettings(model.model.features, settings)) {
              return {
                destination: baseDestination,
                supported: false,
                unsupportedCode: 'CONTINUATION_EFFORT_UNAVAILABLE',
                preservesConfiguration: false,
                permissionRevision: '',
                targetConfigFingerprint: '',
              }
            }
            const auth = await input.authority.authorizeContinuation(actor, {
              source: sourceCtx.sourceRef,
              target,
              cwd: source.cwd,
              mode: 'linked',
            })
            const targetConfig = {
              ...cfg,
              providerId: target.providerId,
              model: target.modelId,
              execution: { ...cfg.execution, ...(effort ? { effort } : {}) },
            }
            return {
              destination: baseDestination,
              supported: true,
              preservesConfiguration: auth.authorized,
              permissionRevision: auth.authorized ? auth.permissionRevision : '',
              targetConfigFingerprint: auth.authorized
                ? createHash('sha256').update(JSON.stringify(targetConfig)).digest('hex')
                : '',
              ...(effort ? { reasoningEffort: effort } : {}),
              ...(auth.authorized && auth.authorizedCategories
                ? { authorizedHistoryCategories: auth.authorizedCategories }
                : {}),
            }
          }
          if (mode !== 'linked' || !activeAcpTarget || activeAcpTarget.runtime !== model.runtimeId) {
            return {
              destination: baseDestination,
              supported: false,
              unsupportedCode: mode !== 'linked' ? 'FORK_UNSUPPORTED' : 'TARGET_CONTINUATION_UNAVAILABLE',
              preservesConfiguration: false,
              permissionRevision: '',
              targetConfigFingerprint: '',
            }
          }
          const effort = settings?.reasoningEffort
          if (
            settings && (!effort || effort === 'inherit' || (route && !channelClaudeEffort(effort))
              || !supportsCreationSettings(model.model.features, settings))
          ) {
            return {
              destination: baseDestination,
              supported: false,
              unsupportedCode: 'CONTINUATION_EFFORT_UNAVAILABLE',
              preservesConfiguration: false,
              permissionRevision: '',
              targetConfigFingerprint: '',
            }
          }
          const sourceCtx = sourceContexts.get(source)
          if (!sourceCtx) return undefined
          const auth = await input.authority.authorizeContinuation(actor, {
            source: sourceCtx.sourceRef,
            target,
            cwd: source.cwd,
            mode: 'linked',
          })
          if (!auth.authorized) {
            return {
              destination: baseDestination,
              supported: true,
              preservesConfiguration: false,
              permissionRevision: '',
              targetConfigFingerprint: '',
            }
          }

          const targetConfigFingerprint = createHash('sha256').update(JSON.stringify({
            runtime: activeAcpTarget.runtime,
            providerId: activeAcpTarget.config.id,
            serviceId: activeAcpTarget.serviceId,
            ...(route?.runtime === 'claude-code' ? { continuationPolicy: 'claude-history-only/v1' } : {}),
            modelId: target.modelId,
            ...(effort ? { reasoningEffort: effort } : {}),
            cwd: source.cwd,
            platformToolPolicy: 'owner-approvals',
            isolatedPlatform: true,
            permissionMode: 'default',
          })).digest('hex')

          return {
            destination: baseDestination,
            supported: true,
            preservesConfiguration: sourceCtx.eligible.includes(activeAcpTarget.runtime),
            permissionRevision: auth.permissionRevision,
            targetConfigFingerprint,
            ...(effort ? { reasoningEffort: effort } : {}),
            ...(auth.authorizedCategories ? { authorizedHistoryCategories: auth.authorizedCategories } : {}),
          }
        },

        createDestination: async (createInput) => {
          const route = owners.get(createInput.request.target.providerId)
          const owner = route?.owner
          const nativeCliRoute = nativeCliOwners.get(createInput.request.target.providerId)
          const sourceFence = activeSourceFences.get(createInput.request.operationId)
          const model = await input.findTarget(createInput.request.target)
          const codex = model?.runtimeId === 'codex'
          if (
            isClosed() || !sourceFence?.() || createInput.request.mode !== 'linked'
            || (!codex && !nativeCliRoute && (!route || !owner))
          ) {
            return { state: 'rejected', code: 'ADAPTER_UNAVAILABLE' }
          }
          const sourceKey = platformContinuationSessionKey(createInput.request.source)
          if (activeSourceCreations.has(sourceKey)) {
            return { state: 'rejected', code: 'CONCURRENT_CONTINUATION_ACTIVE' }
          }
          activeSourceCreations.add(sourceKey)
          const baselineInstance = input.backendInstance()
          const baselineVersion = createInput.source.sourceVersion
          const baselinePermission = createInput.target.permissionRevision

          const checkAuthorityAndSource = async (): Promise<boolean> => {
            const targetStillValid = codex
              || (nativeCliRoute
                ? nativeCliOwners.get(nativeCliRoute.config.id) === nativeCliRoute
                : Boolean(route && owners.get(route.config.id) === route))
            if (isClosed() || !sourceFence() || !targetStillValid) {
              return false
            }
            const currentInstance = input.backendInstance()
            if (!baselineInstance || currentInstance !== baselineInstance) {
              return false
            }
            if (await isChannelOwnedSource(createInput.request.source)) return false
            const liveSource = await readSource(createInput.request.source)
            if (
              !liveSource
              || liveSource.status !== 'active'
              || liveSource.hasActiveOrUncertainWork
              || liveSource.sourceVersion !== baselineVersion
            ) {
              return false
            }
            const auth = await input.authority.authorizeContinuation(createInput.actor, {
              source: createInput.request.source,
              target: createInput.request.target,
              cwd: createInput.source.cwd,
              mode: 'linked',
            })
            return auth.authorized && auth.permissionRevision === baselinePermission && sourceFence()
          }

          try {
            if (!await checkAuthorityAndSource()) {
              return { state: 'rejected', code: 'SOURCE_OR_AUTHORITY_CHANGED' }
            }
            if (usesClaudeGatewayFence(createInput.request.source)) {
              await acpSources.beforeTargetCreation(createInput.request.source, createInput.request.operationId)
            }
            if (nativeCliRoute) {
              const prepared = await nativeCliRoute.owner.prepareSession({
                operationId: createInput.request.operationId,
                modelId: createInput.request.target.modelId,
                ...(createInput.target.reasoningEffort ? { effort: createInput.target.reasoningEffort } : {}),
                cwd: createInput.source.cwd,
                allowed: checkAuthorityAndSource,
              })
              if (prepared.state === 'prepared') {
                return {
                  state: 'created',
                  destination: { providerId: nativeCliRoute.config.id, remoteSessionId: prepared.sessionId },
                }
              }
              if (prepared.state === 'failed') return { state: 'rejected', code: 'ADAPTER_UNAVAILABLE' }
              throw new Error('NATIVE_CLI_PREPARATION_UNCONFIRMED')
            }
            if (codex) {
              const cfg = sourceContexts.get(createInput.source)?.codexConfiguration
              if (!cfg || !baselineInstance) return { state: 'rejected', code: 'DESTINATION_CONFIGURATION_UNAVAILABLE' }
              const effort = createInput.target.reasoningEffort
              const destination = await createPlatformCodexDestination({
                sourceThreadId: createInput.request.source.remoteSessionId,
                sourceConfiguration: { ...cfg, execution: { ...cfg.execution, ...(effort ? { effort } : {}) } },
                target: createInput.request.target,
                current: () => !isClosed() && sourceFence() && input.backendInstance() === baselineInstance,
                native: {
                  request: (method, params, beforeEffect) => input.nativeRequest(method, params, beforeEffect),
                },
              })
              if (destination.state === 'rejected') return destination
              if (destination.state === 'unknown') throw new Error('CODEX_CREATION_UNCONFIRMED')
              const ref = { providerId: createInput.request.target.providerId, remoteSessionId: destination.threadId }
              codexReceivers.set(platformContinuationSessionKey(ref), {
                session: ref,
                operationId: createInput.request.operationId,
                backend: baselineInstance,
                target: createInput.request.target,
                cwd: createInput.source.cwd,
                confirmed: destination.confirmed,
              })
              return { state: 'created', destination: ref }
            }
            if (!route || !owner) return { state: 'rejected', code: 'ADAPTER_UNAVAILABLE' }
            const outcome = await owner.runtime.prepareSwitch({
              platformOwned: true,
              runtime: route.runtime,
              providerId: route.serviceId,
              ...(route.runtime === 'claude-code' ? { continuationPolicy: 'claude-history-only/v1' as const } : {}),
              model: createInput.request.target.modelId,
              ...(channelClaudeEffort(createInput.target.reasoningEffort)
                ? { effort: createInput.target.reasoningEffort }
                : {}),
              cwd: createInput.source.cwd,
              operationId: createInput.request.operationId,
              allowed: checkAuthorityAndSource,
              current: () =>
                !isClosed() && sourceFence() && !!baselineInstance && input.backendInstance() === baselineInstance,
              signal: ownerLifetime.signal,
            })
            if (outcome.state === 'prepared') {
              return {
                state: 'created',
                destination: {
                  providerId: route.config.id,
                  remoteSessionId: outcome.sessionId,
                },
              }
            }
            if (outcome.state === 'failed') {
              return { state: 'rejected', code: outcome.code }
            }
            // Any post-reservation uncertainty (`unknown`) must surface as `unknown` without retrying.
            throw new Error(outcome.code || 'EXTERNAL_PREPARATION_UNCONFIRMED')
          } finally {
            activeSourceCreations.delete(sourceKey)
          }
        },

        confirmDestination: async (confirmInput) => {
          const codex = codexReceivers.get(platformContinuationSessionKey(confirmInput.destination))
          if (codex) {
            if (
              codex.operationId !== confirmInput.request.operationId || !codex.confirmed
              || codex.target.providerId !== confirmInput.request.target.providerId
              || codex.target.modelId !== confirmInput.request.target.modelId
              || codex.cwd !== confirmInput.source.cwd
            ) return 'unconfirmed'
            return await readCodexReceiver(confirmInput.destination, false) ? 'confirmed' : 'uncertain'
          }
          const nativeCliRoute = nativeCliOwners.get(confirmInput.request.target.providerId)
          if (nativeCliRoute) {
            if (isClosed() || confirmInput.destination.providerId !== nativeCliRoute.config.id) return 'unconfirmed'
            const rec = nativeCliRoute.owner.record(confirmInput.destination.remoteSessionId)
            const ok = rec !== undefined
              && rec.state === 'ready'
              && rec.runtime === nativeCliRoute.runtime
              && rec.serviceId === nativeCliRoute.serviceId
              && rec.model === confirmInput.request.target.modelId
              && rec.cwd === confirmInput.source.cwd
              && rec.creationOperationId === confirmInput.request.operationId
              && (!confirmInput.request.settings || rec.effort === confirmInput.request.settings.reasoningEffort)
              && rec.nativeId.length > 0
            return ok ? 'confirmed' : 'unconfirmed'
          }
          const route = owners.get(confirmInput.request.target.providerId)
          const owner = route?.owner
          if (
            isClosed() || !route
            || !owner
            || confirmInput.destination.providerId !== route.config.id
            || !isChannelExternalSession(confirmInput.destination.remoteSessionId)
          ) {
            return 'unconfirmed'
          }
          const sessionId = confirmInput.destination.remoteSessionId
          const runtimeRecord = owner.runtime.record(sessionId)
          const storeRecord = owner.store.snapshot().externalSessions?.[sessionId]
          const confirmed = runtimeRecord !== undefined
            && storeRecord !== undefined
            && runtimeRecord.state === 'ready'
            && storeRecord.state === 'ready'
            && runtimeRecord.runtime === route.runtime
            && runtimeRecord.providerId === route.serviceId
            && (route.runtime !== 'claude-code' || runtimeRecord.continuationPolicy === 'claude-history-only/v1')
            && (!confirmInput.request.settings
              || (runtimeRecord.effort === confirmInput.request.settings.reasoningEffort
                && storeRecord.effort === confirmInput.request.settings.reasoningEffort))
            && runtimeRecord.model === confirmInput.request.target.modelId
            && runtimeRecord.cwd === confirmInput.source.cwd
            && runtimeRecord.creationOperationId === confirmInput.request.operationId
            && runtimeRecord.projectId === undefined
            && typeof runtimeRecord.nativeId === 'string'
            && runtimeRecord.nativeId.length > 0
            && storeRecord.nativeId === runtimeRecord.nativeId
          return confirmed ? 'confirmed' : 'unconfirmed'
        },

        inspectKnownDestinationReadOnly: async (inspectInput) => {
          const codex = codexReceivers.get(platformContinuationSessionKey(inspectInput.destination))
          if (codex) {
            return codex.target.providerId === inspectInput.target.providerId
              && codex.target.modelId === inspectInput.target.modelId
              && !!await readCodexReceiver(inspectInput.destination, false)
          }
          const nativeCliRoute = nativeCliOwners.get(inspectInput.target.providerId)
          if (nativeCliRoute) {
            if (inspectInput.destination.providerId !== nativeCliRoute.config.id) return false
            const rec = nativeCliRoute.owner.record(inspectInput.destination.remoteSessionId)
            return Boolean(
              rec && rec.state === 'ready' && rec.runtime === nativeCliRoute.runtime
                && rec.serviceId === nativeCliRoute.serviceId && rec.model === inspectInput.target.modelId,
            )
          }
          const route = owners.get(inspectInput.target.providerId)
          const owner = route?.owner
          if (!route || !owner || inspectInput.destination.providerId !== route.config.id) {
            return false
          }
          const session = owner.runtime.record(inspectInput.destination.remoteSessionId)
          return Boolean(
            session
              && session.state === 'ready'
              && session.runtime === route.runtime
              && session.providerId === route.serviceId
              && (route.runtime !== 'claude-code' || session.continuationPolicy === 'claude-history-only/v1')
              && session.model === inspectInput.target.modelId
              && session.projectId === undefined,
          )
        },
      }
      controller = new PlatformContinuationController(backend)
    }

    return { store, controller, historyReader }
  }

  const createHistoryBridge = (providerId: string): AcpContinuationHistoryBridge => ({
    confirmWorkerRoute: async (sessionId, operationId, effective) =>
      !!operationId && !isClosed()
      && await input.authority.confirmWorkerRoute?.({
          destination: { providerId, remoteSessionId: sessionId },
          operationId,
          ...effective,
        }) === true,
    isContinuationSession: async (sessionId, creationOperationId) => {
      const isNativeCli = Boolean(nativeCliOwners.get(providerId))
      if (isClosed() || (!isNativeCli && !isChannelExternalSession(sessionId))) return false
      try {
        const store = await openStore()
        const state = await store.load()
        const destRef: CordisXPlatformContinuationSessionRefV1 = {
          providerId,
          remoteSessionId: sessionId,
        }
        const relation = store.relationFor(state, destRef)
        if (relation?.mode === 'linked' && relation.historyCategories) {
          return await authorizeHistoryRead({
            actor: relation.actor,
            target: state.operations[relation.operationId]!.target,
            source: relation.source,
            destination: relation.destination,
            historyCategories: relation.historyCategories,
          })
        }
        if (creationOperationId) {
          const op = state.operations[creationOperationId]
          return Boolean(
            op
              && op.mode === 'linked'
              && op.target.providerId === providerId
              && (op.state === 'creating' || op.state === 'applied'),
          )
        }
        return false
      } catch {
        return false
      }
    },

    readHistory: async (readInput) => {
      const nativeCliOwner = nativeCliOwners.get(providerId)?.owner
      const acpOwner = owners.get(providerId)?.owner
      if (isClosed() || (!acpOwner && !nativeCliOwner)) return { status: 'unavailable' }
      const isRunning = () =>
        nativeCliOwner
          ? nativeCliOwner.running(readInput.sessionId, readInput.turnId)
          : Boolean(acpOwner?.runtime.running(readInput.sessionId, readInput.turnId))
      const isSameOwner = () =>
        nativeCliOwner
          ? nativeCliOwners.get(providerId)?.owner === nativeCliOwner
          : owners.get(providerId)?.owner === acpOwner
      try {
        const { store, historyReader: reader } = await ensureComponents()
        if (!readInput.verifyActiveTurn() || !isRunning()) {
          return { status: 'unavailable' }
        }
        const destRef: CordisXPlatformContinuationSessionRefV1 = {
          providerId,
          remoteSessionId: readInput.sessionId,
        }
        const state = await store.load()
        const relation = store.relationFor(state, destRef)
        if (!relation || relation.mode !== 'linked' || !relation.historyCategories) {
          return { status: 'unavailable' }
        }
        const authorizedBefore = await authorizeHistoryRead({
          actor: relation.actor,
          target: state.operations[relation.operationId]!.target,
          source: relation.source,
          destination: relation.destination,
          historyCategories: relation.historyCategories,
        })
        if (!authorizedBefore) return { status: 'unavailable' }

        const page = await reader.readForActiveSession({
          session: destRef,
          turnId: readInput.turnId,
          ...(readInput.limit === undefined ? {} : { limit: readInput.limit }),
          ...(readInput.cursor === undefined ? {} : { cursor: readInput.cursor }),
        })

        const authorizedAfter = await authorizeHistoryRead({
          actor: relation.actor,
          target: state.operations[relation.operationId]!.target,
          source: relation.source,
          destination: relation.destination,
          historyCategories: relation.historyCategories,
        })
        if (!authorizedAfter || !readInput.verifyActiveTurn() || !isSameOwner() || !isRunning()) {
          return { status: 'unavailable' }
        }
        return page
      } catch {
        return { status: 'unavailable' }
      }
    },
  })

  return {
    syncOwners: async configurations => {
      const env = { ...process.env, ...input.localRuntimeEnvironment }
      await Promise.all([
        owners.sync(configurations, env, createHistoryBridge, target => acpSources.recover(target)),
        nativeCliOwners.sync(configurations, env, createHistoryBridge),
      ])
    },

    preview: async (actor, rawInput) => {
      if (isClosed()) return unavailable('The continuation service is closed.')
      await input.ensureReady?.().catch(() => undefined)
      const { controller: activeController } = await ensureComponents()
      return await activeController.preview(actor, rawInput)
    },

    start: async (actor, rawInput) => {
      if (isClosed()) return unavailable('The continuation service is closed.')
      await input.ensureReady?.().catch(() => undefined)
      const { controller: activeController } = await ensureComponents()
      if (!validPlatformContinuationRequest(rawInput)) return await activeController.start(actor, rawInput)
      if (typeof input.authority.runWithSourceFence !== 'function') {
        return unavailable('A durable source fence is unavailable.')
      }
      let invoked = false
      return await input.authority.runWithSourceFence({
        actor,
        source: rawInput.source,
        operationId: rawInput.operationId,
      }, async isCurrent => {
        if (invoked || !isCurrent() || activeSourceFences.has(rawInput.operationId)) {
          return unavailable('The source fence is unavailable.')
        }
        invoked = true
        const execute = async (current: () => boolean) => {
          activeSourceFences.set(rawInput.operationId, () => isCurrent() && current())
          try {
            return await activeController.start(actor, rawInput)
          } finally {
            activeSourceFences.delete(rawInput.operationId)
          }
        }
        return usesClaudeGatewayFence(rawInput.source)
          ? await acpSources.withFence(
            rawInput.source,
            rawInput.operationId,
            execute,
            () => unavailable('The Platform source is busy or unavailable.'),
          )
          : await execute(isCurrent)
      })
    },

    reconcile: async (actor, rawInput) => {
      if (isClosed()) return unavailable('The continuation service is closed.')
      const { controller: activeController } = await ensureComponents()
      return await activeController.reconcile(actor, rawInput)
    },

    nativeToolCall: async value => {
      const request = value && typeof value === 'object' ? value as Record<string, unknown> : {}
      if (
        request.tool !== 'cordisx_continuation_history' || typeof request.threadId !== 'string'
        || ![...codexReceivers.values()].some(item => item.session.remoteSessionId === request.threadId)
      ) return undefined
      return await platformContinuationNativeTool(value, async (threadId, turnId) => {
        const matching = [...codexReceivers.values()].filter(item => item.session.remoteSessionId === threadId)
        if (matching.length !== 1) return undefined
        const session = matching[0]!.session
        return {
          session,
          current: () => codexTurnActive(session, turnId),
          read: async page =>
            await (await ensureComponents()).historyReader.readForActiveSession({ session, turnId, ...page }),
        }
      })
    },

    close: async () => {
      ownerLifetime.abort()
      await Promise.all([owners.close(), nativeCliOwners.close()])
      if (storePromise) {
        const store = await storePromise.catch(() => undefined)
        await store?.close().catch(() => undefined)
      }
    },
  }
}
