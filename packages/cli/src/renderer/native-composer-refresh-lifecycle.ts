import {
  currentNativeComposerThreadId as currentThreadId,
  locateNativeModelProviderMountSeat,
  locateNativeModelProviderSeat,
  locateNativeModelSelectionControl,
  locateNativeQuestionModelTrigger,
  type NativeModelSelectionControl,
} from './adapter/native-model-provider-seat.js'
import { nativeModelProviderInteractionAllowed } from './adapter/native-model-provider-interaction.js'
import { nativeComposerCreationPending } from './adapter/native-composer-creation.js'
import type { NativeModelSource } from './adapter/native-model-list.js'
import type { NativeProviderSelectionClient } from './native-provider-selection-client.js'
import type { NativeMcpRequestClient } from './native-mcp-request-client.js'
import { logComposerTiming, logConfigReadStall } from './native-composer-diagnostics.js'
import {
  isConfigReadTimeoutError,
  type nativeComposerConfigCache,
  reconcileNativeComposerConfig,
} from './native-composer-config-cache.js'
import {
  nativeComposerBaselineRouting,
  nativeComposerConfirmedControl,
  pendingNativeComposerSelection,
  readNativeComposerBaseline,
  refreshedNativeComposerSelection,
  refreshNativeComposerModels,
  settledBackgroundComposerSelection,
} from './native-composer-refresh.js'
import {
  type EffectiveSelection,
  nativeProviderTiming,
  nativeThreadBusy as threadBusy,
  sameSnapshot,
  type SelectionSnapshot,
  string,
} from './native-model-provider-state.js'
import type { NativeSubmissionScope } from './native-provider-selection-contracts.js'
import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'
import { nativeProviderModelList } from './native-home-model-selection.js'

interface RefreshLifecycleOwner {
  readonly document: Document
  readonly composer: HTMLElement | undefined
  readonly selectionClient: NativeProviderSelectionClient
  readonly configCache: ReturnType<typeof nativeComposerConfigCache>
  readonly requestClient: NativeMcpRequestClient
  readonly nativeModelSource: NativeModelSource
  disposed(): boolean
  selecting(): boolean
  navigationGeneration(): number
  turnGeneration(): number
  turnBusy(): boolean
  state(): SelectionSnapshot
  modelControl(): NativeModelSelectionControl | undefined
  currentSubmissionScope(): NativeSubmissionScope
  effectiveForThread(threadId: string): EffectiveSelection | undefined
  isCurrent(navigation: number, threadId: string | undefined): boolean
  setVisible(threadId: string | undefined, trigger: HTMLElement | undefined): void
  suspendAvailability(available: boolean): void
  setTurnBusy(busy: boolean, threadId?: string): void
  replaceState(next: SelectionSnapshot): void
  protectState(next: SelectionSnapshot, control: NativeModelSelectionControl): SelectionSnapshot
  setProviderNames(names: Map<string, string>): void
  catalogIdentity(): string | undefined
  applyCatalogBaseline(input: {
    readonly threadId: string | undefined
    readonly catalogIdentity: string | undefined
    readonly control: NativeModelSelectionControl
    readonly provider: string | undefined
    readonly model: string | undefined
    readonly nativeModelsScope: SelectionSnapshot['nativeModelsScope']
  }): void
  republishState(): void
}

/** Own composer refresh generations, control discovery retries, and read-admission tracking. */
export class NativeComposerRefreshLifecycle {
  private generation = 0
  private suppressedGenerationValue: number | undefined
  private pendingControl: { generation: number; control: string } | undefined
  private discoveryRetry?: ReturnType<typeof setTimeout>
  private recoveryProbeTimer?: ReturnType<typeof setTimeout>
  private inFlight:
    | {
      readonly generation: number
      readonly threadId: string | undefined
      readonly optimistic: boolean
      readonly promise: Promise<void>
    }
    | undefined
  private activeFocusRead:
    | { readonly generation: number; readonly finish: (complete: boolean | 'superseded') => void }
    | undefined
  private busyReconcileAttempts = 0
  private busyReconcileAfter = 0
  private controlPending = false

  constructor(private readonly owner: RefreshLifecycleOwner) {}

  invalidate(): void {
    this.generation += 1
    this.clearRecoveryProbe()
    this.resetBusyReconcile()
  }

