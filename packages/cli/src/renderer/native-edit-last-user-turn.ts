import type { NativeProviderSelectionClient, NativeSubmissionScope } from './native-provider-selection-client.js'
import { sameNativeSubmissionScope } from './native-provider-read-admission.js'

type RecordValue = Record<string, any>
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' ? value as RecordValue : undefined

/** Edit on a native branch: denial or provider failure never rolls back the source message. */
export function nativeEditLastUserTurn(input: {
  owners(): readonly {
    snapshot(): { scope: NativeSubmissionScope; idle: boolean }
    composer(): HTMLElement | null | undefined
    readEditTurn?(threadId: string, turnId?: string): Promise<unknown>
    refreshEditableTurn?(threadId: string, turnId?: string): Promise<string | undefined>
    beginEditPreparation?(): () => void
    submit: NativeProviderSelectionClient['submitHook']
    refreshInterruptedTurn?(threadId: string): Promise<string | undefined>
    navigateContinuation?(threadId: string): void | Promise<void>
    cancelSubmission?(scope: NativeSubmissionScope, token: string): Promise<unknown>
  }[]
}) {
  const active = new Set<string>()
  return async (value: RecordValue, original: () => Promise<unknown>): Promise<unknown> => {
    const threadId = value.threadId, options = record(value.options), manager = value.manager
    const owners = input.owners().filter(owner => owner.snapshot().scope.threadId === threadId)
    if (value.hostId !== 'local') return original()
    if (owners.length !== 1) throw new Error('Edit owner unavailable; original retained')
    const owner = owners[0]!, scope = owner.snapshot().scope
    if (
      !options || typeof options.turnId !== 'string' || !options.turnId || options.turnId.length > 512
      || typeof options.message !== 'string' || !options.message.trim() || !owner.navigateContinuation
      || !(owner.refreshEditableTurn ?? owner.refreshInterruptedTurn) || active.has(threadId)
    ) throw new Error('Message edit unavailable; original retained')
    active.add(threadId)
    let token: string | undefined
    const current = () =>
      input.owners().includes(owner) && owner.composer()?.isConnected
      && sameNativeSubmissionScope(scope, owner.snapshot().scope)
    let release: (() => void) | undefined
    try {
      release = owner.beginEditPreparation?.()
      const latest = await (owner.refreshEditableTurn ?? owner.refreshInterruptedTurn)!.call(
        owner,
        threadId,
        options.turnId,
      )
      if (!latest || latest !== options.turnId) throw new Error('Only a settled message can be edited')
      const page = record(await owner.readEditTurn?.(threadId, options.turnId))
      const turn = Array.isArray(page?.data) && page.data.length === 1 ? page.data[0] : undefined
      const messages = Array.isArray(turn?.items)
        ? turn.items.filter((item: RecordValue) => item.type === 'userMessage')
        : []
      if (
        turn?.id !== latest || messages.length !== 1 || !Array.isArray(messages[0].content)
        || messages[0].content.some((item: RecordValue) => item.type !== 'text')
        || !current()
      ) {
        throw new Error('Edit source unavailable; original retained')
      }
      const edited = [{ type: 'text', text: options.message, text_elements: [] }]
      const decision = await owner.submit({
        target: 'local',
        thread: threadId,
        followUp: 'local',
        followUpThread: threadId,
        response: false,
        promptOverride: false,
        edit: null,
        defaultAction: undefined,
        explicitAction: undefined,
        editTurnId: latest,
        continuationAvailable: false,
      })
      if (
        !decision.allow || !decision.operationToken || !decision.continuation
        || decision.continuation.sourceThreadId !== threadId
      ) throw new Error('Edit admission rejected; original retained')
      token = decision.operationToken
      if (!current()) {
        throw new Error('Edit scope changed; original retained')
      }
      const destination = decision.continuation.threadId
      const resumed = await manager.resumeConversation({
        conversationId: destination,
        model: null,
        reasoningEffort: null,
        workspaceRoots: [],
        collaborationMode: null,
      })
      if (resumed?.status === 'not-ready') throw new Error('Edit destination unavailable; original retained')
      if (!current()) throw new Error('Edit scope changed; original retained')
      const follow = await manager.getFollowUpContext(destination, true)
      try {
        if (!current()) throw new Error('Edit scope changed; original retained')
        await manager.startTurn(destination, {
          context: {
            writingBlockContextPrepared: options.writingBlockContextPrepared,
            inheritThreadSettings: true,
          },
          request: {
            threadId: destination,
            input: edited,
            turnTrigger: 'edit_user_message',
            clientUserMessageId: options.clientUserMessageId,
            additionalContext: options.additionalContext,
            effort: decision.reasoningEffort,
            config: { 'cordisx.operation_token': token },
            responsesapiClientMetadata: { 'cordisx.operation_token': token },
          },
        })
      } finally {
        follow?.[Symbol.dispose]?.()
      }
      token = undefined
      if (current()) await owner.navigateContinuation(destination)
      return undefined
    } finally {
      if (token) await owner.cancelSubmission?.(scope, token).catch(() => undefined)
      release?.()
      active.delete(threadId)
    }
  }
}
