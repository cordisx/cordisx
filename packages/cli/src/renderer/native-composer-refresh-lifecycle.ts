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
import { logComposerTiming } from './native-composer-diagnostics.js'
import { type nativeComposerConfigCache, reconcileNativeComposerConfig } from './native-composer-config-cache.js'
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
  type SelectionSnapshot,
  string,
} from './native-model-provider-state.js'
import type { NativeSubmissionScope } from './native-provider-selection-contracts.js'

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
  private controlPending = false

  constructor(private readonly owner: RefreshLifecycleOwner) {}

  invalidate(): void {
    this.generation += 1
  }

  dispose(): void {
    this.generation += 1
    this.clearRetry()
    this.suppressedGenerationValue = undefined
    this.pendingControl = undefined
  }

  clearRetry(): void {
    if (this.discoveryRetry === undefined) return
    clearTimeout(this.discoveryRetry)
    delete this.discoveryRetry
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

  async run(controlDiscoveryAttempt = 0, refreshedConfig?: Record<string, unknown>): Promise<void> {
    this.clearRetry()
    const generation = ++this.generation
    const { document, composer, selectionClient, configCache, requestClient, nativeModelSource } = this.owner
    const threadId = currentThreadId(document, composer)
    const seat = locateNativeModelProviderMountSeat(document, composer)
    const questionTrigger = locateNativeQuestionModelTrigger(document, composer)
    const trigger = seat?.trigger ?? questionTrigger
    const control = trigger === undefined ? undefined : locateNativeModelSelectionControl(trigger)
    const initialState = this.owner.state()
    const confirmed = initialState.threadId === threadId ? initialState : undefined
    if (trigger && trigger !== questionTrigger && !nativeModelProviderInteractionAllowed(trigger)) {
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
      await selectionClient.refresh({ scope: this.owner.currentSubmissionScope(), idle: false }, () => {
        if (this.isCurrent(generation, threadId)) {
          this.owner.replaceState(pendingNativeComposerSelection(selectionClient.snapshot()))
        }
      })
      return
    }
    if (control === undefined) {
      if (!this.controlPending) logComposerTiming('control', this.owner.state().cachedDisplay ? 'cached' : 'pending')
      this.controlPending = true
      if (trigger !== undefined && controlDiscoveryAttempt < nativeProviderTiming.controlAttempts) {
        this.discoveryRetry = setTimeout(() => {
          delete this.discoveryRetry
          if (
            this.isCurrent(generation, threadId)
            && locateNativeModelProviderSeat(document, composer)?.trigger === trigger
          ) void this.run(controlDiscoveryAttempt + 1)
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
    const focusRead = track ? selectionClient.beginBackgroundRead(this.owner.currentSubmissionScope()) : undefined
    let reconciled: SelectionSnapshot | undefined
    const configRead = refreshedConfig
      ? { config: Promise.resolve(refreshedConfig) }
      : configCache.read(
        () => requestClient.request('config/read', { includeLayers: false, cwd: null }),
        background,
      )
    try {
      const baseline = await readNativeComposerBaseline(
        (method, params) => requestClient.request(method, params),
        threadId,
        () => this.isCurrent(generation, threadId),
        configRead.config,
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
        string(config.model_provider) ?? 'openai',
        params => requestClient.request('model/list', params),
        () => this.owner.isCurrent(navigation, threadId) && this.owner.catalogIdentity() === catalogIdentity,
        () => this.owner.republishState(),
      )
      if (!this.isCurrent(generation, threadId)) return
      this.owner.applyCatalogBaseline({ threadId, catalogIdentity, control, provider, model, nativeModelsScope })
      // Read the Host binding before exposing a native config default as the selected provider.
      if (background) this.suppressedGenerationValue = generation
      const refresh = focusRead?.refresh ?? selectionClient.refresh
      await refresh({
        scope: this.owner.currentSubmissionScope(),
        idle: !currentTurnBusy(),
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
          confirmed,
        )
        if (!background) this.owner.replaceState(this.owner.protectState(reconciled, control))
      })
      if (background && this.suppressedGenerationValue === generation) {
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
      refreshState = this.isCurrent(generation, threadId) ? 'ready' : 'stale'
      reconcileNativeComposerConfig(
        configRead.refreshed,
        config,
        () => this.isCurrent(generation, threadId),
        config => this.run(0, config),
      )
    } catch {
      refreshState = 'failed'
      if (!background && this.isCurrent(generation, threadId)) {
        this.owner.replaceState({ ...this.owner.state(), available: false, busy: false })
      }
    } finally {
      const superseded = !this.isCurrent(generation, threadId)
      focusRead?.finish(refreshState === 'ready' && reconciled !== undefined ? true : superseded ? 'superseded' : false)
      logComposerTiming('refresh', refreshState, startedAt)
      if (this.suppressedGenerationValue === generation) this.suppressedGenerationValue = undefined
      if (this.pendingControl?.generation === generation) this.pendingControl = undefined
    }
  }
}
