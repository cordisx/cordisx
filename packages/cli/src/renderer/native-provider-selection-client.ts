import { recheckNativeReadOnlyRefresh, validNativeDraftStage } from './native-managed-submission-readback.js'
import { refreshNativeProviderProjection } from './native-provider-projection-readback.js'
import { nativePassThroughReadback, nativeSpecialPrecheckFailure } from './native-pass-through-readback.js'
import { resolveNativeLogicalChoice } from './native-provider-confirmation-types.js'
import { createNativeSelectionRetryPorts, retryNativeSelectionSynchronization } from './native-selection-retry.js'
import { createNativeManagedReadback } from './native-managed-submission-readback.js'
import { validNativeEditReadback } from './native-edit-readback.js'
import {
  type NativeSubmissionOrchestratorDescriptor,
  normalizeNativeSubmissionAction,
} from './adapter/native-submission-action-normalizer.js'
import type { ModelReasoningEffort } from '../model-reasoning-capabilities.js'
import { effectiveSendFailure } from './native-effective-send-grant.js'
import { preDispatchPrepareFailureCode } from './native-send-failure.js'
import { createNativeSubmissionRefusal } from './native-submission-refusal.js'
import { beginNativeProviderPrepareTrace, traceNativeQueueMetadata } from './native-send-diagnostics.js'
import {
  cancelNativeSubmissionQuietly,
  NativeProviderReadAdmission,
  type NativeSelectionOperation,
  sameNativePendingSelection as samePending,
  sameNativeSubmissionScope as sameScope,
  validNativeOperationToken as validToken,
} from './native-provider-read-admission.js'
import type {
  ConfirmationWaiter,
  LogicalChoice,
  NativeProviderSubmitConfirmation,
} from './native-provider-confirmation-types.js'
import { nativeQueuePayloadDigest, nativeQueueTextDigest } from './native-queue-payload.js'
import type { NativeQueueBindInput } from './native-queue-bind-prepare.js'
import { bindNativeQueueClient } from './native-queue-bind-client.js'
import type { QueueBindDiagnostic } from './native-send-diagnostics.js'
import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelection,
  NativeProviderSelectionCommandChannel,
  NativeProviderSelectionProjection,
  NativeSubmissionRejection,
  NativeSubmissionScope,
  NativeSubmitHookResult,
  PendingNativeProviderSelection,
} from './native-provider-selection-contracts.js'
export type { LogicalChain, NativeProviderSubmitConfirmation } from './native-provider-confirmation-types.js'
export type * from './native-provider-selection-contracts.js'
/** Mutable renderer projection only; all sensitive provider material remains in Node. */
export class NativeProviderSelectionClient {
  private readonly listeners = new Set<() => void>()
  private projection: NativeProviderSelectionProjection = Object.freeze({ available: false, revision: 0 })
  private waiter: ConfirmationWaiter | undefined
  private projectionGeneration = 0
  private lifetimeGeneration = 0
  private operationSequence = 0
  private admission: number | undefined
  private readonly readAdmission: NativeProviderReadAdmission
  private intentUnacknowledged = false
  private disposed = false
  private nextSend: NativeProviderSelectionProjection['nextSend']
  private nextSendActive = false
  private draftEditGeneration = 0
  private submittedEffort: ModelReasoningEffort | undefined
  private readonly unsynchronized = new Set<string>()
  private readonly selectionOperations = new Set<NativeSelectionOperation>()
  constructor(
    private readonly channel: NativeProviderSelectionCommandChannel,
    private readonly authority: (
      allowSubmitInertComposer?: boolean,
      allowQuestionControl?: boolean,
    ) => MutableNativeSubmitAuthority,
    private readonly rejected: (reason: NativeSubmissionRejection) => void,
    private readonly synchronizeEffective: (
      selection: NativeProviderSelection,
      reasoningEffort?: ModelReasoningEffort,
    ) => Promise<void>,
    private readonly createId: () => string = () => crypto.randomUUID(),
    private readonly pendingReasoning: (pending: PendingNativeProviderSelection) => ModelReasoningEffort | undefined =
      () => undefined,
    private readonly validateNextSend: (
      selection: NonNullable<NativeProviderSelectionProjection['nextSend']>,
    ) => Promise<boolean> = async () => true,
    private readonly ensureQuestionProjection?: () => Promise<void>,
  ) {
    this.readAdmission = new NativeProviderReadAdmission({
      authority: () => this.authority(true),
      projection: () => this.projection,
      operations: () => this.selectionOperations,
      generation: () => this.projectionGeneration,
      lifetime: () => this.lifetimeGeneration,
      scopeCurrent: (scope, lifetime) => this.scopeCurrent(scope, lifetime),
      unsynchronized: id => this.unsynchronized.has(id),
      intentUnacknowledged: () => this.intentUnacknowledged,
      hasNextSend: () => this.nextSend !== undefined,
      submit: descriptor => this.submitCurrent(descriptor),
      cancelToken: (scope, token) => this.cancelQuietly(scope, token),
      refuse: (reason, descriptor, visible) => this.deny(descriptor, reason, visible),
    })
  }
  snapshot = (): NativeProviderSelectionProjection => ({
    ...this.projection,
    ...(this.nextSend ? { nextSend: this.nextSend } : {}),
  })
  reserveDraftEdit = (): number => {
    this.cancelReadAdmission()
    return ++this.draftEditGeneration
  }
  cancelReadAdmission = (): void => this.readAdmission.cancel()
  stageNextSend(
    target: NonNullable<NativeProviderSelectionProjection['nextSend']>,
    generation = this.reserveDraftEdit(),
  ): boolean {
    if (
      !validNativeDraftStage(
        generation,
        this.draftEditGeneration,
        this.disposed,
        this.submissionActive(),
        this.intentUnacknowledged,
        this.projection,
      )
    ) return false
    this.nextSend = Object.freeze({ ...target })
    this.emit()
    return true
  }
  submissionActive = (): boolean => this.admission !== undefined || this.nextSendActive || this.readAdmission.preparing
  waitingForSubmitRead = (): boolean => this.readAdmission.active && !this.readAdmission.preparing
  synchronizationActive = (): boolean => {
    const threadId = this.authority().scope.threadId
    return threadId !== undefined && this.unsynchronized.has(threadId)
  }
  selectionActive = (): boolean => {
    const scope = this.authority().scope
    return [...this.selectionOperations].some(operation => sameScope(operation.scope, scope))
  }
  configurationActive = (): boolean =>
    this.selectionActive() || this.submissionActive() || this.synchronizationActive()
    || this.projection.pending !== undefined || this.projection.pendingProviderIntent !== undefined
  confirmation = (): NativeProviderSubmitConfirmation | undefined => this.waiter?.confirmation
  subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  reportContinuationFailure(): void {
    this.notice('submission-rejected')
  }
  beginBackgroundRead(scope: NativeSubmissionScope) {
    const generation = ++this.projectionGeneration
    return this.readAdmission.trackBackground(
      scope,
      (authority, ready) => this.refreshProjection(authority, generation, ready),
    )
  }
  refresh = (authority = this.authority(), ready?: () => void): Promise<void> =>
    this.refreshProjection(authority, ++this.projectionGeneration, ready)
  private refreshProjection(
    authority: MutableNativeSubmitAuthority,
    generation: number,
    ready?: () => void,
  ): Promise<void> {
    return refreshNativeProviderProjection(authority, generation, {
      disposed: () => this.disposed,
      generation: () => this.projectionGeneration,
      operations: this.selectionOperations,
      read: input => this.channel.selectionRead(input),
      current: (scope, generation, revision) => this.projectionCurrent(scope, generation, revision),
      replace: next => this.replace(next),
      submitting: () => this.submissionActive(),
      unsynchronized: this.unsynchronized,
      synchronize: (selection, effort) => this.synchronizeEffective(selection, effort),
      reject: reason => this.notice(reason),
      emit: () => this.emit(),
      projection: () => this.projection,
    }, ready)
  }
  async selectProviderIntent(providerId: string): Promise<'accepted' | 'unavailable'> {
    this.cancelReadAdmission()
    return this.changeProviderIntent(providerId)
  }
  async cancelProviderIntent(): Promise<'accepted' | 'unavailable'> {
    this.cancelReadAdmission()
    return this.changeProviderIntent()
  }
  private async changeProviderIntent(providerId?: string): Promise<'accepted' | 'unavailable'> {
    if (this.projection.pending?.blockedReason === 'provider-switch-reconciliation-required') {
      this.notice(this.projection.pending.blockedReason)
      return 'unavailable'
    }
    if (
      this.disposed || this.submissionActive()
      || [...this.selectionOperations].some(operation =>
        !operation.read && sameScope(operation.scope, this.authority().scope)
      )
    ) return 'unavailable'
    const call = providerId === undefined
      ? this.channel.selectionCancelProviderIntent
      : this.channel.selectionProviderIntent
    if (!call) return 'unavailable'
    const scope = this.authority().scope
    const operation = { scope }
    const generation = ++this.projectionGeneration
    const expectedRevision = this.projection.revision
    this.intentUnacknowledged = true
    this.draftEditGeneration++
    this.confirmSubmission(false)
    this.selectionOperations.add(operation)
    this.emit()
    try {
      const next = providerId === undefined
        ? await this.channel.selectionCancelProviderIntent!({ scope, expectedRevision })
        : await this.channel.selectionProviderIntent!({ scope, providerId, expectedRevision })
      if (!this.projectionCurrent(scope, generation, next.revision) || next.revision <= expectedRevision) {
        return 'unavailable'
      }
      if (
        providerId === undefined
          ? next.pendingProviderIntent !== undefined
          : next.pendingProviderIntent?.providerId !== providerId
      ) return 'unavailable'
      this.intentUnacknowledged = false
      this.nextSend = undefined
      this.replace(next)
      if (!next.available && this.authority().effective) void this.refresh()
      return 'accepted'
    } catch {
      return 'unavailable'
    } finally {
      this.selectionOperations.delete(operation)
      this.emit()
    }
  }
  async select(
    target: NativeProviderSelection,
    options: Readonly<{ source?: 'user' | 'preference'; expectedRevision?: number }> = {},
  ): Promise<'accepted' | 'unavailable'> {
    this.cancelReadAdmission()
    if (
      this.disposed || this.nextSendActive || this.readAdmission.preparing || this.selectionActive()
      || !this.projection.available
    ) return 'unavailable'
    if (this.projection.pendingProviderIntent) this.intentUnacknowledged = true
    this.confirmSubmission(false)
    const scope = this.authority().scope
    const operation = { scope }
    const expectedRevision = this.projection.revision
    const generation = ++this.projectionGeneration
    this.selectionOperations.add(operation)
    this.emit()
    try {
      const result = await this.channel.selectionSelect({ scope, ...target, expectedRevision, ...options })
      if (result.status === 'reject') {
        if (this.projectionCurrent(scope, generation, result.revision)) {
          this.intentUnacknowledged = false
          this.replace(result)
          this.notice(result.reason)
        }
        return 'unavailable'
      }
      if (!this.projectionCurrent(scope, generation, result.revision) || result.revision <= expectedRevision) {
        return 'unavailable'
      }
      const selected = result.pending ?? result.effective
      if (selected.providerId !== target.providerId || selected.model !== target.model) return 'unavailable'
      this.intentUnacknowledged = false
      this.nextSend = undefined
      this.draftEditGeneration++
      this.replace({
        available: true,
        revision: result.revision,
        effective: result.effective,
        ...(result.pending === undefined ? {} : { pending: result.pending }),
      })
      if (!this.projectionCurrent(scope, generation, result.revision)) return 'unavailable'
      if (scope.threadId !== undefined && result.pending === undefined) {
        this.unsynchronized.add(scope.threadId)
        try {
          await this.synchronizeEffective(result.effective)
          if (!this.projectionCurrent(scope, generation, result.revision)) return 'unavailable'
          this.unsynchronized.delete(scope.threadId)
        } catch {
          // The Host accepted this choice; tokenless pass-through remains fenced until synchronized.
          return this.projectionCurrent(scope, generation, result.revision) ? 'accepted' : 'unavailable'
        }
      }
      return 'accepted'
    } catch {
      return 'unavailable'
    } finally {
      this.selectionOperations.delete(operation)
      this.emit()
    }
  }
  confirmSubmission(confirmed: boolean): void {
    const waiter = this.waiter
    if (!waiter) return
    if (confirmed && waiter.confirmation.logical) return
    this.waiter = undefined
    this.emit()
    waiter.resolve(confirmed)
  }
  confirmLogicalSubmission(
    mode: 'linked' | 'fork' | undefined,
    remember?: 'conversation' | 'profile' | 'inherit',
    channelCode?: string,
  ): void {
    const choice = resolveNativeLogicalChoice(this.waiter, mode, remember, channelCode)
    if (!choice) return
    this.waiter = undefined
    this.emit()
    choice()
  }
  invalidateReadback(): void {
    this.projectionGeneration++
  }
  invalidateScope(): void {
    this.intentUnacknowledged = false
    this.nextSend = undefined
    this.draftEditGeneration++
    this.lifetimeGeneration++
    this.projectionGeneration++
    this.confirmSubmission(false)
    this.admission = undefined
    this.cancelReadAdmission()
    this.replace({ available: false, revision: 0 })
  }
  readonly submitHook = async (descriptor: NativeSubmissionOrchestratorDescriptor): Promise<NativeSubmitHookResult> => {
    if (this.nextSendActive || this.readAdmission.active) return this.deny(descriptor, 'CX-SEND-BUSY')
    if (this.intentUnacknowledged || this.projection.pendingProviderIntent !== undefined) {
      return this.deny(descriptor, 'CX-SEND-PROJECTION')
    }
    if (descriptor.questionReply === true) {
      if (this.disposed) return { allow: false }
      const before = this.authority(true, true)
      const lifetime = this.lifetimeGeneration
      if (!this.projection.available || this.readAdmission.hasScopeOperations(before.scope)) {
        const failure = await this.readAdmission.awaitQuestionProjection(
          before.scope,
          lifetime,
          () =>
            this.ensureQuestionProjection ? this.ensureQuestionProjection() : this.refresh(this.authority(true, true)),
        )
        if (failure) return this.deny(descriptor, failure, this.scopeCurrent(before.scope, lifetime))
      }
      return this.submitCurrent(descriptor)
    }
    if (!this.projection.available) {
      return this.deny(
        descriptor,
        this.authority().unavailableReason === 'config-read-timeout'
          ? 'CX-SEND-CONFIG-TIMEOUT'
          : 'CX-SEND-PROJECTION',
      )
    }
    if (descriptor.resumeInterrupted === true) {
      if (
        this.nextSend !== undefined || this.projection.pending !== undefined || !this.authority(true).idle
        || this.submissionActive()
      ) return { allow: false }
      return this.submitCurrent(descriptor)
    }
    const draft = this.nextSend
    if (!draft) return this.readAdmission.run(descriptor)
    const before = this.authority()
    const intent = normalizeNativeSubmissionAction({ operationId: this.createId(), operationGeneration: 0 }, descriptor)
    if (intent.intent !== 'ordinary-send') return this.submitCurrent(descriptor)
    const blocked = this.projection.pending
    if (
      blocked?.blockedReason && (blocked.blockedReason === 'provider-switch-reconciliation-required'
        || blocked.providerId === draft.providerId && blocked.model === draft.model)
    ) {
      return this.deny(descriptor, blocked.blockedReason)
    }
    if (!before.idle) return this.submitCurrent(descriptor)
    if (this.submissionActive()) return this.deny(descriptor, 'CX-SEND-BUSY')
    const lifetime = this.lifetimeGeneration
    const revision = this.projection.revision
    const current = () =>
      this.scopeCurrent(before.scope, lifetime) && this.authority().idle
      && this.nextSend === draft
    this.draftEditGeneration++
    this.nextSendActive = true
    this.emit()
    let stagedRevision: number | undefined
    let released = false
    let stagedPending = true
    let nativeModelChanged = false
    let stage: 'validate' | 'select' | 'sync' | 'submit' = 'validate'
    try {
      if (!await this.validateNextSend(draft)) return this.deny(descriptor, 'CX-SEND-MODEL', current())
      if (!current() || this.projection.revision !== revision) {
        return this.deny(descriptor, 'CX-SEND-PROJECTION', current())
      }
      stagedRevision = revision + 1
      stage = 'select'
      const selected = await this.channel.selectionSelect({
        scope: before.scope,
        providerId: draft.providerId,
        model: draft.model,
        mode: 'stage-send',
        expectedRevision: revision,
      })
      if (selected.status === 'reject') {
        if (current()) {
          this.projectionGeneration++
          this.replace(selected)
        }
        return this.deny(descriptor, selected.reason, current())
      }
      stagedRevision = selected.revision
      stagedPending = selected.pending !== undefined
      if (!current()) return this.deny(descriptor, 'CX-SEND-SCOPE', this.scopeCurrent(before.scope, lifetime))
      this.projectionGeneration++
      this.replace({
        available: true,
        revision: selected.revision,
        effective: selected.effective,
        ...(selected.pending ? { pending: selected.pending } : {}),
      })
      this.submittedEffort = draft.reasoningEffort
      if (selected.pending?.providerId === selected.effective.providerId) {
        stage = 'sync'
        nativeModelChanged = true
        if (before.scope.threadId) this.unsynchronized.add(before.scope.threadId)
        await this.synchronizeEffective(draft, draft.reasoningEffort)
        if (!current()) return this.deny(descriptor, 'CX-SEND-SCOPE', this.scopeCurrent(before.scope, lifetime))
        if (before.scope.threadId) this.unsynchronized.delete(before.scope.threadId)
      }
      stage = 'submit'
      const result = await this.submitCurrent(descriptor)
      if (!this.scopeCurrent(before.scope, lifetime)) return this.deny(descriptor, 'CX-SEND-SCOPE', false)
      if (
        result.allow
        || this.projection.revision > (stagedRevision ?? revision) && this.projection.pending === undefined
          && this.projection.effective?.providerId === draft.providerId
          && this.projection.effective.model === draft.model
      ) this.nextSend = undefined
      released = result.allow
      return result
    } catch (error) {
      const code = stage === 'sync'
        ? 'CX-SEND-SYNC'
        : stage === 'submit'
        ? 'CX-SEND-UNKNOWN'
        : preDispatchPrepareFailureCode(error)
      return this.deny(descriptor, code, this.scopeCurrent(before.scope, lifetime))
    } finally {
      if (
        !released && stagedPending && stagedRevision !== undefined
        && this.projection.pending?.blockedReason === undefined
        && (!this.scopeCurrent(before.scope, lifetime) || this.projection.pending !== undefined
          || this.projection.revision < stagedRevision)
      ) {
        try {
          const cleared = await this.channel.selectionDiscard({ scope: before.scope, expectedRevision: stagedRevision })
          if (this.scopeCurrent(before.scope, lifetime)) {
            this.projectionGeneration++
            this.replace(cleared)
          }
        } catch {
          this.deny(descriptor, 'CX-SEND-CONFIRM', this.scopeCurrent(before.scope, lifetime))
        }
        if (this.scopeCurrent(before.scope, lifetime)) await this.refresh()
      }
      if (!released && nativeModelChanged && before.effective && this.scopeCurrent(before.scope, lifetime)) {
        try {
          await this.synchronizeEffective(before.effective, before.reasoningEffort)
          if (this.scopeCurrent(before.scope, lifetime) && before.scope.threadId) {
            this.unsynchronized.delete(before.scope.threadId)
          }
        } catch {
          this.deny(descriptor, 'CX-SEND-SYNC', this.scopeCurrent(before.scope, lifetime))
        }
      }
      this.submittedEffort = undefined
      this.nextSendActive = false
      this.emit()
    }
  }
  private readonly submitCurrent = async (
    descriptor: NativeSubmissionOrchestratorDescriptor,
  ): Promise<NativeSubmitHookResult> => {
    if (this.disposed) return { allow: false }
    let before = this.authority(true, descriptor.questionReply === true)
    const lifetime = this.lifetimeGeneration
    const projectionGeneration = this.projectionGeneration
    const actionIntent =
      normalizeNativeSubmissionAction({ operationId: this.createId(), operationGeneration: 0 }, descriptor).intent
    const resume = actionIntent === 'resume-interrupted'
    const edit = descriptor.editTurnId !== undefined || descriptor.editLastUserTurn === true
    const special = resume || edit
    const idleSend = actionIntent === 'ordinary-send' || special
    const specialFailure = special
      ? nativeSpecialPrecheckFailure({ nextSend: this.nextSend, pending: this.projection.pending, idle: before.idle })
      : undefined
    if (specialFailure) return resume ? { allow: false } : this.deny(descriptor, specialFailure)
    const pending = this.projection.pending?.sendOnly && actionIntent !== 'ordinary-send'
      ? undefined
      : this.projection.pending
    if (pending?.blockedReason) return this.deny(descriptor, pending.blockedReason)
    if (this.selectionActive()) return this.deny(descriptor, 'CX-SEND-BUSY')
    const needsQueueProof = before.scope.threadId !== undefined && this.unsynchronized.has(before.scope.threadId)
      && pending === undefined && !before.idle && ['queue', 'steer'].includes(actionIntent)
    if (
      before.scope.threadId && this.unsynchronized.has(before.scope.threadId) && pending === undefined
      && !needsQueueProof && special
    ) {
      if (
        !idleSend || !before.idle || this.submissionActive()
        || !await this.retrySynchronization(before.scope)
        || !this.scopeCurrent(before.scope, lifetime) || projectionGeneration !== this.projectionGeneration
        || this.selectionActive()
      ) {
        this.notice('submission-rejected')
        return { allow: false }
      }
      before = this.authority(true, descriptor.questionReply === true)
    }
    if (pending !== undefined && this.admission !== undefined) return this.deny(descriptor, 'CX-SEND-BUSY')
    const sequence = ++this.operationSequence
    const normalized = normalizeNativeSubmissionAction(
      { operationId: this.createId(), operationGeneration: sequence },
      descriptor,
    )
    const reasoningEffort = (normalized.intent === 'ordinary-send' || edit)
      ? this.submittedEffort ?? (pending === undefined ? before.reasoningEffort : this.pendingReasoning(pending))
      : undefined
    const action = reasoningEffort === undefined ? normalized : { ...normalized, reasoningEffort }
    if (pending !== undefined && action.intent !== 'ordinary-send') {
      return this.deny(descriptor, 'unsupported-submission-intent')
    }
    if (
      special && before.scope.threadId !== undefined && pending === undefined
      && this.projection.effective !== undefined && before.effective !== undefined
      && (this.projection.effective.providerId !== before.effective.providerId
        || this.projection.effective.model !== before.effective.model)
    ) {
      this.notice('submission-rejected')
      void this.refresh()
      return { allow: false }
    }
    const revision = this.projection.revision
    const effectiveSend = pending === undefined && idleSend && before.idle
      && action.threadId === before.scope.threadId
      && (before.scope.threadId !== undefined || action.intent === 'ordinary-send' && !edit)
    if (effectiveSend && this.admission !== undefined) return this.deny(descriptor, 'CX-SEND-BUSY')
    const effectiveQueue = pending === undefined && ['queue', 'steer'].includes(action.intent)
      && before.scope.threadId !== undefined && action.threadId === before.scope.threadId
    if (pending !== undefined || effectiveSend) this.admission = sequence
    const rejected = (result: { reason: string; projection?: NativeProviderSelectionProjection }): void => {
      if (
        pending && (result.reason === 'provider-switch-unsupported'
          || result.reason === 'provider-switch-reconciliation-required')
        && this.scopeCurrent(before.scope, lifetime) && this.projectionGeneration === projectionGeneration
        && this.projection.revision === revision && samePending(this.projection.pending, pending)
      ) {
        const next = result.projection
        this.projectionGeneration++
        this.replace(
          next?.available && Number.isSafeInteger(next.revision) && next.revision >= revision
            && samePending(next.pending, pending) && next.pending?.blockedReason === result.reason
            && next.pending.sendOnly === pending.sendOnly
            && next.effective?.providerId === this.projection.effective?.providerId
            && next.effective?.model === this.projection.effective?.model
            ? next
            : { ...this.projection, pending: { ...pending, blockedReason: result.reason } },
        )
      }
      this.deny(descriptor, result.reason, this.scopeCurrent(before.scope, lifetime))
    }
    const recheckReadOnlyRefresh = () =>
      recheckNativeReadOnlyRefresh(before, revision, projectionGeneration, {
        selectionActive: () => this.selectionActive(),
        scopeCurrent: () => this.scopeCurrent(before.scope, lifetime),
        generation: () => this.projectionGeneration,
        read: input => this.channel.selectionRead(input),
        projection: () => this.projection,
      })
    let cancelId: string | undefined
    let logicalConfirmationInFlight = false
    let dispatchBoundaryReached = false
    try {
      if (['queue', 'steer'].includes(action.intent)) traceNativeQueueMetadata(descriptor)
      const queueTextDigest = ['queue', 'steer'].includes(action.intent)
        ? await nativeQueueTextDigest(descriptor.queueText)
        : undefined
      const queuePayloadDigest = ['queue', 'steer'].includes(action.intent)
        ? await nativeQueuePayloadDigest(
          descriptor.queueText,
          { prompt: descriptor.queueText },
          descriptor.queueMetadata,
        )
        : undefined
      const finishPrepareTrace = beginNativeProviderPrepareTrace(descriptor, before.scope.threadId, action.intent)
      let prepared: Awaited<ReturnType<typeof this.channel.submissionPrepare>>
      try {
        prepared = await this.channel.submissionPrepare({
          scope: before.scope,
          action,
          ...(finishPrepareTrace.requestRef ? { diagnosticRequestRef: finishPrepareTrace.requestRef } : {}),
          ...(queueTextDigest === undefined ? {} : { queueTextDigest }),
          ...(queuePayloadDigest === undefined ? {} : { queuePayloadDigest }),
        })
        finishPrepareTrace(prepared.status === 'reject' ? 'failed' : 'ready')
      } catch (error) {
        finishPrepareTrace('failed')
        throw error
      }
      if (
        prepared.status === 'allow-original' && pending === undefined && action.intent === 'ordinary-send' && !edit
      ) {
        cancelId = prepared.operationToken
        const live = this.authority(true, descriptor.questionReply === true)
        const failure = effectiveSendFailure({
          action,
          before,
          live,
          prepared,
          projection: this.projection,
          revision,
          ownsAdmission: this.admission === sequence,
          scopeCurrent: this.scopeCurrent(before.scope, lifetime),
          selectionActive: this.mutationActive(before.scope),
          intentUnacknowledged: this.intentUnacknowledged,
        })
        if (failure) return this.deny(descriptor, failure, this.scopeCurrent(before.scope, lifetime))
        cancelId = undefined
        return { allow: true, operationToken: prepared.operationToken }
      }
      if (prepared.status === 'pass-through') {
        return nativePassThroughReadback({
          special,
          idleSend,
          ownsAdmission: this.admission === sequence,
          needsQueueProof,
          before,
          live: this.authority(true, descriptor.questionReply === true),
          unsynchronized: before.scope.threadId !== undefined && this.unsynchronized.has(before.scope.threadId),
          scopeCurrent: this.scopeCurrent(before.scope, lifetime),
          projection: this.projection,
          revision,
          intentUnacknowledged: this.intentUnacknowledged,
          mutationActive: this.mutationActive(before.scope),
          intent: action.intent,
        }, (reason, visible) => this.deny(descriptor, reason, visible))
      }
      if (prepared.status === 'reject') {
        rejected(prepared)
        return { allow: false }
      }
      if (prepared.status === 'allow-queue') {
        cancelId = prepared.queueAdmission
        const verifiedGeneration = projectionGeneration === this.projectionGeneration
          ? projectionGeneration
          : await recheckReadOnlyRefresh()
        const live = this.authority(true, descriptor.questionReply === true)
        const effective = this.projection.effective
        const valid = effectiveQueue && prepared.kind === action.intent && this.admission === undefined
          && validToken(prepared.queueAdmission)
          && this.scopeCurrent(before.scope, lifetime) && action.threadId === live.scope.threadId
          && verifiedGeneration === this.projectionGeneration && this.projection.available
          && this.projection.revision === revision
          && (this.projection.pending === undefined || this.projection.pending.sendOnly)
          && this.projection.pendingProviderIntent === undefined && !this.intentUnacknowledged
          && !this.selectionActive() && !this.mutationActive(before.scope)
          && this.unsynchronized.has(before.scope.threadId!) === needsQueueProof
          && effective !== undefined && before.effective?.providerId === effective.providerId
          && live.effective?.providerId === effective.providerId
          && live.reasoningEffort === before.reasoningEffort
          && live.serviceTier === before.serviceTier && live.nativeControlSignature === before.nativeControlSignature
          && (before.scope.composerId === undefined || before.nativeControlSignature !== undefined)
        if (!valid) return this.deny(descriptor, 'CX-SEND-ADMISSION')
        cancelId = undefined
        return { allow: true, queueAdmission: prepared.queueAdmission, queueKind: prepared.kind }
      }
      if (
        descriptor.editTurnId !== undefined && prepared.status === 'allow-original' && pending === undefined
        && prepared.continuation?.sourceThreadId === before.scope.threadId
      ) {
        cancelId = prepared.operationToken
        const verifiedGeneration = projectionGeneration === this.projectionGeneration
          ? projectionGeneration
          : await recheckReadOnlyRefresh()
        const live = this.authority(true)
        const destination = prepared.continuation!.threadId
        if (
          !validNativeEditReadback({
            token: prepared.operationToken,
            destination,
            effectiveSend,
            admission: this.admission,
            sequence,
            before,
            live,
            actionThread: action.threadId,
            scopeCurrent: this.scopeCurrent(before.scope, lifetime),
            verifiedGeneration,
            projectionGeneration: this.projectionGeneration,
            projection: this.projection,
            revision,
            intentUnacknowledged: this.intentUnacknowledged,
            selectionActive: this.selectionActive(),
            unsynchronized: this.unsynchronized.has(before.scope.threadId!),
          })
        ) return { allow: false }
        cancelId = undefined
        return {
          allow: true,
          operationToken: prepared.operationToken,
          continuation: prepared.continuation!,
          ...(action.reasoningEffort === undefined ? {} : { reasoningEffort: action.reasoningEffort }),
        }
      }
      if (resume && prepared.status === 'allow-original' && pending === undefined) {
        cancelId = prepared.operationToken
        const verifiedGeneration = projectionGeneration === this.projectionGeneration
          ? projectionGeneration
          : await recheckReadOnlyRefresh()
        const live = this.authority(true, descriptor.questionReply === true)
        const effective = this.projection.effective
        const valid = effectiveSend && this.admission === sequence && validToken(prepared.operationToken)
          && prepared.projection === undefined && prepared.continuation === undefined
          && this.scopeCurrent(before.scope, lifetime) && live.idle && action.threadId === live.scope.threadId
          && verifiedGeneration === this.projectionGeneration && this.projection.available
          && this.projection.revision === revision && this.projection.pending === undefined
          && this.projection.pendingProviderIntent === undefined && !this.intentUnacknowledged
          && !this.selectionActive() && !this.unsynchronized.has(before.scope.threadId!)
          && effective !== undefined && before.effective?.providerId === effective.providerId
          && before.effective.model === effective.model && live.effective?.providerId === effective.providerId
          && live.effective.model === effective.model && live.reasoningEffort === before.reasoningEffort
          && live.serviceTier === before.serviceTier && live.nativeControlSignature === before.nativeControlSignature
          && (before.scope.composerId === undefined || before.nativeControlSignature !== undefined)
        if (!valid) {
          this.notice('submission-rejected')
          return { allow: false }
        }
        cancelId = undefined
        return {
          allow: true,
          operationToken: prepared.operationToken,
          ...(action.reasoningEffort === undefined ? {} : { reasoningEffort: action.reasoningEffort }),
        }
      }
      if (resume && prepared.status !== 'allow-original') {
        if ('operationToken' in prepared) cancelId = prepared.operationToken
        this.notice('submission-rejected')
        return { allow: false }
      }
      if (prepared.status === 'allow-logical-turn') {
        const valid = validToken(prepared.operationToken) && pending === undefined && action.intent === 'ordinary-send'
          && before.scope.threadId !== undefined && before.idle && this.scopeCurrent(before.scope, lifetime)
          && this.projection.available && this.projection.revision === revision && this.projection.pending === undefined
          && this.projection.pendingProviderIntent === undefined && !this.intentUnacknowledged
          && !this.mutationActive(before.scope)
        if (valid) return { allow: true, operationToken: prepared.operationToken }
        await this.cancelQuietly(before.scope, prepared.operationToken)
        return { allow: false }
      }
      if (prepared.status === 'confirm-logical') {
        cancelId = prepared.confirmationId
        if (
          !this.managedCurrent(before.scope, lifetime, sequence, revision, pending, action)
          || !before.scope.threadId || !pending || this.waiter || !this.channel.submissionConfirmLogical
        ) {
          return { allow: false }
        }
        const choice = await new Promise<boolean | LogicalChoice>(resolve => {
          this.waiter = {
            confirmation: {
              confirmationId: prepared.confirmationId,
              expectedSelectionRevision: prepared.expectedSelectionRevision,
              target: pending,
              threadId: before.scope.threadId!,
              logical: {
                recommended: prepared.recommended,
                forkAvailable: prepared.forkAvailable,
                linkedAvailable: prepared.linkedAvailable,
                ...(prepared.legacyFreshPreference ? { legacyFreshPreference: true } : {}),
                ...(prepared.channelBound ? { channelBound: true } : {}),
                ...(prepared.channelChallenge ? { channelChallenge: prepared.channelChallenge } : {}),
                ...(prepared.chain ? { chain: prepared.chain } : {}),
              },
            },
            resolve,
          }
          this.emit()
        })
        if (
          choice === false || choice === true
          || !this.managedCurrent(before.scope, lifetime, sequence, revision, pending, action)
        ) return { allow: false }
        logicalConfirmationInFlight = true
        const result = await this.channel.submissionConfirmLogical({
          scope: before.scope,
          confirmationId: prepared.confirmationId,
          expectedSelectionRevision: prepared.expectedSelectionRevision,
          mode: choice.mode,
          historyConsent: choice.mode === 'linked' ? 'on-demand' : 'inherit',
          ...(choice.remember ? { remember: choice.remember } : {}),
          ...(choice.channelCode ? { channelCode: choice.channelCode } : {}),
        })
        if (result.status === 'reject') {
          logicalConfirmationInFlight = false
          rejected(result)
          return { allow: false }
        }
        cancelId = result.operationToken
        if (
          !validToken(result.operationToken) || result.continuation.sourceThreadId !== before.scope.threadId
          || !result.continuation.threadId || result.continuation.threadId === before.scope.threadId
          || !this.managedCurrent(before.scope, lifetime, sequence, revision, pending, action)
        ) {
          rejected({ reason: 'provider-switch-reconciliation-required' })
          return { allow: false }
        }
        logicalConfirmationInFlight = false
        cancelId = undefined
        return {
          allow: true,
          operationToken: result.operationToken,
          continuation: result.continuation,
          ...(action.reasoningEffort === undefined ? {} : { reasoningEffort: action.reasoningEffort }),
        }
      }
      cancelId = prepared.status === 'confirm' ? prepared.confirmationId : prepared.operationToken
      if (!this.managedCurrent(before.scope, lifetime, sequence, revision, pending, action)) return { allow: false }
      let token: string
      let committed: NativeProviderSelectionProjection | undefined
      if (prepared.status === 'confirm') {
        if (before.scope.threadId === undefined || pending === undefined || this.waiter !== undefined) {
          return { allow: false }
        }
        const confirmed = await new Promise<boolean | LogicalChoice>(resolve => {
          this.waiter = {
            confirmation: {
              confirmationId: prepared.confirmationId,
              expectedSelectionRevision: prepared.expectedSelectionRevision,
              target: pending,
              threadId: before.scope.threadId!,
            },
            resolve,
          }
          this.emit()
        })
        if (confirmed !== true || !this.managedCurrent(before.scope, lifetime, sequence, revision, pending, action)) {
          return { allow: false }
        }
        dispatchBoundaryReached = true
        const result = await this.channel.submissionConfirm({
          scope: before.scope,
          confirmationId: prepared.confirmationId,
          expectedSelectionRevision: prepared.expectedSelectionRevision,
        })
        if (result.status === 'reject') {
          rejected(result)
          return { allow: false }
        }
        token = result.operationToken
        cancelId = token
        this.unsynchronized.add(before.scope.threadId)
        committed = result.projection
      } else {
        token = prepared.operationToken
        committed = prepared.projection
        if (committed && before.scope.threadId) this.unsynchronized.add(before.scope.threadId)
      }
      if (!validToken(token)) return this.deny(descriptor, 'CX-SEND-ADMISSION')
      if (!this.managedCurrent(before.scope, lifetime, sequence, revision, pending, action)) return { allow: false }
      if (prepared.status === 'allow-original' && prepared.continuation !== undefined) {
        const continuation = prepared.continuation
        if (
          pending === undefined || action.intent !== 'ordinary-send'
          || continuation.sourceThreadId !== before.scope.threadId
          || typeof continuation.threadId !== 'string' || continuation.threadId.length < 1
          || continuation.threadId.length > 512 || /[\0\r\n]/u.test(continuation.threadId)
          || continuation.threadId === continuation.sourceThreadId
        ) return { allow: false }
        cancelId = undefined
        return {
          allow: true,
          operationToken: prepared.operationToken,
          continuation,
          ...(action.reasoningEffort === undefined ? {} : { reasoningEffort: action.reasoningEffort }),
        }
      }
      if (committed !== undefined) {
        dispatchBoundaryReached = true
        const effective = committed.effective
        if (
          !committed.available || !Number.isSafeInteger(committed.revision) || committed.revision <= revision
          || committed.pending !== undefined || effective === undefined || effective.providerId !== pending?.providerId
          || effective.model !== pending?.model
        ) {
          return this.deny(descriptor, 'CX-SEND-PROJECTION', this.scopeCurrent(before.scope, lifetime))
        }
        this.projectionGeneration++
        this.replace({ available: true, revision: committed.revision, effective: { ...effective } })
        if (action.reasoningEffort === undefined) await this.synchronizeEffective(effective)
        else await this.synchronizeEffective(effective, action.reasoningEffort)
        const live = this.authority()
        if (
          !this.scopeCurrent(before.scope, lifetime) || this.admission !== sequence || !live.idle
          || this.projection.revision !== committed.revision || this.projection.pending !== undefined
          || this.projection.effective?.providerId !== effective.providerId
          || this.projection.effective.model !== effective.model
        ) return { allow: false }
        this.unsynchronized.delete(before.scope.threadId!)
      } else if (prepared.status === 'confirm') {
        return this.deny(descriptor, 'CX-SEND-CONFIRM', this.scopeCurrent(before.scope, lifetime))
      }
      cancelId = undefined
      return {
        allow: true,
        operationToken: token,
        ...(action.reasoningEffort === undefined ? {} : { reasoningEffort: action.reasoningEffort }),
      }
    } catch (error) {
      if (logicalConfirmationInFlight) rejected({ reason: 'provider-switch-reconciliation-required' })
      else {
        const code = dispatchBoundaryReached ? 'CX-SEND-UNKNOWN' : preDispatchPrepareFailureCode(error)
        this.deny(descriptor, code, this.scopeCurrent(before.scope, lifetime))
      }
      return { allow: false }
    } finally {
      if (cancelId !== undefined) await this.cancelQuietly(before.scope, cancelId)
      if (this.admission === sequence) {
        this.admission = undefined
        this.emit()
      }
    }
  }
  readonly bindQueue = (
    input: Readonly<NativeQueueBindInput>,
    step?: QueueBindDiagnostic,
  ): Promise<string | undefined> =>
    bindNativeQueueClient(input, {
      authority: () => this.authority(true),
      lifetime: this.lifetimeGeneration,
      disposed: this.disposed,
      channel: this.channel,
      projection: this.projection,
      intentUnacknowledged: this.intentUnacknowledged,
      scopeCurrent: (scope, lifetime) => this.scopeCurrent(scope, lifetime),
    }, step)
  dispose(): void {
    if (this.disposed) return
    this.invalidateScope()
    this.disposed = true
    this.listeners.clear()
  }
  private retrySynchronization = (scope: NativeSubmissionScope): Promise<boolean> =>
    retryNativeSelectionSynchronization(scope, this.retryPorts())
  private retryPorts = createNativeSelectionRetryPorts(
    () => this.projection,
    () => this.projectionGeneration,
    () => this.selectionOperations,
    () => this.emit(),
    () => this.authority().idle,
    selection => this.synchronizeEffective(selection),
    (scope, generation, revision) => this.projectionCurrent(scope, generation, revision),
    threadId => this.unsynchronized.delete(threadId),
  )

