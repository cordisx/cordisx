import { nativeEditLastUserTurn } from './native-edit-last-user-turn.js'
import type { NativeSubmissionOrchestratorDescriptor } from './adapter/native-submission-action-normalizer.js'
import type { NativeProviderSelectionClient, NativeSubmissionScope } from './native-provider-selection-client.js'
import { createNativeContinuationCompletion, type NativeContinuationOwner } from './native-provider-continuation.js'
import { sameNativeSubmissionScope } from './native-provider-read-admission.js'
import {
  linkNativeSendTrace,
  traceNativeQuestionStatus,
  traceNativeQueueBind,
  traceNativeSubmit,
} from './native-send-diagnostics.js'

interface ComposerSubmission extends NativeContinuationOwner {
  submit: NativeProviderSelectionClient['submitHook']
  bindQueue?: NativeProviderSelectionClient['bindQueue']
  refreshQuestionTurn?(threadId: string): Promise<boolean>
  readEditTurn?(threadId: string, turnId?: string): Promise<unknown>
  refreshEditableTurn?(threadId: string, turnId?: string): Promise<string | undefined>
  beginEditPreparation?(): () => void
  refreshInterruptedTurn?(threadId: string): Promise<string | undefined>
  cancelSubmission?(scope: NativeSubmissionScope, token: string): Promise<unknown>
  serviceTier(): 'priority' | 'default' | undefined
  sourceConfiguration?():
    | Readonly<{ providerId: string; model: string; reasoningEffort: string; serviceTier: 'priority' | null }>
    | undefined
  creationAdmitted?(
    result: Awaited<ReturnType<NativeProviderSelectionClient['submitHook']>>,
    descriptor: NativeSubmissionOrchestratorDescriptor,
  ): void
}

/** Success refresh belongs to the initiating composer and completes before native navigation. */
export function nativeComposerContinuation(
  selection: NativeProviderSelectionClient,
  navigateContinuation?: NativeContinuationOwner['navigateContinuation'],
): Pick<NativeContinuationOwner, 'navigateContinuation' | 'refreshSelection' | 'continuationFailed'> {
  return navigateContinuation === undefined ? {} : {
    navigateContinuation,
    refreshSelection: () => selection.refresh(),
    continuationFailed: () => selection.reportContinuationFailure(),
  }
}

type Hook = NativeProviderSelectionClient['submitHook']
interface SubmissionAuthority {
  snapshot():
    | ReturnType<ComposerSubmission['snapshot']> & {
      sourceConfiguration?: ReturnType<NonNullable<ComposerSubmission['sourceConfiguration']>>
    }
    | undefined
  resolve(
    scope: NativeSubmissionScope,
  ):
    | ReturnType<ComposerSubmission['snapshot']> & {
      sourceConfiguration?: ReturnType<NonNullable<ComposerSubmission['sourceConfiguration']>>
    }
    | undefined
  snapshotQuestion(threadId: string): Promise<ReturnType<SubmissionAuthority['snapshot']>>
}
type NativePage = typeof globalThis & {
  __cordisxNativeSubmitHook?: Hook
  __cordisxNativeQueueBind?: NativeProviderSelectionClient['bindQueue']
  __cordisxNativeQueuePromote?: typeof promoteQueue
  __cordisxNativeSubmissionAuthority?: SubmissionAuthority
  __cordisxNativeServiceTierOverride?: 'priority' | 'default'
  __cordisxNativeResumeInterrupted?: typeof resumeInterrupted
  __cordisxNativeEditLastUserTurn?: ReturnType<typeof nativeEditLastUserTurn>
}

/** Renderer-local dispatcher; each composer retains its own authoritative selection and lifetime. */
const owners = new Set<ComposerSubmission>()
const continuations = createNativeContinuationCompletion()
const queueAdmissions = new Map<
  string,
  { owner: ComposerSubmission; scope: NativeSubmissionScope; expiresAt: number }
>()
let restore: (() => void) | undefined

function liveOwners(): ComposerSubmission[] {
  return [...owners].filter(owner => owner.composer()?.isConnected)
}

