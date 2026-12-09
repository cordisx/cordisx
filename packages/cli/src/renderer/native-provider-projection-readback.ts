import type { ModelReasoningEffort } from '../model-reasoning-capabilities.js'
import { logComposerTiming } from './native-composer-diagnostics.js'
import type { NativeSelectionOperation } from './native-provider-read-admission.js'
import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelection,
  NativeProviderSelectionCommandChannel,
  NativeProviderSelectionProjection,
  NativeSubmissionScope,
} from './native-provider-selection-contracts.js'

export async function refreshNativeProviderProjection(
  authority: MutableNativeSubmitAuthority,
  generation: number,
  ports: {
    disposed(): boolean
    generation(): number
    operations: Set<NativeSelectionOperation>
    read: NativeProviderSelectionCommandChannel['selectionRead']
    current(scope: NativeSubmissionScope, generation: number, revision: number): boolean
    replace(next: NativeProviderSelectionProjection): void
    submitting(): boolean
    unsynchronized: Set<string>
    synchronize(selection: NativeProviderSelection, effort?: ModelReasoningEffort): Promise<void>
    reject(reason: string): void
    emit(): void
    projection(): NativeProviderSelectionProjection
  },
  ready?: () => void,
): Promise<void> {
  if (ports.disposed() || generation !== ports.generation()) return
  const scope = authority.scope
  let settleRead!: () => void
  const settled = new Promise<void>(resolve => {
    settleRead = resolve
  })
  const operation = { scope, read: true as const, settled }
  ports.operations.add(operation)
  ports.emit()
  try {
    const startedAt = performance.now()
    const next = await ports.read({
      scope,
      ...(authority.effective === undefined ? {} : { effective: authority.effective }),
    }).then(next => {
      logComposerTiming('selection/read', next.available ? 'ready' : 'failed', startedAt)
      return next
    }, error => {
      logComposerTiming('selection/read', 'failed', startedAt)
      throw error
    })
    if (ports.current(scope, generation, next.revision)) {
      ports.replace(next)
      if (!ports.current(scope, generation, next.revision)) return
      ready?.()
      if (
        scope.threadId !== undefined && authority.idle && authority.restoredReasoningEffort !== undefined
        && !ports.submitting() && next.effective !== undefined && next.pending === undefined
        && next.pendingProviderIntent === undefined
        && authority.effective?.providerId === next.effective.providerId
        && authority.effective.model === next.effective.model
      ) {
        ports.unsynchronized.add(scope.threadId)
        try {
          await ports.synchronize(next.effective, authority.restoredReasoningEffort)
          if (ports.current(scope, generation, next.revision)) ports.unsynchronized.delete(scope.threadId)
        } catch {
          if (ports.current(scope, generation, next.revision)) ports.reject('submission-rejected')
        }
      }
    }
  } catch {
    if (ports.current(scope, generation, ports.projection().revision)) {
      ports.replace({ ...ports.projection(), available: false })
    }
  } finally {
    ports.operations.delete(operation)
    ports.emit()
    settleRead()
  }
}