  dispose(): void {
    this.generation += 1
    this.clearRetry()
    this.clearRecoveryProbe()
    this.retireFocusRead('superseded')
    this.resetBusyReconcile()
    this.suppressedGenerationValue = undefined
    this.pendingControl = undefined
    this.inFlight = undefined
  }

  private retireFocusRead(complete: boolean | 'superseded', generation?: number): void {
    const active = this.activeFocusRead
    if (active === undefined || (generation !== undefined && active.generation !== generation)) return
    this.activeFocusRead = undefined
    active.finish(complete)
  }

  active(): boolean {
    return this.inFlight !== undefined
  }

  hasRecoveryProbe(): boolean {
    return this.recoveryProbeTimer !== undefined
  }

  private resetBusyReconcile(): void {
    this.busyReconcileAttempts = 0
    this.busyReconcileAfter = 0
  }

  async ensureAvailable(threadId: string | undefined): Promise<void> {
    const running = this.inFlight
    if (
      running !== undefined && running.threadId === threadId
      && (running.optimistic || this.owner.configCache.lastGoodConfig() === undefined)
    ) await running.promise
    if (
      this.owner.disposed() || currentThreadId(this.owner.document, this.owner.composer) !== threadId
      || this.owner.selecting()
      || (this.owner.selectionClient.snapshot().available && this.owner.state().available)
    ) return
    await this.run(0, undefined, true)
  }

  async reconcileWhileBusy(): Promise<void> {
    const { document, composer, selectionClient } = this.owner
    const state = this.owner.state()
    if (
      this.owner.disposed() || this.inFlight !== undefined || this.recoveryProbeTimer !== undefined
      || this.owner.selecting() || selectionClient.selectionActive() || selectionClient.submissionActive()
      || state.pendingCreation !== undefined || state.unavailableReason === 'config-read-timeout'
      || (selectionClient.snapshot().available && state.available)
    ) return
    const now = Date.now()
    if (now < this.busyReconcileAfter) return
    const seat = locateNativeModelProviderSeat(document, composer)
    const questionTrigger = locateNativeQuestionModelTrigger(document, composer)
    const control = (seat === undefined ? undefined : locateNativeModelSelectionControl(seat.trigger))
      ?? (questionTrigger === undefined ? undefined : locateNativeModelSelectionControl(questionTrigger))
    if (control === undefined) return
    const generation = this.generation
    await this.run(0, undefined, true)
    if (this.owner.disposed()) return
    if (selectionClient.snapshot().available && this.owner.state().available) {
      this.resetBusyReconcile()
    } else if (generation !== this.generation) {
      const backoff = [2_000, 5_000, 15_000]
      const delay = backoff[Math.min(this.busyReconcileAttempts, backoff.length - 1)]!
      this.busyReconcileAttempts += 1
      this.busyReconcileAfter = Date.now() + delay
    }
  }

  clearRetry(): void {
    if (this.discoveryRetry === undefined) return
    clearTimeout(this.discoveryRetry)
    delete this.discoveryRetry
  }

  private clearRecoveryProbe(): void {
    if (this.recoveryProbeTimer === undefined) return
    clearTimeout(this.recoveryProbeTimer)
    delete this.recoveryProbeTimer
  }

  private scheduleConfigRecoveryProbe(
    generation: number,
    threadId: string | undefined,
    baselineConfig: Record<string, unknown> | undefined,
    threadReadHealthy: boolean,
    attempt: number,
  ): void {
    const delayMs = nativeProviderTiming.configRecoveryBackoffMs[attempt]
    if (delayMs === undefined || !this.isCurrent(generation, threadId)) return
    this.clearRecoveryProbe()
    const { configCache, requestClient } = this.owner
    this.recoveryProbeTimer = setTimeout(() => {
      delete this.recoveryProbeTimer
      if (!this.isCurrent(generation, threadId)) return
      const probeStartedAt = performance.now()
      const probe = configCache.read(
        () => requestClient.request('config/read', { includeLayers: false, cwd: null }),
        false,
        { isDisposed: () => this.owner.disposed() || requestClient.isDisposed() },
      )
      void probe.config.then(freshConfig => {
        if (!this.isCurrent(generation, threadId)) return
        if (baselineConfig === undefined || !sameSnapshot(freshConfig, baselineConfig)) {
          void this.run(0, freshConfig)
        }
      }, error => {
        if (!this.isCurrent(generation, threadId) || !isConfigReadTimeoutError(error)) return
        const consecutiveTimeouts = configCache.consecutiveTimeouts
        if (consecutiveTimeouts >= 2) {
          logConfigReadStall({
            consecutiveTimeouts,
            hasLastGood: configCache.lastGoodConfig() !== undefined,
            threadReadHealthy,
          }, probeStartedAt)
        }
        this.scheduleConfigRecoveryProbe(generation, threadId, baselineConfig, threadReadHealthy, attempt + 1)
      })
    }, delayMs)
  }

