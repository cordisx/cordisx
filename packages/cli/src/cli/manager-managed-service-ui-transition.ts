import type { ManagerManagedServiceUICapability } from './manager-managed-service-ui.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ManagerManagedServiceUIGate } from './manager-managed-service-ui-gate.js'
import { sameCapabilities } from './manager-managed-service-ui-selection.js'

interface Participant {
  readonly context: ManagerRendererChannelContext
  fence: number
}

/** Keep renderer activity parked until the owner proves that the service fleet settled. */
export async function reserveManagerManagedServiceUITransition<P extends Participant>(input: {
  readonly gate: ManagerManagedServiceUIGate
  readonly participants: () => readonly P[]
  readonly currentParticipant: (participant: P) => boolean
  readonly assertCurrent: (participant: P) => void
  readonly retire: (participant: P) => void
  readonly ownerCurrent: () => boolean
  readonly fence: () => number
  readonly capabilities: () => readonly ManagerManagedServiceUICapability[]
  readonly reserveContinuity: () => { finish(): number | undefined; cancel(): boolean }
  readonly acquired?: (
    participants: readonly P[],
    capabilities: readonly ManagerManagedServiceUICapability[],
    lease: Awaited<ReturnType<ManagerManagedServiceUIGate['reserve']>>,
  ) => void
  readonly adopt?: (
    capabilities: readonly ManagerManagedServiceUICapability[],
    outcome: 'commit' | 'rollback',
  ) => boolean
  readonly prepareRollback?: () => Promise<boolean>
  readonly ended?: () => void
  readonly timeoutMs?: number
}): Promise<{
  isCurrent(): boolean
  resume(outcome?: 'commit' | 'rollback'): boolean
  prepareRollback(): Promise<boolean>
  cancel(): boolean
  fence(): void
}> {
  const unavailable = () => new Error('MANAGED_SERVICE_UI_UNAVAILABLE')
  if (!input.gate.open) throw unavailable()
  const cohort = input.participants()
  const initialFence = input.fence()
  const capabilities = input.capabilities()
  for (const participant of cohort) input.assertCurrent(participant)
  const current = () => {
    try {
      return input.ownerCurrent() && input.participants().length === cohort.length
        && cohort.every(participant => input.currentParticipant(participant) && !participant.context.signal.aborted)
    } catch {
      return false
    }
  }
  let lease: Awaited<ReturnType<ManagerManagedServiceUIGate['reserve']>>
  try {
    lease = await input.gate.reserve(current, input.timeoutMs)
  } catch {
    if (!input.gate.open) { for (const participant of cohort) input.retire(participant) }
    throw unavailable()
  }
  let continuity: ReturnType<typeof input.reserveContinuity> | undefined
  try {
    if (
      !lease.isCurrent() || input.fence() !== initialFence
      || !sameCapabilities(capabilities, input.capabilities()) || input.fence() !== initialFence
    ) throw unavailable()
    continuity = input.reserveContinuity()
    input.acquired?.(cohort, capabilities, lease)
  } catch {
    try {
      continuity?.cancel()
    } catch { /* The reservation will remain fenced. */ }
    lease.fence()
    input.ended?.()
    for (const participant of cohort) input.retire(participant)
    throw unavailable()
  }
  let ended = false
  const fail = () => {
    if (ended) return
    ended = true
    try {
      continuity!.cancel()
    } catch { /* Failed continuity remains fenced. */ }
    lease.fence()
    for (const participant of cohort) input.retire(participant)
    input.ended?.()
  }
  const stable = (expected: number): boolean => {
    try {
      return lease.isCurrent() && input.fence() === expected
    } catch {
      return false
    }
  }
  return {
    isCurrent: () => !ended && lease.isCurrent(),
    prepareRollback: async () => {
      if (ended || !lease.isCurrent()) return false
      try {
        return input.prepareRollback ? await input.prepareRollback() : true
      } catch {
        return false
      }
    },
    resume: (outcome = 'commit') => {
      if (ended || !lease.isCurrent()) {
        fail()
        return false
      }
      let next: number | undefined
      try {
        next = continuity!.finish()
      } catch { /* The result is unavailable. */ }
      let current: readonly ManagerManagedServiceUICapability[]
      try {
        current = input.capabilities()
      } catch {
        fail()
        return false
      }
      if (
        next === undefined || !stable(next)
        || (input.adopt ? !input.adopt(current, outcome) : !sameCapabilities(capabilities, current)) || !stable(next)
      ) {
        fail()
        return false
      }
      for (const participant of cohort) participant.fence = next
      if (!lease.release()) {
        fail()
        return false
      }
      ended = true
      input.ended?.()
      return true
    },
    cancel: () => {
      if (ended || !lease.isCurrent()) {
        fail()
        return false
      }
      let canceled = false
      try {
        canceled = continuity!.cancel()
      } catch { /* The result is unavailable. */ }
      if (
        !canceled || !stable(initialFence) || !sameCapabilities(capabilities, input.capabilities())
        || !lease.release()
      ) {
        fail()
        return false
      }
      ended = true
      input.ended?.()
      return true
    },
    fence: fail,
  }
}
