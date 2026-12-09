import type { SelectionPatch, SelectionSnapshot } from './native-model-provider-state.js'
import type { NativeModelSelectionControl } from './adapter/native-model-provider-seat.js'
import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'

/** Coalesce settings notifications until the current selection operation releases its fence. */
export class NativeSettingsReconciliation {
  private pending = false
  private tier: 'priority' | null | undefined
  private effort: string | undefined
  private effortModel: string | undefined
  private effortProvider: string | undefined
  private revision = 0
  constructor(
    private readonly owner: {
      invalidate(): void
      publish(patch?: SelectionPatch): void
      ready(): boolean
      reconcile(): void
      matchesStorage(event: StorageEvent): boolean
    },
  ) {}

  update(patch?: SelectionPatch): void {
    this.owner.invalidate()
    this.revision++
    if (patch && Object.hasOwn(patch, 'serviceTier')) this.tier = patch.serviceTier
    if (patch && Object.hasOwn(patch, 'reasoningEffort')) {
      this.effort = isModelReasoningEffort(patch.reasoningEffort) ? patch.reasoningEffort : undefined
      this.effortModel = typeof patch.model === 'string' ? patch.model : undefined
      this.effortProvider = typeof patch.modelProvider === 'string' ? patch.modelProvider : undefined
    }
    this.pending = true
    this.owner.publish(patch)
  }

  flush(): void {
    if (!this.pending || !this.owner.ready()) return
    this.pending = false
    this.owner.reconcile()
  }

  epoch(): number {
    return this.revision
  }
  clearTierIfUnchanged(epoch: number): void {
    if (epoch === this.revision) this.tier = undefined
  }
  protect(state: SelectionSnapshot, control: NativeModelSelectionControl): SelectionSnapshot {
    // A server-confirmed settings event can arrive before React commits the
    // corresponding menu props. Do not let that old control erase the actual
    // setting during its background readback. A later event (including low)
    // supersedes this receipt; navigation resets it in the owning transport.
    if (this.effortModel !== state.model || this.effortProvider !== state.modelProvider) {
      this.effort = undefined
      this.effortModel = undefined
      this.effortProvider = undefined
    }
    const effort = this.effort
    const tier = this.tier
    if (effort !== undefined && control.reasoningEffort === effort) this.effort = undefined
    if (tier !== undefined && control.serviceTierKnown && control.serviceTier === tier) this.tier = undefined
    if (
      (effort === undefined || state.reasoningEffort === effort) && (tier === undefined || state.serviceTier === tier)
    ) {
      return state
    }
    return {
      ...state,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      ...(tier === undefined ? {} : { serviceTier: tier }),
    }
  }

  readonly focus = (): void => {
    if (this.owner.ready()) this.owner.reconcile()
  }
  readonly storage = (event: StorageEvent): void => {
    if (this.owner.matchesStorage(event)) this.focus()
  }
  reset(): void {
    this.pending = false
    this.tier = undefined
    this.effort = undefined
    this.effortModel = undefined
    this.effortProvider = undefined
    this.revision++
  }
}
