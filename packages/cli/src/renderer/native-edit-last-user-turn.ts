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
    readEditTurn?(threadId: string): Promise<unknown>
    submit: NativeProviderSelectionClient['submitHook']
    refreshInterruptedTurn?(threadId: string): Promise<string | undefined>
    navigateContinuation?(threadId: string): void | Promise<void>
    cancelSubmission?(scope: NativeSubmissionScope, token: string): Promise<unknown>
  }[]
}) {
  const active = new Set<string>()
  return async (value: RecordValue, original: () => Promise<unknown>): Promise<unknown> => {
    const threadId = value.threadId, options = record(value.options), manager = value.manager
    if (value.hostId !== 'local') return original()
    const owners = input.owners().filter(owner => owner.snapshot().scope.threadId === threadId)
    if (owners.length !== 1) throw new Error('Edit owner unavailable; original retained')
    const owner = owners[0]!, scope = owner.snapshot().scope
    if (!options || active.has(threadId)) throw new Error('Message edit unavailable; original retained')
    active.add(threadId)
    let token: string | undefined
    try {
      const latest = owner.refreshInterruptedTurn ? await owner.refreshInterruptedTurn(threadId) : undefined
      let branchEditTurnId: string | undefined
      if (
        latest && latest === options.turnId
        && typeof options.message === 'string' && options.message.trim().length > 0
      ) {
        try {
          const page = record(await owner.readEditTurn?.(threadId))
          const turn = Array.isArray(page?.data) && page.data.length === 1 ? page.data[0] : undefined
          const messages = Array.isArray(turn?.items)
            ? turn.items.filter((item: RecordValue) => item.type === 'userMessage')
            : []
          if (
            turn?.id === latest && messages.length === 1 && Array.isArray(messages[0].content)
            && !messages[0].content.some((item: RecordValue) => item.type !== 'text')
          ) {
            branchEditTurnId = latest
          }
        } catch {
          // Leave remote branch-fork disabled if the turn cannot be audited; Host decides local pass-through.
        }
      }
      if (!owner.composer()?.isConnected || !sameNativeSubmissionScope(scope, owner.snapshot().scope)) {
        throw new Error('Edit scope changed; original retained')
      }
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
        editLastUserTurn: true,
        ...(branchEditTurnId === undefined ? {} : { editTurnId: branchEditTurnId }),
        continuationAvailable: false,
      })
      if (!decision.allow) throw new Error('Edit admission rejected; original retained')
      if (decision.operationToken === undefined && decision.continuation === undefined) {
        const current = owner.snapshot()
        if (
          decision.queueAdmission !== undefined || !owner.composer()?.isConnected
          || !current.idle || !sameNativeSubmissionScope(scope, current.scope)
        ) {
          throw new Error('Edit scope changed; original retained')
        }
        return await original()
      }
      token = decision.operationToken
      if (
        !branchEditTurnId || !decision.operationToken || !decision.continuation
        || decision.continuation.sourceThreadId !== threadId || !owner.navigateContinuation
        || typeof options.message !== 'string' || !options.message.trim()
      ) throw new Error('Edit admission rejected; original retained')
      if (!owner.composer()?.isConnected || !sameNativeSubmissionScope(scope, owner.snapshot().scope)) {
        throw new Error('Edit scope changed; original retained')
      }
      const edited = [{ type: 'text', text: options.message, text_elements: [] }]
      const destination = decision.continuation.threadId
      const resumed = await manager.resumeConversation({
        conversationId: destination,
        model: null,
        reasoningEffort: null,
        workspaceRoots: [],
        collaborationMode: null,
      })
      if (resumed?.status === 'not-ready') throw new Error('Edit destination unavailable; original retained')
      const follow = await manager.getFollowUpContext(destination, true)
      try {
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
      await owner.navigateContinuation(destination)
      return undefined
    } finally {
      if (token) await owner.cancelSubmission?.(scope, token).catch(() => undefined)
      active.delete(threadId)
    }
  }
}