  private projectionCurrent(scope: NativeSubmissionScope, generation: number, revision: number): boolean {
    return !this.disposed && generation === this.projectionGeneration && sameScope(scope, this.authority().scope)
      && Number.isSafeInteger(revision) && revision >= this.projection.revision
  }

  private mutationActive(scope: NativeSubmissionScope): boolean {
    return [...this.selectionOperations].some(operation => !operation.read && sameScope(operation.scope, scope))
  }

  private scopeCurrent(scope: NativeSubmissionScope, lifetime: number): boolean {
    return !this.disposed && lifetime === this.lifetimeGeneration && sameScope(scope, this.authority().scope)
  }

  private managedCurrent = createNativeManagedReadback(
    () => this.authority(),
    (scope, lifetime) => this.scopeCurrent(scope, lifetime),
    () => this.admission,
    () => this.projection,
    () => this.intentUnacknowledged,
  )

  private cancelQuietly = (scope: NativeSubmissionScope, id: string): Promise<void> =>
    cancelNativeSubmissionQuietly(this.channel, scope, id)

  private readonly refusal = createNativeSubmissionRefusal(() => this.disposed, reason => this.rejected(reason))
  private deny = this.refusal.deny
  private notice = this.refusal.notice
  private replace(next: NativeProviderSelectionProjection): void {
    this.projection = Object.freeze(next)
    this.emit()
  }
  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}
