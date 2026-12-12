import { nativeMainDocumentUrl } from '../native-main-document.js'
import { nativeSubmissionScope } from './native-submission-scope.js'
import {
  assertNativeHomeDraftSynchronization,
  nativeModelDraftSelection,
  validateOwnedNextSend,
} from './native-home-model-selection.js'
import { createNativeLogicalNavigation, nativeLogicalComposerConnected } from './native-logical-source-navigation.js'
import { nativeModelProviderPage, nativeModelProviderScope, readNativeEditTurn } from './native-model-provider-page.js'
import { nativeComposerSelectionProjection } from './native-composer-selection-projection.js'
import {
  currentNativeComposerThreadId as currentThreadId,
  locateNativeModelProviderMountSeat,
  locateNativeModelProviderSeat,
  locateNativeModelSelectionControl,
  locateNativeQuestionModelTrigger,
} from './adapter/native-model-provider-seat.js'
import {
  nativeModelProviderInteractionAllowed,
  nativeModelProviderObservedAttributes,
} from './adapter/native-model-provider-interaction.js'
import { NativeComposerRequestObserver } from './native-composer-request-observer.js'
import type { NativeComposerCreationHandoff } from './native-composer-creation-handoff.js'
import { normalizeNativeSubmissionAction } from './adapter/native-submission-action-normalizer.js'
import { nativeComposerContinuation, registerNativeComposerSubmission } from './native-composer-submission-router.js'
import { nativeLatestTurnParameters, NativeProviderTurnStatus } from './native-provider-turn-status.js'
import { NativeModelSource } from './adapter/native-model-list.js'
import type { ProviderSelectionSnapshot, ProviderSelectionTransport } from './model-provider-selector.js'
import {
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
  type NativeProviderSelectionOwner,
  type NativeSubmissionRejection,
  type NativeSubmissionScope,
  type PendingNativeProviderSelection,
} from './native-provider-selection-client.js'
import { type NativeMcpBridge, NativeMcpRequestClient } from './native-mcp-request-client.js'
import { primeNativeAppServerRpc } from './native-app-server-rpc.js'
import { type CatalogReasoningLookup, ComposerModelReasoning, PendingModelReasoning } from './native-model-reasoning.js'
import { stageEffortNextSend } from './native-next-send-selection.js'
import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'
import { NativeModelSelectionSynchronizer, synchronizeComposerModel } from './native-model-selection-synchronizer.js'
import { nativeProviderSelectionAuthority } from './native-provider-selection-authority.js'
import { applyNativeFastMode } from './native-model-fast-mode.js'
import { NativeSessionDisplayCache, nativeSessionDisplayPrefix } from './native-session-display-cache.js'
import { NativeSettingsReconciliation } from './native-settings-reconciliation.js'
import { nativeComposerConfigCache } from './native-composer-config-cache.js'
import { NativeComposerRefreshLifecycle } from './native-composer-refresh-lifecycle.js'
import { NativeSelectionMutationGate } from './native-selection-mutation-gate.js'
import {
  nativeComposerControlPatch,
  nativeComposerCreationDisplay,
  nativeComposerCreationSelection,
  nativeComposerSelectionPresentation,
  nativeSourceComposerConfiguration,
} from './native-composer-refresh.js'
import {
  type EffectiveSelection,
  errorMessage,
  NativeModelAssignments,
  nativeSubmissionServiceTier,
  patchNativeSelection,
  sameSnapshot,
  type SelectionPatch,
  type SelectionSnapshot,
} from './native-model-provider-state.js'
/** Host-private selection control using the launcher's verified native capability. */
export class CodexDesktopNativeModelProviderTransport implements ProviderSelectionTransport {
  private readonly listeners = new Set<() => void>()
  private readonly requestObserver: NativeComposerRequestObserver
  private readonly effectiveByThread = new Map<string, EffectiveSelection>()
  private readonly nativeModelAssignments = new NativeModelAssignments()
  private readonly displayCache: NativeSessionDisplayCache
  private nativeModelCatalogIdentity: string | undefined
  private readonly nativeModelSource = new NativeModelSource()
  private readonly requestClient: NativeMcpRequestClient
  private readonly configCache: ReturnType<typeof nativeComposerConfigCache>
  private providerNames = new Map<string, string>()
  private detachSubmission?: () => void
  private observer?: MutationObserver
  private disposed = false
  private selecting = false
  private readonly turn = new NativeProviderTurnStatus({
    disposed: () => this.disposed,
    composer: () => this.composer,
    scope: () => this.currentSubmissionScope(),
    navigation: () => this.navigationGeneration,
    current: (navigation, thread) => this.isCurrent(navigation, thread),
    read: threadId => this.requestClient.request('thread/read', { threadId, includeTurns: false }),
    readLatestTurn: threadId => this.requestClient.request('thread/turns/list', nativeLatestTurnParameters(threadId)),
    publish: () => this.publishPatch(),
    refreshSelection: () => this.selectionClient.refresh(),
    reconcileUnavailable: () =>
      this.suspendedAvailability !== undefined || this.hasActiveSubmission()
        ? Promise.resolve()
        : this.refreshLifecycle.reconcileWhileBusy(),
  })
  private readonly refreshLifecycle: NativeComposerRefreshLifecycle
  private readonly settingsReconciliation = new NativeSettingsReconciliation({
    invalidate: () => {
      this.configCache.invalidate()
      if (this.refreshLifecycle.suppressed()) this.selectionClient.invalidateReadback()
      this.refreshLifecycle.invalidate()
    },
    publish: patch => this.publishPatch(patch),
    ready: () =>
      !this.disposed && !this.selecting && !this.selectionClient.selectionActive()
      && !this.selectionClient.submissionActive(),
    reconcile: () => {
      if (currentThreadId(this.document, this.composer) === this.visibleThreadId) void this.refreshComposer()
    },
    matchesStorage: event =>
      event.key === null
      || event.key === nativeSessionDisplayPrefix + JSON.stringify([this.hostId, this.visibleThreadId ?? null]),
  })
  private navigationGeneration = 0
  private selectionGeneration = 0
  private readonly mutationGate = new NativeSelectionMutationGate({
    disposed: () => this.disposed,
    scope: () => this.currentSubmissionScope(),
    navigationGeneration: () => this.navigationGeneration,
    turnGeneration: () => this.turn.currentGeneration(),
    turnBusy: () => this.turn.busy,
    publish: () => this.publishPatch(),
    refuse: (reason, visible) => {
      if (visible && !this.disposed) this.publishPatch({ submissionError: reason })
    },
  })
  private visibleThreadId: string | undefined
  private visibleTrigger: HTMLElement | undefined
  private suspendedAvailability: boolean | undefined
  private readonly nativeSelection = new NativeModelSelectionSynchronizer()
  private readonly selectionClient: NativeProviderSelectionClient
  private submissionError: NativeSubmissionRejection | undefined
  private readonly pendingReasoning = new PendingModelReasoning()
  private readonly reasoning = new ComposerModelReasoning(this.pendingReasoning, () => ({
    navigation: this.navigationGeneration,
    effort: this.state.reasoningEffort,
    catalog: this.catalogReasoning,
  }))
  private state: SelectionSnapshot = Object.freeze({ available: false, busy: false })
  private readonly submissionAuthority = {
    snapshot: () => ({
      scope: this.currentSubmissionScope(),
      idle: this.state.available && !this.turn.busy,
    }),
  }
  private constructor(
    bridge: Required<NativeMcpBridge>,
    private readonly hostId: string,
    private readonly document: Document,
    private readonly nativeManagedModelRoutingAvailable: boolean,
    private readonly rendererOwner: NativeProviderSelectionOwner,
    private readonly commandChannel: NativeProviderSelectionCommandChannel,
    private readonly catalogReasoning: CatalogReasoningLookup,
    private readonly composer?: HTMLElement,
    private readonly composerId?: string,
    private readonly navigateContinuation?: (threadId: string) => void | Promise<void>,
    private readonly creationHandoff?: NativeComposerCreationHandoff,
  ) {
    let storage: Storage | undefined
    try {
      storage = document.defaultView?.localStorage
    } catch { /* optional storage */ }
    this.displayCache = new NativeSessionDisplayCache(storage)
    this.requestClient = new NativeMcpRequestClient(bridge, hostId)
    this.configCache = nativeComposerConfigCache(bridge, hostId)
    this.visibleThreadId = currentThreadId(document, this.composer)
    this.selectionClient = new NativeProviderSelectionClient(
      commandChannel,
      (allowSubmitInertComposer = false, allowQuestionControl = false) =>
        nativeProviderSelectionAuthority({
          scope: this.currentSubmissionScope(),
          state: this.state,
          turnBusy: this.turn.busy,
          control: this.modelControl(),
          visibleTrigger: this.visibleTrigger,
          composer: this.composer,
          allowSubmitInertComposer,
          allowQuestionControl,
        }),
      reason => this.publishPatch({ submissionError: reason }),
      async (selection, submittedEffort) => {
        const navigation = this.navigationGeneration
        const threadId = this.visibleThreadId
        const backgroundRefresh = this.refreshLifecycle.suppressedGeneration()
        if (!threadId) {
          this.assertCurrent(navigation, threadId)
          assertNativeHomeDraftSynchronization(
            { composer: this.composer, trigger: this.visibleTrigger },
            this.currentSubmissionScope().threadId,
            selection,
            this.selectionClient,
          )
          return
        }

        if (!this.refreshLifecycle.suppressed()) this.refreshLifecycle.invalidate()
        this.refreshLifecycle.clearRetry()
        const trigger = this.visibleTrigger
        const control = trigger?.isConnected ? locateNativeModelSelectionControl(trigger) : undefined
        if (!control) throw new Error('Native model control unavailable')
        const reasoning = this.reasoning.target(selection, control, submittedEffort)
        const effectiveEffort = reasoning.effort ?? (
          submittedEffort !== undefined && reasoning.efforts.length === 0
            && this.state.modelProvider === selection.providerId && control.model === selection.model
            && control.reasoningEfforts.includes(submittedEffort)
            ? submittedEffort
            : undefined
        )
        await this.nativeSelection.synchronize({
          scopeKey: JSON.stringify([navigation, threadId]),
          model: selection.model,
          effort: effectiveEffort,
          verifyEffort: submittedEffort !== undefined,
          readControl: () => {
            const liveTrigger = this.visibleTrigger
            return liveTrigger?.isConnected ? locateNativeModelSelectionControl(liveTrigger) : undefined
          },
          assertCurrent: () => {
            this.assertCurrent(navigation, threadId)
            if (backgroundRefresh !== undefined && !this.refreshLifecycle.isCurrent(backgroundRefresh, threadId)) {
              throw new Error('Native configuration changed during refresh')
            }
          },
        })
        this.confirmNativeModelAssignment(selection.providerId, selection.model)
        const selectedControl = this.modelControl()
        this.publishPatch({
          modelProvider: selection.providerId,
          model: selection.model,
          reasoningEffort: reasoning.catalogBacked
            ? effectiveEffort ?? null
            : selectedControl?.reasoningEffort ?? effectiveEffort ?? null,
          reasoningEfforts: reasoning.catalogBacked
            ? reasoning.efforts
            : selectedControl?.reasoningEfforts ?? reasoning.efforts,
        })
      },
      undefined,
      pending => {
        const control = this.modelControl()
        const effort = control === undefined ? undefined : this.reasoning.pendingTarget(pending, control).effort
        return isModelReasoningEffort(effort) ? effort : undefined
      },
      selection =>
        validateOwnedNextSend(
          selection,
          this.modelControl(),
          this.visibleTrigger,
          this.composer,
          commandChannel,
          this.catalogReasoning,
          this.state.modelProvider && this.state.model
            ? { providerId: this.state.modelProvider, model: this.state.model }
            : undefined,
        ),
      () => this.refreshLifecycle.ensureAvailable(currentThreadId(this.document, this.composer)),
    )
    this.selectionClient.subscribe(() => {
      const projection = this.selectionClient.snapshot()
      const effective = projection.effective
      const draftPreference = this.visibleThreadId === undefined && projection.draftPreference !== undefined
        ? { ...projection.draftPreference, revision: projection.revision }
        : null
      if (effective !== undefined && this.selectionClient.confirmation() === undefined) {
        if (effective.providerId !== this.state.modelProvider || effective.model !== this.state.model) {
          this.requestObserver.retireResumes(this.visibleThreadId)
        }
        if (this.selectionClient.submissionActive()) this.refreshLifecycle.invalidate()
        if (this.visibleThreadId !== undefined) this.effectiveByThread.set(this.visibleThreadId, effective)
        this.publishPatch({ modelProvider: effective.providerId, model: effective.model, draftPreference })
      } else this.publishPatch({ draftPreference })
    })
    this.refreshLifecycle = new NativeComposerRefreshLifecycle({
      document,
      composer,
      selectionClient: this.selectionClient,
      configCache: this.configCache,
      requestClient: this.requestClient,
      nativeModelSource: this.nativeModelSource,
      disposed: () => this.disposed,
      selecting: () => this.selecting,
      navigationGeneration: () => this.navigationGeneration,
      turnGeneration: () => this.turn.currentGeneration(),
      turnBusy: () => this.turn.busy,
      state: () => this.state,
      modelControl: () => this.modelControl(),
      currentSubmissionScope: () => this.currentSubmissionScope(),
      effectiveForThread: threadId => this.effectiveByThread.get(threadId),
      isCurrent: (navigation, threadId) => this.isCurrent(navigation, threadId),
      setVisible: (threadId, trigger) => {
        this.visibleThreadId = threadId
        this.visibleTrigger = trigger
      },
      suspendAvailability: available => {
        this.suspendedAvailability = available
      },
      setTurnBusy: (busy, threadId) => {
        this.turn.busy = busy
        if (busy && threadId !== undefined) this.turn.schedule(threadId)
        else this.turn.clearRetry()
      },
      replaceState: next => this.replaceState(next),
      protectState: (next, control) => this.settingsReconciliation.protect(next, control),
      setProviderNames: names => {
        this.providerNames = names
      },
      catalogIdentity: () => this.nativeModelCatalogIdentity,
      applyCatalogBaseline: ({ threadId, catalogIdentity, control, provider, model, nativeModelsScope }) => {
        this.nativeModelCatalogIdentity = catalogIdentity
        this.nativeModelAssignments.updateScope(threadId, catalogIdentity, control.models.map(option => option.id))
        this.confirmNativeModelAssignment(provider, model, nativeModelsScope, control.models)
      },
      republishState: () => this.replaceState(this.state),
    })
    this.detachSubmission = registerNativeComposerSubmission({
      snapshot: this.submissionAuthority.snapshot,
      composer: () => this.composer ?? this.visibleTrigger?.closest<HTMLElement>('[data-codex-composer-root]'),
      submit: descriptor => this.mutationGate.submit(descriptor, () => this.selectionClient.submitHook(descriptor)),
      bindQueue: this.selectionClient.bindQueue,
      refreshQuestionTurn: threadId => this.refreshQuestionTurn(threadId),
      retryActivity: threadId => this.turn.retryActivity(threadId),
      readEditTurn: threadId => readNativeEditTurn(this.requestClient, threadId),
      refreshInterruptedTurn: threadId => this.turn.refreshInterrupted(threadId),
      cancelSubmission: (scope, token) => commandChannel.submissionCancel({ scope, id: token }),
      serviceTier: () => nativeSubmissionServiceTier(this.state),
      sourceConfiguration: () =>
        nativeSourceComposerConfiguration(
          this.state,
          this.modelControl(),
          this.visibleThreadId,
          this.selecting || this.selectionClient.configurationActive(),
        ),
      creationAdmitted: (result, descriptor) => {
        if (
          !result.allow || !result.operationToken || result.serviceTier === undefined || result.continuation
          || this.disposed
        ) return
        const scope = this.currentSubmissionScope()
        if (
          scope.threadId !== undefined
          || normalizeNativeSubmissionAction({ operationId: '', operationGeneration: 0 }, descriptor).intent
            !== 'ordinary-send'
        ) return
        const projection = this.selectionClient.snapshot()
        const selection = projection.pending ?? projection.effective
        if (selection) {
          this.creationHandoff?.admit(
            scope,
            result.operationToken,
            selection,
            result.reasoningEffort ?? this.state.reasoningEffort,
            result.serviceTier,
          )
        }
      },
      ...nativeComposerContinuation(this.selectionClient, navigateContinuation),
    })
    this.requestObserver = new NativeComposerRequestObserver(window, hostId, {
      threadId: () => currentThreadId(document, this.composer),
      navigationGeneration: () => this.navigationGeneration,
      turnGeneration: () => this.turn.currentGeneration(),
      snapshot: () => this.state,
      busy: () => this.turn.busy,
      setBusy: busy => {
        this.turn.busy = busy
      },
      advanceTurn: () => {
        this.turn.advance()
      },
      clearTurnStatusRetry: () => this.turn.clearRetry(),
      scheduleTurnStatusRefresh: threadId => this.turn.schedule(threadId),
      publishPatch: patch => this.publishPatch(patch),
      refreshSelection: () => this.selectionClient.refresh(),
      settingsUpdated: patch => this.settingsReconciliation.update(patch),
      receiveOwnRequest: message => this.requestClient.receive(message),
      modelControl: () => this.modelControl(),
      confirmEffective: (threadId, selection) => this.effectiveByThread.set(threadId, selection),
      confirmModel: (provider, model) => this.confirmNativeModelAssignment(provider, model),
    })
    document.defaultView?.addEventListener('focus', this.settingsReconciliation.focus)
    document.defaultView?.addEventListener('storage', this.settingsReconciliation.storage)
    const Observer = document.defaultView?.MutationObserver
    if (Observer !== undefined) {
      this.observer = new Observer(records => {
        const Element = document.defaultView?.Element
        if (
          records.some(record =>
            Element === undefined || !(record.target instanceof Element)
            || record.target.closest('[data-cordisx-model-provider-selector],.cxmp-menu,.cxmp-confirm') === null
          )
        ) {
          this.observeComposer()
        }
      })
      this.observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'data-above-composer-conversation-id',
          'data-selected-reasoning-effort',
          ...nativeModelProviderObservedAttributes,
        ],
      })
    }
  }
  static async connect(
    nativeManagedModelRoutingAvailable = false,
    rendererOwner?: NativeProviderSelectionOwner,
    commandChannel?: NativeProviderSelectionCommandChannel,
    catalogReasoning: CatalogReasoningLookup = () => undefined,
    composer?: HTMLElement,
    composerId?: string,
    navigateContinuation?: (threadId: string) => void | Promise<void>,
    creationHandoff?: NativeComposerCreationHandoff,
  ): Promise<CodexDesktopNativeModelProviderTransport | undefined> {
    if (
      !nativeManagedModelRoutingAvailable || !rendererOwner?.targetId || !rendererOwner.rendererGeneration
      || !commandChannel
    ) return undefined
    const page = nativeModelProviderPage()
    if (!page) return undefined
    const bridge = page.electronBridge
    if (
      page.codexWindowType !== 'electron' || !page.location || !nativeMainDocumentUrl(page.location.href)
      || page.document === undefined || typeof bridge?.sendMessageFromView !== 'function'
    ) return undefined
    try {
      await primeNativeAppServerRpc().catch(() => undefined)
      const transport = new CodexDesktopNativeModelProviderTransport(
        bridge as Required<NativeMcpBridge>,
        'local',
        page.document,
        nativeManagedModelRoutingAvailable,
        rendererOwner,
        commandChannel,
        catalogReasoning,
        composer,
        composerId,
        navigateContinuation,
        creationHandoff,
      )
      void transport.refreshComposer()
      return transport
    } catch {
      return undefined
    }
  }
  getSnapshot = (): ProviderSelectionSnapshot => this.state
  hasActiveSubmission = (): boolean => this.selectionClient.submissionActive() || this.mutationGate.waiting
  confirmSubmission = (confirmed: boolean): void => this.selectionClient.confirmSubmission(confirmed)
  confirmLogicalSubmission = (...args: Parameters<NativeProviderSelectionClient['confirmLogicalSubmission']>): void =>
    this.selectionClient.confirmLogicalSubmission(...args)
  private readonly logicalNavigation = createNativeLogicalNavigation({
    channel: () => this.commandChannel,
    scope: () => this.currentSubmissionScope(),
    connected: () => nativeLogicalComposerConnected(this.disposed, this.composer, this.visibleTrigger),
    navigate: () => this.navigateContinuation,
  })
  logicalPrevious = (threadId: string) => this.logicalNavigation.previous(threadId)
  logicalNext = (threadId: string) => this.logicalNavigation.next(threadId)
  openLogicalSource = (sessionId: string) => this.logicalNavigation.open(sessionId)
  private currentSubmissionScope(): NativeSubmissionScope {
    return nativeModelProviderScope(
      this.rendererOwner,
      this.navigationGeneration,
      this.composerId,
      this.document,
      this.composer,
    )
  }
  subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  async selectProviderIntent(providerId: string): Promise<'accepted' | 'busy' | 'unavailable'> {
    this.mutationGate.cancelWaiting()
    this.selectionClient.cancelReadAdmission()
    if (this.disposed || this.modelControl() === undefined || this.state.providerSwitchAvailable === false) {
      return 'unavailable'
    }
    if (this.selectionClient.submissionActive()) return 'busy'
    this.refreshLifecycle.invalidate()
    return this.mutationGate.track(
      this.currentSubmissionScope(),
      () => this.selectionClient.selectProviderIntent(providerId),
    )
  }

  async cancelProviderIntent(): Promise<'accepted' | 'busy' | 'unavailable'> {
    this.mutationGate.cancelWaiting()
    this.selectionClient.cancelReadAdmission()
    if (this.disposed) return 'unavailable'
    if (this.selectionClient.submissionActive() || this.selectionClient.selectionActive()) return 'busy'
    return this.mutationGate.track(this.currentSubmissionScope(), () => this.selectionClient.cancelProviderIntent())
  }

  async select(target: {
    readonly providerId: string
    readonly model: string
  }, options: Readonly<{ source: 'preference'; expectedRevision: number }> | undefined = undefined): Promise<
    'accepted' | 'busy' | 'unavailable'
  > {
    this.mutationGate.cancelWaiting()
    this.selectionClient.cancelReadAdmission()
    if (this.disposed || !this.state.available || this.modelControl() === undefined) return 'unavailable'
    if (this.selectionClient.submissionActive() || this.selectionClient.selectionActive()) return 'busy'
    this.refreshLifecycle.invalidate()
    if (this.state.providerSwitchAvailable === false && target.providerId !== this.state.modelProvider) {
      return 'unavailable'
    }
    if (this.selectionClient.snapshot().pendingProviderIntent !== undefined) {
      if (options !== undefined) return 'unavailable'
      return this.mutationGate.track(this.currentSubmissionScope(), () => this.selectionClient.select(target))
    }
    const navigation = this.navigationGeneration
    const threadId = this.state.threadId
    const draft = nativeModelDraftSelection(
      this.state,
      target,
      this.modelControl()!,
      this.selectionClient,
      this.commandChannel,
      this.catalogReasoning,
      options,
      this.turn.busy,
      () => this.isCurrent(navigation, threadId),
    )
    if (draft !== undefined) return draft
    if (target.providerId !== this.state.modelProvider) {
      if (this.state.busy) return 'busy'
      const result = await this.mutationGate.track(
        this.currentSubmissionScope(),
        () => this.selectionClient.select(target, options),
      )
      if (!this.isCurrent(navigation, threadId)) return 'unavailable'
      if (result === 'accepted') this.requestObserver.retireResumes(threadId)
      if (result !== 'accepted' && options?.source === 'preference') await this.selectionClient.refresh()
      this.publishPatch({ error: null, ...(result === 'accepted' ? { submissionError: null } : {}) })
      return result
    }
    // Returning to the effective provider cancels a pending cross-provider choice.
    const hadPending = this.selectionClient.snapshot().pending !== undefined
    if (hadPending) {
      const result = await this.mutationGate.track(this.currentSubmissionScope(), () =>
        this.selectionClient.select({
          providerId: target.providerId,
          model: this.state.model ?? target.model,
        }, options))
      if (result !== 'accepted' || !this.isCurrent(navigation, threadId)) return 'unavailable'
      this.requestObserver.retireResumes(threadId)
      this.publishPatch({ error: null, submissionError: null })
      if (target.model === this.state.model) return 'accepted'
    }
    if (this.state.busy) return 'busy'
    if (this.selectionClient.synchronizationActive()) {
      const result = await this.mutationGate.track(
        this.currentSubmissionScope(),
        () => this.selectionClient.select(target, options),
      )
      if (!this.isCurrent(navigation, threadId)) return 'unavailable'
      this.publishPatch({ error: null, submissionError: null })
      return result
    }
    const control = this.modelControl()
    if (control === undefined) return 'unavailable'
    const previousModel = this.state.model ?? control.model
    const previousEffort = this.state.reasoningEffort ?? control.reasoningEffort
    const reasoning = this.reasoning.target(target, control)
    const targetSupportsFastMode = control.models.some(item => item.id === target.model && item.supportsFastMode)
    return this.mutationGate.track(this.currentSubmissionScope(), async () => {
      this.selecting = true
      this.publishPatch({ error: null, submissionError: null })
      try {
        await control.selectModel(target.model, reasoning.effort)
        this.assertCurrent(navigation, threadId)
        if (await this.selectionClient.select(target, options) !== 'accepted') {
          if (options?.source === 'preference') await this.selectionClient.refresh()
          throw new Error('Native selection commit failed')
        }
        this.assertCurrent(navigation, threadId)
        this.requestObserver.retireResumes(threadId)
        this.publishPatch({
          model: target.model,
          reasoningEffort: reasoning.catalogBacked
            ? reasoning.effort ?? null
            : this.modelControl()?.reasoningEffort ?? reasoning.effort ?? null,
          reasoningEfforts: reasoning.catalogBacked
            ? reasoning.efforts
            : this.modelControl()?.reasoningEfforts ?? reasoning.efforts,
          ...(!targetSupportsFastMode && this.state.serviceTier === 'priority' ? { serviceTier: null } : {}),
          error: null,
        })
        await this.selectionClient.refresh()
        return 'accepted'
      } catch {
        if (this.isCurrent(navigation, threadId)) {
          try {
            await this.modelControl()?.selectModel(previousModel, previousEffort)
          } catch {
            this.publishPatch({ available: false })
          }
          this.publishPatch({ error: 'Native model selection failed' })
        }
        return 'unavailable'
      } finally {
        this.selecting = false
        if (this.isCurrent(navigation, threadId)) this.publishPatch()
      }
    })
  }

  async selectReasoningEffort(reasoningEffort: string): Promise<'accepted' | 'busy' | 'unavailable'> {
    this.mutationGate.cancelWaiting()
    this.selectionClient.cancelReadAdmission()
    if (this.disposed || !this.nativeManagedModelRoutingAvailable || !this.state.available) return 'unavailable'
    if (this.selectionClient.submissionActive()) return 'busy'
    this.refreshLifecycle.invalidate()
    const draft = this.selectionClient.snapshot().nextSend
    if (this.turn.busy || draft !== undefined) {
      return stageEffortNextSend(
        draft ?? { providerId: this.state.modelProvider!, model: this.state.model! },
        reasoningEffort,
        this.modelControl(),
        this.catalogReasoning,
        this.selectionClient,
        this.state.modelProvider && this.state.model
          ? { providerId: this.state.modelProvider, model: this.state.model }
          : undefined,
      )
    }
    if (this.state.busy) return 'busy'
    const pending = this.selectionClient.snapshot().pending
    const pendingControl = this.modelControl()
    if (pending !== undefined) {
      if (
        pendingControl === undefined || !isModelReasoningEffort(reasoningEffort)
        || !this.reasoning.pendingTarget(pending, pendingControl).efforts.includes(reasoningEffort)
      ) return 'unavailable'
      this.pendingReasoning.select(this.navigationGeneration, pending, reasoningEffort)
      this.publishPatch({ error: null })
      return 'accepted'
    }
    const navigationGeneration = this.navigationGeneration
    const selectionGeneration = ++this.selectionGeneration
    const threadId = this.state.threadId
    const control = this.modelControl()
    const model = this.state.model ?? control?.model
    const previousReasoningEffort = this.state.reasoningEffort ?? control?.reasoningEffort
    const reasoning = control === undefined || model === undefined || this.state.modelProvider === undefined
      ? undefined
      : this.reasoning.target({ providerId: this.state.modelProvider, model }, control)
    // The selector can display the current native model's options when its
    // provider catalog omits reasoning metadata. Accept the same options here;
    // never borrow them for a different native model or override a catalog list.
    const reasoningEfforts = reasoning?.catalogBacked && (reasoning.efforts.length > 0 || control?.model !== model)
      ? reasoning.efforts
      : control?.reasoningEfforts
    if (
      control === undefined || model === undefined || previousReasoningEffort === undefined
      || !reasoningEfforts?.includes(reasoningEffort)
    ) return 'unavailable'
    return this.mutationGate.track(this.currentSubmissionScope(), async () => {
      this.selecting = true
      this.publishPatch({ error: null })
      try {
        await control.selectModel(model, reasoningEffort)
        this.assertCurrent(navigationGeneration, threadId)
        this.publishPatch({ model, reasoningEffort, reasoningEfforts, error: null })
        return 'accepted'
      } catch (error) {
        const targetFailure = errorMessage(error)
        if (this.isCurrent(navigationGeneration, threadId)) {
          try {
            const rollbackControl = this.modelControl()
            if (rollbackControl === undefined) throw new Error('Native model control disappeared during rollback')
            await rollbackControl.selectModel(model, previousReasoningEffort)
            this.assertCurrent(navigationGeneration, threadId)
          } catch (rollbackError) {
            this.replaceState({
              available: false,
              busy: false,
              error: `${targetFailure}; native callback rollback failed: ${errorMessage(rollbackError)}`,
            })
            return 'unavailable'
          }
          this.publishPatch({ model, reasoningEffort: previousReasoningEffort, error: targetFailure })
        }
        return 'unavailable'
      } finally {
        if (selectionGeneration === this.selectionGeneration) {
          this.selecting = false
          if (this.isCurrent(navigationGeneration, threadId)) this.publishPatch()
        }
      }
    })
  }

  async selectFastMode(enabled: boolean): Promise<'accepted' | 'busy' | 'unavailable'> {
    this.mutationGate.cancelWaiting()
    this.selectionClient.cancelReadAdmission()
    if (this.disposed || !this.nativeManagedModelRoutingAvailable || !this.state.available) return 'unavailable'
    if (this.state.busy || this.selectionClient.submissionActive()) return 'busy'
    this.refreshLifecycle.invalidate()
    const navigation = this.navigationGeneration
    const threadId = this.state.threadId
    const generation = ++this.selectionGeneration
    const settingsEpoch = this.settingsReconciliation.epoch()
    return this.mutationGate.track(this.currentSubmissionScope(), async () => {
      this.selecting = true
      try {
        const result = await applyNativeFastMode(
          enabled,
          this.modelControl(),
          this.state.model,
          threadId,
          (method, params) => this.requestClient.request(method, params),
          () => this.assertCurrent(navigation, threadId),
          patch => {
            if (!Object.hasOwn(patch, 'serviceTier') || this.settingsReconciliation.epoch() === settingsEpoch) {
              this.publishPatch(patch)
            }
          },
        )
        if (result === 'accepted') this.settingsReconciliation.clearTierIfUnchanged(settingsEpoch)
        return result
      } finally {
        if (generation === this.selectionGeneration) {
          this.selecting = false
          if (this.isCurrent(navigation, threadId)) this.publishPatch()
        }
      }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.invalidateNativeModelAssignments()
    this.state = Object.freeze({ ...this.state, nativeModelAssignments: [] })
    this.disposed = true
    this.detachSubmission?.()
    this.mutationGate.cancelWaiting()
    this.selectionClient.dispose()
    this.refreshLifecycle.dispose()
    this.turn.clearRetry()
    this.document.defaultView?.removeEventListener('focus', this.settingsReconciliation.focus)
    this.document.defaultView?.removeEventListener('storage', this.settingsReconciliation.storage)
    this.observer?.disconnect()
    this.requestObserver.dispose()
    this.requestClient.dispose()
    this.effectiveByThread.clear()
    this.listeners.clear()
  }

  private readonly observeComposer = (): void => {
    if (this.disposed) return
    const threadId = currentThreadId(this.document, this.composer)
    const mount = locateNativeModelProviderMountSeat(this.document, this.composer)
    const questionTrigger = locateNativeQuestionModelTrigger(this.document, this.composer)
    const creation = nativeComposerCreationSelection(this.document, this.composer)
    if (threadId === this.visibleThreadId && JSON.stringify(creation) !== JSON.stringify(this.state.pendingCreation)) {
      void this.refreshComposer()
      return
    }
    if (threadId === this.visibleThreadId && questionTrigger !== undefined) {
      this.visibleTrigger = questionTrigger
      if (this.suspendedAvailability !== undefined) {
        const available = this.suspendedAvailability
        this.suspendedAvailability = undefined
        this.publishPatch({ available })
      }
      if (!this.hasActiveSubmission() && (!this.state.available || !this.selectionClient.snapshot().available)) {
        const control = locateNativeModelSelectionControl(questionTrigger)
        if (control !== undefined && this.refreshLifecycle.needsControlRefresh(control)) void this.refreshComposer()
      }
      return
    }
    // Keep the last confirmed labels during modal isolation, but never authorize interaction from this cache.
    if (threadId === this.visibleThreadId && mount && !nativeModelProviderInteractionAllowed(mount.trigger)) {
      // Desktop marks its own layout busy while the user's Send waits for a focus read.
      // Keep the confirmed presentation through that wait. The controls remain inert.
      const waitingOnOwnLayout = this.selectionClient.waitingForSubmitRead()
        && nativeModelProviderInteractionAllowed(mount.trigger, { allowSubmitInertComposer: true })
      if (!waitingOnOwnLayout && !this.hasActiveSubmission() && this.suspendedAvailability === undefined) {
        this.suspendedAvailability = this.state.available
        this.publishPatch()
      }
      return
    }
    if (this.suspendedAvailability !== undefined) {
      const available = this.suspendedAvailability
      this.suspendedAvailability = undefined
      if (threadId === this.visibleThreadId && mount?.trigger === this.visibleTrigger) {
        this.publishPatch({ available })
      }
    }
    // Native submit makes its composer inert while awaiting our confirmation.
    if (threadId === this.visibleThreadId && this.hasActiveSubmission()) return
    const trigger = locateNativeModelProviderSeat(this.document, this.composer)?.trigger
    if (threadId !== this.visibleThreadId) {
      this.invalidateNativeModelAssignments()
      this.settingsReconciliation.reset()
      this.state = Object.freeze({ available: false, busy: threadId !== undefined })
      this.mutationGate.cancelWaiting()
      this.selectionClient.invalidateScope()
      this.submissionError = undefined
      this.turn.clearRetry()
      this.turn.advance()
      this.visibleThreadId = threadId
      this.visibleTrigger = trigger
      this.navigationGeneration += 1
      this.selectionGeneration += 1
      this.selecting = false
      this.requestObserver.retireSubmissions()
      void this.refreshComposer()
      return
    }
    if (trigger !== this.visibleTrigger) {
      this.visibleTrigger = trigger
      void this.refreshComposer()
      return
    }
    if ((!this.state.available || !this.selectionClient.snapshot().available) && trigger !== undefined) {
      const control = this.modelControl()
      if (control !== undefined && this.refreshLifecycle.needsControlRefresh(control)) {
        void this.refreshComposer()
        return
      }
    }
    this.syncControl()
  }

  private async refreshQuestionTurn(threadId: string): Promise<boolean> {
    if (!await this.turn.refreshQuestion(threadId)) return false
    if (
      (!this.selectionClient.snapshot().available || !this.state.available || this.refreshLifecycle.active())
      && !this.selecting && !this.hasActiveSubmission()
    ) await this.refreshLifecycle.ensureAvailable(threadId)
    return true
  }

  private refreshComposer(): Promise<void> {
    return this.refreshLifecycle.run()
  }
  private modelControl() {
    if (this.state.pendingCreation !== undefined) return undefined
    const seat = locateNativeModelProviderSeat(this.document, this.composer)
    return seat === undefined ? undefined : locateNativeModelSelectionControl(seat.trigger)
  }

  private syncControl(): void {
    const control = this.modelControl()
    if (control === undefined || !this.state.available) return
    const threadId = currentThreadId(this.document, this.composer)
    const effective = threadId === undefined ? undefined : this.effectiveByThread.get(threadId)
    if (
      effective?.model !== undefined && effective.model !== control.model
      && !this.turn.busy && !this.selecting && !this.selectionClient.submissionActive()
      && !this.selectionClient.synchronizationActive()
    ) {
      void this.selectionClient.refresh()
      this.publishPatch()
      return
    }
    this.nativeModelAssignments.updateScope(
      threadId,
      this.nativeModelCatalogIdentity,
      control.models.map(option => option.id),
    )
    const patch = nativeComposerControlPatch(
      this.state,
      effective,
      control,
      this.nativeModelSource,
      this.catalogReasoning,
    )
    if (patch === undefined) return
    if (!this.refreshLifecycle.suppressed()) this.refreshLifecycle.invalidate()
    this.confirmNativeModelAssignment(
      this.state.modelProvider,
      patch.model ?? undefined,
      this.state.nativeModelsScope,
      control.models,
    )
    this.publishPatch(patch)
  }
  private isCurrent(generation: number, threadId: string | undefined): boolean {
    return !this.disposed && generation === this.navigationGeneration
      && currentThreadId(this.document, this.composer) === threadId
  }
  private invalidateNativeModelAssignments(): void {
    this.nativeModelAssignments.clear()
    this.nativeModelCatalogIdentity = undefined
  }
  private confirmNativeModelAssignment(
    providerId: string | undefined,
    model: string | undefined,
    scope = this.state.nativeModelsScope,
    models = this.modelControl()?.models ?? [],
  ): void {
    this.nativeModelAssignments.confirm(scope, providerId, model, models.map(option => option.id))
  }

  private assertCurrent(generation: number, threadId: string | undefined): void {
    if (!this.isCurrent(generation, threadId)) throw new Error('Native composer changed during selection')
  }
  private replaceState(next: SelectionSnapshot): void {
    if (this.disposed || this.refreshLifecycle.suppressed()) return
    const seat = locateNativeModelProviderMountSeat(this.document, this.composer)
    const control = seat === undefined ? undefined : locateNativeModelSelectionControl(seat.trigger)
    const composer = this.composer ?? seat?.trigger.closest<HTMLElement>('[data-codex-composer-root]') ?? undefined
    const presentation = nativeComposerSelectionPresentation(
      next,
      composer,
      control,
      this.nativeModelSource,
      this.providerNames,
      this.catalogReasoning,
    )
    const creationDisplay = nativeComposerCreationDisplay(next, composer, control, this.creationHandoff)
    if (this.suspendedAvailability !== undefined) this.suspendedAvailability = next.available
    const cachedDisplay = this.displayCache.projectSelection(
      this.hostId,
      next,
      this.selecting || this.selectionClient.selectionActive() || this.selectionClient.submissionActive(),
    )
    const updated = nativeComposerSelectionProjection({
      next,
      cachedDisplay,
      presentation,
      creationDisplay,
      suspended: this.suspendedAvailability !== undefined,
      assignments: () => this.nativeModelAssignments.snapshot(),
      selectionActive: this.mutationGate.active,
      selection: this.selectionClient,
      pendingReasoning: this.pendingReasoning,
      reasoning: this.reasoning,
      navigationGeneration: this.navigationGeneration,
      control,
      submissionError: this.submissionError,
    })
    if (sameSnapshot(this.state, updated)) return
    this.state = Object.freeze(updated)
    for (const listener of this.listeners) listener()
  }
  private publishPatch(next: SelectionPatch = {}): void {
    if (this.disposed) return
    if (Object.hasOwn(next, 'submissionError')) this.submissionError = next.submissionError ?? undefined
    const patch = patchNativeSelection(this.state, next, this.selecting || this.turn.busy, this.suspendedAvailability)
    const control = this.modelControl()
    this.replaceState(control ? this.settingsReconciliation.protect(patch, control) : patch)
    this.settingsReconciliation.flush()
  }
}
