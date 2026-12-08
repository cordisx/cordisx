import { ChatExecutionSettlements } from './chat-execution-settlements.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { type CodexCreationSettings, parseCodexCreationSettings } from '../codex-creation-settings.js'
import { loadHomeConfig, updateHomeConfigAtomic } from '../config/home-config.js'
import { legacyNarrowNativeResume, nativeExplicitExecution } from './chat-execution-native-explicit.js'
import { updateExecutionModelSelection, validateExecutionModelSelection } from './chat-execution-model-selection.js'
import {
  ChatExecutionDispatchJournal,
  markRecoveredExecution,
  settleUncertainExecution,
  syncChatExecutionStore,
} from './chat-execution-dispatch-journal.js'
import { executionIdentity as identity, readChatExecutionRecords } from './chat-execution-record-store.js'
import { executionRecordView, StoreSnapshotFence, ThreadScopedCaptures } from './thread-scoped-captures.js'
import { ThreadObservationFence } from './thread-observation-fence.js'
import {
  lockChatExecutionCreation,
  lockChatExecutionStore,
  lockChatExecutionThread,
} from './chat-execution-store-lock.js'
import {
  type ChatExecutionSettings,
  executionSettingsMatch,
  nativeExecutionStart,
  nativeExecutionTurn,
  observedExecutionSettings,
  parseChatExecutionSettings,
} from '../chat-execution-settings.js'

