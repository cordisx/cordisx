import { nativeEditLastUserTurn } from './native-edit-last-user-turn.js'
import type { NativeSubmissionOrchestratorDescriptor } from './adapter/native-submission-action-normalizer.js'
import type { NativeProviderSelectionClient, NativeSubmissionScope } from './native-provider-selection-client.js'
import { createNativeContinuationCompletion, type NativeContinuationOwner } from './native-provider-continuation.js'
import { sameNativeSubmissionScope } from './native-provider-read-admission.js'
import {
  linkNativeSendTrace,
  traceNativeQuestionStatus,
  traceNativeQueueBind,
  traceNativeQueueRetryAction,
  traceNativeQueueRetryButton,
  traceNativeQueueRetryEntry,
  traceNativeQueueRetryPrepare,
  traceNativeSubmit,
} from './native-send-diagnostics.js'

interface ComposerSubmission extends NativeContinuationOwner {
  submit: NativeProviderSelectionClient['submitHook']
  bindQueue?: NativeProviderSelectionClient['bindQueue']
  refreshQuestionTurn?(threadId: string): Promise<boolean>
  retryActivity?(threadId: string): Promise<'active' | 'idle' | undefined>
  readEditTurn?(threadId: string): Promise<unknown>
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
  __cordisxNativeQueueRetry?: typeof retryQueue
  __cordisxNativeQueueRetryAcquire?: typeof acquireQueueRetry
  __cordisxNativeQueueRetryAction?: typeof traceNativeQueueRetryAction
  __cordisxNativeQueueRetryButton?: typeof traceNativeQueueRetryButton
  __cordisxNativeSubmissionAuthority?: SubmissionAuthority
  __cordisxNativeServiceTierOverride?: 'priority' | 'default'
  __cordisxNativeResumeInterrupted?: typeof resumeInterrupted
  __cordisxNativeEditLastUserTurn?: ReturnType<typeof nativeEditLastUserTurn>
}

/** Renderer-local dispatcher; each composer retains its own authoritative selection and lifetime. */
const owners = new Set<ComposerSubmission>()
const continuations = createNativeContinuationCompletion()
const activeQueueRetries = new Set<string>()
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
  traceNativeQueueBind(input.threadId, input.context, async step => {
    const admission = queueAdmissions.get(input.admission)
    queueAdmissions.delete(input.admission)
    const ownerValid = !!admission && admission.expiresAt > Date.now() && owners.has(admission.owner)
      && admission.owner.composer()?.isConnected === true
    step('queue-bind-owner', ownerValid ? 'ready' : 'failed')
    if (!ownerValid || !admission) return undefined
    const scopeValid = input.threadId === admission.scope.threadId
      && sameNativeSubmissionScope(admission.owner.snapshot().scope, admission.scope)
    step('queue-bind-scope', scopeValid ? 'ready' : 'failed')
    if (!scopeValid) return undefined
    return await admission.owner.bindQueue?.(input, step)
  })

/** Desktop 26.1209+ keeps plain display text in row.text and wire markdown in context.prompt. */
function nativeQueueRowPrompt(text: string, context: Record<string, unknown>): string {
  if (
    context.prompt === '' && context.turnTrigger === 'response_text_annotation'
    && context.preserveComposerDraft === true
  ) return text
  return typeof context.prompt === 'string' ? context.prompt : text
}

/** Serialize an explicit native Send now until its actual dispatch settles. */
function acquireQueueRetry(thread: unknown, row: unknown): () => void {
  return traceNativeQueueRetryEntry(thread, () => {
    if (typeof thread !== 'string' || !thread || typeof row !== 'string' || !row) {
      throw new Error('Queued message retry unavailable')
    }
    const key = JSON.stringify([thread, row])
    if (activeQueueRetries.has(key)) throw new Error('Queued message retry already running')
    activeQueueRetries.add(key)
    return () => activeQueueRetries.delete(key)
  })
}

/** Rebind an unmarked row only in the native, explicitly selected Send now action. */
async function retryQueue(request: unknown, mode: unknown, thread: unknown, rowId: unknown): Promise<unknown> {
  return traceNativeQueueRetryPrepare(thread, mode, () => retryQueueOwned(request, mode, thread, rowId))
}