function focusedOwner(): ComposerSubmission | undefined {
  const live = liveOwners()
  if (live.length === 1) return live[0]
  const candidates = live.filter(owner => {
    const composer = owner.composer()
    return composer?.contains(composer.ownerDocument.activeElement)
  })
  return candidates.length === 1 ? candidates[0] : undefined
}

function forDescriptor(descriptor: NativeSubmissionOrchestratorDescriptor): ComposerSubmission | undefined {
  const thread = typeof descriptor.thread === 'string' && descriptor.thread !== ''
    ? descriptor.thread
    : typeof descriptor.followUpThread === 'string' && descriptor.followUpThread !== ''
    ? descriptor.followUpThread
    : undefined
  const candidates = liveOwners().filter(owner => owner.snapshot().scope.threadId === thread)
  // A threadless Send can use focus only among threadless composers. Never borrow a main thread.
  if (candidates.length === 1) return candidates[0]
  const focused = focusedOwner()
  return focused && candidates.includes(focused) ? focused : undefined
}

const submitOwned: Hook = async descriptor => {
  const owner = forDescriptor(descriptor)
  if (!owner) return { allow: false }
  const serviceTier = owner.serviceTier()
  const ownedDescriptor = {
    ...descriptor,
    continuationAvailable: descriptor.continuationAvailable === true && continuations.available(owner),
  }
  linkNativeSendTrace(descriptor, ownedDescriptor)
  const result = await owner.submit(ownedDescriptor)
  const admitted = result.allow && owner.snapshot().scope.composerId !== undefined
    ? { ...result, ...(serviceTier === undefined ? {} : { serviceTier }) }
    : result
  if (admitted.allow) {
    if (admitted.queueAdmission !== undefined) {
      const scope = owner.snapshot().scope
      for (const [id, value] of queueAdmissions) if (value.expiresAt <= Date.now()) queueAdmissions.delete(id)
      if (
        !scope.threadId || !owner.bindQueue || queueAdmissions.size >= 64
        || queueAdmissions.has(admitted.queueAdmission)
      ) return { allow: false }
      queueAdmissions.set(admitted.queueAdmission, { owner, scope, expiresAt: Date.now() + 120_000 })
    }
    continuations.admitted(owner, admitted)
    owner.creationAdmitted?.(admitted, descriptor)
  }
  return admitted
}

const submit: Hook = descriptor => traceNativeSubmit(descriptor, () => submitOwned(descriptor))

const bindQueue: NonNullable<NativePage['__cordisxNativeQueueBind']> = input =>
  traceNativeQueueBind(input.threadId, input.context, async () => {
    const admission = queueAdmissions.get(input.admission)
    queueAdmissions.delete(input.admission)
    if (
      !admission || admission.expiresAt <= Date.now() || !owners.has(admission.owner)
      || !admission.owner.composer()?.isConnected || input.threadId !== admission.scope.threadId
      || !sameNativeSubmissionScope(admission.owner.snapshot().scope, admission.scope)
    ) return undefined
    return await admission.owner.bindQueue?.(input)
  })

