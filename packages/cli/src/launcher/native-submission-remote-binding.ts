import { randomUUID } from 'node:crypto'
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

/** A queue borrows the existing thread binding; completing it must not release the thread's lease. */
export function borrowRemoteQueueBinding(
  bindings: Map<string, ActiveBinding>,
  selection: Readonly<{ threadId: string; providerId: string; model: string }>,
  disposed: () => boolean,
  source: ((providerId: string) => string | undefined) | undefined,
) {
  const binding = bindings.get(selection.threadId)
  const fingerprint = binding?.credential.serviceFingerprint
  const current = () =>
    !disposed() && source?.(selection.providerId) === 'remote'
    && bindings.get(selection.threadId) === binding
    && binding?.selection.providerId === selection.providerId && binding.selection.model === selection.model
    && binding.credential.serviceFingerprint === fingerprint
    && binding.credential.current?.() !== false
  if (!binding || !fingerprint || !/^[0-9a-f]{64}$/u.test(fingerprint) || !current()) return undefined
  return Object.freeze({
    serviceFingerprint: fingerprint,
    ...(binding.credential.current === undefined ? {} : {
      current: () => current() && binding.credential.current?.() === true,
    }),
    validate: async () => current() && await validNativeSubmissionLease(binding.credential) && current(),
    dispose: async () => {},
  })
}

// A replacement binding with identical visible settings still needs a new grant.
const identities = new WeakMap<ActiveBinding, string>()
export function boundRemoteIdentity(
  bindings: Map<string, ActiveBinding>,
  threadId: string,
  providerId: string,
  disposed: boolean,
  source: ((id: string) => string | undefined) | undefined,
) {
  const binding = bindings.get(threadId)
  if (disposed || source?.(providerId) !== 'remote' || binding?.selection.providerId !== providerId) return undefined
  let generation = identities.get(binding)
  if (!generation) {
    generation = randomUUID()
    identities.set(binding, generation)
  }
  return { model: binding.selection.model, generation }
}
