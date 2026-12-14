import { createNativeTaskCreationReadiness } from './native-task-creation-readiness.js'
import { traceNativeHostPrepare } from './native-send-host-diagnostics.js'
import { desktopLogicalIdentity } from './desktop-logical-identity.js'
import { desktopLogicalCdpNavigation } from './desktop-logical-navigation.js'
import { readNativeHttpAccount } from './plugin-http-native-account.js'
import type { NativeAccountCapabilityDescriptor } from '../native-account-capability.js'
import type { NativeTaskCreationStatus } from './native-task-creation-readiness.js'
import { readNativeSourceConfiguration, reconcileNativeThreadSelection } from './native-source-configuration.js'
import { NativeDraftModelPreference } from './native-draft-model-preference.js'
import { randomUUID } from 'node:crypto'
import { nativeSubmissionChannelCleanup } from './native-submission-channel-cleanup.js'
import { nativeDraftDocumentWitness } from './native-draft-document-witness.js'
import { scopedNativeInterruptedTurnReader } from './native-interrupted-turn.js'
import { scopedNativeEditableTurnReader } from './native-editable-turn.js'
import { type NativeQueueCdpAuthority, queueCdpOperation } from './native-queue-cdp.js'
import { type ModelProviderDisplay, modelProviderDisplays } from '../model-provider-display.js'
import { modelProviderDisplayExpression } from '../renderer/adapter/model-provider-display.js'
import type {
  CatalogManagementCommand,
  CatalogManagementResult,
  CatalogManagementSnapshot,
} from '../model-catalog-management.js'
import type {
  CatalogEnvironmentGeneratorCancelResult,
  CatalogEnvironmentGeneratorRunResult,
  CatalogEnvironmentReadResult,
  CatalogEnvironmentSaveResult,
  CatalogTransferEnvironmentVariable,
  CatalogTransferExportPreparationResult,
  CatalogTransferExportRequest,
  CatalogTransferExportResult,
  CatalogTransferImportPreparationResult,
  CatalogTransferImportRequest,
  CatalogTransferImportResult,
} from '../model-catalog-transfer.js'
import { CATALOG_TRANSFER_MAX_REQUEST_BYTES } from '../model-catalog-transfer.js'
import {
  EnvironmentGeneratorError,
  EnvironmentGeneratorExecutor,
} from './model-catalog/environment-generator-executor.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import type { CdpSession, CdpTarget } from './cdp-session.js'
import type {
  NativeSubmissionController,
  NativeSubmissionRuntimeAuthority,
  NativeSubmissionScope,
  NativeSubmissionSelectionAuthority,
} from './native-submission-controller.js'
import type { NativeProviderSelection } from '../renderer/native-provider-submission-policy.js'
import { actionOf, record, scopeOf, selectionOf, text } from './native-submission-cdp-validation.js'
import { key, projection, type State } from './native-submission-cdp-state.js'
import type {
  ModelServicesReadResult,
  ModelServicesSaveRequest,
  ModelServicesSaveResult,
} from '../model-service-contracts.js'
const BINDING = '__cordisxNativeSubmissionCommand'
const RECEIVER = '__cordisxNativeSubmissionReceive'
interface DocumentOwner {
  generation: string
  session: CdpSession
  disposed: boolean
  executionContextId?: number
}
export interface NativeSubmissionCdpAuthority {
  readonly selection: NativeSubmissionSelectionAuthority
  readonly runtime: NativeSubmissionRuntimeAuthority
  readonly agentSelection: {
    reserve(threadId: string): Promise<boolean>
    commit(input: Readonly<{ threadId: string; providerId: string; model: string }>): void
    release(threadId: string): void
  }
  bindController(controller: NativeSubmissionController): void
  bindQueueAuthority(authority: NativeQueueCdpAuthority): void
  queueReplayAllowed(threadId: string, selection: NativeProviderSelection): boolean
  sourceConfiguration(threadId: string): ReturnType<typeof readNativeSourceConfiguration>
  desktopIdentity(scope: NativeSubmissionScope): Promise<string | undefined>
  desktopOwnerIdentity(scope: NativeSubmissionScope): Promise<string | undefined>
  taskCreationAvailable(): Promise<boolean>
  taskCreationStatus(): Promise<NativeTaskCreationStatus>
  providerDisplays(): Promise<readonly ModelProviderDisplay[]>
  install(session: CdpSession, target: CdpTarget): Promise<{ dispose(session?: CdpSession): Promise<void> }>
}
/** Each binding belongs to one native renderer generation, never a shared global request queue. */
export function createNativeSubmissionCdpAuthority(options: {
  readonly accountCapability?: NativeAccountCapabilityDescriptor
  readonly taskExecutionUrl?: string
  readonly taskClaim?: (input: unknown) => Promise<unknown>
  readonly submissionAvailable?: boolean
  catalog(): Promise<readonly NativeModelProviderCatalogEntry[]>
  catalogSubscribe?(listener: () => void): () => void
  isStartupProvider?(providerId: string): boolean
  isThreadIdle(threadId: string): Promise<boolean>
  readInterruptedTurn?(threadId: string): Promise<string | undefined>
  readEditableTurn?(threadId: string, turnId?: string): Promise<string | undefined>
  readonly defaultProviderId?: string
  readonly defaultModelId?: string
  readonly defaults?: () => Promise<{ providerId?: string; model?: string; reasoningEffort?: string; pinned?: boolean }>
  readonly management?: {
    snapshot(): CatalogManagementSnapshot
    command(command: CatalogManagementCommand, authorized: () => boolean): Promise<CatalogManagementResult>
    environmentRead?(authorized: () => boolean): CatalogEnvironmentReadResult
    environmentSave?(
      entries: readonly CatalogTransferEnvironmentVariable[],
      authorized: () => boolean,
    ): Promise<CatalogEnvironmentSaveResult>
    prepareExport?(
      request: CatalogTransferExportRequest,
      authorized: () => boolean,
    ): CatalogTransferExportPreparationResult
    export?(request: CatalogTransferExportRequest, authorized: () => boolean): Promise<CatalogTransferExportResult>
    prepareImport?(text: string, authorized: () => boolean): CatalogTransferImportPreparationResult
    import?(request: CatalogTransferImportRequest, authorized: () => boolean): Promise<CatalogTransferImportResult>
    subscribe(listener: () => void): () => void
  }
  /** Top-level `model-service` declarations in the CordisX home config. */
  readonly modelServices?: {
    read(): Promise<ModelServicesReadResult>
    save?(request: ModelServicesSaveRequest): Promise<ModelServicesSaveResult>
  }
}): NativeSubmissionCdpAuthority {
  const states = new Map<string, State>()
  const threadSelections = new Map<string, NativeProviderSelection>()
  const agentSelections = new Set<string>()
  const documents = new Map<string, DocumentOwner>()
  if (options.defaultProviderId !== undefined && !text(options.defaultProviderId, 128)) {
    throw new Error('Invalid default native model provider')
  }
  const draftPreference = new NativeDraftModelPreference(options)
  let controller: NativeSubmissionController | undefined
  let queueAuthority: NativeQueueCdpAuthority | undefined
  const selection: NativeSubmissionSelectionAuthority = {
    adoptScope(source, target) {
      if (key(source) === key(target)) return states.has(key(source))
      if (
        source.targetId !== target.targetId || source.rendererGeneration !== target.rendererGeneration
        || source.composerId !== target.composerId
        || source.threadId === undefined || source.threadId !== target.threadId
        || target.navigationGeneration !== source.navigationGeneration + 1
      ) return false
      const prior = states.get(key(source))
      const next = states.get(key(target))
      if (
        !prior || !prior.effective || prior.pending || prior.pendingProviderIntent
        || (next && (next.pending || next.pendingProviderIntent
          || next.revision !== 1 || next.nextGeneration !== 1
          || next.effective?.providerId !== prior.effective.providerId
          || next.effective?.model !== prior.effective.model))
      ) return false
      states.set(key(target), { ...prior, scope: target })
      states.delete(key(source))
      return true
    },
    snapshot(scope) {
      const state = states.get(key(scope))
      if (!state?.effective) throw new Error('Native selection scope unavailable')
      return {
        revision: state.revision,
        effective: state.effective,
        ...(state.pendingProviderIntent ? { pendingProviderIntent: state.pendingProviderIntent } : {}),
        ...(state.pending === undefined ? {} : { pending: state.pending }),
      }
    },
    commitEffective(input) {
      const state = states.get(key(input.sourceScope ?? input.scope))
      if (
        !state || state.revision !== input.expectedRevision
        || state.pending?.selectionGeneration !== input.pendingGeneration
      ) return false
      state.effective = { providerId: input.selection.providerId, model: input.selection.model }
      delete state.pending
      delete state.pendingProviderIntent
      state.revision++
      if (input.scope.threadId !== undefined) threadSelections.set(input.scope.threadId, state.effective)
      if (key(input.scope) !== key(state.scope)) {
        states.set(key(input.scope), { ...state, scope: input.scope })
        states.delete(key(state.scope))
      }
      return true
    },
    clearPending(input) {
      const state = states.get(key(input.scope))
      if (
        !state || state.revision !== input.expectedRevision
        || state.pending?.selectionGeneration !== input.pendingGeneration
      ) return false
      delete state.pending
      state.revision++
      return true
    },
    commitContinuation(input) {
      const state = states.get(key(input.sourceScope))
      if (
        !state || !text(input.threadId) || input.threadId === input.sourceScope.threadId
        || state.revision !== input.expectedRevision
        || state.pending?.selectionGeneration !== input.pendingGeneration
        || state.pending.providerId !== input.selection.providerId || state.pending.model !== input.selection.model
      ) return false
      threadSelections.set(input.threadId, { providerId: input.selection.providerId, model: input.selection.model })
      delete state.pending
      delete state.pendingProviderIntent
      state.revision++
      return true
    },
  }
  const liveScope = async (scope: NativeSubmissionScope): Promise<NativeSubmissionScope | undefined> => {
    const owner = documents.get(scope.targetId)
    if (!owner || owner.disposed || owner.generation !== scope.rendererGeneration || owner.session.isClosed()) {
      return undefined
    }
    const response = await owner.session.send('Runtime.evaluate', {
      expression: scope.composerId === undefined
        ? 'globalThis.__cordisxNativeSubmissionAuthority?.snapshot?.()'
        : `globalThis.__cordisxNativeSubmissionAuthority?.resolve?.(${JSON.stringify(scope)})`,
      returnByValue: true,
    })
    if (response.exceptionDetails) return undefined
    try {
      return scopeOf(record(record(response.result)?.value)?.scope)
    } catch {
      return undefined
    }
  }
  const runtime: NativeSubmissionRuntimeAuthority = {
    readInterruptedTurn: scope => scopedNativeInterruptedTurnReader(runtime, options.readInterruptedTurn)(scope),
    readEditableTurn: (scope, turnId) =>
      scopedNativeEditableTurnReader(runtime, options.readEditableTurn)(scope, turnId),
    async revalidateContinuation(source, threadId, requireIdle) {
      if (!text(threadId) || threadId === source.threadId || !await runtime.revalidate(source, false)) return false
      return (!requireIdle || await options.isThreadIdle(threadId)) && await runtime.revalidate(source, false)
    },
    ...nativeDraftDocumentWitness(documents, liveScope, options.isThreadIdle),
    async resolveCreatedScope(draft, threadId) {
      if (draft.threadId !== undefined || !text(threadId)) return undefined
      const live = await liveScope(draft)
      if (
        !live || live.targetId !== draft.targetId || live.rendererGeneration !== draft.rendererGeneration
        || live.composerId !== draft.composerId
      ) {
        return undefined
      }
      if (key(live) === key(draft)) return { ...draft, threadId }
      return live.threadId === threadId && live.navigationGeneration === draft.navigationGeneration + 1
        ? live
        : undefined
    },
    async revalidate(scope, requireIdle, createdFrom) {
      try {
        const live = await liveScope(scope)
        const matches = (value: NativeSubmissionScope | undefined) =>
          value !== undefined && (key(value) === key(scope)
            || (createdFrom?.threadId === undefined && createdFrom !== undefined && scope.threadId !== undefined
              && key(value) === key(createdFrom) && scope.targetId === createdFrom.targetId
              && scope.rendererGeneration === createdFrom.rendererGeneration
              && scope.composerId === createdFrom.composerId
              && scope.navigationGeneration === createdFrom.navigationGeneration))
        if (!matches(live)) return false
        if (!requireIdle || scope.threadId === undefined) return true
        if (!await options.isThreadIdle(scope.threadId)) return false
        return matches(await liveScope(scope))
      } catch {
        return false
      }
    },
  }
  const taskCreationStatus = createNativeTaskCreationReadiness(options.taskExecutionUrl, documents)
  const accountIdentity = async (scope: NativeSubmissionScope, requireScope: boolean) => {
    const owner = documents.get(scope.targetId), contextId = owner?.executionContextId
    if (!owner || !contextId || !scope.threadId || owner.generation !== scope.rendererGeneration) return undefined
    const stillOwned = () =>
      documents.get(scope.targetId) === owner && owner.executionContextId === contextId
      && !owner.disposed && !owner.session.isClosed()
    const current = async () =>
      stillOwned() && (!requireScope || await runtime.revalidate(scope, false)) && stillOwned()
    return desktopLogicalIdentity({
      current,
      read: () =>
        readNativeHttpAccount(
          owner.session,
          contextId,
          () => documents.get(scope.targetId) === owner && !owner.disposed && owner.executionContextId === contextId,
          undefined,
          options.accountCapability,
        ),
    })
  }
  return {
    desktopIdentity: scope => accountIdentity(scope, true),
    desktopOwnerIdentity: scope => accountIdentity(scope, false),
    async providerDisplays() {
      const owners = [...documents.values()].filter(owner => !owner.disposed && !owner.session.isClosed())
      if (owners.length !== 1) return []
      const owner = owners[0]!
      const result = await owner.session.send('Runtime.evaluate', {
        expression: modelProviderDisplayExpression(),
        returnByValue: true,
      }, 2_000)
      if (
        owner.disposed || owner.session.isClosed() || result.exceptionDetails
        || ![...documents.values()].includes(owner)
      ) return []
      return modelProviderDisplays((result.result as { value?: unknown } | undefined)?.value)
    },
    selection,
    runtime,
    sourceConfiguration: threadId =>
      readNativeSourceConfiguration(
        threadId,
        () => states.values(),
        id => documents.get(id),
        id => threadSelections.get(id),
      ),
    taskCreationStatus,
    async taskCreationAvailable() {
      return (await taskCreationStatus()).available
    },
    agentSelection: {
      async reserve(threadId) {
        if (agentSelections.has(threadId)) return false
        agentSelections.add(threadId)
        let reserved = false
        try {
          const candidates = [...states.values()].filter(state => state.scope.threadId === threadId)
          const revisions = candidates.map(state => state.revision)
          for (const state of candidates) {
            if (!state.pending && !state.pendingProviderIntent) continue
            const scope = state.scope
            const owner = documents.get(scope.targetId)
            if (!owner || owner.disposed || owner.generation !== scope.rendererGeneration) continue
            if (owner.session.isClosed()) return false
            const response = await owner.session.send('Runtime.evaluate', {
              expression: scope.composerId === undefined
                ? 'globalThis.__cordisxNativeSubmissionAuthority?.snapshot?.()'
                : `globalThis.__cordisxNativeSubmissionAuthority?.resolve?.(${JSON.stringify(scope)})`,
              returnByValue: true,
            })
            if (response.exceptionDetails || !record(response.result)) return false
            const value = record(response.result)!.value
            if (value === undefined) continue
            if (key(scopeOf(record(value)?.scope)) === key(scope)) return false
          }
          const current = [...states.values()].filter(state => state.scope.threadId === threadId)
          if (
            current.length !== candidates.length
            || current.some((state, index) => state !== candidates[index] || state.revision !== revisions[index])
          ) return false
          reserved = true
          return true
        } catch {
          return false
        } finally {
          if (!reserved) agentSelections.delete(threadId)
        }
      },
      commit(input) {
        const selection = { providerId: input.providerId, model: input.model }
        threadSelections.set(input.threadId, selection)
        for (const state of states.values()) {
          if (state.scope.threadId !== input.threadId) continue
          state.effective = selection
          delete state.pending
          delete state.pendingProviderIntent
          state.revision++
        }
      },
      release(threadId) {
        agentSelections.delete(threadId)
      },
    },
    bindController(value) {
      if (controller) throw new Error('Native controller already bound')
      controller = value
    },
    bindQueueAuthority(value) {
      if (queueAuthority) throw new Error('Native queue authority already bound')
      queueAuthority = value
    },
    queueReplayAllowed(threadId, selection) {
      const selected = threadSelections.get(threadId)
      if (
        agentSelections.has(threadId)
        || selected && (selected.providerId !== selection.providerId || selected.model !== selection.model)
      ) return false
      return [...states.values()].filter(state => state.scope.threadId === threadId).every(state =>
        !state.pending && !state.pendingProviderIntent
        && (!state.effective
          || state.effective.providerId === selection.providerId && state.effective.model === selection.model)
      )
    },
    async install(session, target) {
      if (
        target.url !== 'app://-/index.html' || (options.submissionAvailable !== false && !controller)
        || documents.has(target.id)
      ) {
        throw new Error('Invalid native channel owner')
      }
      const generation = randomUUID()
      const owner: DocumentOwner = { generation, session, disposed: false }
      const environmentGenerator = new EnvironmentGeneratorExecutor()
      documents.set(target.id, owner)
      const active = new Set<string>()
      let catalogSequence = 0
      const respond = async (requestId: string, value: unknown, ok = true): Promise<void> => {
        if (owner.disposed) return
        await session.send('Runtime.evaluate', {
          expression: `globalThis.${RECEIVER}?.(${JSON.stringify(generation)},${
            JSON.stringify({ requestId, ok, value })
          })`,
        })
      }
      const dispatch = async (payload: string): Promise<void> => {
        let requestId = 'invalid'
        let admitted = false
        try {
          if (Buffer.byteLength(payload) > CATALOG_TRANSFER_MAX_REQUEST_BYTES || owner.disposed || active.size >= 16) {
            throw new Error('Native channel unavailable')
          }
          const envelope = record(JSON.parse(payload))
          if (!text(envelope?.requestId, 256)) throw new Error('Invalid request id')
          requestId = envelope.requestId
          if (active.has(requestId)) throw new Error('Duplicate native command')
          const input = record(envelope.input)
          if (envelope.operation === 'agentTaskClaim') {
            if (!options.taskClaim || input?.generation !== generation) throw new Error('Native task claim unavailable')
            const value = await options.taskClaim(input.request)
            await respond(requestId, value)
            return
          }
          if (
            envelope.operation === 'catalogManagementRead' || envelope.operation === 'catalogManagementCommand'
            || envelope.operation === 'catalogEnvironmentRead' || envelope.operation === 'catalogEnvironmentSave'
            || envelope.operation === 'catalogEnvironmentGenerate'
            || envelope.operation === 'catalogEnvironmentGenerateCancel'
            || envelope.operation === 'catalogManagementPrepareExport'
            || envelope.operation === 'catalogManagementExport'
            || envelope.operation === 'catalogManagementPrepareImport'
            || envelope.operation === 'catalogManagementImport'
          ) {
            if (
              !options.management || input?.generation !== generation || owner.disposed
              || documents.get(target.id) !== owner || session.isClosed()
            ) throw new Error('Management unavailable')
            active.add(requestId)
            admitted = true
            const authorized = () => !owner.disposed && documents.get(target.id) === owner && !session.isClosed()
            const result = envelope.operation === 'catalogManagementRead'
              ? options.management.snapshot()
              : envelope.operation === 'catalogManagementCommand'
              ? await options.management.command(input.command as CatalogManagementCommand, authorized)
              : envelope.operation === 'catalogEnvironmentRead'
              ? options.management.environmentRead?.(authorized) ?? { status: 'rejected', code: 'unavailable' }
              : envelope.operation === 'catalogEnvironmentSave'
              ? await options.management.environmentSave?.(
                input.entries as readonly CatalogTransferEnvironmentVariable[],
                authorized,
              ) ?? { status: 'rejected', code: 'unavailable' }
              : envelope.operation === 'catalogEnvironmentGenerate'
              ? await (async (): Promise<CatalogEnvironmentGeneratorRunResult> => {
                const request = record(input.request)
                const runId = request?.runId
                const script = request?.script
                if (typeof runId !== 'string' || typeof script !== 'string') {
                  return { status: 'rejected', runId: typeof runId === 'string' ? runId : '', code: 'invalid' }
                }
                try {
                  const value = await environmentGenerator.run(runId, script)
                  return { status: 'ok', runId, value }
                } catch (error) {
                  return {
                    status: 'rejected',
                    runId,
                    code: error instanceof EnvironmentGeneratorError ? error.code : 'failed',
                  }
                }
              })()
              : envelope.operation === 'catalogEnvironmentGenerateCancel'
              ? ((): CatalogEnvironmentGeneratorCancelResult => {
                const runId = input.runId
                if (typeof runId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(runId)) {
                  return { status: 'rejected', runId: typeof runId === 'string' ? runId : '', code: 'invalid' }
                }
                return environmentGenerator.cancel(runId)
                  ? { status: 'cancelled', runId }
                  : { status: 'idle', runId }
              })()
              : envelope.operation === 'catalogManagementPrepareExport'
              ? options.management.prepareExport?.(input.request as CatalogTransferExportRequest, authorized)
                ?? { status: 'rejected', code: 'unavailable' }
              : envelope.operation === 'catalogManagementExport'
              ? await options.management.export?.(input.request as CatalogTransferExportRequest, authorized)
                ?? { status: 'rejected', code: 'unavailable' }
              : envelope.operation === 'catalogManagementPrepareImport'
              ? options.management.prepareImport?.(input.text as string, authorized)
                ?? { status: 'rejected', code: 'unavailable' }
              : await options.management.import?.(input.request as CatalogTransferImportRequest, authorized)
                ?? { status: 'rejected', code: 'unavailable' }
            if (!authorized()) throw new Error('Management retired')
            await respond(requestId, result)
            return
          }
          if (envelope.operation === 'modelServicesRead' || envelope.operation === 'modelServicesSave') {
            if (
              !options.modelServices || envelope.operation === 'modelServicesSave' && !options.modelServices.save
              || input?.generation !== generation || owner.disposed
              || documents.get(target.id) !== owner || session.isClosed()
            ) throw new Error('Model services unavailable')
            active.add(requestId)
            admitted = true
            const result = envelope.operation === 'modelServicesRead'
              ? await options.modelServices.read()
              : await options.modelServices.save!(input.request as ModelServicesSaveRequest)
            if (owner.disposed || documents.get(target.id) !== owner || session.isClosed()) {
              throw new Error('Model services retired')
            }
            await respond(requestId, result)
            return
          }
          if (envelope.operation === 'catalogRead' || envelope.operation === 'catalogSnapshotRead') {
            active.add(requestId)
            admitted = true
            const sequence = catalogSequence
            const providers = await options.catalog()
            await respond(
              requestId,
              envelope.operation === 'catalogRead'
                ? providers
                : { epoch: generation, sequence, providers },
            )
            return
          }
          if (options.submissionAvailable === false) throw new Error('Enhanced native model switching unavailable')
          const scope = scopeOf(input?.scope)
          if (scope.targetId !== target.id || scope.rendererGeneration !== generation) {
            throw new Error('Wrong native owner')
          }
          active.add(requestId)
          admitted = true
          // Exact owned send-draft cleanup is safe after navigation; it never touches native state.
          if (envelope.operation === 'selectionDiscard') {
            const state = states.get(key(scope))
            if (!state || input?.expectedRevision !== state.revision || state.pending && !state.pending.sendOnly) {
              throw new Error('Stale selection discard')
            }
            if (state.pending?.blockedReason) {
              await respond(requestId, projection(state))
              return
            }
            if (state.pending) {
              delete state.pending
              state.revision++
            }
            await respond(requestId, projection(state))
            return
          }
          const live = await liveScope(scope)
          if (!live || key(live) !== key(scope) || owner.disposed) throw new Error('Stale native document')
          if (scope.threadId && agentSelections.has(scope.threadId) && envelope.operation !== 'selectionRead') {
            throw new Error('Agent provider selection is in progress')
          }
          if (envelope.operation === 'logicalPrevious' || envelope.operation === 'logicalNext') {
            const read = envelope.operation === 'logicalPrevious'
              ? controller!.logicalPrevious
              : controller!.logicalNext
            const neighbor = await read(scope)
            const current = await liveScope(scope)
            if (!current || key(current) !== key(scope) || owner.disposed) throw new Error('Stale native document')
            const confirmed = neighbor && await read(scope) === neighbor ? neighbor : null
            const after = await liveScope(scope)
            if (!after || key(after) !== key(scope) || owner.disposed) throw new Error('Stale native document')
            await respond(requestId, confirmed)
            return
          }
          if (envelope.operation === 'logicalSourceNavigation') {
            await respond(
              requestId,
              await desktopLogicalCdpNavigation(
                controller!,
                scope,
                input?.sessionId,
                () => liveScope(scope),
                () => owner.disposed,
              ),
            )
            return
          }
          let state = states.get(key(scope))
          const queued = await queueCdpOperation({
            authority: queueAuthority,
            operation: String(envelope.operation),
            scope,
            params: input,
            selection: state?.effective,
            ...(envelope.operation === 'submissionPrepare' ? { action: actionOf(input?.action) } : {}),
          })
          if (queued.handled) {
            await respond(requestId, queued.value)
            return
          }
          if (envelope.operation === 'selectionRead') {
            const supplied = input?.effective === undefined ? undefined : selectionOf(input.effective)
            if (!state?.effective) {
              const preference = scope.threadId === undefined ? await draftPreference.read() : undefined
              const current = await liveScope(scope)
              if (!current || key(current) !== key(scope) || owner.disposed) throw new Error('Stale initialization')
              const before = states.get(key(scope))
              const initialEffective = scope.threadId ? threadSelections.get(scope.threadId) ?? supplied : supplied
              state = before?.effective ? before : {
                ...before,
                scope,
                revision: before ? before.revision + 1 : 1,
                nextGeneration: before?.nextGeneration ?? 1,
                ...(initialEffective === undefined ? {} : { effective: initialEffective }),
                ...(preference === undefined || before?.draftUserSelected ? {} : { draftPreference: preference }),
              }
              states.set(key(scope), state)
            } else if (scope.threadId) {
              reconcileNativeThreadSelection(state, threadSelections.get(scope.threadId))
            }
            await respond(requestId, projection(state))
          } else if (
            envelope.operation === 'selectionProviderIntent' || envelope.operation === 'selectionCancelProviderIntent'
          ) {
            if (!state && input?.expectedRevision === 0) {
              state = { scope, revision: 0, nextGeneration: 1 }
              states.set(key(scope), state)
            }
            if (!state || input?.expectedRevision !== state.revision) throw new Error('Stale provider intent')
            if (state.pending?.blockedReason === 'provider-switch-reconciliation-required') {
              throw new Error('Native provider connection requires reconciliation')
            }
            if (envelope.operation === 'selectionProviderIntent') {
              if (!text(input?.providerId, 128)) throw new Error('Invalid provider intent')
              state.pendingProviderIntent = Object.freeze({
                providerId: input.providerId,
                generation: state.nextGeneration++,
              })
              state.draftUserSelected = true
            } else delete state.pendingProviderIntent
            delete state.pending
            delete state.draftPreference
            state.revision++
            await respond(requestId, projection(state))
          } else if (envelope.operation === 'selectionSelect') {
            if (!state?.effective) throw new Error('Native selection not initialized')
            if (state.pending?.blockedReason === 'provider-switch-reconciliation-required') {
              await respond(requestId, { status: 'reject', reason: state.pending.blockedReason, ...projection(state) })
              return
            }
            const expectedRevision = state.revision
            if (input?.expectedRevision !== undefined && input.expectedRevision !== expectedRevision) {
              throw new Error('Stale selection')
            }
            if (
              state.pendingProviderIntent
              && (input?.expectedRevision !== expectedRevision || input?.source === 'preference'
                || input?.mode === 'stage-send')
            ) throw new Error('Unresolved provider intent')
            const selected = selectionOf(input)
            const stageSend = input?.mode === 'stage-send'
            if (input?.mode !== undefined && !stageSend) throw new Error('Invalid selection mode')
            if (
              stageSend
              && (input?.expectedRevision !== state.revision || !await runtime.revalidate(scope, true))
            ) {
              throw new Error('Stale next-send selection')
            }
            const source = input?.source ?? 'user'
            if (source !== 'user' && source !== 'preference') throw new Error('Invalid native selection source')
            const selectionOrder = source === 'user' && !stageSend ? draftPreference.beginSelection() : undefined
            if (
              source === 'preference'
              && (scope.threadId !== undefined || !Number.isSafeInteger(input?.expectedRevision)
                || input?.expectedRevision !== state.revision || state.draftUserSelected === true
                || state.draftPreference?.providerId !== selected.providerId
                || state.draftPreference.model !== undefined && state.draftPreference.model !== selected.model)
            ) throw new Error('Stale native draft preference')
            const catalog = await options.catalog()
            const liveAfter = await liveScope(scope)
            if (!liveAfter || key(liveAfter) !== key(scope) || owner.disposed || state.revision !== expectedRevision) {
              throw new Error('Stale native selection')
            }
            const catalogContainsSelection = selected.providerId === 'openai'
              || catalog.some(provider =>
                provider.providerId === selected.providerId
                && provider.models.some(model => model.id === selected.model)
              )
            if (
              !catalogContainsSelection
              && (source === 'preference' || state.pending === undefined
                || selected.providerId !== state.effective.providerId || selected.model !== state.effective.model)
            ) {
              if (source === 'preference' && options.isStartupProvider?.(selected.providerId) !== true) {
                delete state.draftPreference
                state.revision++
              }
              throw new Error('Selection is outside provider catalog')
            }
            if (scope.threadId === undefined && source === 'user') {
              state.draftUserSelected = true
            }
            if (
              stageSend
              && (input?.expectedRevision !== state.revision || !await runtime.revalidate(scope, true))
            ) {
              throw new Error('Stale next-send selection')
            }
            if (stageSend && input?.expectedRevision !== state.revision) {
              throw new Error('Concurrent next-send selection')
            }
            if (
              state.pending?.blockedReason && state.pending.providerId === selected.providerId
              && state.pending.model === selected.model
            ) {
              await respond(requestId, { status: 'reject', reason: state.pending.blockedReason, ...projection(state) })
              return
            }
            const rememberSelection = (): void => {
              if (selectionOrder !== undefined) draftPreference.remember(selected, selectionOrder)
            }
            delete state.draftPreference
            state.revision++
            if (!stageSend && selected.providerId === state.effective.providerId) {
              delete state.pending
              delete state.pendingProviderIntent
              state.effective = selected
              if (scope.threadId) threadSelections.set(scope.threadId, selected)
            } else {state.pending = {
                ...selected,
                ...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
                selectionGeneration: state.nextGeneration++,
                ...(stageSend || scope.threadId !== undefined && controller!.nativeProviderContinuationAvailable
                  ? { sendOnly: true }
                  : {}),
              }}
            if (
              !stageSend && selected.providerId !== state.effective.providerId && scope.threadId !== undefined
              && !controller!.nativeProviderContinuationAvailable
            ) {
              const revision = state.revision
              const committed = await controller!.commitSelection(scope)
              if (committed.kind === 'accepted') {
                rememberSelection()
                await respond(requestId, { status: 'accepted', ...committed.projection })
              } else {
                if (
                  committed.reason === 'provider-switch-unsupported'
                  || committed.reason === 'provider-switch-reconciliation-required'
                ) {
                  if (
                    state.revision !== revision || owner.disposed || !await runtime.revalidate(scope, true)
                    || state.pending?.providerId !== selected.providerId || state.pending.model !== selected.model
                  ) throw new Error('Stale native provider switch')
                  state.pending = { ...state.pending, blockedReason: committed.reason }
                  state.revision++
                  await respond(requestId, { status: 'reject', reason: committed.reason, ...projection(state) })
                  return
                }
                if (state.pendingProviderIntent) {
                  throw new Error('Provider intent requires successful model acknowledgement')
                }
                // Keep the explicit choice; ordinary Send retries the native transition without another prompt.
                if (
                  committed.reason !== 'thread-switch-failed' || state.revision !== revision
                  || state.pending?.providerId !== selected.providerId || state.pending.model !== selected.model
                  || !await runtime.revalidate(scope, true) || owner.disposed
                ) throw new Error('Stale native provider switch')
                const latestCatalog = await options.catalog()
                const liveAfterFailure = await runtime.revalidate(scope, true)
                if (
                  !liveAfterFailure || state.revision !== revision || owner.disposed
                  || selected.providerId !== 'openai'
                    && !latestCatalog.some(provider =>
                      provider.providerId === selected.providerId
                      && provider.models.some(model => model.id === selected.model)
                    )
                ) throw new Error('Native provider selection unavailable')
                state.pending = { ...state.pending!, sendOnly: true }
                state.revision++
                rememberSelection()
                await respond(requestId, { status: 'accepted', ...projection(state) })
              }
            } else {
              delete state.pendingProviderIntent
              rememberSelection()
              await respond(requestId, { status: 'accepted', ...projection(state) })
            }
          } else if (envelope.operation === 'submissionPrepare') {
            const action = actionOf(input?.action)
            const preference = state?.draftPreference
            if (action.intent === 'ordinary-send' && preference !== undefined) {
              await respond(requestId, { status: 'reject', kind: 'reject', reason: 'provider-preparation-failed' })
              return
            }
            const beforePending = state?.pending
            const result = await traceNativeHostPrepare(
              scope,
              action.intent,
              () => controller!.prepareSubmission(scope, action),
            )
            let rejectedProjection
            if (
              result.kind === 'reject' && state?.pending && state.pending === beforePending
              && (result.reason === 'provider-switch-unsupported'
                || result.reason === 'provider-switch-reconciliation-required')
            ) {
              if (state.pending.blockedReason !== result.reason) {
                state.pending = { ...state.pending, blockedReason: result.reason }
                state.revision++
              }
              rejectedProjection = projection(state)
            }
            await respond(
              requestId,
              result.kind === 'confirm' || result.kind === 'confirm-logical'
                ? {
                  ...result,
                  status: result.kind,
                  confirmationId: result.confirmationId,
                  expectedSelectionRevision: result.selectionRevision,
                }
                : { ...result, status: result.kind, ...(rejectedProjection ? { projection: rejectedProjection } : {}) },
            )
          } else if (envelope.operation === 'submissionConfirmLogical') {
            if (
              !text(input?.confirmationId, 256) || !Number.isSafeInteger(input?.expectedSelectionRevision)
              || !['linked', 'fork'].includes(String(input?.mode))
              || !['on-demand', 'inherit'].includes(String(input?.historyConsent))
              || input?.remember !== undefined
                && !['conversation', 'profile', 'inherit'].includes(String(input.remember))
              || input?.channelCode !== undefined
                && (typeof input.channelCode !== 'string' || !/^[A-Za-z0-9_-]{32}$/u.test(input.channelCode))
            ) {
              throw new Error('Invalid logical confirmation')
            }
            const beforePending = state?.pending
            const result = await controller!.confirmLogicalSubmission({
              scope,
              confirmationId: input.confirmationId,
              expectedSelectionRevision: input.expectedSelectionRevision as number,
              mode: input.mode as 'linked' | 'fork',
              historyConsent: input.historyConsent as 'on-demand' | 'inherit' | 'none',
              ...(input.remember === undefined
                ? {}
                : { remember: input.remember as 'conversation' | 'profile' | 'inherit' }),
              ...(input.channelCode === undefined ? {} : { channelCode: input.channelCode as string }),
            })
            let rejectedProjection
            if (
              result.kind === 'reject' && state?.pending && state.pending === beforePending
              && (result.reason === 'provider-switch-unsupported'
                || result.reason === 'provider-switch-reconciliation-required')
            ) {
              if (state.pending.blockedReason !== result.reason) {
                state.pending = { ...state.pending, blockedReason: result.reason }
                state.revision++
              }
              rejectedProjection = projection(state)
            }
            await respond(requestId, {
              ...result,
              status: result.kind,
              ...(rejectedProjection ? { projection: rejectedProjection } : {}),
            })
          } else if (envelope.operation === 'submissionConfirm') {
            if (!text(input?.confirmationId, 256) || !Number.isSafeInteger(input?.expectedSelectionRevision)) {
              throw new Error('Invalid confirmation')
            }
            const beforePending = state?.pending
            const result = await controller!.confirmSubmission({
              scope,
              confirmationId: input.confirmationId,
              expectedSelectionRevision: input.expectedSelectionRevision as number,
            })
            let rejectedProjection
            if (
              result.kind === 'reject' && state?.pending && state.pending === beforePending
              && (result.reason === 'provider-switch-unsupported'
                || result.reason === 'provider-switch-reconciliation-required')
            ) {
              if (state.pending.blockedReason !== result.reason) {
                state.pending = { ...state.pending, blockedReason: result.reason }
                state.revision++
              }
              rejectedProjection = projection(state)
            }
            await respond(requestId, {
              ...result,
              status: result.kind,
              ...(rejectedProjection ? { projection: rejectedProjection } : {}),
            })
          } else if (envelope.operation === 'submissionCancel') {
            if (!text(input?.id, 256)) throw new Error('Invalid cancellation')
            await respond(requestId, await controller!.cancel({ scope, id: input.id }))
          } else throw new Error('Unknown native command')
        } catch {
          await respond(requestId, undefined, false).catch(() => undefined)
        } finally {
          if (admitted) active.delete(requestId)
        }
      }
      await session.send('Runtime.addBinding', { name: BINDING })
      const remove = session.onEvent('Runtime.bindingCalled', params => {
        if (params.name === BINDING && typeof params.payload === 'string') {
          if (Number.isSafeInteger(params.executionContextId) && Number(params.executionContextId) > 0) {
            owner.executionContextId = Number(params.executionContextId)
          }
          void dispatch(params.payload)
        }
      })
      const source = `(() => {
        const generation=${
        JSON.stringify(generation)
      },pending=new Map(),catalogListeners=new Set(),managementListeners=new Set();let disposed=false,catalogSequence=-1;
        globalThis.__cordisxCatalogManagementChanged=(owner,cursor)=>{if(owner!==generation||disposed)return;for(const listener of managementListeners){try{listener(cursor)}catch{}}};
        globalThis.__cordisxCatalogChanged=(owner,sequence)=>{if(owner!==generation||disposed||sequence<=catalogSequence)return;catalogSequence=sequence;for(const listener of catalogListeners){try{listener()}catch{}}};
        let activate;globalThis.__cordisxNativeSubmissionReady=new Promise(resolve=>{activate=resolve});${
        options.submissionAvailable === false
          ? 'activate(false);delete globalThis.__cordisxNativeSubmissionActivate;delete globalThis.__cordisxNativeSubmitHook;'
          : 'globalThis.__cordisxNativeSubmissionActivate=activate;'
      }
        globalThis.__cordisxNativeProviderOwner=Object.freeze({targetId:${
        JSON.stringify(target.id)
      },rendererGeneration:generation});
        globalThis.${RECEIVER}=(owner,message)=>{if(owner!==generation)return;const p=pending.get(message.requestId);if(!p)return;pending.delete(message.requestId);clearTimeout(p.timer);message.ok?p.resolve(message.value):p.reject(new Error('Native submission rejected'))};
        const call=(operation,input)=>new Promise((resolve,reject)=>{if(disposed||pending.size>=16){reject(new Error('Native channel unavailable'));return}const requestId=crypto.randomUUID();const timer=setTimeout(()=>{pending.delete(requestId);reject(new Error('Native submission timed out'))},operation==='catalogManagementCommand'||operation==='catalogEnvironmentSave'||operation==='catalogManagementImport'?90000:30000);pending.set(requestId,{resolve,reject,timer});try{globalThis.${BINDING}(JSON.stringify({requestId,operation,input}))}catch(error){pending.delete(requestId);clearTimeout(timer);reject(error)}});
        ${
        options.taskClaim
          ? `const taskHandles=new WeakSet();globalThis.__cordisxNativeAgentTaskAdapter={async claim(request){const value=await call('agentTaskClaim',{generation,request});if(value==null)return;const handle=Object.freeze(value);taskHandles.add(handle);return handle},owns:handle=>!disposed&&taskHandles.has(handle),dispose(){delete globalThis.__cordisxNativeAgentTaskAdapter}};`
          : ''
      }
        globalThis.__cordisxNativeProviderCommandChannel=Object.freeze({${
        options.catalogSubscribe === undefined
          ? ''
          : 'catalogSubscribe:listener=>{catalogListeners.add(listener);return()=>catalogListeners.delete(listener)},'
      }${
        options.management
          ? "catalogManagementRead:()=>call('catalogManagementRead',{generation}),catalogManagementSubscribe:listener=>{managementListeners.add(listener);return()=>managementListeners.delete(listener)},catalogManagementCommand:command=>call('catalogManagementCommand',{generation,command}),catalogEnvironmentRead:()=>call('catalogEnvironmentRead',{generation}),catalogEnvironmentSave:entries=>call('catalogEnvironmentSave',{generation,entries}),catalogEnvironmentGenerate:request=>call('catalogEnvironmentGenerate',{generation,request}),catalogEnvironmentGenerateCancel:runId=>call('catalogEnvironmentGenerateCancel',{generation,runId}),catalogManagementPrepareExport:request=>call('catalogManagementPrepareExport',{generation,request}),catalogManagementExport:request=>call('catalogManagementExport',{generation,request}),catalogManagementPrepareImport:text=>call('catalogManagementPrepareImport',{generation,text}),catalogManagementImport:request=>call('catalogManagementImport',{generation,request}),"
          : ''
      }${
        options.modelServices
          ? `modelServicesRead:()=>call('modelServicesRead',{generation}),${
            options.modelServices.save
              ? "modelServicesSave:request=>call('modelServicesSave',{generation,request}),"
              : ''
          }`
          : ''
      }catalogSnapshotRead:()=>call('catalogSnapshotRead',{}),catalogRead:()=>call('catalogRead',{}),selectionRead:input=>call('selectionRead',input),selectionSelect:input=>call('selectionSelect',input),selectionProviderIntent:input=>call('selectionProviderIntent',input),selectionCancelProviderIntent:input=>call('selectionCancelProviderIntent',input),selectionDiscard:input=>call('selectionDiscard',input),logicalPrevious:input=>call('logicalPrevious',input),logicalNext:input=>call('logicalNext',input),logicalSourceNavigation:input=>call('logicalSourceNavigation',input),submissionPrepare:input=>call('submissionPrepare',input),queueBind:input=>call('queueBind',input),submissionConfirm:input=>call('submissionConfirm',input),submissionConfirmLogical:input=>call('submissionConfirmLogical',input),submissionCancel:input=>call('submissionCancel',input)});
        globalThis.__cordisxNativeSubmissionChannelDispose=()=>{disposed=true;globalThis.__cordisxNativeAgentTaskAdapter?.dispose();managementListeners.clear();delete globalThis.__cordisxCatalogManagementChanged;catalogListeners.clear();delete globalThis.__cordisxCatalogChanged;activate(false);for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('Native channel disposed'))}pending.clear();delete globalThis.__cordisxNativeProviderOwner;delete globalThis.__cordisxNativeProviderCommandChannel;delete globalThis.${RECEIVER};delete globalThis.__cordisxNativeSubmissionReady;delete globalThis.__cordisxNativeSubmissionActivate;delete globalThis.__cordisxNativeSubmissionChannelDispose};
      })()`
      let identifier: string | undefined
      let unsubscribeCatalog: (() => void) | undefined
      let unsubscribeManagement: (() => void) | undefined
      const cleanupRenderer = nativeSubmissionChannelCleanup(generation, () => identifier, session)
      const dispose = async (cleanupSession = session): Promise<void> => {
        if (!owner.disposed) {
          owner.disposed = true
          environmentGenerator.close()
          unsubscribeCatalog?.()
          unsubscribeManagement?.()
          documents.delete(target.id)
          remove()
          for (const [id, state] of states) {
            if (state.scope.targetId === target.id && state.scope.rendererGeneration === generation) {
              await controller!.releaseScope(state.scope).catch(() => undefined)
              states.delete(id)
            }
          }
        }
        await cleanupRenderer(cleanupSession)
      }
      try {
        const added = await session.send('Page.addScriptToEvaluateOnNewDocument', { source })
        if (typeof added.identifier !== 'string') throw new Error('Native channel script registration failed')
        identifier = added.identifier
        await session.send('Runtime.evaluate', { expression: source })
        unsubscribeManagement = options.management?.subscribe(() => {
          if (owner.disposed) return
          const snapshot = options.management!.snapshot()
          void session.send('Runtime.evaluate', {
            expression: `globalThis.__cordisxCatalogManagementChanged?.(${JSON.stringify(generation)},${
              JSON.stringify({ epoch: snapshot.epoch, sequence: snapshot.sequence })
            })`,
          }).catch(() => undefined)
        })
        unsubscribeCatalog = options.catalogSubscribe?.(() => {
          catalogSequence++
          if (!owner.disposed) {
            void session.send('Runtime.evaluate', {
              expression: `globalThis.__cordisxCatalogChanged?.(${JSON.stringify(generation)},${catalogSequence})`,
            }).catch(() => undefined)
          }
        })
        return { dispose }
      } catch (error) {
        await dispose()
        throw error
      }
    },
  }
}
