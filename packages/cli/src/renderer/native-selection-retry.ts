import type {
  NativeProviderSelection,
  NativeProviderSelectionProjection,
  NativeSubmissionScope,
} from './native-provider-selection-contracts.js'
import type { NativeSelectionOperation } from './native-provider-read-admission.js'

export async function retryNativeSelectionSynchronization(scope: NativeSubmissionScope, ports: {
  projection: NativeProviderSelectionProjection
  generation: number
  operations: Set<NativeSelectionOperation>
  emit(): void
  idle(): boolean
  synchronize(selection: NativeProviderSelection): Promise<void>
  current(scope: NativeSubmissionScope, generation: number, revision: number): boolean
  setSynchronized(threadId: string): void
}) {
  const effective = ports.projection.effective
  if (!ports.projection.available || effective === undefined || scope.threadId === undefined) return false
  const generation = ports.generation
  const revision = ports.projection.revision
  const operation = { scope }
  ports.operations.add(operation)
  ports.emit()
  try {
    if (!ports.current(scope, generation, revision) || !ports.idle()) return false
    await ports.synchronize(effective)
    if (
      !ports.current(scope, generation, revision) || !ports.idle()
      || ports.projection.pending !== undefined
    ) return false
    ports.setSynchronized(scope.threadId)
    return true
  } catch {
    return false
  } finally {
    ports.operations.delete(operation)
    ports.emit()
  }
}

export function createNativeSelectionRetryPorts(
  projection: () => NativeProviderSelectionProjection,
  generation: () => number,
  operations: () => Set<NativeSelectionOperation>,
  emit: () => void,
  idle: () => boolean,
  synchronize: (selection: NativeProviderSelection) => Promise<void>,
  current: (scope: NativeSubmissionScope, generation: number, revision: number) => boolean,
  setSynchronized: (threadId: string) => void,
) {
  return () => ({
    projection: projection(),
    generation: generation(),
    operations: operations(),
    emit,
    idle,
    synchronize,
    current,
    setSynchronized,
  })
}