/** A user-selected queued row must be reauthorized for the active turn. */
async function promoteQueue(request: unknown, mode: unknown): Promise<unknown> {
  if (mode !== 'steer' || request === null || typeof request !== 'object' || Array.isArray(request)) return request
  const value = request as Record<string, unknown>
  const message = value.message
  if (
    value.queueModeOverride !== 'send-now' || message === null || typeof message !== 'object'
    || Array.isArray(message)
  ) return request
  const row = message as Record<string, unknown>
  const metadata = row.responsesapiClientMetadata
  if (
    metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)
    || !Object.hasOwn(metadata, 'cordisx.queue_intent')
  ) return request
  const original = metadata as Record<string, unknown>
  const previousTicket = original['cordisx.queue_intent']
  const context = row.context
  if (
    typeof value.conversationId !== 'string' || typeof row.id !== 'string' || typeof row.text !== 'string'
    || typeof previousTicket !== 'string' || context === null || typeof context !== 'object' || Array.isArray(context)
  ) {
    throw new Error('Queued message promotion unavailable')
  }
  const cleanMetadata = { ...original }
  delete cleanMetadata['cordisx.queue_intent']
  const { requiresLocalPreparation: _previousPreparation, ...cleanContext } = context as Record<string, unknown>
  const decision = await submit({
    target: 'local',
    thread: value.conversationId,
    response: true,
    followUp: 'local',
    followUpThread: value.conversationId,
    defaultAction: 'steer',
    explicitAction: 'steer',
    edit: null,
    promptOverride: false,
    queueText: row.text,
    queueMetadata: cleanMetadata,
    continuationAvailable: false,
  })
  if (!decision.allow || decision.queueKind !== 'steer' || typeof decision.queueAdmission !== 'string') {
    throw new Error('Queued message promotion unavailable')
  }
  const ticket = await bindQueue({
    threadId: value.conversationId,
    queueId: row.id,
    text: row.text,
    context: { ...cleanContext, __cordisxQueueAdmission: decision.queueAdmission, __cordisxQueueKind: 'steer' },
    metadata: cleanMetadata,
    cwd: row.cwd,
    options: value.options,
    submissionOptions: row.submissionOptions,
    admission: decision.queueAdmission,
    previousTicket,
  })
  if (!ticket) throw new Error('Queued message promotion unavailable')
  return {
    ...value,
    message: { ...row, responsesapiClientMetadata: { ...cleanMetadata, 'cordisx.queue_intent': ticket } },
  }
}

function sourceSnapshot(owner: ComposerSubmission | undefined) {
  if (!owner) return undefined
  const sourceConfiguration = owner.sourceConfiguration?.()
  return { ...owner.snapshot(), ...(sourceConfiguration === undefined ? {} : { sourceConfiguration }) }
}

const resuming = new Set<ComposerSubmission>()

/** Only the audited user Resume callback enters here; background recovery gets no Send grant. */
async function resumeInterrupted(threadId: string, hostId: string): Promise<Awaited<ReturnType<Hook>>> {
  const candidates = liveOwners().filter(owner => owner.snapshot().scope.threadId === threadId)
  if (hostId !== 'local' || candidates.length !== 1) return { allow: false }
  const owner = candidates[0]!
  if (!owner.refreshInterruptedTurn || resuming.has(owner)) return { allow: false }
  resuming.add(owner)
  let token: string | undefined
  const before = sourceSnapshot(owner)!
  try {
    const turnId = await owner.refreshInterruptedTurn(threadId)
    const current = sourceSnapshot(owner)
    if (
      !turnId || !owners.has(owner) || !owner.composer()?.isConnected || !current
      || !sameNativeSubmissionScope(before.scope, current.scope)
    ) return { allow: false }
    const result = await submit({
      target: 'local',
      thread: threadId,
      followUp: 'local',
      followUpThread: threadId,
      response: false,
      promptOverride: false,
      edit: null,
      defaultAction: undefined,
      explicitAction: undefined,
      continuationAvailable: false,
      resumeInterrupted: true,
      resumeTurnId: turnId,
    })
    if (!result.allow) return result
    token = result.operationToken
    const after = sourceSnapshot(owner)
    if (
      !owners.has(owner) || !owner.composer()?.isConnected || !after?.idle
      || !sameNativeSubmissionScope(current.scope, after.scope)
      || JSON.stringify(current.sourceConfiguration) !== JSON.stringify(after.sourceConfiguration)
      || result.queueAdmission !== undefined || result.continuation !== undefined
      || token !== undefined && (token.length < 16 || token.length > 256 || /[\0\r\n]/u.test(token))
    ) {
      return { allow: false }
    }
    token = undefined
    return result
  } catch {
    return { allow: false }
  } finally {
    resuming.delete(owner)
    if (token) await owner.cancelSubmission?.(before.scope, token).catch(() => {})
  }
}