  suppressed(): boolean {
    return this.suppressedGenerationValue === this.generation
  }

  suppressedGeneration(): number | undefined {
    return this.suppressed() ? this.generation : undefined
  }

  isCurrent(generation: number, threadId: string | undefined): boolean {
    return !this.owner.disposed() && generation === this.generation
      && currentThreadId(this.owner.document, this.owner.composer) === threadId
  }

  needsControlRefresh(control: NativeModelSelectionControl): boolean {
    return this.pendingControl?.generation !== this.generation
      || this.pendingControl.control !== JSON.stringify(control)
  }

  run(
    controlDiscoveryAttempt = 0,
    refreshedConfig?: Record<string, unknown>,
    optimisticConfig = false,
  ): Promise<void> {
    this.clearRetry()
    this.clearRecoveryProbe()
    const generation = ++this.generation
    const threadId = currentThreadId(this.owner.document, this.owner.composer)
    const promise = this.runGeneration(generation, threadId, controlDiscoveryAttempt, refreshedConfig, optimisticConfig)
      .finally(() => {
        if (this.inFlight?.generation === generation) this.inFlight = undefined
      })
    this.inFlight = { generation, threadId, optimistic: optimisticConfig, promise }
    return promise
  }

  private async runGeneration(
    generation: number,
    threadId: string | undefined,
    controlDiscoveryAttempt: number,
    refreshedConfig: Record<string, unknown> | undefined,
    optimisticConfig: boolean,
  ): Promise<void> {
    const { document, composer, selectionClient, configCache, requestClient, nativeModelSource } = this.owner
    const seat = locateNativeModelProviderMountSeat(document, composer)
    const questionTrigger = locateNativeQuestionModelTrigger(document, composer)
    const seatControl = seat === undefined ? undefined : locateNativeModelSelectionControl(seat.trigger)
    const questionControl = questionTrigger === undefined
      ? undefined
      : locateNativeModelSelectionControl(questionTrigger)
    const trigger = seatControl !== undefined
      ? seat!.trigger
      : questionControl !== undefined
      ? questionTrigger
      : seat?.trigger ?? questionTrigger
    const control = seatControl ?? questionControl
    const initialState = this.owner.state()
    const confirmed = initialState.threadId === threadId ? initialState : undefined
    const waitingOnOwnLayout = selectionClient.waitingForSubmitRead()
      && trigger !== undefined
      && nativeModelProviderInteractionAllowed(trigger, { allowSubmitInertComposer: true })
    if (
      trigger && trigger !== questionTrigger && !waitingOnOwnLayout
      && !nativeModelProviderInteractionAllowed(trigger)
    ) {
      this.owner.suspendAvailability(initialState.available)
    }
    this.owner.setVisible(threadId, trigger)
    const background = nativeComposerConfirmedControl(initialState, threadId, control)
      && !this.owner.selecting() && !selectionClient.configurationActive()
    if (!background) {
      this.owner.setTurnBusy(threadId !== undefined)
      this.owner.replaceState({
        ...(initialState.threadId === threadId ? initialState : threadId === undefined ? {} : { threadId }),
        available: false,
        busy: threadId !== undefined,
      })
    }
    if (
      this.owner.state().pendingCreation !== undefined
      || threadId === undefined && nativeComposerCreationPending(composer)
    ) {
      this.retireFocusRead('superseded')
      await selectionClient.refresh({ scope: this.owner.currentSubmissionScope(), idle: false }, () => {
        if (this.isCurrent(generation, threadId)) {
          this.owner.replaceState(pendingNativeComposerSelection(selectionClient.snapshot()))
        }
      })
      return
    }
    if (control === undefined) {
      this.retireFocusRead('superseded')
      if (!this.controlPending) logComposerTiming('control', this.owner.state().cachedDisplay ? 'cached' : 'pending')
      this.controlPending = true
      if (trigger !== undefined && controlDiscoveryAttempt < nativeProviderTiming.controlAttempts) {
        this.discoveryRetry = setTimeout(() => {
          delete this.discoveryRetry
          if (
            this.isCurrent(generation, threadId)
            && (locateNativeModelProviderSeat(document, composer)?.trigger === trigger
              || locateNativeQuestionModelTrigger(document, composer) === trigger)
          ) void this.run(controlDiscoveryAttempt + 1, refreshedConfig, optimisticConfig)
        }, nativeProviderTiming.controlRetryMs)
      }
      return
    }
    this.controlPending = false
    const startedAt = performance.now()
    const turnGeneration = this.owner.turnGeneration()
    let refreshState: 'ready' | 'failed' | 'stale' = 'stale'
    // Native startup mutates the DOM while these bridge reads are pending.
    // Keep their generation valid until they settle; a different thread/trigger
    // still starts a new generation through observeComposer's earlier branches.
    this.pendingControl = { generation, control: JSON.stringify(control) }
    const track = background || threadId !== undefined && confirmed !== undefined
    const previousFocusRead = this.activeFocusRead
    const focusRead = track ? selectionClient.beginBackgroundRead(this.owner.currentSubmissionScope()) : undefined
    this.activeFocusRead = focusRead === undefined ? undefined : { generation, finish: focusRead.finish }
    previousFocusRead?.finish('superseded')
    let reconciled: SelectionSnapshot | undefined
    const isClientDisposed = (): boolean => this.owner.disposed() || requestClient.isDisposed()
    const configRead = refreshedConfig
      ? { config: Promise.resolve(refreshedConfig) }
      : configCache.read(
        () => requestClient.request('config/read', { includeLayers: false, cwd: null }),
        background || optimisticConfig,
        {
          isDisposed: isClientDisposed,
          ...(background
            ? {
              onTimeout: consecutiveTimeouts => {
                if (!this.isCurrent(generation, threadId)) return
                const lastGood = configCache.lastGoodConfig()
                if (consecutiveTimeouts >= 2) {
                  logConfigReadStall({
                    consecutiveTimeouts,
                    hasLastGood: lastGood !== undefined,
                    threadReadHealthy: true,
                  }, startedAt)
                }
                this.scheduleConfigRecoveryProbe(generation, threadId, lastGood, true, 0)
              },
            }
            : {}),
        },
      )
    let coldBootThreadReadHealthy = false
    try {
      const baseline = await readNativeComposerBaseline(
        (method, params) => requestClient.request(method, params),
        threadId,
        () => this.isCurrent(generation, threadId),
        configRead.config,
        {
          onConfigTimeout: ({ error, threadReadHealthy }) => {
            if (!this.isCurrent(generation, threadId)) return undefined
            coldBootThreadReadHealthy = threadReadHealthy
            const consecutiveTimeouts = configCache.consecutiveTimeouts
            const fallback = threadReadHealthy ? configCache.fallbackConfigOnTimeout(error) : undefined
            const hasLastGood = fallback !== undefined || configCache.lastGoodConfig() !== undefined
            if (fallback !== undefined) {
              logComposerTiming('config/read', 'degraded-last-good', startedAt, {
                consecutiveTimeouts: Math.max(1, consecutiveTimeouts),
                hasLastGood: true,
                threadReadHealthy,
              })
            }
            if (consecutiveTimeouts >= 2) {
              logConfigReadStall({ consecutiveTimeouts, hasLastGood, threadReadHealthy }, startedAt)
            }
            return fallback
          },
        },
      )
      if (!baseline) return
      const { config, thread } = baseline
      const busy = threadId === undefined ? false : thread === undefined ? undefined : threadBusy(thread)
      if (busy === undefined) return
      const currentTurnBusy = (): boolean =>
        this.owner.turnGeneration() === turnGeneration ? busy : this.owner.turnBusy()
      if (this.owner.turnGeneration() === turnGeneration) this.owner.setTurnBusy(busy, threadId)
      const effective = threadId === undefined ? undefined : this.owner.effectiveForThread(threadId)
      const { provider, model, catalogIdentity, nativeModelsScope, providerNames } = nativeComposerBaselineRouting(
        baseline,
        control,
        effective,
        threadId,
      )
      this.owner.setProviderNames(providerNames)
      const navigation = this.owner.navigationGeneration()
      refreshNativeComposerModels(
        nativeModelSource,
        catalogIdentity,
        provider ?? string(config.model_provider) ?? 'openai',
        nativeProviderModelList(
          provider ?? string(config.model_provider) ?? 'openai',
          params => requestClient.request('model/list', params),
        ),
        () => this.owner.isCurrent(navigation, threadId) && this.owner.catalogIdentity() === catalogIdentity,
        () => this.owner.republishState(),
      )
      if (!this.isCurrent(generation, threadId)) return
      this.owner.applyCatalogBaseline({ threadId, catalogIdentity, control, provider, model, nativeModelsScope })
      // Read the Host binding before exposing a native config default as the selected provider.
      const persistedEffort = threadId !== undefined && thread?.id === threadId
          && thread.modelProvider === provider && thread.model === model
          && isModelReasoningEffort(thread.reasoningEffort)
        ? thread.reasoningEffort
        : undefined
      if (background || persistedEffort !== undefined) this.suppressedGenerationValue = generation
      const refresh = focusRead?.refresh ?? selectionClient.refresh
      await refresh({
        scope: this.owner.currentSubmissionScope(),
        idle: !currentTurnBusy(),
        ...(persistedEffort === undefined
          ? {}
          : { reasoningEffort: persistedEffort, restoredReasoningEffort: persistedEffort }),
        ...(model === undefined || provider === undefined ? {} : { effective: { providerId: provider, model } }),
      }, () => {
        if (!this.isCurrent(generation, threadId)) return
        const projection = selectionClient.snapshot()
        reconciled = refreshedNativeComposerSelection(
          threadId,
          baseline,
          control,
          projection,
          currentTurnBusy(),
          background || confirmed === undefined
            ? confirmed
            : { ...confirmed, reasoningEffort: control.reasoningEffort },
        )
        if (!background) this.owner.replaceState(this.owner.protectState(reconciled, control))
      })
      if (this.suppressedGenerationValue === generation) {
        this.suppressedGenerationValue = undefined
        if (reconciled && this.isCurrent(generation, threadId)) {
          const currentControl = this.owner.modelControl() ?? control
          this.owner.replaceState(this.owner.protectState(
            settledBackgroundComposerSelection(
              threadId,
              baseline,
              currentControl,
              selectionClient.snapshot(),
              currentTurnBusy(),
              confirmed,
            ),
            currentControl,
          ))
        }
      }
      if (
        this.isCurrent(generation, threadId) && selectionClient.snapshot().available && this.owner.state().available
      ) {
        this.resetBusyReconcile()
      }
      refreshState = this.isCurrent(generation, threadId) ? 'ready' : 'stale'
      if (baseline.degradedLastGood && this.isCurrent(generation, threadId)) {
        this.scheduleConfigRecoveryProbe(generation, threadId, config, true, 0)
      }
      reconcileNativeComposerConfig(
        configRead.refreshed,
        config,
        () => this.isCurrent(generation, threadId),
        config => this.run(0, config),
      )
    } catch (error) {
      refreshState = 'failed'
      const configReadTimeout = isConfigReadTimeoutError(error)
      if (!background && this.isCurrent(generation, threadId)) {
        const { unavailableReason: _previousReason, ...currentState } = this.owner.state()
        this.owner.replaceState({
          ...currentState,
          available: false,
          busy: false,
          ...(configReadTimeout ? { unavailableReason: 'config-read-timeout' as const } : {}),
        })
      }
      if (configReadTimeout && this.isCurrent(generation, threadId)) {
        this.scheduleConfigRecoveryProbe(generation, threadId, undefined, coldBootThreadReadHealthy, 0)
      }
    } finally {
      const superseded = !this.isCurrent(generation, threadId)
      this.retireFocusRead(
        refreshState === 'ready' && reconciled !== undefined ? true : superseded ? 'superseded' : false,
        generation,
      )
      logComposerTiming('refresh', refreshState, startedAt)
      if (this.suppressedGenerationValue === generation) this.suppressedGenerationValue = undefined
      if (this.pendingControl?.generation === generation) this.pendingControl = undefined
    }
  }
}
