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

/** Replace a thread's retired remote lease only when the exact prior binding is still current. */
export async function rebindRemoteBinding(
  bindings: Map<string, ActiveBinding>,
  input: Readonly<{
    threadId: string
    providerId: string
    model: string
    expectedGeneration: string
    credential: SubmissionLease
  }>,
  disposed: () => boolean,
  source: ((providerId: string) => string | undefined) | undefined,
  replaceBinding: (binding: ActiveBinding) => Promise<void>,
): Promise<Readonly<{ model: string; generation: string }> | undefined> {
  const fingerprint = input.credential.serviceFingerprint
  if (
    disposed() || source?.(input.providerId) !== 'remote' || !fingerprint || !/^[0-9a-f]{64}$/u.test(fingerprint)
    || input.credential.current?.() === false
  ) return undefined
  const prior = boundRemoteIdentity(bindings, input.threadId, input.providerId, disposed(), source)
  if (!prior || prior.model !== input.model || prior.generation !== input.expectedGeneration) return undefined
  await replaceBinding({
    threadId: input.threadId,
    selection: { providerId: input.providerId, model: input.model },
    serviceGeneration: input.credential.serviceGeneration,
    credential: input.credential,
  })
  return boundRemoteIdentity(bindings, input.threadId, input.providerId, disposed(), source)
}

export function remoteBindingAccessors(
  bindings: Map<string, ActiveBinding>,
  disposed: () => boolean,
  source: ((providerId: string) => string | undefined) | undefined,
  replaceBinding: (binding: ActiveBinding) => Promise<void>,
) {
  return {
    boundRemoteIdentity: (threadId: string, providerId: string) =>
      boundRemoteIdentity(bindings, threadId, providerId, disposed(), source),
    borrowRemoteQueueLease: (input: Readonly<{ threadId: string; providerId: string; model: string }>) =>
      borrowRemoteQueueBinding(bindings, input, disposed, source),
    rebindRemoteLease: (
      input: Readonly<{
        threadId: string
        providerId: string
        model: string
        expectedGeneration: string
        credential: SubmissionLease
      }>,
    ) => rebindRemoteBinding(bindings, input, disposed, source, replaceBinding),
    async validateRemoteBinding(
      input: Readonly<{ threadId: string; providerId: string; model: string; serviceFingerprint: string }>,
    ) {
      const lease = borrowRemoteQueueBinding(bindings, input, disposed, source)
      return !!lease && lease.serviceFingerprint === input.serviceFingerprint && await lease.validate()
    },
  }
}
