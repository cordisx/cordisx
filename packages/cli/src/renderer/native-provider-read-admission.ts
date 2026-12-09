import {
  type NativeSubmissionOrchestratorDescriptor,
  normalizeNativeSubmissionAction,
} from './adapter/native-submission-action-normalizer.js'
import type { NativeSendFailureCode } from './native-send-failure.js'
import { logComposerTiming } from './native-composer-diagnostics.js'
import type { NativeModelSelectionControl } from './adapter/native-model-provider-seat.js'
import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelectionCommandChannel,
  NativeProviderSelectionProjection,
  NativeSubmissionScope,
  NativeSubmitHookResult,
  PendingNativeProviderSelection,
} from './native-provider-selection-client.js'

export interface NativeSelectionOperation {
  readonly scope: NativeSubmissionScope
  readonly read?: true
  readonly settled?: Promise<void | boolean | 'superseded'>
}

export const sameNativeSubmissionScope = (left: NativeSubmissionScope, right: NativeSubmissionScope): boolean =>
  left.targetId === right.targetId && left.rendererGeneration === right.rendererGeneration
  && left.navigationGeneration === right.navigationGeneration && left.threadId === right.threadId
  && left.composerId === right.composerId

export function nativeReadControlSignature(control: NativeModelSelectionControl | undefined): string | undefined {
  return control
    && JSON.stringify([control.model, control.reasoningEffort, control.serviceTierKnown, control.serviceTier])
}

function parseNativeControlSignature(signature: string | undefined): {
  readonly reasoningEffort: string | undefined
  readonly serviceTier: 'priority' | 'default' | undefined
} | undefined {
  if (signature === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(signature)
    if (
      !Array.isArray(parsed) || parsed.length !== 4
      || (typeof parsed[1] !== 'string' && parsed[1] !== null)
      || typeof parsed[2] !== 'boolean'
      || (parsed[3] !== 'priority' && parsed[3] !== null)
    ) return undefined
    return {
      reasoningEffort: typeof parsed[1] === 'string' && parsed[1] !== '' ? parsed[1] : undefined,
      serviceTier: parsed[2] ? (parsed[3] === 'priority' ? 'priority' : 'default') : undefined,
    }
  } catch {
    return undefined
  }
}

export const validNativeOperationToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 16 && value.length <= 256 && !/[\0\r\n]/u.test(value)

export const sameNativePendingSelection = (
  left: PendingNativeProviderSelection | undefined,
  right: PendingNativeProviderSelection | undefined,
): boolean =>
  left?.providerId === right?.providerId && left?.model === right?.model
  && left?.generation === right?.generation

export async function cancelNativeSubmissionQuietly(
  channel: NativeProviderSelectionCommandChannel,
  scope: NativeSubmissionScope,
  id: string,
): Promise<void> {
  if (!validNativeOperationToken(id)) return
  try {
    await channel.submissionCancel({ scope, id })
  } catch { /* The Node authority still owns expiry and final cleanup. */ }
}

interface ReadAdmissionOptions {
  authority(): MutableNativeSubmitAuthority
  projection(): NativeProviderSelectionProjection
  operations(): ReadonlySet<NativeSelectionOperation>
  generation(): number
  lifetime(): number
  scopeCurrent(scope: NativeSubmissionScope, lifetime: number): boolean
  unsynchronized(threadId: string): boolean
  intentUnacknowledged(): boolean
  hasNextSend(): boolean
  submit(descriptor: NativeSubmissionOrchestratorDescriptor): Promise<NativeSubmitHookResult>
  cancelToken(scope: NativeSubmissionScope, token: string): Promise<void>
  refuse(
    reason: NativeSendFailureCode,
    descriptor: NativeSubmissionOrchestratorDescriptor,
    visible: boolean,
  ): NativeSubmitHookResult
}

interface WaitingAdmission {
  cancelled: boolean
  preparing: boolean
  verifiedGeneration?: number
  cancel(): void
}

/** Wait only for existing reads. Preparation and native submission remain single-use. */
export class NativeProviderReadAdmission {
  private current: WaitingAdmission | undefined

  private readonly backgroundReads = new Set<NativeSelectionOperation>()

