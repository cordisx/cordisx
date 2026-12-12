import { createHash } from 'node:crypto'
import type { nativeRemoteQueueComposition } from './native-remote-queue-composition.js'

type QueueInputs = Parameters<typeof nativeRemoteQueueComposition>[0]
type Input = Pick<QueueInputs, 'attachedCodexMessages' | 'source'> & {
  cdp: Pick<QueueInputs['cdp'], 'queueReplayAllowed'>
  remote: Pick<QueueInputs['remote'], 'queueOwner' | 'matchesOwner'> & Partial<Pick<QueueInputs['remote'], 'prepare'>>
  control:
    & Pick<QueueInputs['control'], 'bindDelegatedScope'>
    & Partial<Pick<QueueInputs['control'], 'bindDirectSteerScope' | 'bindDirectStartScope' | 'bindDirectTargetScope'>>
  controller:
    & Pick<QueueInputs['controller'], 'boundRemoteIdentity' | 'borrowRemoteQueueLease'>
    & Partial<Pick<QueueInputs['controller'], 'rebindRemoteLease'>>
}
/** Observe a lease for an already attached target, recovering a retired lease from the same healthy remote owner. */
export function bindDelegatedProviderStamp(input: Input) {
  const { remote, cdp, controller } = input
  const recovering = new Map<string, Promise<Readonly<{ model: string; generation: string }> | undefined>>()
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
    const owner = remote.queueOwner(selection)
    if (!owner) return undefined
    const current = (expectedGeneration: string) => {
      const currentOwner = remote.queueOwner(selection)
      return controller.boundRemoteIdentity(threadId, providerId)?.generation === expectedGeneration
        && input.source(providerId) === 'remote' && (starting || cdp.queueReplayAllowed(threadId, selection))
        && currentOwner?.id === owner.id && currentOwner.generation === owner.generation
    }
    if (!current(bound.generation)) return undefined
    let activeBound = bound
    let lease = controller.borrowRemoteQueueLease(selection)
    const borrowedValid = !!lease && !!lease.serviceFingerprint && lease.current?.() !== false
      && await lease.validate().catch(() => false)
    if (!borrowedValid) {
      if (
        !remote.prepare || !controller.rebindRemoteLease || !current(bound.generation)
        || !await checkOwner(scope, remote.matchesOwner) || !current(bound.generation)
      ) return undefined
      const recoveryKey = JSON.stringify([
        threadId,
        providerId,
        bound.model,
        bound.generation,
        owner.id,
        owner.generation,
      ])
      let pending = recovering.get(recoveryKey)
      if (!pending) {
        pending = (async () => {
          let fresh: Awaited<ReturnType<NonNullable<Input['remote']['prepare']>>> | undefined
          try {
            fresh = await remote.prepare!(selection)
            if (
              !fresh.serviceFingerprint || !current(bound.generation)
              || !await fresh.validate().catch(() => false)
              || !await checkOwner(scope, remote.matchesOwner)
              || !current(bound.generation)
            ) {
              await fresh.dispose().catch(() => {})
              return undefined
            }
            const rebound = await controller.rebindRemoteLease!({
              threadId,
              providerId,
              model: bound.model,
              expectedGeneration: bound.generation,
              credential: fresh,
            })
            if (!rebound) {
              await fresh.dispose().catch(() => {})
              return undefined
            }
            return rebound
          } catch {
            await fresh?.dispose().catch(() => {})
            return undefined
          }
        })().finally(() => {
          if (recovering.get(recoveryKey) === pending) recovering.delete(recoveryKey)
        })
        recovering.set(recoveryKey, pending)
      }
      const rebound = await pending
      if (!rebound) return undefined
      activeBound = rebound
      lease = controller.borrowRemoteQueueLease(selection)
    }
    if (
      !lease || !lease.serviceFingerprint || !current(activeBound.generation)
      || !await checkOwner(scope, remote.matchesOwner) || !current(activeBound.generation)
    ) return undefined
    return createHash('sha256').update(
      JSON.stringify([
        threadId,
        providerId,
        activeBound.model,
        activeBound.generation,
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
