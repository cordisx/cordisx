import type {
  NativeSubmissionControllerOptions,
  NativeSubmissionPreparation,
  NativeSubmissionScope,
  NativeSubmissionSelectionSnapshot,
} from './native-submission-controller-contracts.js'
import type { NormalizedNativeSubmissionAction } from '../renderer/native-provider-submission-policy.js'
import type { PreparedOperation } from './native-submission-records.js'
import { validText } from './native-submission-records.js'

/** A Resume never stages a selection or creates another thread; only its exact stopped turn is admitted. */
export function createNativeInterruptedResumeGuard(
  options: Pick<NativeSubmissionControllerOptions, 'selection' | 'runtime' | 'providerSource' | 'readThreadProvider'>,
  disposed: () => boolean,
  operations: () => Iterable<PreparedOperation>,
) {
  const preparations = new Set<string>()
  return {
    async run(
      scope: NativeSubmissionScope,
      action: NormalizedNativeSubmissionAction,
      prepare: (
        current: (snapshot: NativeSubmissionSelectionSnapshot) => Promise<boolean>,
      ) => Promise<NativeSubmissionPreparation>,
    ): Promise<NativeSubmissionPreparation> {
      if (disposed()) return { kind: 'reject', reason: 'stale-operation' }
      const resume = action.intent === 'resume-interrupted'
      if (
        resume && (!scope.threadId || scope.threadId !== action.threadId
          || typeof action.resumeTurnId !== 'string' || !validText(action.resumeTurnId, 512)
          || action.continuationAvailable === true || preparations.has(scope.threadId))
      ) {
        return { kind: 'reject', reason: 'unsupported-submission-intent' }
      }
      if (!resume && action.resumeTurnId !== undefined) {
        return { kind: 'reject', reason: 'unsupported-submission-intent' }
      }
      if (resume && options.selection.snapshot(scope).pending !== undefined) {
        return { kind: 'reject', reason: 'unsupported-submission-intent' }
      }
      if (resume) preparations.add(scope.threadId!)
      const current = async (snapshot: NativeSubmissionSelectionSnapshot): Promise<boolean> => {
        if (!resume) return true
        try {
          const readSource = () =>
            snapshot.effective.providerId === 'openai'
              ? 'openai'
              : options.providerSource?.(snapshot.effective.providerId)
          const source = readSource()
          if (
            disposed() || !scope.threadId || !options.runtime.readInterruptedTurn
            || (source !== 'openai' && source !== 'config' && source !== 'remote')
            || !await options.runtime.revalidate(scope, true)
            || await options.runtime.readInterruptedTurn(scope) !== action.resumeTurnId
            || (options.readThreadProvider !== undefined
              && await options.readThreadProvider(scope.threadId) !== snapshot.effective.providerId)
            || !await options.runtime.revalidate(scope, true)
            || readSource() !== source
          ) return false
          const live = options.selection.snapshot(scope)
          return ![...operations()].some(operation => operation.scope.threadId === scope.threadId)
            && live.revision === snapshot.revision && live.pending === undefined
            && live.pendingProviderIntent === undefined
            && live.effective.providerId === snapshot.effective.providerId
            && live.effective.model === snapshot.effective.model
        } catch {
          return false
        }
      }
      try {
        return await prepare(current)
      } finally {
        if (resume) preparations.delete(scope.threadId!)
      }
    },
  }
}