  constructor(private readonly options: ReadAdmissionOptions) {}

  private operations(): NativeSelectionOperation[] {
    return [...this.options.operations(), ...this.backgroundReads]
  }

  /** One focus refresh spans the thread/config baseline, binding read and final composer update. */
  trackBackground(
    scope: NativeSubmissionScope,
    read: (authority: MutableNativeSubmitAuthority, ready?: () => void) => Promise<void>,
  ) {
    let finish!: (complete: boolean | 'superseded') => void
    const settled = new Promise<boolean | 'superseded'>(resolve => {
      finish = resolve
    })
    const operation = { scope, read: true as const, settled }
    this.backgroundReads.add(operation)
    return {
      refresh: (authority: MutableNativeSubmitAuthority, ready?: () => void) =>
        sameNativeSubmissionScope(scope, authority.scope) && this.backgroundReads.has(operation)
          ? read(authority, ready)
          : Promise.resolve(),
      finish: (complete: boolean | 'superseded') => {
        this.backgroundReads.delete(operation)
        finish(complete)
      },
    }
  }

  /** A focus read can start after Host prepare. Recheck the same selection before using its grant. */
  async recheckPrepared(
    before: MutableNativeSubmitAuthority,
    lifetime: number,
    revision: number,
    originalGeneration: number,
    read: () => Promise<NativeProviderSelectionProjection>,
  ): Promise<number | NativeSendFailureCode> {
    const generation = this.options.generation()
    if (generation === originalGeneration) return generation
    const owner = this.current
    const inScope = () => this.options.scopeCurrent(before.scope, lifetime)
    const operations = () => this.operations().filter(op => sameNativeSubmissionScope(op.scope, before.scope))
    const reads = operations()
    if (reads.some(op => !op.read || !op.settled)) return 'CX-SEND-BUSY'
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const verify = async (): Promise<number | NativeSendFailureCode> => {
      const settled = await Promise.all(reads.map(op => op.settled))
      if (timedOut) return 'CX-SEND-READ-TIMEOUT'
      if (!inScope()) return 'CX-SEND-SCOPE'
      if (settled.includes(false) || generation !== this.options.generation()) return 'CX-SEND-PROJECTION'
      if (operations().length) return 'CX-SEND-BUSY'
      const observed = await read()
      if (!inScope()) return 'CX-SEND-SCOPE'
      const current = this.options.projection()
      return !timedOut && generation === this.options.generation() && observed.available && current.available
          && observed.revision === revision && current.revision === revision && observed.pending === undefined
          && observed.pendingProviderIntent === undefined && observed.effective !== undefined
          && observed.effective.providerId === current.effective?.providerId
          && observed.effective.model === current.effective.model
        ? generation
        : 'CX-SEND-PROJECTION'
    }
    try {
      const result = await Promise.race([
        verify().catch(() => 'CX-SEND-PROJECTION' as const),
        new Promise<'CX-SEND-READ-TIMEOUT'>(resolve => {
          timer = setTimeout(() => {
            timedOut = true
            resolve('CX-SEND-READ-TIMEOUT')
          }, 2_000)
        }),
      ])
      if (typeof result === 'number' && owner?.preparing && this.current === owner) owner.verifiedGeneration = result
      return result
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  get active(): boolean {
    return this.current !== undefined
  }

  get preparing(): boolean {
    return this.current?.preparing === true
  }

  cancel(): void {
    if (this.current) {
      this.current.cancelled = true
      this.current.cancel()
    }
  }

  hasScopeOperations(scope: NativeSubmissionScope): boolean {
    return this.operations().some(operation => sameNativeSubmissionScope(operation.scope, scope))
  }

  /** Wait for an in-flight read or run one bounded live projection refresh for a question reply. */
  async awaitQuestionProjection(
    scope: NativeSubmissionScope,
    lifetime: number,
    refresh: () => Promise<void>,
  ): Promise<NativeSendFailureCode | undefined> {
    const scopeOps = () => this.operations().filter(operation => sameNativeSubmissionScope(operation.scope, scope))
    if (scopeOps().some(operation => !operation.read || !operation.settled)) return 'CX-SEND-BUSY'
    let cancel!: () => void
    const cancelled = new Promise<'cancelled'>(resolve => {
      cancel = () => resolve('cancelled')
    })
    const admission: WaitingAdmission = { cancel, cancelled: false, preparing: false }
    this.current = admission
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), 2_000)
    })
    const checkScope = (): NativeSendFailureCode | undefined => {
      if (this.current !== admission || admission.cancelled || !this.options.scopeCurrent(scope, lifetime)) {
        return 'CX-SEND-SCOPE'
      }
      if (this.options.intentUnacknowledged() || this.options.projection().pendingProviderIntent !== undefined) {
        return 'CX-SEND-PROJECTION'
      }
      return undefined
    }
    const drainReads = async (): Promise<NativeSendFailureCode | undefined> => {
      let pending = scopeOps()
      while (pending.length > 0) {
        if (pending.some(operation => !operation.read || !operation.settled)) return 'CX-SEND-BUSY'
        const outcome = await Promise.race([
          Promise.all(pending.map(operation => operation.settled!)).then(() => 'ready' as const),
          timeout,
          cancelled,
        ])
        if (outcome === 'timeout') return 'CX-SEND-READ-TIMEOUT'
        if (outcome === 'cancelled') return 'CX-SEND-SCOPE'
        const failure = checkScope()
        if (failure) return failure
        pending = scopeOps()
      }
      return checkScope()
    }
    try {
      let failure = await drainReads()
      if (failure) return failure
      if (!this.options.projection().available) {
        const outcome = await Promise.race([
          refresh().then(() => 'ready' as const, () => 'failed' as const),
          timeout,
          cancelled,
        ])
        if (outcome === 'timeout') return 'CX-SEND-READ-TIMEOUT'
        if (outcome === 'cancelled') return 'CX-SEND-SCOPE'
        failure = await drainReads()
        if (failure) return failure
      }
      if (scopeOps().length > 0) return 'CX-SEND-BUSY'
      if (!this.options.projection().available) {
        return this.options.authority().unavailableReason === 'config-read-timeout'
          ? 'CX-SEND-CONFIG-TIMEOUT'
          : 'CX-SEND-PROJECTION'
      }
      return undefined
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (this.current === admission) this.current = undefined
    }
  }

  async run(descriptor: NativeSubmissionOrchestratorDescriptor): Promise<NativeSubmitHookResult> {
    const before = this.options.authority()
    const projection = this.options.projection()
    const reads = this.operations().filter(operation => sameNativeSubmissionScope(operation.scope, before.scope))
    if (reads.length === 0) return this.options.submit(descriptor)
    const intent = normalizeNativeSubmissionAction({ operationId: '', operationGeneration: 0 }, descriptor)
    const expectedIdle = intent.intent === 'ordinary-send'
    const supported = expectedIdle || intent.intent === 'queue' || intent.intent === 'steer'
    if (
      reads.some(operation => !operation.read || !operation.settled) || !supported
      || !before.scope.threadId || intent.threadId !== before.scope.threadId
      || before.scope.composerId !== undefined && before.nativeControlSignature === undefined
      || !projection.effective || projection.pending !== undefined
    ) return this.options.submit(descriptor)

    const lifetime = this.options.lifetime()
    const target = { ...projection.effective }
    const startedAt = performance.now()
    let cancel!: () => void
    const cancelled = new Promise<'cancelled'>(resolve => {
      cancel = () => resolve('cancelled')
    })
    const admission: WaitingAdmission = { cancel, cancelled: false, preparing: false }
    this.current = admission
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), 2_000)
    })
    const changed = (
      afterPrepare: boolean,
      hasHostToken = false,
      allowRead = false,
    ): NativeSendFailureCode | undefined => {
      const after = this.options.authority()
      const current = this.options.projection()
      if (this.current !== admission || admission.cancelled || !this.options.scopeCurrent(before.scope, lifetime)) {
        return 'CX-SEND-SCOPE'
      }
      if (
        afterPrepare && !hasHostToken && intent.intent === 'ordinary-send'
        && this.options.unsynchronized(before.scope.threadId!)
      ) return 'CX-SEND-SYNC'
      const activeOperations = this.operations().filter(op => sameNativeSubmissionScope(op.scope, before.scope))
      const blockedByOperation = afterPrepare || allowRead
        ? activeOperations.some(op => !op.read)
        : activeOperations.length > 0
      const idleInvalid = !allowRead && after.idle !== expectedIdle
      if (idleInvalid || blockedByOperation) {
        return 'CX-SEND-BUSY'
      }
      if (
        !current.available || current.revision !== projection.revision
        || current.pending !== undefined || current.pendingProviderIntent !== undefined
        || this.options.intentUnacknowledged() || this.options.hasNextSend()
        || current.effective?.providerId !== target.providerId || current.effective.model !== target.model
      ) return 'CX-SEND-PROJECTION'
      if (!afterPrepare && after.nativeControlSignature !== before.nativeControlSignature) return 'CX-SEND-CONTROLS'
      const controlUnchanged = before.nativeControlSignature !== undefined
        && after.nativeControlSignature === before.nativeControlSignature
      const control = controlUnchanged ? parseNativeControlSignature(before.nativeControlSignature) : undefined
      const effectiveChanged = after.effective?.providerId !== before.effective?.providerId
        || after.effective?.model !== before.effective?.model
      const convergedToTarget = controlUnchanged
        && after.effective?.providerId === target.providerId && after.effective.model === target.model
      const effortChanged = after.reasoningEffort !== before.reasoningEffort
        && !(control?.reasoningEffort !== undefined && after.reasoningEffort === control.reasoningEffort)
      const tierChanged = after.serviceTier !== before.serviceTier
        && !(control?.serviceTier !== undefined && after.serviceTier === control.serviceTier)
      if (
        intent.intent === 'ordinary-send'
        && (effectiveChanged && !convergedToTarget || effortChanged || tierChanged)
      ) return 'CX-SEND-MODEL'
      return undefined
    }
    const reject = (reason: NativeSendFailureCode) =>
      this.options.refuse(reason, descriptor, this.options.scopeCurrent(before.scope, lifetime))
    logComposerTiming('submission/read-wait', 'pending', startedAt)
    try {
      let outcome: 'ready' | 'superseded' | 'failed' | 'timeout' | 'cancelled' = 'ready'
      let failure: NativeSendFailureCode | undefined
      let pendingReads = reads
      while (pendingReads.length > 0) {
        if (pendingReads.some(operation => !operation.read || !operation.settled)) {
          failure = 'CX-SEND-BUSY'
          break
        }
        outcome = await Promise.race([
          Promise.all(pendingReads.map(operation => operation.settled!)).then(results =>
            results.includes(false)
              ? 'failed'
              : results.every(result => result === 'superseded')
              ? 'superseded'
              : 'ready'
          ),
          timeout,
          cancelled,
        ])
        if (outcome !== 'ready' && outcome !== 'superseded') {
          failure = outcome === 'timeout' ? 'CX-SEND-READ-TIMEOUT' : outcome === 'cancelled'
            ? 'CX-SEND-SCOPE'
            : 'CX-SEND-PROJECTION'
          break
        }
        failure = changed(false, false, true)
        if (failure) break
        pendingReads = this.operations().filter(operation => sameNativeSubmissionScope(operation.scope, before.scope))
        if (outcome === 'superseded' && pendingReads.length === 0) {
          failure = 'CX-SEND-PROJECTION'
          break
        }
      }
      if (!failure) failure = changed(false)
      if (failure) {
        const state = outcome === 'timeout'
          ? 'timeout'
          : outcome === 'failed' || !this.options.projection().available || failure === 'CX-SEND-SYNC'
          ? 'failed'
          : 'stale'
        logComposerTiming('submission/read-wait', state, startedAt)
        return reject(failure)
      }
      logComposerTiming('submission/read-wait', 'ready', startedAt)
      admission.preparing = true
      const result = await this.options.submit(descriptor)
      const stale = result.allow && changed(true, result.operationToken !== undefined)
      if (stale && result.allow) {
        const token = result.operationToken ?? result.queueAdmission
        if (token) await this.options.cancelToken(before.scope, token)
        logComposerTiming('submission/read-wait', 'stale', startedAt)
        return reject(stale)
      }
      return result
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (this.current === admission) this.current = undefined
    }
  }
}