async function retryQueueOwned(request: unknown, mode: unknown, thread: unknown, rowId: unknown): Promise<unknown> {
  if (
    (mode !== 'start' && mode !== 'steer') || typeof thread !== 'string' || !thread
    || typeof rowId !== 'string' || !rowId || request === null || typeof request !== 'object'
    || Array.isArray(request)
  ) throw new Error('Queued message retry unavailable')
  const value = request as Record<string, unknown>
  const message = value.message
  if (
    value.conversationId !== thread || value.queueModeOverride !== 'send-now' || message === null
    || typeof message !== 'object' || Array.isArray(message)
  ) throw new Error('Queued message retry unavailable')
  const row = message as Record<string, unknown>
  const context = row.context
  const metadata = row.responsesapiClientMetadata
  if (
    row.id !== rowId || typeof row.text !== 'string' || context === null || typeof context !== 'object'
    || Array.isArray(context) || (metadata !== undefined && (metadata === null || typeof metadata !== 'object'
      || Array.isArray(metadata)))
    || (metadata !== undefined && Object.hasOwn(metadata, 'cordisx.queue_intent'))
  ) throw new Error('Queued message retry unavailable')
  // A queue row can change while model selection and authorization are
  // asynchronous. Bind only the exact request observed at the native action.
  const original = JSON.stringify(value)
  if (!original || original.length > 24_000_000) throw new Error('Queued message retry unavailable')
  const unchanged = () => JSON.stringify(value) === original
  const cleanMetadata = metadata === undefined ? {} : { ...metadata as Record<string, unknown> }
  // Native Send now prepares a steer draft before deciding whether it needs a
  // start. Bind a ticket for the actual thread state. The native write still
  // checks method, row, payload, and (on steer) the exact active turn.
  const candidates = liveOwners().filter(owner => owner.snapshot().scope.threadId === thread)
  const owner = candidates.length === 1 ? candidates[0] : undefined
  const scope = owner?.snapshot().scope
  const activity = await owner?.retryActivity?.(thread)
  if (
    !owner || !scope || !owners.has(owner) || !owner.composer()?.isConnected || !unchanged()
    || !sameNativeSubmissionScope(scope, owner.snapshot().scope) || !activity
    || mode === 'start' && activity !== 'idle'
  ) throw new Error('Queued message retry activity unavailable')
  const kind = activity === 'idle' ? 'queue' : 'steer'
  const rowPrompt = nativeQueueRowPrompt(row.text, context as Record<string, unknown>)
  const decision = await submit({
    target: 'local',
    thread,
    response: true,
    followUp: 'local',
    followUpThread: thread,
    defaultAction: kind,
    explicitAction: kind,
    edit: null,
    promptOverride: false,
    queueText: rowPrompt,
    queueMetadata: cleanMetadata,
    continuationAvailable: false,
  })
  if (!decision.allow || !unchanged()) throw new Error('Queued message retry unavailable')
  // Native providers need no CordisX queue admission.
  if (decision.queueAdmission === undefined && decision.queueKind === undefined) return request
  if (decision.queueKind !== kind || typeof decision.queueAdmission !== 'string') {
    throw new Error('Queued message retry unavailable')
  }
  // A failed original Send can leave its spent operation token on Desktop's
  // row. This click has a fresh row admission; never replay the old token.
  const { __cordisxOperationToken: _previousOperation, ...retryContext } = context as Record<string, unknown>
  const ticket = await bindQueue({
    threadId: thread,
    queueId: rowId,
    text: rowPrompt,
    context: {
      ...retryContext,
      __cordisxQueueAdmission: decision.queueAdmission,
      __cordisxQueueKind: kind,
    },
    metadata: cleanMetadata,
    cwd: row.cwd,
    options: value.options,
    submissionOptions: row.submissionOptions,
    explicitRetry: true,
    admission: decision.queueAdmission,
  })
  if (!ticket || !unchanged()) throw new Error('Queued message retry unavailable')
  return {
    ...value,
    message: {
      ...row,
      context: retryContext,
      responsesapiClientMetadata: { ...cleanMetadata, 'cordisx.queue_intent': ticket },
    },
  }
}