export interface ChatExecutionRecord {
  readonly hostId: string
  readonly threadId: string
  /** Creation choice, subsequently refreshed from native observations for display only. */
  capturedDefaults: ChatExecutionSettings
  readonly defaultsRevision: number
  revision: number
  override?: ChatExecutionSettings
  /** Creation-only fields unsupported by thread/start are consumed by the first accepted turn. */
  pendingCreation?: ChatExecutionSettings
  /** Exact last accepted request; a later settings event must confirm this revision. */
  submittedSettings?: ChatExecutionSettings
  application: 'saved' | 'submitted' | 'applied' | 'restricted' | 'unknown'
  /** A native settings change was seen without an authoritative owner readback. */
  nativeObservationUnknown?: boolean
  nativeObservationFields?: (
    | 'sandbox'
    | 'approvalPolicy'
    | 'reasoningEffort'
    | 'workMode'
    | 'model'
    | 'modelProvider'
    | 'cwd'
    | 'serviceTier'
    | 'approvalsReviewer'
  )[]
  effective?: Record<string, unknown>
  /** Native readback of an explicit model selection; uncertainty must survive a restart. */
  modelSelection?: { status: 'confirmed'; providerId: string; model: string } | { status: 'unknown' }
  appliedRevision?: number
  /** A revision confirmed against native settings by a version that records this proof. */
  verifiedAppliedRevision?: number
  turnId?: string
  code?: string
}
interface Document {
  readonly schema: 'cordisx.chat-execution-preferences/v1'
  records: Record<string, ChatExecutionRecord>
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const key = (hostId: string, threadId: string) => JSON.stringify([hostId, threadId])
const hasExecutionTarget = (settings: ChatExecutionSettings) =>
  Object.values(settings).some(value => value !== undefined && value !== 'inherit')
/** Profile-owned chat preferences. No shared Codex database and no Channel binding is a settings owner. */
export class ChatExecutionPreferences {
  private readonly dispatchJournal: ChatExecutionDispatchJournal
  private readonly snapshotFence = new StoreSnapshotFence()
  private readonly observationFence = new ThreadObservationFence()
  private readonly materialObservationVersions = new Map<string, number>()
  private unresolvedDispatchThreads = new Set<string>()
  private reviewProvider: string | undefined
  private reviewModels: ReadonlySet<string> | undefined
  bindReviewProvider(providerId: string | undefined, models?: readonly string[]) {
    this.reviewProvider = providerId
    this.reviewModels = models ? new Set(models) : undefined
  }
  private preparation?: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  private configurationObservation?: (threadId: string, value: unknown) => Promise<void>
  private finalizeConfiguration?: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  private configurationReservation?: (
    method: string,
    params: Record<string, unknown>,
  ) => ((outcome: 'accepted' | 'rejected' | 'abandoned') => void) | undefined
  private readonly configurationLeases = new Map<string, (outcome: 'accepted' | 'rejected' | 'abandoned') => void>()
  private readonly queueDispatchPins = new Map<string, string>()
  private readonly queueDispatchLeases = new Map<string, () => Promise<void>>()
  private readonly settlingCaptures = new ChatExecutionSettlements()
  private reservationPreparations = 0
  private readonly records: Document = { schema: 'cordisx.chat-execution-preferences/v1', records: {} }
  private tail: Promise<void> = Promise.resolve()
  private readonly pendingObservations = new Map<string, number>()
  private readonly unconfirmedObservations = new Set<string>()
  private readonly observationVersions = new Map<string, number>()
  private readonly observedNativeDimensions = new Map<string, Set<keyof ChatExecutionSettings>>()
  private readonly observedNativeNamedProfiles = new Set<string>()
  private readonly captures = new ThreadScopedCaptures<{
    createdAt: number
    method: string
    threadId?: string
    settings: ChatExecutionSettings
    defaultsRevision: number
    creationRevision?: number
    revision: number
    record?: ChatExecutionRecord
    observationVersion: number
    params: Record<string, unknown>
    nativeOverride?: { clear: (keyof ChatExecutionSettings)[]; values: ChatExecutionSettings }
  }>()
  private constructor(private readonly input: { file: string; configPath: string; appId: string; profileId: string }) {
    this.dispatchJournal = new ChatExecutionDispatchJournal(input.file)
  }
  static async open(input: {
    file: string
    configPath: string
    appId: string
    profileId: string
    skipDispatchRecovery?: boolean
  }) {
    const service = new ChatExecutionPreferences(input)
    service.records.records = await service.readDisk()
    if (!input.skipDispatchRecovery) {
      await service.dispatchJournal.recoverDead(threadId => service.markRecoveredDispatch(threadId))
      service.records.records = await service.readDisk()
      service.unresolvedDispatchThreads = await service.dispatchJournal.unresolvedThreads()
    }
    return service
  }
  private async recoverDispatch(threadId: string) {
    return await this.dispatchJournal.recover(threadId, () => this.markRecoveredDispatch(threadId))
  }
  /** Caller must already hold the thread lock. */
  async markRecoveredDispatch(threadId: string) {
    await this.mutate(() => markRecoveredExecution(this.records.records, threadId))
    await syncChatExecutionStore(this.input.file)
  }
  private async readDisk(): Promise<Document['records']> {
    return await readChatExecutionRecords(this.input.file)
  }
  /** Refresh a persisted snapshot after earlier local mutations settle. */
  async refresh() {
    const done = this.snapshotFence.begin()
    const task = this.tail.then(async () => {
      this.records.records = await this.readDisk()
      this.unresolvedDispatchThreads = await this.dispatchJournal.unresolvedThreads()
    })
    this.tail = task.catch(() => undefined)
    try {
      await task
    } finally {
      done()
    }
  }
  private async mutate<T>(update: () => T): Promise<T> {
    const done = this.snapshotFence.begin()
    let result!: T
    const task = this.tail.then(async () => {
      const unlock = await lockChatExecutionStore(this.input.file)
      let before: Document['records'] | undefined
      let temporary: string | undefined
      try {
        this.records.records = await this.readDisk()
        before = structuredClone(this.records.records)
        result = update()
        if (JSON.stringify(before) === JSON.stringify(this.records.records)) return
        await mkdir(path.dirname(this.input.file), { recursive: true, mode: 0o700 })
        temporary = `${this.input.file}.${randomUUID()}.tmp`
        await writeFile(temporary, JSON.stringify(this.records) + '\n', { mode: 0o600, flag: 'wx' })
        await rename(temporary, this.input.file)
      } catch (error) {
        if (before) this.records.records = before
        if (temporary) await rm(temporary, { force: true }).catch(() => undefined)
        throw error
      } finally {
        await unlock()
      }
    })
    this.tail = task.catch(() => undefined)
    try {
      await task
      return result
    } finally {
      done()
    }
  }
  async defaults() {
    const config = await loadHomeConfig(this.input.configPath)
    const profile = config.apps[this.input.appId]?.profiles[this.input.profileId]
    if (!profile) throw new Error('PROFILE_UNAVAILABLE')
    return structuredClone(profile.chatExecution ?? { revision: 0, settings: {} })
  }
  async creationDefaults() {
    const config = await loadHomeConfig(this.input.configPath)
    const profile = config.apps[this.input.appId]?.profiles[this.input.profileId]
    if (!profile) throw new Error('PROFILE_UNAVAILABLE')
    return structuredClone(profile.chatCreation ?? { revision: 0, settings: {} })
  }
  async setCreationDefaults(value: unknown, expectedRevision: number) {
    const settings: CodexCreationSettings = parseCodexCreationSettings(value)
    const unlock = await lockChatExecutionCreation(this.input.file)
    try {
      const config = await updateHomeConfigAtomic(current => {
        const app = current.apps[this.input.appId], profile = app?.profiles[this.input.profileId]
        if (!profile) throw new Error('PROFILE_UNAVAILABLE')
        if ((profile.chatCreation?.revision ?? 0) !== expectedRevision) throw new Error('REVISION_CONFLICT')
        return {
          ...current,
          apps: {
            ...current.apps,
            [this.input.appId]: {
              ...app,
              profiles: {
                ...app.profiles,
                [this.input.profileId]: { ...profile, chatCreation: { revision: expectedRevision + 1, settings } },
              },
            },
          },
        }
      }, this.input.configPath)
      return config.apps[this.input.appId]!.profiles[this.input.profileId]!.chatCreation!
    } finally {
      await unlock()
    }
  }
  bindConfiguration(
    prepare: NonNullable<ChatExecutionPreferences['preparation']>,
    observe: NonNullable<ChatExecutionPreferences['configurationObservation']>,
    finalize?: NonNullable<ChatExecutionPreferences['finalizeConfiguration']>,
    reserve?: NonNullable<ChatExecutionPreferences['configurationReservation']>,
  ) {
    if (this.configurationLeases.size || this.reservationPreparations || this.settlingCaptures.size) {
      throw new Error('EXECUTION_CONFIGURATION_BUSY')
    }
    this.preparation = prepare
    this.configurationObservation = observe
    if (finalize) this.finalizeConfiguration = finalize
    if (reserve) this.configurationReservation = reserve
  }
  async setDefaults(value: unknown, expectedRevision: number) {
    const settings = parseChatExecutionSettings(value)
    const unlock = await lockChatExecutionCreation(this.input.file)
    try {
      const config = await updateHomeConfigAtomic(current => {
        const app = current.apps[this.input.appId], profile = app?.profiles[this.input.profileId]
        if (!profile) throw new Error('PROFILE_UNAVAILABLE')
        if ((profile.chatExecution?.revision ?? 0) !== expectedRevision) throw new Error('REVISION_CONFLICT')
        return {
          ...current,
          apps: {
            ...current.apps,
            [this.input.appId]: {
              ...app,
              profiles: {
                ...app.profiles,
                [this.input.profileId]: { ...profile, chatExecution: { revision: expectedRevision + 1, settings } },
              },
            },
          },
        }
      }, this.input.configPath)
      return config.apps[this.input.appId]!.profiles[this.input.profileId]!.chatExecution!
    } finally {
      await unlock()
    }
  }
  read(hostId: string, threadId: string) {
    return this.readSnapshot(hostId, threadId, this.records.records)
  }
  private readSnapshot(hostId: string, threadId: string, records: Document['records']) {
    if (!identity(hostId) || !identity(threadId)) throw new Error('INVALID_THREAD')
    const current = records[key(hostId, threadId)]
    const uncertain = hostId === 'local'
      && (this.unresolvedDispatchThreads.has(threadId)
        || this.captures.hasStale(
          threadId,
          id =>
            this.dispatchJournal.owns(id) && !this.queueDispatchLeases.has(id) && !this.settlingCaptures.has(id)
            && !this.captures.isPinning(id),
        ))
    return executionRecordView(hostId, threadId, current, uncertain)
  }
  hasUncertainNativeEffect(hostId: string, threadId: string) {
    if (!identity(hostId) || !identity(threadId)) return false
    return this.read(hostId, threadId)?.code === 'NATIVE_EFFECT_UNCERTAIN'
  }
  async recordModelSelection(
    threadId: string,
    selection?: { providerId: string; model: string } | null,
    expected?: { value: ChatExecutionRecord['modelSelection']; record?: ChatExecutionRecord },
  ) {
    validateExecutionModelSelection(threadId, selection)
    return this.mutate(() => updateExecutionModelSelection(this.records.records, threadId, selection, expected))
  }
  async settled() {
    await this.tail
  }
  observationConfirmed(threadId: string) {
    return !this.unconfirmedObservations.has(threadId)
  }
  async set(hostId: string, threadId: string, value: unknown, expectedRevision: number) {
    if (!identity(hostId) || !identity(threadId)) throw new Error('INVALID_THREAD')
    const override = value === null ? undefined : parseChatExecutionSettings(value)
    const unlock = await lockChatExecutionThread(this.input.file, hostId, threadId)
    try {
      if (hostId === 'local' && !await this.recoverDispatch(threadId)) throw new Error('EXECUTION_OWNER_UNAVAILABLE')
      return await this.mutate(() => {
        const id = key(hostId, threadId)
        const current = this.records.records[id]
        if (current?.code === 'NATIVE_EFFECT_UNCERTAIN') throw new Error('NATIVE_EFFECT_UNCERTAIN')
        if ((current?.revision ?? 0) !== expectedRevision) throw new Error('REVISION_CONFLICT')
        // Editing an existing chat never captures today's defaults retroactively.
        const next: ChatExecutionRecord = {
          ...(current ?? { hostId, threadId, capturedDefaults: {}, defaultsRevision: 0 }),
          revision: expectedRevision + 1,
          application: 'saved',
        }
        if (next.nativeObservationFields && override) {
          next.nativeObservationFields = next.nativeObservationFields.filter(field =>
            field === 'sandbox'
              ? override.execution === undefined && override.networkAccess === undefined
              : field === 'approvalPolicy'
              ? override.approval === undefined
              : field === 'reasoningEffort'
              ? override.effort === undefined
              : field === 'workMode'
              ? override.workMode === undefined
              : true
          )
          if (!next.nativeObservationFields.length) {
            delete next.nativeObservationFields
            delete next.nativeObservationUnknown
          }
        }
        if (next.nativeObservationUnknown) next.code = 'NATIVE_OBSERVATION_UNCONFIRMED'
        else delete next.code
        delete next.submittedSettings
        if (override === undefined) delete next.override
        else next.override = override
        this.records.records[id] = next
        return structuredClone(next)
      })
    } finally {
      await unlock()
    }
  }
  private async retireStaleCaptures(threadId: string | undefined) {
    for (const id of this.captures.ids(threadId)) {
      const item = this.captures.get(id)!
      if (Date.now() - item.createdAt <= 120_000) continue
      if (this.captures.isPinning(id)) continue
      if (this.dispatchJournal.owns(id)) {
        if (!this.queueDispatchLeases.has(id) && !this.settlingCaptures.has(id)) await this.uncertain(id)
      } else if (!this.configurationLeases.has(id)) this.captures.delete(id)
    }
  }
  async prepare(method: string, value: unknown, context?: Record<string, unknown>) {
    const threadId = ['turn/start', 'thread/resume'].includes(method) && typeof object(value).threadId === 'string'
      ? object(value).threadId as string
      : undefined
    // Wait outside the thread lock so an observation can finish and publish
    // its authoritative settings before we capture the next request.
    if (threadId && !await this.observationFence.wait(threadId, 2_000)) {
      throw new Error('EXECUTION_STATE_UNCONFIRMED')
    }
    await this.retireStaleCaptures(threadId)
    const finishAdmission = this.captures.begin(threadId)
    let release: ((outcome: 'accepted' | 'rejected' | 'abandoned') => void) | undefined
    let retained = false
    try {
      release = this.configurationReservation?.(method, object(value))
      if (release) this.reservationPreparations++
      const records = await this.snapshotFence.read(() => this.readDisk(), value => {
        this.records.records = value
      })
      const prepared = await this.prepareOwned(method, value, context, finishAdmission, records)
      if (release && prepared.captureId) {
        this.configurationLeases.set(prepared.captureId, release)
        retained = true
      }
      return prepared
    } finally {
      finishAdmission()
      if (release) this.reservationPreparations--
      if (!retained) release?.('abandoned')
    }
  }
  private async prepareOwned(
    method: string,
    value: unknown,
    context: Record<string, unknown> | undefined,
    finishAdmission: (threadId?: string) => void,
    records: Document['records'],
  ) {
    const creationRevision = method === 'thread/start' ? (await this.creationDefaults()).revision : undefined
    const originalThread = object(value).threadId
    const observationVersion = typeof originalThread === 'string'
      ? this.materialObservationVersions.get(originalThread) ?? 0
      : 0
    const params = this.preparation ? await this.preparation(method, object(value)) : object(value)
    if (method === 'thread/settings/update' && this.reviewProvider) {
      const threadId = typeof params.threadId === 'string' ? params.threadId : undefined
      const effective = threadId ? this.readSnapshot('local', threadId, records)?.effective : undefined
      const provider = params.modelProvider ?? context?.modelProvider ?? effective?.modelProvider
      const model = params.model ?? context?.model ?? effective?.model
      if ((provider === undefined || model === undefined) && context === undefined) {
        return { params, contextRequired: true }
      }
      if (provider !== this.reviewProvider) throw new Error('REVIEW_PROVIDER_SCOPE_MISMATCH')
      if (typeof model !== 'string' || this.reviewModels && !this.reviewModels.has(model)) {
        throw new Error('REVIEW_PARENT_MODEL_NOT_IN_CATALOG')
      }
      return { params }
    }
    if (!['thread/start', 'thread/resume', 'turn/start'].includes(method)) return { params }
    const threadId = typeof params.threadId === 'string' ? params.threadId : undefined
    const current = threadId === undefined ? undefined : this.readSnapshot('local', threadId, records)
    const persisted = threadId === undefined ? undefined : records[key('local', threadId)]
    const legacyNarrow = method === 'thread/resume' && persisted?.application === 'applied'
      && persisted.appliedRevision === persisted.revision && persisted.verifiedAppliedRevision !== persisted.revision
      && !persisted.nativeObservationUnknown
      && persisted.code !== 'NATIVE_EFFECT_UNCERTAIN'
      && legacyNarrowNativeResume(persisted.override ?? {}, params)
    if (
      !legacyNarrow && ['turn/start', 'thread/resume'].includes(method) && current?.nativeObservationUnknown
      && (current.application === 'saved' || current.application === 'submitted'
        || current.application === 'unknown' && current.verifiedAppliedRevision !== current.revision)
    ) {
      const override = current.override ?? {}
      const unknown = new Set(current.nativeObservationFields ?? [])
      if (
        (unknown.has('sandbox') && (override.execution !== undefined && override.execution !== 'inherit'
          || override.networkAccess !== undefined))
        || (unknown.has('approvalPolicy') && override.approval !== undefined && override.approval !== 'inherit')
        || (unknown.has('workMode') && override.workMode !== undefined && override.workMode !== 'inherit')
      ) {
        throw new Error('EXECUTION_STATE_UNCONFIRMED')
      }
    }
    const defaults = method === 'thread/start' ? await this.defaults() : { revision: 0, settings: {} }
    const appliedOverride = ['turn/start', 'thread/resume'].includes(method) && current?.override
      && (legacyNarrow || current.application === 'applied'
        || current.application === 'unknown' && current.nativeObservationUnknown
          && current.verifiedAppliedRevision === current.revision)
    const storedSettings: ChatExecutionSettings = method === 'thread/start'
      ? defaults.settings
      : { ...(method === 'turn/start' ? current?.pendingCreation : {}), ...(appliedOverride ? {} : current?.override) }
    // A native settings observation may have been missed while the owner was
    // unavailable. Do not replay a stale saved effort over the native request:
    // its explicit effort wins, and an omitted effort keeps native inheritance.
    // Leave the record unconfirmed until a real native observation arrives.
    const effectiveStoredSettings: { -readonly [K in keyof ChatExecutionSettings]: ChatExecutionSettings[K] } = {
      ...storedSettings,
    }
    if (current?.nativeObservationUnknown && current.nativeObservationFields?.includes('reasoningEffort')) {
      delete effectiveStoredSettings.effort
    }
    const nativeOverride = appliedOverride
      ? nativeExplicitExecution(
        effectiveStoredSettings,
        params,
        threadId === undefined || current.nativeObservationUnknown
          ? undefined
          : this.observedNativeDimensions.get(threadId),
        current.effective,
        threadId !== undefined && this.observedNativeNamedProfiles.has(threadId),
      )
      : undefined
    const settings = nativeOverride?.remaining ?? effectiveStoredSettings
    let fields: Record<string, unknown>
    try {
      fields = method === 'turn/start'
        ? nativeExecutionTurn(settings, { ...current?.effective, ...context }, params)
        : nativeExecutionStart(settings)
    } catch (error) {
      const code = error instanceof Error ? error.message : 'EXECUTION_UNAVAILABLE'
      if (context === undefined && ['EXECUTION_CONTEXT_UNAVAILABLE', 'WORK_MODE_MODEL_UNAVAILABLE'].includes(code)) {
        return { params, contextRequired: true }
      }
      if (current) {
        await this.mutate(() => {
          const record = this.records.records[key('local', current.threadId)]!
          if (record.code !== 'NATIVE_EFFECT_UNCERTAIN') {
            record.application = 'restricted'
            record.code = error instanceof Error ? error.message : 'EXECUTION_UNAVAILABLE'
          }
        })
      }
      throw error
    }
    if (params.permissions !== undefined && params.permissions !== null) {
      if (current?.override && (fields.sandbox !== undefined || fields.sandboxPolicy !== undefined)) {
        throw new Error('EXECUTION_NAMED_PROFILE_CONFLICT')
      }
      delete fields.sandbox
      delete fields.sandboxPolicy
    }
    // A concrete native UI selection wins over a creation default; a saved chat override owns its next turn.
    const selected = Object.fromEntries(
      Object.entries(params).filter(([field, value]) => value !== null || !(field in fields)),
    )
    let prepared: Record<string, unknown> = ['turn/start', 'thread/resume'].includes(method)
        && current?.override !== undefined && !appliedOverride
      ? { ...params, ...fields }
      : {
        ...fields,
        ...selected,
        ...(fields.config ? { config: { ...object(fields.config), ...object(params.config) } } : {}),
      }
    if (this.finalizeConfiguration) prepared = await this.finalizeConfiguration(method, prepared)
    if (this.reviewProvider) {
      if (
        ['model', 'model_provider', 'model_providers', 'model_catalog_json', 'profile'].some(
          key => object(prepared.config)[key] !== undefined,
        )
      ) throw new Error('REVIEW_NATIVE_CONFIG_CONFLICT')
      const provider = prepared.modelProvider ?? context?.modelProvider ?? current?.effective?.modelProvider
      if (provider === undefined && method === 'thread/start') prepared.modelProvider = this.reviewProvider
      else if (provider === undefined && context === undefined) return { params, contextRequired: true }
      else if (provider !== this.reviewProvider) throw new Error('REVIEW_PROVIDER_SCOPE_MISMATCH')
      const model = object(object(prepared.collaborationMode).settings).model ?? prepared.model ?? context?.model
        ?? current?.effective?.model
      if (typeof model !== 'string') {
        if (method !== 'thread/start' && context === undefined) return { params, contextRequired: true }
        throw new Error('REVIEW_PARENT_MODEL_REQUIRED')
      }
      if (typeof model === 'string' && this.reviewModels && !this.reviewModels.has(model)) {
        throw new Error('REVIEW_PARENT_MODEL_NOT_IN_CATALOG')
      }
    }
    // Thread creation expresses the sandbox as a string, while turns use a
    // sandboxPolicy object. Capture the explicit native selection in either form;
    // otherwise a restricted profile default can leak into the first turn.
    const startSandbox = method === 'thread/start' ? prepared.sandbox : undefined
    const startExecution: ChatExecutionSettings['execution'] = startSandbox === 'danger-full-access'
      ? 'full-access'
      : startSandbox === 'workspace-write'
      ? 'workspace-write'
      : startSandbox === 'read-only'
      ? 'read-only'
      : undefined
    const startNetwork = method !== 'thread/start'
      ? undefined
      : startSandbox === 'danger-full-access'
      ? true
      : typeof object(prepared.config)['sandbox_workspace_write.network_access'] === 'boolean'
      ? object(prepared.config)['sandbox_workspace_write.network_access'] as boolean
      : undefined
    const capturedSettings = nativeOverride
      ? { ...nativeOverride.remaining, ...nativeOverride.values }
      : (method === 'turn/start' || method === 'thread/start') && !current?.override
      ? {
        ...settings,
        ...(startExecution === undefined ? {} : { execution: startExecution }),
        ...(startNetwork === undefined ? {} : { networkAccess: startNetwork }),
        ...observedExecutionSettings({
          sandbox: prepared.sandboxPolicy,
          approvalPolicy: prepared.approvalPolicy,
          reasoningEffort: object(object(prepared.collaborationMode).settings).reasoning_effort ?? prepared.effort
            ?? object(prepared.config).model_reasoning_effort,
          workMode: object(prepared.collaborationMode).mode,
        }),
      }
      : settings
    const captureId = randomUUID()
    finishAdmission(threadId)
    this.captures.set(captureId, {
      createdAt: Date.now(),
      method,
      ...(threadId ? { threadId } : {}),
      settings: capturedSettings,
      defaultsRevision: defaults.revision,
      ...(creationRevision === undefined ? {} : { creationRevision }),
      revision: current?.revision ?? 0,
      ...(current === undefined ? {} : { record: current }),
      observationVersion,
      params: prepared,
      ...(nativeOverride && nativeOverride.clear.length > 0
        ? { nativeOverride: { clear: nativeOverride.clear, values: nativeOverride.values } }
        : {}),
    })
    return { params: prepared, captureId }
  }
  async complete(captureId: string, accepted: boolean, value: unknown) {
    this.dispatchJournal.assertCanSettle(captureId, this.settlingCaptures.has(captureId))
    return await this.settlingCaptures.run(captureId, async () => {
      const release = this.configurationLeases.get(captureId)
      let outcome: 'accepted' | 'rejected' = accepted ? 'accepted' : 'rejected'
      const capture = this.captures.get(captureId)
      try {
        const creation = capture?.method === 'thread/start'
        const resultThread = object(object(value).thread).id
        await this.completeOwned(captureId, accepted, value)
        const identifiedThread = typeof resultThread === 'string' && identity(resultThread)
        await this.dispatchJournal.settleCompleted(captureId, creation, accepted, identifiedThread)
        this.captures.delete(captureId)
      } catch (error) {
        outcome = 'rejected'
        this.dispatchJournal.noteUncertain(captureId, capture?.threadId, this.unresolvedDispatchThreads)
        if (this.dispatchJournal.owns(captureId)) await this.dispatchJournal.uncertainCreation(captureId)
        throw error
      } finally {
        await this.unpinQueueDispatch(captureId)
        this.configurationLeases.delete(captureId)
        release?.(outcome)
      }
    })
  }
  async abandon(captureId: string) {
    this.dispatchJournal.assertCanSettle(captureId, this.settlingCaptures.has(captureId))
    return await this.settlingCaptures.run(captureId, async () => {
      await this.dispatchJournal.remove(captureId)
      this.captures.delete(captureId)
      await this.unpinQueueDispatch(captureId)
      const release = this.configurationLeases.get(captureId)
      this.configurationLeases.delete(captureId)
      release?.('abandoned')
    })
  }
  async uncertain(captureId: string) {
    return await this.settlingCaptures.run(captureId, async () => {
      const release = this.configurationLeases.get(captureId)
      try {
        await settleUncertainExecution({
          file: this.input.file,
          captureId,
          capture: this.captures.get(captureId),
          pinned: this.queueDispatchLeases.has(captureId),
          journal: this.dispatchJournal,
          onFailure: threadId =>
            this.dispatchJournal.noteUncertain(captureId, threadId, this.unresolvedDispatchThreads),
          persist: () => this.completeOwned(captureId, false, {}, true),
        })
        this.captures.delete(captureId)
      } finally {
        await this.unpinQueueDispatch(captureId)
        this.configurationLeases.delete(captureId)
        release?.('rejected')
      }
    })
  }
  /** Fence a queued dispatch against execution-setting changes through its native write. */
  async pinQueueDispatch(captureId: string) {
    return await this.captures.withPin(captureId, async () => {
      const deadline = performance.now() + 2_000
      do {
        const result = await this.pinQueueDispatchOwned(captureId)
        if (result !== 'retry-observation') return result
      } while (performance.now() < deadline)
      return false
    })
  }
  private async pinQueueDispatchOwned(captureId: string) {
    const capture = this.captures.get(captureId)
    const threadId = capture?.threadId
    if (capture?.method === 'thread/start') {
      if (this.queueDispatchLeases.has(captureId)) return true
      const unlock = await lockChatExecutionCreation(this.input.file)
      let retained = false
      try {
        const [defaults, creation] = await Promise.all([this.defaults(), this.creationDefaults()])
        if (
          this.captures.get(captureId) !== capture || defaults.revision !== capture.defaultsRevision
          || creation.revision !== capture.creationRevision
        ) return false
        await this.dispatchJournal.registerCreation(captureId)
        this.queueDispatchLeases.set(captureId, unlock)
        retained = true
        return true
      } finally {
        if (!retained) await unlock()
      }
    }
    if (!capture || !['turn/start', 'thread/resume'].includes(capture.method) || !threadId) return false
    const alreadyPinned = this.queueDispatchPins.get(threadId) === captureId
    // Never wait for an observation while holding the same thread lock.
    if (!alreadyPinned && !await this.observationFence.wait(threadId, 2_000)) return false
    const unlock = alreadyPinned ? undefined : await lockChatExecutionThread(this.input.file, 'local', threadId)
    let retained = false
    try {
      if (!await this.recoverDispatch(threadId)) return false
      this.unresolvedDispatchThreads.delete(threadId)
      const records = await this.snapshotFence.read(() => this.readDisk(), value => {
        this.records.records = value
      })
      if (
        this.captures.get(captureId) !== capture || this.queueDispatchPins.has(threadId) && !alreadyPinned
        || this.observationFence.hasPending(threadId)
        || this.unconfirmedObservations.has(threadId)
        || capture.record?.code === 'NATIVE_EFFECT_UNCERTAIN'
        || (this.materialObservationVersions.get(threadId) ?? 0) !== capture.observationVersion
        || !isDeepStrictEqual(this.readSnapshot('local', threadId, records), capture.record)
      ) return false
      if (!alreadyPinned) {
        await this.dispatchJournal.register(captureId, threadId)
        // An observation may have arrived while the durable intent was being
        // written. Drop the undispatched intent and retry after releasing the
        // thread lock; the next iteration will wait for the observation.
        if (this.observationFence.hasPending(threadId)) {
          await this.dispatchJournal.remove(captureId)
          return 'retry-observation' as const
        }
      }
      this.queueDispatchPins.set(threadId, captureId)
      if (unlock) this.queueDispatchLeases.set(captureId, unlock)
      retained = true
      return true
    } finally {
      if (!retained) await unlock?.()
    }
  }
  async unpinQueueDispatch(captureId: string) {
    for (const [threadId, owner] of this.queueDispatchPins) {
      if (owner === captureId) this.queueDispatchPins.delete(threadId)
    }
    await this.queueDispatchLeases.get(captureId)?.()
    this.queueDispatchLeases.delete(captureId)
  }
  private async completeOwned(captureId: string, accepted: boolean, value: unknown, uncertain = false) {
    const capture = this.captures.get(captureId)
    if (!capture) return
    const result = object(value), thread = object(result.thread)
    const threadId = typeof thread.id === 'string' ? thread.id : capture.threadId
    if (!threadId || !identity(threadId)) return
    await this.mutate(() => {
      const id = key('local', threadId)
      const current = this.records.records[id]
      const record: ChatExecutionRecord = current
        ?? {
          hostId: 'local',
          threadId,
          capturedDefaults: capture.settings,
          defaultsRevision: capture.defaultsRevision,
          revision: 0,
          application: 'unknown',
        }
      // An uncertain effect is independent of a newer settings revision and
      // cannot be cleared by an unrelated acknowledgement or observation.
      if (uncertain) {
        record.application = 'unknown'
        record.code = 'NATIVE_EFFECT_UNCERTAIN'
        this.records.records[id] = record
        return
      }
      const unresolved = record.code === 'NATIVE_EFFECT_UNCERTAIN'
      // An old acknowledgement cannot apply a newer saved selection.
      if (current && current.revision !== capture.revision) return
      // A newer native observation owns the state; an older receipt must not
      // make an applied override pending again or replace that observation.
      if (
        capture.nativeOverride
        && (this.observationVersions.get(threadId) ?? 0) !== capture.observationVersion
        && !executionSettingsMatch(capture.settings, record.effective ?? {})
      ) {
        this.records.records[id] = record
        return
      }
      if (!accepted) {
        if (!unresolved && record.nativeObservationUnknown) {
          record.application = 'unknown'
          record.code = 'NATIVE_OBSERVATION_UNCONFIRMED'
        } else if (!unresolved) {
          record.application = 'restricted'
          record.code = 'NATIVE_EXECUTION_REJECTED'
        }
      } else {
        if (capture.nativeOverride && record.override) {
          const override: Record<string, unknown> = { ...record.override }
          for (const field of capture.nativeOverride.clear) delete override[field]
          Object.assign(override, capture.nativeOverride.values)
          record.override = override as ChatExecutionSettings
        }
        const effective = { ...record.effective }
        const fresh: Record<string, unknown> = {}
        for (
          const field of [
            'approvalPolicy',
            'approvalsReviewer',
            'sandbox',
            'cwd',
            'model',
            'modelProvider',
            'reasoningEffort',
            'activePermissionProfile',
            'serviceTier',
          ]
        ) {
          if (result[field] !== undefined) fresh[field] = effective[field] = result[field]
          else if (thread[field] !== undefined) fresh[field] = effective[field] = thread[field]
        }
        if (capture.method === 'turn/start' && typeof object(result.turn).id === 'string') {
          record.turnId = String(object(result.turn).id)
        }
        if (object(result.collaborationMode).mode) {
          fresh.workMode = effective.workMode = object(result.collaborationMode).mode
        }
        record.effective = effective
        if (capture.method === 'thread/start') {
          record.capturedDefaults = { ...capture.settings, ...observedExecutionSettings(effective) }
          record.pendingCreation = {
            ...(capture.settings.workMode === undefined || capture.settings.workMode === 'inherit'
              ? {}
              : { workMode: capture.settings.workMode }),
            ...(capture.settings.networkAccess === undefined
                || executionSettingsMatch({ networkAccess: capture.settings.networkAccess }, effective)
              ? {}
              : { networkAccess: capture.settings.networkAccess }),
          }
        } else if (capture.method === 'turn/start') {
          // Native selections made for the first turn supersede captured defaults. Defaults never become a sticky override.
          if (!record.override && record.pendingCreation) {
            const mode = object(capture.params.collaborationMode).mode
            if (mode === 'default' || mode === 'plan') {
              record.capturedDefaults = { ...record.capturedDefaults, workMode: mode }
            }
          }
          delete record.pendingCreation
        }
        const requested = capture.method === 'thread/start'
          ? { ...record.capturedDefaults, ...record.pendingCreation }
          : capture.settings
        record.submittedSettings = requested
        if (!unresolved && record.nativeObservationUnknown) {
          record.application = 'unknown'
          record.code = 'NATIVE_OBSERVATION_UNCONFIRMED'
        } else if (!unresolved) {
          // A receipt cannot borrow missing dimensions from an older display snapshot.
          record.application = executionSettingsMatch(requested, fresh) ? 'applied' : 'submitted'
          if (record.application === 'applied') {
            record.appliedRevision = capture.revision
            if (hasExecutionTarget(requested)) record.verifiedAppliedRevision = capture.revision
          } else {
            if (record.appliedRevision === capture.revision) delete record.appliedRevision
            if (record.verifiedAppliedRevision === capture.revision) delete record.verifiedAppliedRevision
          }
          delete record.code
        }
      }
      this.records.records[id] = record
    })
  }
  /** Invalidate an offline observation without treating its potentially stale value as the current setting. */
  async invalidateObservation(threadId: string, value: unknown) {
    if (!identity(threadId)) return
    const native = object(value)
    const fields: NonNullable<ChatExecutionRecord['nativeObservationFields']> = []
    if (native.sandboxPolicy != null || native.sandbox != null || native.activePermissionProfile != null) {
      fields.push('sandbox')
    }
    if (native.approvalPolicy != null) fields.push('approvalPolicy')
    if (native.effort != null || native.reasoningEffort != null) fields.push('reasoningEffort')
    if (object(native.collaborationMode).mode != null) fields.push('workMode')
    for (const field of ['model', 'modelProvider', 'cwd', 'serviceTier', 'approvalsReviewer'] as const) {
      if (native[field] !== undefined) fields.push(field)
    }
    if (!fields.length) return
    const unlock = await lockChatExecutionThread(this.input.file, 'local', threadId)
    try {
      await this.mutate(() => {
        const record = this.records.records[key('local', threadId)]
        if (!record) return
        record.nativeObservationUnknown = true
        record.nativeObservationFields = [...new Set([...(record.nativeObservationFields ?? []), ...fields])]
        const effective = { ...record.effective }
        if (native.sandboxPolicy != null || native.sandbox != null || native.activePermissionProfile != null) {
          delete effective.sandbox
          delete effective.activePermissionProfile
        }
        if (native.approvalPolicy != null) delete effective.approvalPolicy
        if (native.effort != null || native.reasoningEffort != null) delete effective.reasoningEffort
        if (object(native.collaborationMode).mode != null) delete effective.workMode
        for (const field of ['model', 'modelProvider', 'cwd', 'serviceTier', 'approvalsReviewer'] as const) {
          if (native[field] !== undefined) delete effective[field]
        }
        if (record.modelSelection && (native.model !== undefined || native.modelProvider !== undefined)) {
          record.modelSelection = { status: 'unknown' }
        }
        record.effective = effective
        if (record.application === 'applied') record.application = 'unknown'
        if (record.code !== 'NATIVE_EFFECT_UNCERTAIN') record.code = 'NATIVE_OBSERVATION_UNCONFIRMED'
      })
    } finally {
      await unlock()
    }
  }
  /** Native settings events are independent confirmation, including changes made in another window. */
  async observe(threadId: string, value: unknown) {
    if (!identity(threadId)) return
    const finish = this.observationFence.begin(threadId)
    let unchanged = false
    let success = false
    try {
      unchanged = await this.observeOwned(threadId, value) === true
      success = true
    } finally {
      if (!unchanged) {
        this.materialObservationVersions.set(threadId, (this.materialObservationVersions.get(threadId) ?? 0) + 1)
      }
      finish(success)
    }
  }
  private async observeOwned(threadId: string, value: unknown): Promise<boolean | undefined> {
    const observation = (this.observationVersions.get(threadId) ?? 0) + 1
    this.observationVersions.set(threadId, observation)
    let configurationFailed = false
    let configurationError: unknown
    try {
      await this.configurationObservation?.(threadId, value)
    } catch (error) {
      configurationFailed = true
      configurationError = error
    }
    if (this.observationVersions.get(threadId) !== observation) {
      if (configurationFailed) throw configurationError
      return
    }
    const version = (this.pendingObservations.get(threadId) ?? 0) + 1
    this.pendingObservations.set(threadId, version)
    this.unconfirmedObservations.add(threadId)
    const native = object(value)
    const confirmation: Record<string, unknown> = {
      ...native,
      ...(native.sandboxPolicy === undefined ? {} : { sandbox: native.sandboxPolicy }),
      ...(native.effort === undefined ? {} : { reasoningEffort: native.effort }),
      ...(object(native.collaborationMode).mode ? { workMode: object(native.collaborationMode).mode } : {}),
    }
    const unlock = await lockChatExecutionThread(this.input.file, 'local', threadId)
    try {
      let unchanged = false
      await this.mutate(() => {
        if (this.observationVersions.get(threadId) !== observation) return
        const record = this.records.records[key('local', threadId)]
        if (!record) return
        const before = structuredClone(record)
        const observedFields = new Set<NonNullable<ChatExecutionRecord['nativeObservationFields']>[number]>()
        if (native.sandboxPolicy != null || native.sandbox != null || native.activePermissionProfile != null) {
          observedFields.add('sandbox')
        }
        if (native.approvalPolicy != null) observedFields.add('approvalPolicy')
        if (native.effort != null || native.reasoningEffort != null) observedFields.add('reasoningEffort')
        if (object(native.collaborationMode).mode != null) observedFields.add('workMode')
        for (const field of ['model', 'modelProvider', 'cwd', 'serviceTier', 'approvalsReviewer'] as const) {
          if (native[field] !== undefined) observedFields.add(field)
        }
        if (record.nativeObservationFields) {
          const observedEffort = native.reasoningEffort ?? native.effort
          if (
            record.nativeObservationFields.includes('reasoningEffort') && record.override?.effort !== undefined
            && typeof observedEffort === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(observedEffort)
            && record.code !== 'NATIVE_EFFECT_UNCERTAIN'
          ) {
            // The authenticated native observation replaces the stale saved
            // effort; it must not be replayed on the following send.
            record.override = { ...record.override, effort: observedEffort }
          }
          record.nativeObservationFields = record.nativeObservationFields.filter(field => !observedFields.has(field))
          if (!record.nativeObservationFields.length) {
            delete record.nativeObservationFields
            delete record.nativeObservationUnknown
            if (record.code === 'NATIVE_OBSERVATION_UNCONFIRMED') delete record.code
          }
        }
        const effective = { ...record.effective }
        for (
          const field of [
            'model',
            'modelProvider',
            'cwd',
            'approvalPolicy',
            'approvalsReviewer',
            'activePermissionProfile',
            'serviceTier',
          ]
        ) {
          if (native[field] !== undefined) effective[field] = native[field]
        }
        if (native.sandboxPolicy !== undefined) effective.sandbox = native.sandboxPolicy
        if (native.sandbox !== undefined) effective.sandbox = native.sandbox
        if (native.effort !== undefined) effective.reasoningEffort = native.effort
        if (native.reasoningEffort !== undefined) effective.reasoningEffort = native.reasoningEffort
        if (object(native.collaborationMode).mode) effective.workMode = object(native.collaborationMode).mode
        record.effective = effective
        if (record.modelSelection && (native.model !== undefined || native.modelProvider !== undefined)) {
          if (typeof native.model === 'string' && typeof native.modelProvider === 'string') {
            record.modelSelection = { status: 'confirmed', providerId: native.modelProvider, model: native.model }
          } else if (
            record.modelSelection.status === 'confirmed' && (
              native.model !== undefined && native.model !== record.modelSelection.model
              || native.modelProvider !== undefined && native.modelProvider !== record.modelSelection.providerId
            )
          ) record.modelSelection = { status: 'unknown' }
        }
        if (!record.override) {
          record.capturedDefaults = { ...record.capturedDefaults, ...observedExecutionSettings(effective) }
        }
        if (
          record.application !== 'saved' && record.code !== 'NATIVE_EFFECT_UNCERTAIN'
          && !record.nativeObservationUnknown
          && executionSettingsMatch(
            record.submittedSettings ?? { ...record.pendingCreation, ...record.override },
            confirmation,
          )
        ) {
          record.application = 'applied'
          record.appliedRevision = record.revision
          if (hasExecutionTarget(record.submittedSettings ?? { ...record.pendingCreation, ...record.override })) {
            record.verifiedAppliedRevision = record.revision
          }
          delete record.code
        }
        // Only identical, execution-only observations are harmless. Unknown
        // fields and changes to model, provider, cwd or named profiles remain
        // material even when their display projection did not change.
        const safeFields = new Set(['sandboxPolicy', 'sandbox', 'approvalPolicy', 'effort', 'reasoningEffort'])
        unchanged = Object.keys(native).length > 0
          && Object.entries(native).every(([field, entry]) => entry === undefined || safeFields.has(field))
          && isDeepStrictEqual(before, record)
      })
      if (this.observationVersions.get(threadId) === observation && this.records.records[key('local', threadId)]) {
        const observed = this.observedNativeDimensions.get(threadId) ?? new Set<keyof ChatExecutionSettings>()
        if (native.sandboxPolicy != null || native.sandbox != null || native.activePermissionProfile != null) {
          observed.add('execution')
          observed.add('networkAccess')
          if (native.activePermissionProfile != null) this.observedNativeNamedProfiles.add(threadId)
          else this.observedNativeNamedProfiles.delete(threadId)
        }
        if (native.approvalPolicy != null) observed.add('approval')
        if (native.effort != null || native.reasoningEffort != null) observed.add('effort')
        if (object(native.collaborationMode).mode != null) observed.add('workMode')
        this.observedNativeDimensions.set(threadId, observed)
      }
      if (this.pendingObservations.get(threadId) === version) {
        this.pendingObservations.delete(threadId)
        this.unconfirmedObservations.delete(threadId)
      }
      if (configurationFailed) throw configurationError
      return unchanged
    } finally {
      await unlock()
    }
  }
  async close() {
    await this.tail
    await this.settlingCaptures.drain(
      this.captures.keys(),
      id => this.dispatchJournal.owns(id),
      id => this.uncertain(id),
    )
    this.queueDispatchPins.clear()
    for (const release of this.queueDispatchLeases.values()) await release()
    this.queueDispatchLeases.clear()
    this.observationVersions.clear()
    this.materialObservationVersions.clear()
    this.observedNativeDimensions.clear()
    this.observedNativeNamedProfiles.clear()
    this.captures.clear()
    for (const release of this.configurationLeases.values()) release('rejected')
    this.configurationLeases.clear()
  }
}
