import type { NativeProviderSelection } from '../renderer/native-provider-submission-policy.js'
import type { ActiveBinding, SubmissionLease } from './native-submission-records.js'
import { validNativeSubmissionLease } from './native-submission-runtime-validation.js'

/** Reuse only the current valid binding; retired credentials must be prepared again. */
export async function borrowRemoteBinding(
  bindings: Map<string, ActiveBinding>,
  threadId: string | undefined,
  selection: NativeProviderSelection,
  disposed: () => boolean,
): Promise<SubmissionLease | undefined> {
  const binding = threadId === undefined ? undefined : bindings.get(threadId)
  if (
    threadId === undefined || binding?.selection.providerId !== selection.providerId
    || binding.selection.model !== selection.model
  ) return undefined
  const valid = await validNativeSubmissionLease(binding.credential)
  if (disposed() || bindings.get(threadId) !== binding) throw new Error('Remote effective binding changed')
  if (valid) return binding.credential
  bindings.delete(threadId)
  await binding.credential.dispose()
  return undefined
}
