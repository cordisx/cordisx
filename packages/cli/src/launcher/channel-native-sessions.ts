import { channelModelSelectionView } from './channel-model-selection-view.js'
import { channelNativeExists, channelNativeLabel } from './channel-native-metadata.js'
import type { ChannelNativeReconciliationResult, ChannelNativeTurnResult } from './channel-native-result.js'
export type { ChannelNativeReconciliationResult, ChannelNativeTurnResult } from './channel-native-result.js'
import { channelDispatchFence, channelModelPriorityProbes } from './channel-model-preflight.js'
import { channelPersonaTask } from './channel-memory-personas.js'
import { channelUserMemoryAnalyzer } from './channel-user-memory-model.js'
import type { ChannelEventRef, ChannelUserInput } from '@cordisx/channel-runtime'
import { createHash, randomBytes } from 'node:crypto'
import {
  channelAcpImages,
  channelAttachmentTicket,
  consumeChannelAttachmentTicket,
} from './channel-inbound-resources.js'
import { channelLogicalTurnSource, channelPrincipalSource, signalChannelSource } from './channel-source-principal.js'
import { channelSteerObserved } from './channel-native-steer.js'
import { channelNativeContextOperations } from './channel-native-context-operations.js'
import { activeChannelGoalTurn, type GoalSource, steerChannelNativeGoal } from './channel-native-goal-turn.js'
import { codexThreadMetadata, codexTurn } from './agent-bridge-codex-history.js'
import { channelContinuationHistory } from './channel-continuation-history.js'
import { ChannelLogicalHandoffPermits } from './channel-logical-handoff-permits.js'
import { channelNativeIdle } from './channel-native-idle.js'
import type { ChannelReplyDefaults } from './channel-reply-routing.js'
import { channelNativeLivePrompt, channelNativeMessagePrompt } from './channel-native-message-prompt.js'
import { ChannelChatOrganization, channelChatTitle } from './channel-chat-organization.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import { configuredChannelApprovalOperation } from './channel-cli-approval.js'
import type { ChannelMessageContext } from './channel-message-context.js'
import {
  type ChatExecutionSettings,
  mergeChatExecutionSettings,
  nativeExecutionTurn,
} from '../chat-execution-settings.js'
import { isDeepStrictEqual } from 'node:util'
import { type ContinuationPolicy, ContinuationUsage } from './channel-continuation.js'
import type { ContinuationConfiguration } from './channel-continuation-config.js'
import {
  readChannelContinuationConfiguration,
  restoreChannelLogicalSource,
} from './channel-native-continuation-config.js'
import { ChannelLiveTurnControl } from './channel-live-turn-control.js'
import { logicalNativeHistoryPage } from './logical-continuation-native-page.js'
import type { LogicalSessionRef } from './logical-continuation-reader.js'
import type { LogicalContinuationEvidence, LogicalContinuationRequest } from './logical-continuation-control.js'
import type { ChannelNativeSourceFence } from './channel-native-source-fence.js'
import { channelLogicalJointSourceRoot, channelLogicalSourceSnapshot } from './channel-logical-source-snapshot.js'
import { createChannelLogicalDestination } from './channel-native-logical-destination.js'
import { type ChannelNativeSourceContext, startChannelNativeContinuation } from './channel-native-start-continuation.js'
import { channelNativeCreationSelection } from './channel-native-creation-selection.js'
import { ChannelNativeProviderRecovery } from './channel-native-provider-recovery.js'
import { dispatchChannelApproval } from './channel-native-approval-dispatch.js'
import { ChannelApprovalObservers } from './channel-approval-observers.js'
import { registerChannelExternalTaskAuthority } from './channel-external-platform.js'
import { channelAcpScopedToolAuthority, ChannelAcpSessions } from './channel-acp-sessions.js'
import { isChannelExternalSession } from './channel-external-records.js'
import {
  channelExternalCreationSelection,
  channelExternalDispatchSelection,
  channelExternalSessionLabel,
  channelExternalStartSelection,
  channelExternalTaskSelection,
} from './channel-external-dispatch-selection.js'
import { channelRuntimeHandoffPrompt, channelRuntimeHandoffSetup } from './channel-runtime-handoff-project.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'
import { channelExternalCatalog } from './channel-external-catalog.js'
import {
  channelConfigurationRevision,
  channelExternalExecutionPermitted,
  validateChannelTaskConfiguration,
} from './channel-external-project.js'
import { channelNativeCompletion, channelNativeReconciliation } from './channel-native-completion.js'
import { channelExternalPromptFence, selectChannelExternalSession } from './channel-external-authority.js'
import { channelExternalPriorityEvidence } from './channel-external-connectivity.js'
import {
  type ChannelRuntimeSwitchPreparation,
  prepareChannelRuntimeDestination,
} from './channel-runtime-switch-prepare.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
/** Uses the launch's authenticated native backend and existing provider/credential preparation. */
export class ChannelNativeSessions {
  readonly providerRecovery: ChannelNativeProviderRecovery
  private external?: ChannelAcpSessions
  private readonly approvalObservers = new ChannelApprovalObservers(listener =>
    this.input.subscribeApprovals?.(listener)
  )
  private externalStore?: ChannelConversationStore
  attachChannelStore(store: ChannelConversationStore): void {
    if (!this.input.external || this.externalStore === store) return
    if (this.externalStore) throw new Error('CHANNEL_STORE_ALREADY_ATTACHED')
    this.externalStore = store
    this.external = new ChannelAcpSessions({
      store,
      ...this.input.external,
      ...channelAcpScopedToolAuthority(this.input.external, this.sources),
      onDispatch: (operation, session, turn) => this.observedDispatch(operation, session, turn),
      ...(this.input.report ? { report: this.input.report } : {}),
    })
    this.approvalObservers.attachExternal(listener => this.external!.approvals.subscribe(listener))
    registerChannelExternalTaskAuthority(this, { sessions: this.external, store, input: this.input })
  }
  close(): Promise<void> {
    return this.approvalObservers.close(() => this.external?.close())
  }
  readonly logicalHandoffPermits = new ChannelLogicalHandoffPermits()
  private personaRegistry?: import('./channel-memory-personas.js').ChannelMemoryPersonas
  private readonly personaEpochs = new Map<string, string>()
  setPersonaRegistry(registry: import('./channel-memory-personas.js').ChannelMemoryPersonas): void {
    this.personaRegistry = registry
  }
  resetPersonaContext(threadId: string): void {
    this.personaEpochs.delete(threadId)
  }
  private readonly organization: ChannelChatOrganization
  private readonly continuationUsage = new ContinuationUsage()
  private readonly contextRedactions = new Map<string, Set<string>>()
  private readonly logicalContextRedactions = new Map<string, readonly string[]>()
  private readonly activeLogicalTurns = new Map<string, string>()
  private readonly completedLogicalTurns = new Map<string, string>()
  private readonly logicalTurnWaiters = new Map<string, Set<() => void>>()
  private readonly sources = new Map<string, ChannelNativeSourceContext>()
  constructor(private readonly input: ChannelNativeSessionsInput) {
    this.providerRecovery = new ChannelNativeProviderRecovery(input)
    this.organization = new ChannelChatOrganization(input)
    input.subscribeContinuationEvents?.((method, params) => {
      this.continuationUsage.notification(method, params)
      if (method === 'cordisx/connection/closed') {
        this.activeLogicalTurns.clear()
        this.completedLogicalTurns.clear()
        this.sources.clear()
        this.logicalContextRedactions.clear()
        for (const threadId of this.logicalTurnWaiters.keys()) signalChannelSource(this.logicalTurnWaiters, threadId)
        return
      }
      const notification = object(params), notificationTurn = object(notification.turn).id
      if (
        method === 'turn/started' && typeof notification.threadId === 'string' && typeof notificationTurn === 'string'
      ) {
        this.activeLogicalTurns.set(notification.threadId, notificationTurn)
        if (this.activeLogicalTurns.size > 512) {
          this.activeLogicalTurns.delete(this.activeLogicalTurns.keys().next().value!)
        }
        const candidates = [...this.sources.values()].filter(entry =>
          entry.threadId === notification.threadId && entry.turnId === undefined
        )
        if (candidates.length === 1) candidates[0]!.turnId = notificationTurn
      }
      if (method === 'thread/closed' && typeof notification.threadId === 'string') {
        this.activeLogicalTurns.delete(notification.threadId)
      }
      if (method === 'turn/completed') {
        const value = object(params), turnId = object(value.turn).id
        if (typeof value.threadId === 'string' && this.activeLogicalTurns.get(value.threadId) === turnId) {
          this.activeLogicalTurns.delete(value.threadId)
        }
        if (typeof value.threadId === 'string' && typeof turnId === 'string') {
          this.completedLogicalTurns.set(value.threadId, turnId)
          if (this.completedLogicalTurns.size > 512) {
            this.completedLogicalTurns.delete(this.completedLogicalTurns.keys().next().value!)
          }
          signalChannelSource(this.logicalTurnWaiters, value.threadId)
        }
        for (const [id, source] of this.sources) {
          if (
            typeof turnId === 'string' && source.threadId === value.threadId
            && source.confirmedTurn === turnId
          ) this.sources.delete(id)
        }
      }
    })
  }
  continuationEligible(threadId: string, policy: ContinuationPolicy) {
    return this.continuationUsage.eligible(threadId, policy)
  }
  supportsLogicalFork() {
    return this.input.nativeVersion === 'codex-cli 0.171.0-alpha.13'
      || this.input.nativeVersion === 'codex-cli 0.172.0' && this.input.crossProviderForkReady !== undefined
  }
  async supportsCrossProviderFork(target: { providerId: string; model: string }) {
    return this.input.nativeVersion === 'codex-cli 0.172.0'
      && await this.input.crossProviderForkReady?.(target) === true
  }
  supportsLogicalHandoff() {
    return this.input.logicalHandoffWriteGuardReady?.() === true
  }
  get logicalMigrationLease() {
    return this.input.logicalMigrationLease
  }
  async logicalOwnerIdentity() {
    return await this.input.logicalOwnerIdentity?.()
  }
  /** Do not infer provenance from a missing field or from Host-only relations. */
  async logicalJointSourceRoot(source: LogicalSessionRef) {
    return channelLogicalJointSourceRoot(this.input, source)
  }
  async continuationConfiguration(
    threadId: string,
    allowActive = false,
  ): Promise<ContinuationConfiguration | undefined> {
    return await readChannelContinuationConfiguration(this.input, this, threadId, allowActive)
  }
  /** Reload only the same idle source and verify its provider and work mode. */
  async restoreLogicalSource(
    threadId: string,
    selection: import('./channel-task-config.js').ChannelTaskPatch,
    fence: ChannelNativeSourceFence,
  ): Promise<boolean> {
    return await restoreChannelLogicalSource(this.input, this, threadId, selection, fence)
  }
  async continuationTurnActive(threadId: string, turnId: string): Promise<boolean> {
    const thread = await codexThreadMetadata(this.input, threadId)
    if (thread?.id !== threadId || object(thread.status).type !== 'active') return false
    const turn = await codexTurn(this.input, threadId, turnId)
    return turn?.id === turnId && ['inProgress', 'running'].includes(String(turn.status))
  }
  async logicalTurnActive(threadId: string, turnId: string): Promise<boolean> {
    if (this.activeLogicalTurns.get(threadId) !== turnId) return false
    const thread = await codexThreadMetadata(this.input, threadId)
    return this.activeLogicalTurns.get(threadId) === turnId && thread?.id === threadId
      && object(thread.status).type === 'active'
  }
  /** Return an exact active goal turn only when native rollout evidence confirms its trigger. */
  activeGoalTurn = (threadId: string, previousTurn: string) => activeChannelGoalTurn(this.input, threadId, previousTurn)
  /** Caller must also hold the owner-side source fence while this runs and until commit. */
  async logicalSourceVersion(source: LogicalSessionRef): Promise<string | undefined> {
    const snapshot = await channelLogicalSourceSnapshot(this.input, source, threadId => this.idle(threadId))
    if (!snapshot) return undefined
    this.logicalContextRedactions.set(source.sessionId, snapshot.tokens)
    if (this.logicalContextRedactions.size > 128) {
      this.logicalContextRedactions.delete(this.logicalContextRedactions.keys().next().value!)
    }
    return snapshot.version
  }
  logicalContextTokens(sessionId: string) {
    return this.logicalContextRedactions.get(sessionId)
  }
  async createLogicalDestination(
    request: LogicalContinuationRequest,
    evidence: LogicalContinuationEvidence,
    fence?: ChannelNativeSourceFence,
    available?: (threadId: string) => boolean,
    nativeRequest?: typeof this.input.nativeRequest,
  ) {
    return createChannelLogicalDestination({
      input: this.input,
      request,
      evidence,
      ...(fence ? { fence } : {}),
      ...(available ? { available } : {}),
      ...(nativeRequest ? { nativeRequest } : {}),
      supportsCrossProviderFork: target => this.supportsCrossProviderFork(target),
    })
  }
  logicalHistoryPage(source: LogicalSessionRef, cursor?: string) {
    return logicalNativeHistoryPage(this.input, source, cursor)
  }
  async continuationHistory(threadId: string, options: { readonly limit?: number; readonly cursor?: unknown }) {
    return await channelContinuationHistory(
      this.input,
      threadId,
      options,
      this.contextRedactions.get(threadId) ?? new Set(),
    )
  }
  async startContinuation(
    operationId: string,
    brief: string,
    configuration: ContinuationConfiguration,
    source?: ChannelEventRef,
    preparation?: { token: string; sourceId: string },
  ): Promise<ChannelNativeTurnResult> {
    return startChannelNativeContinuation({
      input: this.input,
      sources: this.sources,
      operationId,
      brief,
      configuration,
      ...(this.personaRegistry ? { personaRegistry: this.personaRegistry } : {}),
      ...(source ? { source } : {}),
      ...(preparation ? { preparation } : {}),
      observedDispatch: (operation, session, turn) => this.observedDispatch(operation, session, turn),
    })
  }
  executionPreferences() {
    return this.input.execution
  }
  prepareRuntimeSwitch(args: ChannelRuntimeSwitchPreparation) {
    return prepareChannelRuntimeDestination(this, this.input, this.external, args)
  }
  contextObservations() {
    return this.input.contextObserver?.observations
  }
  async modelOperation(operation: string, input: unknown, beforeEffect?: () => Promise<boolean>) {
    const requested = object(input)
    const externalRecord = typeof requested.threadId === 'string' && isChannelExternalSession(requested.threadId)
      ? this.external?.record(requested.threadId)
      : undefined
    const runtime = requested.runtime ?? externalRecord?.runtime
    if (runtime === 'agy' || runtime === 'dsh' || runtime === 'claude-code') {
      if (operation !== 'list' || !this.input.external) {
        return { status: 'unavailable', code: 'EXTERNAL_RUNTIME_UNAVAILABLE' }
      }
      return await channelExternalCatalog(this.input, runtime, beforeEffect, () => this.externalStore)
    }
    if (runtime !== undefined && runtime !== 'codex') {
      return { status: 'unavailable', code: 'EXTERNAL_RUNTIME_UNAVAILABLE' }
    }
    const { runtime: _runtime, ...nativeInput } = requested
    const result = await this.input.models?.(operation, runtime === 'codex' ? nativeInput : input, beforeEffect)
      ?? { status: 'unavailable', code: 'MODEL_CATALOG_UNAVAILABLE' }
    if (operation !== 'list' || !this.input.configuration) return result
    const listed = object(result)
    if (!Array.isArray(listed.providers)) return result
    const native = await this.input.configuration.catalog()
    return {
      ...listed,
      providers: listed.providers.map(object).map(provider => {
        const metadata = native.find(row => row.providerId === provider.providerId)
        if (!metadata || !Array.isArray(provider.models)) return provider
        // Enrich admitted models only; the native Fast catalog does not grant another provider/model.
        const models: Record<string, unknown>[] = provider.models.map(object).map(model => {
          const capabilities = metadata.models.find(row => row.id === model.id)
          return {
            ...model,
            ...(capabilities?.supportsFastMode === undefined
              ? {}
              : { supportsFastMode: capabilities.supportsFastMode }),
          }
        })
        const defaultModelId = provider.defaultModelId
          ?? (models.some(model => model.id === metadata.defaultModelId) ? metadata.defaultModelId : undefined)
        return { ...provider, models, ...(defaultModelId === undefined ? {} : { defaultModelId }) }
      }),
    }
  }
  async idle(threadId: string, requireObservedIdle = false) {
    if (isChannelExternalSession(threadId)) return this.external?.idle(threadId) ?? false
    const thread = await channelNativeIdle(this.input, threadId)
    return thread !== undefined && (!requireObservedIdle || object(thread.status).type !== 'notLoaded')
  }
  async taskSelection(threadId: string): Promise<import('./channel-task-config.js').ChannelTaskPatch> {
    if (isChannelExternalSession(threadId)) {
      const session = this.external?.selection(threadId)
      if (!session) throw new Error('SESSION_NOT_FOUND')
      return channelExternalTaskSelection(session)
    }
    const metadata = await codexThreadMetadata(this.input, threadId)
    if (metadata?.id !== threadId) throw new Error('SESSION_NOT_FOUND')
    const live = await this.input.sourceConfiguration?.(threadId).catch(() => undefined)
    const record = this.input.execution?.read('local', threadId)
    const effective = record?.effective
    const { provider, model } = channelModelSelectionView(live, metadata, record)
    const coherentEffective = (record?.application === 'applied' || record?.modelSelection?.status === 'confirmed')
      && effective !== undefined && effective.modelProvider === provider
      && effective.model === model
    const effort = live?.reasoningEffort ?? metadata.reasoningEffort
      ?? (coherentEffective ? effective?.reasoningEffort : undefined)
    const configuration = this.input.configuration
      ? object(await this.input.configuration.call('project', { sessionId: threadId }))
      : {}
    if (this.input.configuration && configuration.status !== 'ok') {
      throw new Error(String(configuration.code ?? 'CHAT_CONFIGURATION_UNAVAILABLE'))
    }
    const configured = object(configuration.effective)
    const tier = live?.serviceTier !== undefined
      ? live.serviceTier
      : metadata.serviceTier !== undefined
      ? metadata.serviceTier
      : coherentEffective
      ? effective?.serviceTier
      : undefined
    return {
      ...(typeof provider === 'string' ? { providerId: provider } : {}),
      ...(typeof model === 'string' ? { model } : {}),
      ...(typeof effort === 'string' ? { effort } : {}),
      ...(typeof configured.fast === 'boolean'
        ? { fast: configured.fast }
        : tier === 'priority'
        ? { fast: true }
        : tier === null || tier === 'default'
        ? { fast: false }
        : {}),
      ...(typeof configured.projectId === 'string' ? { projectId: configured.projectId } : {}),
    }
  }
  async creationSelection(
    runtime?: import('./channel-task-config.js').ChannelTaskRuntime,
  ): Promise<import('./channel-task-config.js').ChannelTaskPatch> {
    if (runtime && runtime !== 'codex') {
      return channelExternalCreationSelection(runtime, () => this.modelOperation('list', { runtime }))
    }
    const defaults = (await this.input.execution?.creationDefaults())?.settings ?? {}
    return await channelNativeCreationSelection(defaults, this.input, () => this.modelOperation('list', {}))
  }
  readonly analyzeUserMemory = channelUserMemoryAnalyzer(() => this.input, () => this.modelOperation('list', {}))
  projects(caller?: string) {
    return this.input.configuration?.projects(caller) ?? Promise.reject(new Error('PROJECT_AUTHORITY_UNAVAILABLE'))
  }
  async validateTaskConfiguration(settings: import('./channel-task-config.js').ChannelTaskPatch, caller?: string) {
    await validateChannelTaskConfiguration({
      settings,
      available: !!this.external,
      configuration: this.input.configuration,
      caller,
    })
  }
  async configurationRevision(threadId: string) {
    return await channelConfigurationRevision(this.input.configuration, threadId)
  }
  async applyTaskSelection(
    threadId: string,
    settings: import('./channel-task-config.js').ChannelTaskPatch,
    beforeEffect?: (applied?: import('./channel-task-config.js').ChannelTaskPatch) => Promise<boolean>,
  ) {
    const externalSession = isChannelExternalSession(threadId) ? this.external?.record(threadId) : undefined
    if (isChannelExternalSession(threadId) && !externalSession) {
      return { status: 'rejected', reason: 'external-session-unavailable' }
    }
    const sourceRuntime = externalSession?.runtime ?? 'codex'
    if (settings.runtime && settings.runtime !== sourceRuntime) {
      return { status: 'rejected', reason: 'runtime-change-requires-new-session' }
    }
    if (externalSession) {
      return await selectChannelExternalSession({
        sessions: this.external!,
        store: this.externalStore!,
        session: externalSession,
        settings,
        preferences: this.input.execution,
        configuration: this.input.configuration,
        beforeEffect,
      })
    }
    if (!await this.idle(threadId)) return { status: 'rejected', reason: 'thread-not-idle' }
    const current = await this.taskSelection(threadId)
    const applied: import('./channel-task-config.js').ChannelTaskPatch = {}
    const revalidate = () => beforeEffect?.(applied) ?? Promise.resolve(true)
    let effected = false
    const configuration = this.input.configuration
    const applyConfiguration = async (operation: 'fast-set' | 'project-set', patch: Record<string, unknown>) => {
      if (!configuration) throw new Error('CHAT_CONFIGURATION_UNAVAILABLE')
      const read = object(
        await configuration.call(operation === 'fast-set' ? 'fast' : 'project', { sessionId: threadId }),
      )
      if (read.status !== 'ok') return read
      const result = object(
        await configuration.applyChannel(operation, {
          sessionId: threadId,
          expectedRevision: read.revision,
          ...patch,
        }, revalidate),
      )
      if (result.status !== 'applied') return result
      Object.assign(applied, patch)
      effected = true
      return undefined
    }
    // Clear Fast before a provider change so its old persisted tier cannot reject the resume.
    if (settings.fast === false && current.fast !== false) {
      const rejected = await applyConfiguration('fast-set', { fast: false })
      if (rejected) return rejected
    }
    if (settings.providerId !== current.providerId || settings.model !== current.model) {
      const result = object(
        await this.modelOperation('select', {
          threadId,
          providerId: settings.providerId,
          model: settings.model,
        }, revalidate),
      )
      if (result.status !== 'selected') return effected ? { status: 'reconciliation-required' } : result
      Object.assign(applied, { providerId: settings.providerId, model: settings.model })
      const selected = await this.taskSelection(threadId)
      if (selected.providerId !== settings.providerId || selected.model !== settings.model) {
        return { status: 'reconciliation-required' }
      }
      // Native provider selection can reset effort/tier. Fence later effects against that exact readback.
      if (selected.effort !== (applied.effort ?? current.effort)) Object.assign(applied, { effort: selected.effort })
      if (selected.fast !== (applied.fast ?? current.fast)) Object.assign(applied, { fast: selected.fast })
      effected = true
    }
    for (const [field, operation] of [['fast', 'fast-set'], ['projectId', 'project-set']] as const) {
      if (settings[field] === undefined || settings[field] === (applied[field] ?? current[field])) continue
      const rejected = await applyConfiguration(operation, { [field]: settings[field] })
      if (rejected) return effected ? { status: 'reconciliation-required' } : rejected
    }
    const observedEffort = Object.hasOwn(applied, 'effort') ? applied.effort : current.effort
    const effortChanged = settings.effort !== undefined && settings.effort !== observedEffort
    if (effortChanged) {
      if (!await revalidate()) return { status: 'reconciliation-required' }
      const preferences = this.input.execution
      if (!preferences) throw new Error('EXECUTION_SETTINGS_UNAVAILABLE')
      const record = preferences.read('local', threadId)
      const override = { ...record?.override }
      if (settings.effort === 'inherit') delete override.effort
      else override.effort = settings.effort
      await preferences.set('local', threadId, override, record?.revision ?? 0)
    }
    return {
      status: 'selected',
      application: !effortChanged || settings.effort === 'inherit' ? 'applied' : 'saved',
    }
  }
  approvalEvents(listener: (event: Record<string, unknown>) => void) {
    return this.approvalObservers.subscribe(listener)
  }
  answerApproval(input: Record<string, unknown>, source?: 'channel') {
    if (source && this.input.answerChannelApproval) return this.input.answerChannelApproval(input)
    const { respondApproval, onApprovalSource } = this.input
    return dispatchChannelApproval(input, source, this.external?.approvals, respondApproval, onApprovalSource)
  }
  cliApprovalOperation(command: unknown) {
    return configuredChannelApprovalOperation(command, this.input.cli)
  }
  observedDispatch(operationId: string, threadId: string, turnId?: string): void {
    const entry = this.sources.get(operationId)
      ?? [...this.sources.values()].find(candidate => candidate.nativeOperationId === operationId)
    if (!entry) return
    entry.threadId = threadId
    const tokens = this.contextRedactions.get(threadId) ?? new Set<string>()
    tokens.add(entry.token)
    if (tokens.size > 128) tokens.delete(tokens.values().next().value!)
    this.contextRedactions.set(threadId, tokens)
    if (this.contextRedactions.size > 512) this.contextRedactions.delete(this.contextRedactions.keys().next().value!)
    if (turnId) {
      entry.turnId = turnId
      entry.confirmedTurn = turnId
      if (this.completedLogicalTurns.get(threadId) === turnId) {
        for (const [id, candidate] of this.sources) if (candidate === entry) this.sources.delete(id)
      }
      signalChannelSource(this.logicalTurnWaiters, threadId)
    }
  }
  isPreparing(threadId: string): boolean {
    return [...this.sources.values()].some(entry => entry.preparing && entry.threadId === threadId)
  }
  isPreparationOperation(operationId: string): boolean {
    return this.sources.get(operationId)?.preparing === true
  }
  hasPreparation(): boolean {
    return [...this.sources.values()].some(entry => entry.preparing && (entry.preparationExpiresAt ?? 0) > Date.now())
  }
  async stopPreparation(operationId: string): Promise<boolean> {
    const entry = this.sources.get(operationId)
    if (!entry?.preparing || !entry.threadId || !entry.turnId) return false
    const state = await this.liveTurnControl().turnState(entry.threadId, entry.turnId)
    if (state === 'completed' || state === 'failed') {
      this.sources.delete(operationId)
      return true
    }
    if (state !== 'active') return false
    const result = await this.liveTurnControl().interruptExact(entry.threadId, entry.turnId)
    if (result === 'interrupted' || result === 'already-completed') {
      this.sources.delete(operationId)
      return true
    }
    return false
  }
  liveTurnControl(): ChannelLiveTurnControl {
    return new ChannelLiveTurnControl(this.input)
  }
  /** Restore and confirm the source settings before starting the separate business turn. */
  async startLiveBusiness(input: {
    operationId: string
    target: string
    source: ChannelEventRef
    sourceId: string
    configuration: ContinuationConfiguration
    delta: string
  }): Promise<ChannelNativeTurnResult> {
    const preferences = this.input.execution, config = input.configuration
    if (!preferences || !await this.idle(input.target) || preferences.read('local', input.target)?.override) {
      return { state: 'reconciliation-required', code: 'CONTINUATION_SETTINGS_UNAVAILABLE' }
    }
    const turnSettings = nativeExecutionTurn(config.execution, { ...config, model: config.model }, {})
    if (config.permissions) delete turnSettings.sandboxPolicy
    const settings = {
      ...turnSettings,
      model: config.model,
      cwd: config.cwd,
      serviceTier: config.serviceTier,
      approvalsReviewer: config.approvalsReviewer,
      ...(config.permissions ? { permissions: config.permissions } : {}),
    }
    try {
      await this.input.nativeRequest('thread/settings/update', { threadId: input.target, ...settings })
      let confirmed = false
      for (let attempt = 0; attempt < 50; attempt++) {
        await preferences.settled()
        if (preferences.read('local', input.target)?.override) break
        if (isDeepStrictEqual(await this.continuationConfiguration(input.target), config)) {
          confirmed = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      if (!confirmed || this.sources.has(input.operationId) || this.sources.size >= 128) {
        return { state: 'reconciliation-required', code: 'CONTINUATION_SETTINGS_UNAVAILABLE' }
      }
      const token = randomBytes(24).toString('hex')
      this.sources.set(input.operationId, { source: input.source, token, threadId: input.target })
      const liveCapsule =
        this.personaRegistry && await this.personaRegistry.taskConfigured(input.sourceId, input.source)
          ? await this.personaRegistry.bootstrap(input.sourceId, input.source, input.source.conversationId)
          : undefined
      if (liveCapsule && this.personaRegistry) await this.personaRegistry.inheritTask(input.sourceId, input.target)
      const prompt = channelNativeLivePrompt(input, liveCapsule, this.input.cli, token)
      const result = object(
        await this.input.nativeRequest('turn/start', {
          ...settings,
          threadId: input.target,
          input: [{ type: 'text', text: prompt, text_elements: [] }],
        }),
      )
      const turnId = object(result.turn).id
      if (typeof turnId !== 'string' || !turnId) return { state: 'reconciliation-required' }
      this.observedDispatch(input.operationId, input.target, turnId)
      return { state: 'running', sessionId: input.target, turnId }
    } catch {
      return { state: 'reconciliation-required', code: 'CONTINUATION_BUSINESS_UNCERTAIN' }
    }
  }
  sourceFor(threadId: string, turnId?: string): ChannelEventRef | undefined {
    const entries = [...this.sources.values()].filter(entry =>
      entry.threadId === threadId && (!turnId || !entry.turnId || entry.turnId === turnId)
    )
    return channelPrincipalSource(entries)
  }
  /** History access requires the turn id acknowledged for this exact Channel operation. */
  async sourceForLogicalTurn(threadId: string, turnId: string): Promise<ChannelEventRef | undefined> {
    return channelLogicalTurnSource(this.sources, this.activeLogicalTurns, this.logicalTurnWaiters, threadId, turnId)
  }
  contextFor(token: string) {
    return [...this.sources.values()].find(entry => entry.token === token)
  }
  label = async (sessionId: string) => {
    if (!isChannelExternalSession(sessionId)) return await channelNativeLabel(this.input, sessionId)
    return channelExternalSessionLabel(this.external?.record(sessionId)?.runtime)
  }
  exists = async (sessionId: string) =>
    isChannelExternalSession(sessionId)
      ? this.external?.record(sessionId)?.state === 'ready'
      : await channelNativeExists(this.input, sessionId)
  private contextOperations(goalSource?: GoalSource) {
    return channelNativeContextOperations({
      sources: this.sources,
      cli: this.input.cli,
      request: this.input.nativeRequest,
      sourceFor: (session, turn) =>
        goalSource && goalSource.session === session && goalSource.turn === turn
          ? goalSource.source
          : this.sourceFor(session, turn),
      observed: (id, session, turn) => this.observedDispatch(id, session, turn),
      ...(goalSource ? { beforeEffect: goalSource.beforeEffect } : {}),
    })
  }
  steer: import('./channel-native-steer.js').ChannelNativeSteer = (...args) =>
    isChannelExternalSession(args[2])
      ? Promise.resolve({ state: 'rejected', code: 'EXTERNAL_STEER_UNAVAILABLE' })
      : this.contextOperations().steer(...args)
  steerGoal = (
    ...args: Parameters<typeof steerChannelNativeGoal> extends [unknown, unknown, ...infer Rest] ? Rest : never
  ) => steerChannelNativeGoal(this.input, source => this.contextOperations(source), ...args)
  progressReminder = (...args: Parameters<ReturnType<typeof channelNativeContextOperations>['progress']>) =>
    this.contextOperations().progress(...args)
  steerObserved(operationId: string, sessionId: string, turnId: string) {
    if (isChannelExternalSession(sessionId)) return Promise.resolve(false)
    return channelSteerObserved(this.input.nativeRequest, operationId, sessionId, turnId)
  }
  get priorityPreflight() {
    return channelModelPriorityProbes(this.input).preflight
  }
  get priorityEvidence() {
    return channelModelPriorityProbes(this.input).evidence
  }
  get priorityExternalEvidence() {
    return channelExternalPriorityEvidence(this.input.external)
  }
  async start(
    operationId: string,
    message: ChannelUserInput,
    sessionId?: string,
    signal?: AbortSignal,
    reply?: ChannelReplyDefaults & { readonly enabled: boolean },
    context?: ChannelMessageContext,
    settings?: import('./channel-task-config.js').ChannelTaskPatch,
    creationOverrides?: ChatExecutionSettings,
    ...continuationOptions: [
      continuation?: {
        readonly operationId: string
        readonly brief: string
        readonly configuration: ContinuationConfiguration
      },
      logicalHistory?: boolean,
      logicalHandoff?: string,
      beforeDispatch?: () => Promise<boolean>,
    ]
  ): Promise<ChannelNativeTurnResult> {
    const [continuation, logicalHistory = false, logicalHandoff, beforeDispatch] = continuationOptions
    const selected = channelExternalDispatchSelection({
      ...(sessionId ? { sessionId } : {}),
      ...(sessionId && isChannelExternalSession(sessionId) ? { session: this.external?.record(sessionId) } : {}),
      ...(settings ? { settings } : {}),
      ...(creationOverrides ? { creationOverrides } : {}),
      hasExternal: !!this.external,
      hasContinuation: !!(continuation || logicalHistory || logicalHandoff),
    })
    if (selected.error) return { state: 'failed', code: selected.error }
    const external = selected.external, externalRuntime = selected.runtime
    if (signal?.aborted) return { state: 'failed', code: 'CANCELLED' }
    const bridge = external ? undefined : this.input.bridge()
    if (!external && !bridge) return { state: 'failed', code: 'NATIVE_BACKEND_UNAVAILABLE' }
    if (sessionId !== undefined && !external) {
      const metadata = await codexThreadMetadata(this.input, sessionId)
      if (metadata?.status && object(metadata.status).type === 'active') return { state: 'busy' }
    }
    const event = message.source.event
    const personaTask = channelPersonaTask(operationId, sessionId)
    const capsule = this.personaRegistry && await this.personaRegistry.taskConfigured(personaTask, event)
      ? await this.personaRegistry.bootstrap(personaTask, event, event.conversationId)
      : undefined
    const capsuleVersion = capsule
      ? `${capsule.personaId}:${capsule.revision}:${capsule.bindingRevision}:${JSON.stringify(capsule.style)}`
      : ''
    const includeCapsule = capsule && this.personaEpochs.get(personaTask) !== capsuleVersion
    if (this.sources.has(operationId) || this.sources.size >= 128) {
      return { state: 'reconciliation-required', code: 'CHANNEL_DISPATCH_CONTEXT_BUSY' }
    }
    this.sources.set(operationId, {
      source: event,
      token: randomBytes(24).toString('hex'),
      ...(sessionId ? { threadId: sessionId } : {}),
      ...(continuation ? { nativeOperationId: continuation.operationId } : {}),
    })
    const contextToken = this.sources.get(operationId)!.token
    const handoffMarker = logicalHandoff && sessionId
      ? this.logicalHandoffPermits.issue(operationId, sessionId)
      : undefined
    if (logicalHandoff && !handoffMarker) {
      this.sources.delete(operationId)
      return { state: 'reconciliation-required', code: 'HANDOFF_ASSOCIATION_UNAVAILABLE' }
    }
    const title = channelChatTitle(event)
    const prompt = channelNativeMessagePrompt({
      operationId,
      message,
      context,
      reply,
      contextToken,
      handoffMarker,
      logicalHandoff,
      logicalHistory,
      cli: this.input.cli,
      capsule: includeCapsule ? capsule : undefined,
      brief: continuation?.brief,
    })
    try {
      if (external && this.external && externalRuntime) {
        let base: import('./channel-task-config.js').ChannelTaskPatch
        try {
          base = await this.creationSelection(externalRuntime)
          await this.validateTaskConfiguration({ ...settings, runtime: externalRuntime })
        } catch {
          this.sources.delete(operationId)
          return { state: 'failed', code: 'EXTERNAL_SETTINGS_UNAVAILABLE' }
        }
        const providerId = settings?.providerId ?? base.providerId
        const model = settings?.model ?? (providerId === base.providerId ? base.model : undefined)
        if (!sessionId && (!providerId || !model)) {
          this.sources.delete(operationId)
          return { state: 'failed', code: 'SELECTION_REQUIRED' }
        }
        const setup = await channelRuntimeHandoffSetup({
          state: this.externalStore?.snapshot(),
          operationId,
          event,
          configuration: this.input.configuration,
          runtime: externalRuntime,
          providerId,
          model,
          projectId: settings?.projectId,
          session: sessionId ? this.external.record(sessionId) : undefined,
        })
        if ('code' in setup) {
          this.sources.delete(operationId)
          return { state: 'failed', code: setup.code }
        }
        const { project, hint: handoff, inherited: inheritedProject } = setup
        if (this.externalStore?.snapshot().taskConfig.externalRuntimePermissions !== 'runtime-managed') {
          this.sources.delete(operationId)
          return { state: 'failed', code: 'EXTERNAL_RUNTIME_CONSENT_REQUIRED' }
        }
        if (!await channelExternalExecutionPermitted(this.input.execution, creationOverrides)) {
          this.sources.delete(operationId)
          return { state: 'failed', code: 'EXTERNAL_EXECUTION_SETTINGS_UNAVAILABLE' }
        }
        let ticket: string | undefined
        try {
          ticket = await channelAttachmentTicket(message)
        } catch {
          this.sources.delete(operationId)
          return { state: 'failed', code: 'CHANNEL_ATTACHMENT_UNAVAILABLE' }
        }
        if (!await channelDispatchFence(beforeDispatch, ticket)) {
          this.sources.delete(operationId)
          return { state: 'busy' }
        }
        let attachments: ReturnType<typeof consumeChannelAttachmentTicket>
        try {
          attachments = consumeChannelAttachmentTicket(ticket)
        } catch {
          this.sources.delete(operationId)
          return { state: 'failed', code: 'CHANNEL_ATTACHMENT_UNAVAILABLE' }
        }
        let images: Awaited<ReturnType<typeof channelAcpImages>>
        try {
          images = await channelAcpImages(attachments.images)
        } catch {
          this.sources.delete(operationId)
          return { state: 'failed', code: 'CHANNEL_IMAGE_UNAVAILABLE' }
        }
        const result = await this.external.start({
          operationId,
          ...channelExternalStartSelection(sessionId, externalRuntime, providerId, model, settings),
          ...project,
          prompt: channelRuntimeHandoffPrompt(prompt, handoff, attachments.text),
          images,
          beforePrompt: channelExternalPromptFence(this.externalStore!, this.input, this.external, {
            operationId,
            event,
            sessionId,
            project,
            creationOverrides,
            beforeDispatch,
            ...(handoff ? { handoff, runtime: externalRuntime } : {}),
            ...(inheritedProject ? { inheritedProject, providerId, model } : {}),
          }),
          ...(signal ? { signal } : {}),
        })
        if (result.state === 'running' && result.sessionId && capsule && this.personaRegistry) {
          try {
            await this.personaRegistry.pinAlias(personaTask, result.sessionId, event)
          } catch {
            return { ...result, state: 'reconciliation-required', code: 'CHANNEL_PERSONA_ASSOCIATION_UNAVAILABLE' }
          }
          this.personaEpochs.set(result.sessionId, capsuleVersion)
        }
        if (result.state !== 'running') this.sources.delete(operationId)
        return result
      }
      const baseSelection = await this.creationSelection()
      const providerId = continuation?.configuration.providerId ?? settings?.providerId ?? baseSelection.providerId
      let model = continuation?.configuration.model ?? settings?.model
        ?? (settings?.providerId && settings.providerId !== baseSelection.providerId ? undefined : baseSelection.model)
      if (providerId && !model) {
        const catalog = object(await this.modelOperation('list', {})).providers
        const provider = Array.isArray(catalog)
          ? catalog.map(object).find(row => row.providerId === providerId)
          : undefined
        if (typeof provider?.defaultModelId === 'string') model = provider.defaultModelId
      }
      const execution = sessionId === undefined && !continuation
        ? mergeChatExecutionSettings(
          mergeChatExecutionSettings((await this.input.execution?.defaults())?.settings ?? {}, creationOverrides ?? {}),
          settings?.effort === undefined ? {} : { effort: settings.effort },
        )
        : undefined
      let fast = settings?.fast ?? baseSelection.fast
      if (sessionId === undefined && !continuation && fast === true) {
        const providers = object(await this.modelOperation('list', {})).providers
        const selected = Array.isArray(providers)
          ? providers.map(object).find(row => row.providerId === providerId)
          : undefined
        const supported = Array.isArray(selected?.models)
          && selected.models.map(object).some(row => row.id === model && row.supportsFastMode === true)
        if (!supported) {
          if (settings?.fast === true) throw new Error('FAST_NOT_SUPPORTED')
          fast = false
        }
      }
      if (sessionId === undefined && !continuation) {
        await this.validateTaskConfiguration({ ...settings, ...(fast === undefined ? {} : { fast }) })
      }
      if (signal?.aborted) {
        this.sources.delete(operationId)
        return { state: 'failed', code: 'CANCELLED' }
      }
      const attachmentTicket = await channelAttachmentTicket(message)
      if (!await channelDispatchFence(beforeDispatch, attachmentTicket)) {
        this.sources.delete(operationId)
        return { state: 'busy' }
      }
      const result = object(
        await bridge!.call('codex', sessionId === undefined ? 'start_session' : 'send_message', {
          operationId: continuation?.operationId ?? operationId,
          prompt,
          channelAttachmentTicket: attachmentTicket,
          ...(sessionId === undefined
            ? {
              cwd: continuation?.configuration.cwd ?? this.input.cwd,
              title,
              ...(providerId
                ? {
                  providerId: providerId,
                }
                : {}),
              ...(model
                ? { model: model }
                : {}),
              ...(settings?.projectId && !continuation ? { projectId: settings.projectId } : {}),
              ...(fast === undefined || continuation ? {} : { serviceTier: fast ? 'priority' : null }),
              ...(continuation
                ? {
                  execution: continuation.configuration.execution,
                  serviceTier: continuation.configuration.serviceTier,
                  approvalsReviewer: continuation.configuration.approvalsReviewer,
                  expectedContinuation: continuation.configuration,
                  ...(continuation.configuration.permissions
                    ? { permissions: continuation.configuration.permissions }
                    : {}),
                }
                : execution === undefined || !Object.keys(execution).length
                ? {}
                : { execution }),
            }
            : { sessionId }),
        }, signal),
      )
      const createdSession = typeof result.sessionId === 'string' ? result.sessionId : sessionId
      if (
        sessionId === undefined && createdSession && !['started', 'sent', 'running'].includes(String(result.status))
      ) {
        void this.organization.created(
          createdSession,
          title,
          this.input.sectionName ? this.input.sectionName() : '外部连接',
        )
          .catch(() => this.input.report?.('CHANNEL_CHAT_ORGANIZATION_UNAVAILABLE'))
      }
      const turnId = typeof result.turnId === 'string' ? result.turnId : undefined
      if (createdSession && turnId && ['started', 'sent', 'running'].includes(String(result.status))) {
        if (capsule && this.personaRegistry) {
          await this.personaRegistry.pinAlias(personaTask, createdSession, event)
          this.personaEpochs.set(createdSession, capsuleVersion)
        }
        this.observedDispatch(operationId, createdSession, turnId)
        if (sessionId === undefined) {
          void this.organization.created(
            createdSession,
            title,
            this.input.sectionName ? this.input.sectionName() : '外部连接',
          )
            .catch(() => this.input.report?.('CHANNEL_CHAT_ORGANIZATION_UNAVAILABLE'))
          void this.input.name?.(event).then(name =>
            this.organization.refineTitle(createdSession, channelChatTitle(event, name))
          )
            .catch(() => undefined)
        }
        return { state: 'running', sessionId: createdSession, turnId }
      }
      if (result.reason === 'session-busy') {
        this.sources.delete(operationId)
        return { state: 'busy' }
      }
      if (!createdSession) this.sources.delete(operationId)
      if (signal?.aborted && !createdSession) return { state: 'failed', code: 'CANCELLED' }
      return {
        state: createdSession ? 'reconciliation-required' : 'failed',
        ...(createdSession === undefined ? {} : { sessionId: createdSession }),
        ...(turnId === undefined ? {} : { turnId }),
        code: 'NATIVE_DISPATCH_REJECTED',
      }
    } catch {
      return {
        state: 'reconciliation-required',
        ...(sessionId === undefined ? {} : { sessionId }),
        code: 'NATIVE_EFFECT_UNCERTAIN',
      }
    } finally {
      this.logicalHandoffPermits.release(operationId)
    }
  }
  async reconcile(operationId: string): Promise<ChannelNativeReconciliationResult> {
    return channelNativeReconciliation(
      this.input,
      this.external,
      this.externalStore,
      operationId,
      (op, session, turn) => this.observedDispatch(op, session, turn),
    )
  }
  completion(sessionId: string, turnId: string, includeFinal = false, reaction = false) {
    return channelNativeCompletion(this.input, this.external, this.sources, sessionId, turnId, includeFinal, reaction)
  }
}
