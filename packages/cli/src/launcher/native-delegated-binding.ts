import { createHash } from 'node:crypto'
import type { nativeRemoteQueueComposition } from './native-remote-queue-composition.js'

type QueueInputs = Parameters<typeof nativeRemoteQueueComposition>[0]
type Input = Pick<QueueInputs, 'attachedCodexMessages' | 'source'> & {
  cdp: Pick<QueueInputs['cdp'], 'queueReplayAllowed'>
  remote: Pick<QueueInputs['remote'], 'queueOwner' | 'matchesOwner'>
  control: Pick<QueueInputs['control'], 'bindDelegatedScope'>
  controller: Pick<QueueInputs['controller'], 'boundRemoteIdentity' | 'borrowRemoteQueueLease'>
}
/** Observe a lease for an already attached target. This read cannot prepare a credential or authorize a turn. */
export function bindDelegatedProviderStamp(input: Input) {
  const { remote, cdp, controller } = input
  input.control.bindDelegatedScope(async ({ threadId, providerId, model, source, turn }) => {
    const checkOwner = input.attachedCodexMessages
    if (!checkOwner || !await checkOwner({ source, turn, target: threadId }, remote.matchesOwner)) return undefined
    const bound = controller.boundRemoteIdentity(threadId, providerId)
    if (!bound || model !== undefined && model !== bound.model) return undefined
    const selection = { threadId, providerId, model: bound.model }
    const owner = remote.queueOwner(selection), lease = controller.borrowRemoteQueueLease(selection)
    if (!owner || !lease || !lease.serviceFingerprint) return undefined
    const current = () => {
      const currentOwner = remote.queueOwner(selection)
      return controller.boundRemoteIdentity(threadId, providerId)?.generation === bound.generation
        && input.source(providerId) === 'remote' && cdp.queueReplayAllowed(threadId, selection)
        && currentOwner?.id === owner.id && currentOwner.generation === owner.generation
    }
    if (
      !current() || !await lease.validate() || !current()
      || !await checkOwner({ source, turn, target: threadId }, remote.matchesOwner) || !current()
    ) return undefined
    return createHash('sha256').update(
      JSON.stringify([
        threadId,
        providerId,
        bound.model,
        bound.generation,
        owner.id,
        owner.generation,
        lease.serviceFingerprint,
      ]),
    ).digest('hex')
  })
}
