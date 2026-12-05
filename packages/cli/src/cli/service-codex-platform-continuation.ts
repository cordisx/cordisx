import { channelClaudeEffort } from '../launcher/channel-acp-effort.js'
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
import type { CordisXPlatformResult, CordisXRuntimeModelTarget } from '../platform-contracts.js'
import type { LocalPlatformRuntimeConfig } from '../providers/contracts.js'
import type { AcpContinuationHistoryBridge } from '../providers/local-acp-owner.js'
import { createContinuationCodexReader } from './service-continuation-codex-source.js'
import { ServiceContinuationAcpSources } from './service-continuation-acp-source.js'
import { ServiceContinuationAcpTargets } from './service-continuation-acp-targets.js'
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
    }
    | undefined
  >
  inspectAcpWebSource?(source: CordisXPlatformContinuationSessionRefV1, model: string): Promise<string | undefined>
  isChannelSession(source: CordisXPlatformContinuationSessionRefV1): Promise<boolean> | boolean
}

export interface ServiceCodexPlatformContinuation {
  syncOwners(configurations: readonly LocalPlatformRuntimeConfig[]): Promise<void>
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
  close(): Promise<void>
}

interface SourceInspectionContext {
  readonly sourceRef: CordisXPlatformContinuationSessionRefV1
  readonly eligible: readonly string[]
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
}): ServiceCodexPlatformContinuation {
  const storePath = path.join(input.stateDirectory, 'platform-continuations.json')
  let storePromise: Promise<PlatformContinuationStore> | undefined
  let controller: PlatformContinuationController | undefined
  let historyReader: PlatformContinuationHistoryReader | undefined
  const owners = new ServiceContinuationAcpTargets()
  const ownerLifetime = new AbortController()
  const activeSourceCreations = new Set<string>()
  const activeSourceFences = new Map<string, () => boolean>()
  const sourceContexts = new WeakMap<PlatformContinuationInspectedSource, SourceInspectionContext>()

  const isClosed = (): boolean => input.isClosed() || ownerLifetime.signal.aborted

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
  const readSource = (source: CordisXPlatformContinuationSessionRefV1) =>
    isChannelExternalSession(source.remoteSessionId)
      ? acpSources.read(source)
      : readCodexThreadSnapshot(source)
  const authorizeHistoryRead = async (request: PlatformHistoryReadAuthorityRequest) => {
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
          const owner = owners.get(session.providerId)?.owner
          if (!owner || !owner.runtime.running(session.remoteSessionId, turnId)) return false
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
          if (!isChannelExternalSession(source.remoteSessionId)) {
            const providers = await input.catalogProviders().catch(() => undefined)
            if (!providers?.some(provider => provider.providerId === source.providerId)) return undefined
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
          if (
            !model || model.model.ref.modelId !== target.modelId || model.model.ref.providerId !== target.providerId
          ) return undefined
          const baseDestination = {
            runtimeId: model.runtimeId,
            runtimeLabel: model.runtimeLabel,
            serviceId: model.serviceId,
            serviceLabel: model.serviceLabel,
          }
          if (mode !== 'linked' || !route || route.runtime !== model.runtimeId) {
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
            settings && (!channelClaudeEffort(effort) || effort === 'inherit'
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
            runtime: route.runtime,
            providerId: route.config.id,
            serviceId: route.serviceId,
            ...(route.runtime === 'claude-code' ? { continuationPolicy: 'claude-history-only/v1' } : {}),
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
            preservesConfiguration: sourceCtx.eligible.includes(route.runtime),
            permissionRevision: auth.permissionRevision,
            targetConfigFingerprint,
            ...(effort ? { reasoningEffort: effort } : {}),
            ...(auth.authorizedCategories ? { authorizedHistoryCategories: auth.authorizedCategories } : {}),
          }
        },

        createDestination: async (createInput) => {
          const route = owners.get(createInput.request.target.providerId)
          const owner = route?.owner
          const sourceFence = activeSourceFences.get(createInput.request.operationId)
          if (isClosed() || !route || !owner || !sourceFence?.() || createInput.request.mode !== 'linked') {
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
            if (isClosed() || !sourceFence() || owners.get(route.config.id) !== route) return false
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
            if (isChannelExternalSession(createInput.request.source.remoteSessionId)) {
              await acpSources.beforeTargetCreation(createInput.request.source, createInput.request.operationId)
            }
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
      if (isClosed() || !isChannelExternalSession(sessionId)) return false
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
      const acpOwner = owners.get(providerId)?.owner
      if (isClosed() || !acpOwner) return { status: 'unavailable' }
      try {
        const { store, historyReader: reader } = await ensureComponents()
        if (!readInput.verifyActiveTurn() || !acpOwner.runtime.running(readInput.sessionId, readInput.turnId)) {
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
        if (
          !authorizedAfter
          || !readInput.verifyActiveTurn()
          || owners.get(providerId)?.owner !== acpOwner
          || !acpOwner.runtime.running(readInput.sessionId, readInput.turnId)
        ) {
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
      await owners.sync(
        configurations,
        { ...process.env, ...input.localRuntimeEnvironment },
        createHistoryBridge,
        target => acpSources.recover(target),
      )
    },

    preview: async (actor, rawInput) => {
      if (isClosed()) return unavailable('The continuation service is closed.')
      const { controller: activeController } = await ensureComponents()
      return await activeController.preview(actor, rawInput)
    },

    start: async (actor, rawInput) => {
      if (isClosed()) return unavailable('The continuation service is closed.')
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
        return isChannelExternalSession(rawInput.source.remoteSessionId)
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

    close: async () => {
      ownerLifetime.abort()
      await owners.close()
      if (storePromise) {
        const store = await storePromise.catch(() => undefined)
        await store?.close().catch(() => undefined)
      }
    },
  }
}
