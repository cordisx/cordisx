import { nativeSubmissionScope } from './native-submission-scope.js'
import { createNativeLogicalNavigation, nativeLogicalComposerConnected } from './native-logical-source-navigation.js'
import { nativeComposerSelectionProjection } from './native-composer-selection-projection.js'
import {
  currentNativeComposerThreadId as currentThreadId,
  locateNativeModelProviderMountSeat,
  locateNativeModelProviderSeat,
  locateNativeQuestionModelTrigger,
  locateNativeModelSelectionControl,
} from './adapter/native-model-provider-seat.js'
import {
  nativeModelProviderInteractionAllowed,
  nativeModelProviderObservedAttributes,
} from './adapter/native-model-provider-interaction.js'
import { NativeComposerRequestObserver } from './native-composer-request-observer.js'
import type { NativeComposerCreationHandoff } from './native-composer-creation-handoff.js'
import { nativeComposerCreationPending } from './adapter/native-composer-creation.js'
import { normalizeNativeSubmissionAction } from './adapter/native-submission-action-normalizer.js'
import { registerNativeComposerSubmission } from './native-composer-submission-router.js'
import { nativeComposerContinuation } from './native-composer-submission-router.js'
import { sameNativeSubmissionScope } from './native-provider-read-admission.js'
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
import { type CatalogReasoningLookup, ComposerModelReasoning, PendingModelReasoning } from './native-model-reasoning.js'
import { stageEffortNextSend, stageModelNextSend, validateNextSendSelection } from './native-next-send-selection.js'
import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'
import { NativeModelSelectionSynchronizer } from './native-model-selection-synchronizer.js'
import { nativeProviderSelectionAuthority } from './native-provider-selection-authority.js'
import { applyNativeFastMode } from './native-model-fast-mode.js'
import { NativeSessionDisplayCache, nativeSessionDisplayPrefix } from './native-session-display-cache.js'
import { NativeSettingsReconciliation } from './native-settings-reconciliation.js'
import { logComposerTiming } from './native-composer-diagnostics.js'
import { nativeComposerConfigCache, reconcileNativeComposerConfig } from './native-composer-config-cache.js'
import {
  nativeComposerBaselineRouting,
  nativeComposerConfirmedControl,
  nativeComposerControlPatch,
  nativeComposerCreationDisplay,
  nativeComposerCreationSelection,
  nativeComposerSelectionPresentation,
  nativeSourceComposerConfiguration,
  pendingNativeComposerSelection,
  readNativeComposerBaseline,
  refreshedNativeComposerSelection,
  refreshNativeComposerModels,
  settledBackgroundComposerSelection,
} from './native-composer-refresh.js'
import {
  type EffectiveSelection,
  errorMessage,
  NativeModelAssignments,
  nativeProviderTiming,
  nativeSubmissionServiceTier,
  nativeThreadBusy as threadBusy,
  patchNativeSelection,
  record,
  refreshNativeTurnStatus,
  sameSnapshot,
  type SelectionPatch,
  type SelectionSnapshot,
  string,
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
  private controlDiscoveryRetry?: ReturnType<typeof setTimeout>
  private turnStatusRetry?: ReturnType<typeof setTimeout>
  private disposed = false
  private selecting = false
  private turnBusy = false
  private refreshGeneration = 0
  private suppressedRefresh: number | undefined
  private readonly settingsReconciliation = new NativeSettingsReconciliation({
    invalidate: () => {
      this.configCache.invalidate()
      if (this.suppressedRefresh === this.refreshGeneration) this.selectionClient.invalidateReadback()
      this.refreshGeneration++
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
  private pendingComposerRefresh: { generation: number; control: string } | undefined
  private navigationGeneration = 0
  private selectionGeneration = 0
  private turnGeneration = 0
  private visibleThreadId: string | undefined
  private visibleTrigger: HTMLElement | undefined
  private suspendedAvailability: boolean | undefined
  private controlPending = false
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
      idle: this.state.available && !this.turnBusy && !this.selectionClient.synchronizationActive(),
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
          turnBusy: this.turnBusy,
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
        const backgroundRefresh = this.suppressedRefresh === this.refreshGeneration ? this.refreshGeneration : undefined
        if (!threadId) throw new Error('Native existing thread unavailable')
        if (this.suppressedRefresh !== this.refreshGeneration) this.refreshGeneration++
        this.clearControlDiscoveryRetry()
        const trigger = this.visibleTrigger
        const control = trigger?.isConnected ? locateNativeModelSelectionControl(trigger) : undefined
        if (!control) throw new Error('Native model control unavailable')
        const reasoning = this.reasoning.target(selection, control, submittedEffort)
        await this.nativeSelection.synchronize({
          scopeKey: JSON.stringify([navigation, threadId]),
          model: selection.model,
          effort: reasoning.effort,
          verifyEffort: submittedEffort !== undefined,
          readControl: () => {
            const liveTrigger = this.visibleTrigger
            return liveTrigger?.isConnected ? locateNativeModelSelectionControl(liveTrigger) : undefined
          },
          assertCurrent: () => {
            this.assertCurrent(navigation, threadId)
            if (backgroundRefresh !== undefined && !this.isRefreshCurrent(backgroundRefresh, threadId)) {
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
            ? reasoning.effort ?? null
            : selectedControl?.reasoningEffort ?? reasoning.effort ?? null,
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
      selection => validateNextSendSelection(selection, this.modelControl(), commandChannel, this.catalogReasoning),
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
        if (this.selectionClient.submissionActive()) this.refreshGeneration++
        if (this.visibleThreadId !== undefined) this.effectiveByThread.set(this.visibleThreadId, effective)
        this.publishPatch({ modelProvider: effective.providerId, model: effective.model, draftPreference })
      } else this.publishPatch({ draftPreference })
    })
    this.detachSubmission = registerNativeComposerSubmission({
      snapshot: this.submissionAuthority.snapshot,
      composer: () => this.composer ?? this.visibleTrigger?.closest<HTMLElement>('[data-codex-composer-root]'),
      submit: this.selectionClient.submitHook,
      bindQueue: this.selectionClient.bindQueue,
      refreshQuestionTurn: threadId => this.refreshQuestionTurn(threadId),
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
      snapshot: () => this.state,
      busy: () => this.turnBusy,
      setBusy: busy => {
        this.turnBusy = busy
      },
      advanceTurn: () => {
        this.turnGeneration += 1
      },
      clearTurnStatusRetry: () => this.clearTurnStatusRetry(),
      scheduleTurnStatusRefresh: threadId => this.scheduleTurnStatusRefresh(threadId),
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
    const page = globalThis as typeof globalThis & {
      readonly electronBridge?: NativeMcpBridge
      readonly codexWindowType?: unknown
      readonly document?: Document
      readonly location?: Location
    }
    const bridge = page.electronBridge
    if (
      page.codexWindowType !== 'electron' || page.location?.href !== 'app://-/index.html'
      || page.document === undefined || typeof bridge?.sendMessageFromView !== 'function'
    ) return undefined
    try {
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
  hasActiveSubmission = (): boolean => this.selectionClient.submissionActive()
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
    return nativeSubmissionScope(
      this.rendererOwner,
      this.navigationGeneration,
      this.composerId,
      currentThreadId(this.document, this.composer),
    )
  }

  /** Question replies can arrive before the renderer receives the active-turn event. */
  private async refreshQuestionTurn(threadId: string): Promise<boolean> {
    const scope = this.currentSubmissionScope()
    const generation = this.turnGeneration
    const composer = this.composer
    if (
      this.disposed || !composer?.isConnected || scope.threadId !== threadId
      || !nativeModelProviderInteractionAllowed(composer)
      || !composer.querySelector('[data-codex-composer-request-navigation="true"]')
    ) return false
    try {
      const result = record(await this.requestClient.request('thread/read', { threadId, includeTurns: false }))
      const thread = record(result?.thread)
      const status = record(thread?.status)?.type
      if (
        this.disposed || !composer.isConnected || generation !== this.turnGeneration
        || !sameNativeSubmissionScope(scope, this.currentSubmissionScope()) || thread?.id !== threadId
        || status !== 'active' && status !== 'idle'
        || !composer.querySelector('[data-codex-composer-request-navigation="true"]')
      ) return false
      this.clearTurnStatusRetry()
      this.turnGeneration += 1
      this.turnBusy = status === 'active'
      this.publishPatch()
      if (this.turnBusy) this.scheduleTurnStatusRefresh(threadId)
      return true
    } catch {
      return false
    }
  }

  subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async selectProviderIntent(providerId: string): Promise<'accepted' | 'busy' | 'unavailable'> {
    this.selectionClient.cancelReadAdmission()
    if (this.disposed || this.modelControl() === undefined || this.state.providerSwitchAvailable === false) {
      return 'unavailable'
    }
    if (this.selectionClient.submissionActive()) return 'busy'
    this.refreshGeneration++
    return this.selectionClient.selectProviderIntent(providerId)
  }

  async cancelProviderIntent(): Promise<'accepted' | 'busy' | 'unavailable'> {
    this.selectionClient.cancelReadAdmission()
    if (this.disposed) return 'unavailable'
    if (this.selectionClient.submissionActive() || this.selectionClient.selectionActive()) return 'busy'
    return this.selectionClient.cancelProviderIntent()
  }

  async select(target: {
    readonly providerId: string
    readonly model: string
  }, options: Readonly<{ source: 'preference'; expectedRevision: number }> | undefined = undefined): Promise<
    'accepted' | 'busy' | 'unavailable'
  > {
    this.selectionClient.cancelReadAdmission()
    if (this.disposed || !this.state.available || this.modelControl() === undefined) return 'unavailable'
    if (this.selectionClient.submissionActive() || this.selectionClient.selectionActive()) return 'busy'
    this.refreshGeneration++
    if (this.state.providerSwitchAvailable === false && target.providerId !== this.state.modelProvider) {
      return 'unavailable'
    }
    if (this.selectionClient.snapshot().pendingProviderIntent !== undefined) {
      if (options !== undefined) return 'unavailable'
      return this.selectionClient.select(target)
    }
    if (options === undefined && (this.turnBusy || this.selectionClient.snapshot().nextSend !== undefined)) {
      const navigation = this.navigationGeneration
      const threadId = this.state.threadId
      return stageModelNextSend(
        target,
        this.modelControl()!,
        this.commandChannel,
        this.catalogReasoning,
        this.selectionClient,
        () => this.isCurrent(navigation, threadId),
      )
    }
    const navigation = this.navigationGeneration
    const threadId = this.state.threadId
    if (target.providerId !== this.state.modelProvider) {
      if (this.state.busy) return 'busy'
      const result = await this.selectionClient.select(target, options)
      if (!this.isCurrent(navigation, threadId)) return 'unavailable'
      if (result === 'accepted') this.requestObserver.retireResumes(threadId)
      if (result !== 'accepted' && options?.source === 'preference') await this.selectionClient.refresh()
      this.publishPatch({ error: null, ...(result === 'accepted' ? { submissionError: null } : {}) })
      return result
    }
    // Returning to the effective provider cancels a pending cross-provider choice.
    const hadPending = this.selectionClient.snapshot().pending !== undefined
    if (hadPending) {
      const result = await this.selectionClient.select({
        providerId: target.providerId,
        model: this.state.model ?? target.model,
      }, options)
      if (result !== 'accepted' || !this.isCurrent(navigation, threadId)) return 'unavailable'
      this.requestObserver.retireResumes(threadId)
      this.publishPatch({ error: null, submissionError: null })
      if (target.model === this.state.model) return 'accepted'
    }
    if (this.state.busy) return 'busy'
    if (this.selectionClient.synchronizationActive()) {
      const result = await this.selectionClient.select(target, options)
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
  }

  async selectReasoningEffort(reasoningEffort: string): Promise<'accepted' | 'busy' | 'unavailable'> {
    this.selectionClient.cancelReadAdmission()
    if (this.disposed || !this.nativeManagedModelRoutingAvailable || !this.state.available) return 'unavailable'
    if (this.selectionClient.submissionActive()) return 'busy'
    this.refreshGeneration++
    const draft = this.selectionClient.snapshot().nextSend
    if (this.turnBusy || draft !== undefined) {
      return stageEffortNextSend(
        draft ?? { providerId: this.state.modelProvider!, model: this.state.model! },
        reasoningEffort,
        this.modelControl(),
        this.catalogReasoning,
        this.selectionClient,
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
    const reasoningEfforts = reasoning?.catalogBacked ? reasoning.efforts : control?.reasoningEfforts
    if (
      control === undefined || model === undefined || previousReasoningEffort === undefined
      || !reasoningEfforts?.includes(reasoningEffort)
    ) return 'unavailable'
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
  }

  async selectFastMode(enabled: boolean): Promise<'accepted' | 'busy' | 'unavailable'> {
    this.selectionClient.cancelReadAdmission()
    if (this.disposed || !this.nativeManagedModelRoutingAvailable || !this.state.available) return 'unavailable'
    if (this.state.busy || this.selectionClient.submissionActive()) return 'busy'
    this.refreshGeneration++
    const navigation = this.navigationGeneration
    const threadId = this.state.threadId
    const generation = ++this.selectionGeneration
    const settingsEpoch = this.settingsReconciliation.epoch()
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
  }

  dispose(): void {
    if (this.disposed) return
    this.invalidateNativeModelAssignments()
    this.state = Object.freeze({ ...this.state, nativeModelAssignments: [] })
    this.disposed = true
    this.detachSubmission?.()
    this.selectionClient.dispose()
    this.refreshGeneration += 1
    this.clearControlDiscoveryRetry()
    this.clearTurnStatusRetry()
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
      return
    }
    // Keep the last confirmed labels during modal isolation, but never authorize interaction from this cache.
    if (threadId === this.visibleThreadId && mount && !nativeModelProviderInteractionAllowed(mount.trigger)) {
      if (!this.hasActiveSubmission() && this.suspendedAvailability === undefined) {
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
      this.selectionClient.invalidateScope()
      this.submissionError = undefined
      this.clearTurnStatusRetry()
      this.turnGeneration += 1
      this.visibleThreadId = threadId
      this.visibleTrigger = trigger
      this.navigationGeneration += 1
      this.selectionGeneration += 1
      this.selecting = false
      void this.refreshComposer()
      return
    }
    if (trigger !== this.visibleTrigger) {
      this.visibleTrigger = trigger
      void this.refreshComposer()
      return
    }
    if (!this.state.available && trigger !== undefined) {
      const control = this.modelControl()
      if (
        control !== undefined
        && (this.pendingComposerRefresh?.generation !== this.refreshGeneration
          || this.pendingComposerRefresh.control !== JSON.stringify(control))
      ) {
        void this.refreshComposer()
        return
      }
    }
    this.syncControl()
  }

  private async refreshComposer(controlDiscoveryAttempt = 0, refreshedConfig?: Record<string, unknown>): Promise<void> {
    this.clearControlDiscoveryRetry()
    const generation = ++this.refreshGeneration
    const threadId = currentThreadId(this.document, this.composer)
    const seat = locateNativeModelProviderMountSeat(this.document, this.composer)
    const questionTrigger = locateNativeQuestionModelTrigger(this.document, this.composer)
    const trigger = seat?.trigger ?? questionTrigger
    const control = trigger === undefined ? undefined : locateNativeModelSelectionControl(trigger)
    const confirmed = this.state.threadId === threadId ? this.state : undefined
    if (trigger && trigger !== questionTrigger && !nativeModelProviderInteractionAllowed(trigger)) {
      this.suspendedAvailability = this.state.available
    }
    this.visibleThreadId = threadId
    this.visibleTrigger = trigger
    const background = nativeComposerConfirmedControl(this.state, threadId, control)
      && !this.selecting && !this.selectionClient.configurationActive()
    if (!background) {
      this.turnBusy = threadId !== undefined
      this.replaceState({
        ...(this.state.threadId === threadId ? this.state : threadId === undefined ? {} : { threadId }),
        available: false,
        busy: threadId !== undefined,
      })
    }
    if (
      this.state.pendingCreation !== undefined || threadId === undefined && nativeComposerCreationPending(this.composer)
    ) {
      await this.selectionClient.refresh({ scope: this.currentSubmissionScope(), idle: false }, () => {
        if (this.isRefreshCurrent(generation, threadId)) {
          this.replaceState(pendingNativeComposerSelection(this.selectionClient.snapshot()))
        }
      })
      return
    }
    if (control === undefined) {
      if (!this.controlPending) logComposerTiming('control', this.state.cachedDisplay ? 'cached' : 'pending')
      this.controlPending = true
      if (trigger !== undefined && controlDiscoveryAttempt < nativeProviderTiming.controlAttempts) {
        this.controlDiscoveryRetry = setTimeout(() => {
          delete this.controlDiscoveryRetry
          if (
            this.isRefreshCurrent(generation, threadId)
            && locateNativeModelProviderSeat(this.document, this.composer)?.trigger === trigger
          ) void this.refreshComposer(controlDiscoveryAttempt + 1)
        }, nativeProviderTiming.controlRetryMs)
      }
      return
    }
    this.controlPending = false
    const startedAt = performance.now()
    let refreshState: 'ready' | 'failed' | 'stale' = 'stale'
    // Native startup mutates the DOM while these bridge reads are pending.
    // Keep their generation valid until they settle; a different thread/trigger
    // still starts a new generation through observeComposer's earlier branches.
    this.pendingComposerRefresh = { generation, control: JSON.stringify(control) }
    const configRead = refreshedConfig
      ? { config: Promise.resolve(refreshedConfig) }
      : this.configCache.read(
        () => this.requestClient.request('config/read', { includeLayers: false, cwd: null }),
        background,
      )
    try {
      const baseline = await readNativeComposerBaseline(
        (method, params) => this.requestClient.request(method, params),
        threadId,
        () => this.isRefreshCurrent(generation, threadId),
        configRead.config,
      )
      if (!baseline) return
      const { config, thread } = baseline
      const busy = threadId === undefined ? false : thread === undefined ? undefined : threadBusy(thread)
      if (busy === undefined) return
      this.turnBusy = busy
      if (busy && threadId !== undefined) this.scheduleTurnStatusRefresh(threadId)
      else this.clearTurnStatusRetry()
      const effective = threadId === undefined ? undefined : this.effectiveByThread.get(threadId)
      const { provider, model, catalogIdentity, nativeModelsScope, providerNames } = nativeComposerBaselineRouting(
        baseline,
        control,
        effective,
        threadId,
      )
      this.providerNames = providerNames
      const navigation = this.navigationGeneration
      refreshNativeComposerModels(
        this.nativeModelSource,
        catalogIdentity,
        string(config.model_provider) ?? 'openai',
        params => this.requestClient.request('model/list', params),
        () => this.isCurrent(navigation, threadId) && this.nativeModelCatalogIdentity === catalogIdentity,
        () => this.replaceState(this.state),
      )
      if (!this.isRefreshCurrent(generation, threadId)) return
      this.nativeModelCatalogIdentity = catalogIdentity
      this.nativeModelAssignments.updateScope(threadId, catalogIdentity, control.models.map(option => option.id))
      this.confirmNativeModelAssignment(provider, model, nativeModelsScope, control.models)
      // Read the Host binding before exposing a native config default as the selected provider.
      let reconciled: SelectionSnapshot | undefined
      if (background) this.suppressedRefresh = generation
      await this.selectionClient.refresh({
        scope: this.currentSubmissionScope(),
        idle: !busy,
        ...(model === undefined || provider === undefined ? {} : { effective: { providerId: provider, model } }),
      }, () => {
        if (!this.isRefreshCurrent(generation, threadId)) return
        const projection = this.selectionClient.snapshot()
        reconciled = refreshedNativeComposerSelection(threadId, baseline, control, projection, busy, confirmed)
        if (!background) this.replaceState(this.settingsReconciliation.protect(reconciled, control))
      })
      if (background && this.suppressedRefresh === generation) {
        this.suppressedRefresh = undefined
        if (reconciled && this.isRefreshCurrent(generation, threadId)) {
          const currentControl = this.modelControl() ?? control
          this.replaceState(this.settingsReconciliation.protect(
            settledBackgroundComposerSelection(
              threadId,
              baseline,
              currentControl,
              this.selectionClient.snapshot(),
              busy,
              confirmed,
            ),
            currentControl,
          ))
        }
      }
      refreshState = this.isRefreshCurrent(generation, threadId) ? 'ready' : 'stale'
      reconcileNativeComposerConfig(
        configRead.refreshed,
        config,
        () => this.isRefreshCurrent(generation, threadId),
        config => this.refreshComposer(0, config),
      )
    } catch {
      refreshState = 'failed'
      if (!background && this.isRefreshCurrent(generation, threadId)) {
        this.replaceState({ ...this.state, available: false, busy: false })
      }
    } finally {
      logComposerTiming('refresh', refreshState, startedAt)
      if (this.suppressedRefresh === generation) this.suppressedRefresh = undefined
      if (this.pendingComposerRefresh?.generation === generation) this.pendingComposerRefresh = undefined
    }
  }

  private modelControl() {
    if (this.state.pendingCreation !== undefined) return undefined
    const seat = locateNativeModelProviderSeat(this.document, this.composer)
    return seat === undefined ? undefined : locateNativeModelSelectionControl(seat.trigger)
  }

  private clearControlDiscoveryRetry(): void {
    if (this.controlDiscoveryRetry === undefined) return
    clearTimeout(this.controlDiscoveryRetry)
    delete this.controlDiscoveryRetry
  }

  private clearTurnStatusRetry(): void {
    if (this.turnStatusRetry === undefined) return
    clearTimeout(this.turnStatusRetry)
    delete this.turnStatusRetry
  }

  private scheduleTurnStatusRefresh(threadId: string): void {
    if (this.disposed || !this.turnBusy || this.turnStatusRetry !== undefined) return
    const navigationGeneration = this.navigationGeneration
    const turnGeneration = this.turnGeneration
    this.turnStatusRetry = setTimeout(() => {
      delete this.turnStatusRetry
      void this.refreshTurnStatus(navigationGeneration, turnGeneration, threadId)
    }, nativeProviderTiming.turnRetryMs)
  }

  private async refreshTurnStatus(navigation: number, turn: number, threadId: string): Promise<void> {
    await refreshNativeTurnStatus({
      current: () => this.turnBusy && turn === this.turnGeneration && this.isCurrent(navigation, threadId),
      read: () => this.requestClient.request('thread/read', { threadId, includeTurns: false }),
      update: async busy => {
        this.turnBusy = busy
        this.publishPatch()
        if (!busy) await this.selectionClient.refresh()
      },
      retry: () => this.scheduleTurnStatusRefresh(threadId),
    })
  }

  private syncControl(): void {
    const control = this.modelControl()
    if (control === undefined || !this.state.available) return
    const threadId = currentThreadId(this.document, this.composer)
    const effective = threadId === undefined ? undefined : this.effectiveByThread.get(threadId)
    if (
      effective?.model !== undefined && effective.model !== control.model
      && !this.turnBusy && !this.selecting && !this.selectionClient.submissionActive()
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
    if (this.suppressedRefresh !== this.refreshGeneration) this.refreshGeneration++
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

  private isRefreshCurrent(generation: number, threadId: string | undefined): boolean {
    return !this.disposed && generation === this.refreshGeneration
      && currentThreadId(this.document, this.composer) === threadId
  }

  private assertCurrent(generation: number, threadId: string | undefined): void {
    if (!this.isCurrent(generation, threadId)) throw new Error('Native composer changed during selection')
  }

  private replaceState(next: SelectionSnapshot): void {
    if (this.disposed || this.suppressedRefresh === this.refreshGeneration) return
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
      selectionActive: this.selectionClient.selectionActive(),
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
    const patch = patchNativeSelection(this.state, next, this.selecting || this.turnBusy, this.suspendedAvailability)
    this.replaceState(patch)
    this.settingsReconciliation.flush()
  }
}
