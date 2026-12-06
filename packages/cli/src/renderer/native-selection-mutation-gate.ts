import {
  type NativeSubmissionOrchestratorDescriptor,
  normalizeNativeSubmissionAction,
} from './adapter/native-submission-action-normalizer.js'
import { sameNativeSubmissionScope } from './native-provider-read-admission.js'
import type { NativeSendFailureCode } from './native-send-failure.js'
import { traceNativeSendRefusal } from './native-send-diagnostics.js'
import type { NativeSubmissionScope, NativeSubmitHookResult } from './native-provider-selection-contracts.js'

interface TrackedMutation {
  readonly scope: NativeSubmissionScope
  readonly settled: Promise<'accepted' | 'failed'>
}

interface WaitingSubmission {
  cancelled: boolean
  cancel(): void
}

interface MutationGateOwner {
  disposed(): boolean
  scope(): NativeSubmissionScope
  navigationGeneration(): number
  turnGeneration(): number
  turnBusy(): boolean
  publish(): void
  refuse(reason: NativeSendFailureCode, visible: boolean): void
}

/** Let one ordinary Send wait for a brief in-flight selection mutation on the same scope before preparing. */
export class NativeSelectionMutationGate {
  private readonly mutations = new Set<TrackedMutation>()
  private currentWait: WaitingSubmission | undefined

  constructor(private readonly owner: MutationGateOwner) {}

  get active(): boolean {
    const scope = this.owner.scope()
    return [...this.mutations].some(mutation => sameNativeSubmissionScope(mutation.scope, scope))
  }

  get waiting(): boolean {
    return this.currentWait !== undefined
  }

  cancelWaiting(): void {
    if (this.currentWait) {
      this.currentWait.cancelled = true
      this.currentWait.cancel()
    }
  }

  async track<T extends 'accepted' | 'busy' | 'unavailable'>(
    scope: NativeSubmissionScope,
    run: () => Promise<T>,
  ): Promise<T> {
    this.cancelWaiting()
    let finish!: (outcome: 'accepted' | 'failed') => void
    const settled = new Promise<'accepted' | 'failed'>(resolve => {
      finish = resolve
    })
    const mutation: TrackedMutation = { scope, settled }
    this.mutations.add(mutation)
    let outcome: 'accepted' | 'failed' = 'failed'
    try {
      const result = await run()
      if (result === 'accepted' && !this.owner.disposed() && sameNativeSubmissionScope(scope, this.owner.scope())) {
        outcome = 'accepted'
      }
      return result
    } finally {
      this.mutations.delete(mutation)
      if (!this.owner.disposed() && sameNativeSubmissionScope(scope, this.owner.scope())) {
        this.owner.publish()
      }
      finish(outcome)
    }
  }

  async submit(
    descriptor: NativeSubmissionOrchestratorDescriptor,
    next: () => Promise<NativeSubmitHookResult>,
  ): Promise<NativeSubmitHookResult> {
    if (this.owner.disposed()) return { allow: false }
    if (this.currentWait !== undefined) {
      return this.deny(descriptor, 'CX-SEND-BUSY', true)
    }
    const beforeScope = this.owner.scope()
    const inFlight = [...this.mutations].filter(mutation => sameNativeSubmissionScope(mutation.scope, beforeScope))
    if (inFlight.length === 0) return next()
    const intent = normalizeNativeSubmissionAction({ operationId: '', operationGeneration: 0 }, descriptor)
    if (
      descriptor.questionReply === true || intent.intent !== 'ordinary-send'
      || !beforeScope.threadId || intent.threadId !== beforeScope.threadId || this.owner.turnBusy()
    ) return next()

    const beforeNavigation = this.owner.navigationGeneration()
    const beforeTurn = this.owner.turnGeneration()
    let cancel!: () => void
    const cancelled = new Promise<'cancelled'>(resolve => {
      cancel = () => resolve('cancelled')
    })
    const wait: WaitingSubmission = { cancel, cancelled: false }
    this.currentWait = wait
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), 2_000)
    })
    const scopeCurrent = (): boolean =>
      !this.owner.disposed() && this.owner.navigationGeneration() === beforeNavigation
      && sameNativeSubmissionScope(beforeScope, this.owner.scope())
    try {
      let pending = inFlight
      while (pending.length > 0) {
        const outcome = await Promise.race([
          Promise.all(pending.map(mutation => mutation.settled)).then(results =>
            results.includes('failed') ? 'failed' : 'accepted'
          ),
          timeout,
          cancelled,
        ])
        if (outcome === 'timeout') return this.deny(descriptor, 'CX-SEND-READ-TIMEOUT', scopeCurrent())
        if (outcome === 'cancelled' || wait.cancelled || this.currentWait !== wait || !scopeCurrent()) {
          return this.deny(descriptor, 'CX-SEND-SCOPE', scopeCurrent())
        }
        if (outcome === 'failed') return this.deny(descriptor, 'CX-SEND-MODEL', scopeCurrent())
        if (this.owner.turnGeneration() !== beforeTurn || this.owner.turnBusy()) {
          return this.deny(descriptor, 'CX-SEND-BUSY', scopeCurrent())
        }
        pending = [...this.mutations].filter(mutation => sameNativeSubmissionScope(mutation.scope, beforeScope))
      }
      if (this.currentWait === wait) this.currentWait = undefined
      return await next()
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (this.currentWait === wait) this.currentWait = undefined
    }
  }

  private deny(
    descriptor: NativeSubmissionOrchestratorDescriptor,
    reason: NativeSendFailureCode,
    visible: boolean,
  ): NativeSubmitHookResult {
    traceNativeSendRefusal(descriptor, reason)
    this.owner.refuse(reason, visible)
    return { allow: false }
  }
}
