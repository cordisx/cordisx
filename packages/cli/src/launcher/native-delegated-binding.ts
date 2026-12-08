import { createHash } from 'node:crypto'
import type { nativeRemoteQueueComposition } from './native-remote-queue-composition.js'

type QueueInputs = Parameters<typeof nativeRemoteQueueComposition>[0]
type Input = Pick<QueueInputs, 'attachedCodexMessages' | 'source'> & {
  cdp: Pick<QueueInputs['cdp'], 'queueReplayAllowed'>
  remote: Pick<QueueInputs['remote'], 'queueOwner' | 'matchesOwner'>
  control:
    & Pick<QueueInputs['control'], 'bindDelegatedScope'>
    & Partial<Pick<QueueInputs['control'], 'bindDirectSteerScope' | 'bindDirectStartScope' | 'bindDirectTargetScope'>>
  controller: Pick<QueueInputs['controller'], 'boundRemoteIdentity' | 'borrowRemoteQueueLease'>
}
/** Observe a lease for an already attached target. This read cannot prepare a credential or authorize a turn. */
export function bindDelegatedProviderStamp(input: Input) {
  const { remote, cdp, controller } = input
  const stamp = async ({ threadId, providerId, model, source, turn, direct, starting }: {
    threadId: string
    providerId: string
    model?: string
    source: string
    turn: string
    direct?: boolean
    starting?: boolean
  }) => {
    const checkOwner = input.attachedCodexMessages
    const scope = { source, turn, target: threadId, ...(direct ? { kind: 'desktop-direct' as const } : {}) }
    if (!checkOwner || !await checkOwner(scope, remote.matchesOwner)) return undefined
    const bound = controller.boundRemoteIdentity(threadId, providerId)
    if (!bound || model !== undefined && model !== bound.model) return undefined
    const selection = { threadId, providerId, model: bound.model }
    const owner = remote.queueOwner(selection), lease = controller.borrowRemoteQueueLease(selection)
    if (!owner || !lease || !lease.serviceFingerprint) return undefined
    const current = () => {
      const currentOwner = remote.queueOwner(selection)
      return controller.boundRemoteIdentity(threadId, providerId)?.generation === bound.generation
        && input.source(providerId) === 'remote' && (starting || cdp.queueReplayAllowed(threadId, selection))
        && currentOwner?.id === owner.id && currentOwner.generation === owner.generation
    }
    if (
      !current() || !await lease.validate() || !current()
      || !await checkOwner(scope, remote.matchesOwner) || !current()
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
  }
  input.control.bindDelegatedScope(stamp)
  input.control.bindDirectSteerScope?.(value => stamp({ ...value, source: value.threadId, direct: true }))
  input.control.bindDirectStartScope?.(value =>
    stamp({
      ...value,
      source: value.source ?? value.threadId,
      direct: value.source === undefined,
      starting: true,
    })
  )
  // A native caller can supply its observed source; without one this checks
  // only the Desktop input's target and does not claim caller attribution.
  input.control.bindDirectTargetScope?.(async ({ threadId, turn, source }) =>
    await input.attachedCodexMessages?.(
      source === undefined
        ? { source: threadId, target: threadId, turn, kind: 'desktop-direct' }
        : { source, target: threadId, turn },
      remote.matchesOwner,
    ) === true
  )
}
