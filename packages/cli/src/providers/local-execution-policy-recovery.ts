import type {
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXSessionProjection,
  CordisXTaskControlOutcome,
} from '../platform-contracts.js'
import type { SessionExecutionReviewResult } from '../session-execution-review.js'

/** Recover a missing observation only after an exact Host-owned user action. */
export async function recoverLocalExecutionPolicy(input: {
  readonly session: CordisXPlatformSessionRef
  readonly current: () => boolean
  readonly actor: AbortSignal
  readonly read: () => Promise<CordisXPlatformResult<CordisXSessionProjection>>
  readonly resume: (beforeEffect: () => boolean) => Promise<CordisXPlatformResult<CordisXTaskControlOutcome>>
}): Promise<SessionExecutionReviewResult> {
  const live = () => !input.actor.aborted && input.current()
  const same = (ref: CordisXPlatformSessionRef) =>
    ref.providerId === input.session.providerId && ref.remoteSessionId === input.session.remoteSessionId
  if (!live()) return { status: 'unavailable' }
  let dispatched = false
  try {
    const before = await input.read()
    if (!live() || !before.ok || !same(before.value.ref) || before.value.state !== 'active') {
      return { status: 'unavailable' }
    }
    if (before.value.executionPolicy?.access === 'observed') {
      return { status: 'recovered', session: input.session, policy: before.value.executionPolicy }
    }
    if (
      before.value.executionPolicyRecovery !== 'resume-to-observe-v1'
      || before.value.connectionState !== 'resume-required'
      || before.value.turns.some(turn => turn.state === 'in-progress' || turn.state === 'unknown')
    ) return { status: 'unavailable' }
    const resumed = await input.resume(() => {
      if (!live()) return false
      dispatched = true
      return true
    })
    if (!resumed.ok || resumed.value.action !== 'continue' || !same(resumed.value.session.ref) || !live()) {
      return { status: dispatched ? 'unconfirmed' : 'unavailable' }
    }
    const after = await input.read()
    if (
      !live() || !after.ok || !same(after.value.ref) || after.value.state !== 'active'
      || after.value.executionPolicy?.access !== 'observed'
    ) return { status: 'unconfirmed' }
    return { status: 'recovered', session: input.session, policy: after.value.executionPolicy }
  } catch {
    return { status: dispatched ? 'unconfirmed' : 'unavailable' }
  }
}