/** A user-selected queued row must match the live thread state before Send now. */
async function promoteQueue(
  request: unknown,
  mode: unknown,
  thread?: unknown,
  rowId?: unknown,
): Promise<unknown> {
  if (
    (mode !== 'steer' && mode !== 'start') || request === null || typeof request !== 'object'
    || Array.isArray(request)
  ) return request
  const explicitRetry = thread !== undefined || rowId !== undefined
  if (mode === 'start' && !explicitRetry) return request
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
    typeof value.conversationId !== 'string' || !value.conversationId || typeof row.id !== 'string' || !row.id
    || typeof row.text !== 'string' || typeof previousTicket !== 'string'
    || context === null || typeof context !== 'object' || Array.isArray(context)
    || explicitRetry && (value.conversationId !== thread || row.id !== rowId)
  ) {
    throw new Error('Queued message promotion unavailable')
  }
  const snapshot = JSON.stringify(value)
  if (!snapshot || snapshot.length > 24_000_000) throw new Error('Queued message promotion unavailable')
  const unchanged = () => JSON.stringify(value) === snapshot
  const candidates = liveOwners().filter(owner => owner.snapshot().scope.threadId === value.conversationId)
  const owner = candidates.length === 1 ? candidates[0] : undefined
  const scope = owner?.snapshot().scope
  const activity = owner?.retryActivity
    ? await owner.retryActivity(value.conversationId)
    : owner
    ? owner.snapshot().idle ? 'idle' : 'active'
    : undefined
  if (
    !owner || !scope || !owners.has(owner) || !owner.composer()?.isConnected || !unchanged()
    || !sameNativeSubmissionScope(scope, owner.snapshot().scope) || !activity
  ) throw new Error('Queued message promotion unavailable')
  // Desktop always prepares Send now as steer before checking whether the
  // thread is idle and transitioning to start. Never request steer authority
  // for an idle thread; let Desktop fall through to start preparation.
  if (mode === 'steer' && activity === 'idle') return request
  if (mode === 'start' && activity !== 'idle') throw new Error('Queued message promotion unavailable')
  const cleanMetadata = { ...original }
  delete cleanMetadata['cordisx.queue_intent']
  const {
    requiresLocalPreparation: _previousPreparation,
    __cordisxOperationToken: _previousOperation,
    ...cleanContext
  } = context as Record<string, unknown>
  const kind = mode === 'start' ? 'queue' : 'steer'
  const rowPrompt = nativeQueueRowPrompt(row.text, context as Record<string, unknown>)
  const decision = await submit({
    target: 'local',
    thread: value.conversationId,
    response: true,
    followUp: 'local',
    followUpThread: value.conversationId,
    defaultAction: kind,
    explicitAction: kind,
    edit: null,
    promptOverride: false,
    queueText: rowPrompt,
    queueMetadata: cleanMetadata,
    continuationAvailable: false,
  })
  if (!decision.allow || !unchanged()) throw new Error('Queued message promotion unavailable')
  if (mode === 'start' && decision.queueAdmission === undefined && decision.queueKind === undefined) {
    return {
      ...value,
      message: {
        ...row,
        context: cleanContext,
        responsesapiClientMetadata: cleanMetadata,
      },
    }
  }
  if (decision.queueKind !== kind || typeof decision.queueAdmission !== 'string') {
    throw new Error('Queued message promotion unavailable')
  }
  const ticket = await bindQueue({
    threadId: value.conversationId,
    queueId: row.id,
    text: rowPrompt,
    context: { ...cleanContext, __cordisxQueueAdmission: decision.queueAdmission, __cordisxQueueKind: kind },
    metadata: cleanMetadata,
    cwd: row.cwd,
    options: value.options,
    submissionOptions: row.submissionOptions,
    admission: decision.queueAdmission,
    ...(kind === 'steer' ? { previousTicket } : { explicitRetry: true }),
  })
  if (!ticket || !unchanged()) throw new Error('Queued message promotion unavailable')
  return {
    ...value,
    message: {
      ...row,
      ...(kind === 'queue' ? { context: cleanContext } : {}),
      responsesapiClientMetadata: { ...cleanMetadata, 'cordisx.queue_intent': ticket },
    },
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
    const previousQueueRetry = page.__cordisxNativeQueueRetry
    const previousQueueRetryAcquire = page.__cordisxNativeQueueRetryAcquire
    const previousQueueRetryAction = page.__cordisxNativeQueueRetryAction
    const previousQueueRetryButton = page.__cordisxNativeQueueRetryButton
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
    page.__cordisxNativeQueueRetry = retryQueue
    page.__cordisxNativeQueueRetryAcquire = acquireQueueRetry
    page.__cordisxNativeQueueRetryAction = traceNativeQueueRetryAction
    page.__cordisxNativeQueueRetryButton = traceNativeQueueRetryButton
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
      if (page.__cordisxNativeQueueRetry === retryQueue) {
        if (previousQueueRetry) page.__cordisxNativeQueueRetry = previousQueueRetry
        else delete page.__cordisxNativeQueueRetry
      }
      if (page.__cordisxNativeQueueRetryAcquire === acquireQueueRetry) {
        if (previousQueueRetryAcquire) page.__cordisxNativeQueueRetryAcquire = previousQueueRetryAcquire
        else delete page.__cordisxNativeQueueRetryAcquire
      }
      if (page.__cordisxNativeQueueRetryAction === traceNativeQueueRetryAction) {
        if (previousQueueRetryAction) page.__cordisxNativeQueueRetryAction = previousQueueRetryAction
        else delete page.__cordisxNativeQueueRetryAction
      }
      if (page.__cordisxNativeQueueRetryButton === traceNativeQueueRetryButton) {
        if (previousQueueRetryButton) page.__cordisxNativeQueueRetryButton = previousQueueRetryButton
        else delete page.__cordisxNativeQueueRetryButton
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