const authority: SubmissionAuthority = {
  snapshot: () => sourceSnapshot(focusedOwner()),
  snapshotQuestion: threadId =>
    traceNativeQuestionStatus(threadId, async () => {
      const candidates = liveOwners().filter(owner => owner.snapshot().scope.threadId === threadId)
      if (candidates.length !== 1) return undefined
      const owner = candidates[0]!
      const before = sourceSnapshot(owner)
      if (!before || !owner.refreshQuestionTurn || !await owner.refreshQuestionTurn(threadId)) return undefined
      const after = sourceSnapshot(owner)
      return owners.has(owner) && owner.composer()?.isConnected && after
          && sameNativeSubmissionScope(before.scope, after.scope)
        ? after
        : undefined
    }),
  resolve(scope) {
    const candidates = liveOwners().filter(owner => {
      const live = owner.snapshot().scope
      // Navigation and draft->thread adoption are checked by the Host against this live result.
      return live.targetId === scope.targetId && live.rendererGeneration === scope.rendererGeneration
        && live.composerId === scope.composerId
    })
    return candidates.length === 1 ? sourceSnapshot(candidates[0]) : undefined
  },
}

export function registerNativeComposerSubmission(owner: ComposerSubmission): () => void {
  const page = globalThis as NativePage
  if (owners.size === 0) {
    const previousHook = page.__cordisxNativeSubmitHook
    const previousQueueBind = page.__cordisxNativeQueueBind
    const previousQueuePromote = page.__cordisxNativeQueuePromote
    const previousAuthority = page.__cordisxNativeSubmissionAuthority
    const previousTier = page.__cordisxNativeServiceTierOverride
    const previousResume = page.__cordisxNativeResumeInterrupted
    const previousEdit = page.__cordisxNativeEditLastUserTurn
    const edit = nativeEditLastUserTurn({ owners: liveOwners })
    page.__cordisxNativeEditLastUserTurn = edit
    const restoreContinuations = continuations.install()
    page.__cordisxNativeSubmitHook = submit
    page.__cordisxNativeQueueBind = bindQueue
    page.__cordisxNativeQueuePromote = promoteQueue
    page.__cordisxNativeSubmissionAuthority = authority
    page.__cordisxNativeResumeInterrupted = resumeInterrupted
    restore = () => {
      restoreContinuations()
      if (page.__cordisxNativeEditLastUserTurn === edit) {
        if (previousEdit) page.__cordisxNativeEditLastUserTurn = previousEdit
        else delete page.__cordisxNativeEditLastUserTurn
      }
      if (page.__cordisxNativeResumeInterrupted === resumeInterrupted) {
        if (previousResume) page.__cordisxNativeResumeInterrupted = previousResume
        else delete page.__cordisxNativeResumeInterrupted
      }
      if (page.__cordisxNativeSubmitHook === submit) {
        if (previousHook) page.__cordisxNativeSubmitHook = previousHook
        else delete page.__cordisxNativeSubmitHook
      }
      if (page.__cordisxNativeQueueBind === bindQueue) {
        if (previousQueueBind) page.__cordisxNativeQueueBind = previousQueueBind
        else delete page.__cordisxNativeQueueBind
      }
      if (page.__cordisxNativeQueuePromote === promoteQueue) {
        if (previousQueuePromote) page.__cordisxNativeQueuePromote = previousQueuePromote
        else delete page.__cordisxNativeQueuePromote
      }
      if (page.__cordisxNativeSubmissionAuthority === authority) {
        if (previousAuthority) page.__cordisxNativeSubmissionAuthority = previousAuthority
        else delete page.__cordisxNativeSubmissionAuthority
      }
      delete page.__cordisxNativeServiceTierOverride
      if (previousTier) page.__cordisxNativeServiceTierOverride = previousTier
    }
  }
  owners.add(owner)
  // Multiple composers must not publish one last-writer-wins Fast setting.
  Object.defineProperty(page, '__cordisxNativeServiceTierOverride', {
    configurable: true,
    get: () => owners.size === 1 ? [...owners][0]!.serviceTier() : undefined,
  })
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    continuations.release(owner)
    for (const [id, admission] of queueAdmissions) if (admission.owner === owner) queueAdmissions.delete(id)
    owners.delete(owner)
    if (owners.size === 0) {
      restore?.()
      restore = undefined
    }
  }
}
