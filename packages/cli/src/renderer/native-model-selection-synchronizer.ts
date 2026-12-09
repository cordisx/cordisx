interface NativeSelectionControl {
  readonly model: string
  readonly reasoningEffort?: string
  selectModel(model: string, effort?: string): Promise<void>
}

/** Synchronize an existing owned composer with the same current-generation fence. */
export async function synchronizeComposerModel(
  selection: { providerId: string; model: string },
  submittedEffort: import('../model-reasoning-capabilities.js').ModelReasoningEffort | undefined,
  resolver: import('./native-model-reasoning.js').ComposerModelReasoning,
  synchronizer: NativeModelSelectionSynchronizer,
  scopeKey: string,
  readControl: () => import('./adapter/native-model-provider-seat.js').NativeModelSelectionControl | undefined,
  assertCurrent: () => void,
) {
  const control = readControl()
  if (!control) throw new Error('Native model control unavailable')
  const reasoning = resolver.target(selection, control, submittedEffort)
  await synchronizer.synchronize({
    scopeKey,
    model: selection.model,
    effort: reasoning.effort,
    verifyEffort: submittedEffort !== undefined && reasoning.effort !== undefined,
    readControl,
    assertCurrent,
  })
  return nativeModelSynchronizationPatch(selection, reasoning, readControl())
}

/** Completed model labels and efforts come from the same audited selection. */
export function nativeModelSynchronizationPatch(
  selection: { providerId: string; model: string },
  reasoning: ReturnType<import('./native-model-reasoning.js').ComposerModelReasoning['target']>,
  control: import('./adapter/native-model-provider-seat.js').NativeModelSelectionControl | undefined,
) {
  return {
    modelProvider: selection.providerId,
    model: selection.model,
    reasoningEffort: reasoning.catalogBacked
      ? reasoning.effort ?? null
      : control?.reasoningEffort ?? reasoning.effort ?? null,
    reasoningEfforts: reasoning.catalogBacked ? reasoning.efforts : control?.reasoningEfforts ?? reasoning.efforts,
  }
}

/** Coalesce native updates and wait for React's committed selection before releasing Send. */
export class NativeModelSelectionSynchronizer {
  private pending: { readonly key: string; readonly completion: Promise<void> } | undefined

  async synchronize(options: {
    readonly scopeKey: string
    readonly model: string
    readonly effort: string | undefined
    readonly verifyEffort: boolean
    readonly readControl: () => NativeSelectionControl | undefined
    readonly assertCurrent: () => void
  }): Promise<void> {
    const { model, effort, verifyEffort, readControl, assertCurrent } = options
    assertCurrent()
    const control = readControl()
    if (!control) throw new Error('Native model control unavailable')
    const key = JSON.stringify([options.scopeKey, model, effort])
    if (this.pending?.key === key) await this.pending.completion
    else if (control.model !== model || verifyEffort && control.reasoningEffort !== effort) {
      const update = { key, completion: control.selectModel(model, effort) }
      this.pending = update
      try {
        await update.completion
      } finally {
        if (this.pending === update) this.pending = undefined
      }
    }
    for (let attempt = 0;; attempt++) {
      assertCurrent()
      const live = readControl()
      if (live?.model === model && (!verifyEffort || live.reasoningEffort === effort)) return
      if (attempt >= 80) throw new Error('Native model selection was not acknowledged')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
}
