import type { ChannelEventRef, ChannelTenantRef } from '@cordisx/channel-runtime'
import type { ChannelMessageReadResultV1 } from '@cordisx/protocol/channel-message-read/v1'
import type { ChannelConversationPolicy } from './channel-conversation-policy.js'
import { authorizeChannelResource } from './channel-resource-permissions.js'

export async function channelHistoricalResourcesRpc(input: Record<string, unknown>, ref: ChannelTenantRef, context: {
  current: {
    readMessage?(event: ChannelEventRef, messageId: string): Promise<ChannelMessageReadResultV1>
    historicalResource?(
      event: ChannelEventRef,
      messageId: string,
      index: number,
      prepare: boolean,
      caller: string,
      authorize: () => void,
      range?: { offset: number; length: number },
      signal?: AbortSignal,
      onProgress?: () => void,
    ): Promise<unknown>
    accounts(): readonly { ref: ChannelTenantRef; state: string }[]
  }
  source?: ChannelEventRef | undefined
  consumer?: {
    commandAllowed(event: ChannelEventRef, command: string): boolean
    policy(): { policy: ChannelConversationPolicy }
  } | undefined
  caller: string
  active(): boolean
}, operation: 'resource-refetch' | 'resource-status' | 'resource-read') {
  if (
    Object.keys(input).some(key =>
      ![
        'account',
        'conversationId',
        'kind',
        'messageId',
        'index',
        ...(operation === 'resource-read' ? ['offset', 'length'] : []),
      ].includes(key)
    )
  ) {
    throw new Error('INVALID_REQUEST')
  }
  const { source, current, consumer } = context
  if (!source || !source.actor || !context.caller) throw new Error('CHANNEL_CONTEXT_UNAVAILABLE')
  if (
    typeof input.conversationId !== 'string' || !/^oc_[A-Za-z0-9_]{1,200}$/u.test(input.conversationId)
    || input.kind !== 'direct' && input.kind !== 'group'
    || typeof input.messageId !== 'string' || !/^om_[A-Za-z0-9_]{1,200}$/u.test(input.messageId)
    || !Number.isInteger(input.index) || Number(input.index) < 0 || Number(input.index) > 15
  ) {
    throw new Error('INVALID_REQUEST')
  }
  const conversationId = input.conversationId
  const kind = input.kind
  const messageId = input.messageId
  const range = operation === 'resource-read'
    ? { offset: Number(input.offset), length: Number(input.length) }
    : undefined
  if (
    range && (typeof input.offset !== 'number' || typeof input.length !== 'number'
      || !Number.isSafeInteger(range.offset) || range.offset < 0
      || !Number.isInteger(range.length) || range.length < 1 || range.length > 65536)
  ) throw new Error('INVALID_REQUEST')
  let expired = false
  const controller = new AbortController()
  const authorize = () => {
    if (expired) throw new Error('HISTORICAL_RESOURCE_TIMEOUT')
    if (!context.active()) throw new Error('CHANNEL_GENERATION_CHANGED')
    if (
      source.adapterId !== ref.adapterId || source.accountId !== ref.accountId || source.tenantId !== ref.tenantId
    ) {
      throw new Error('CHANNEL_SOURCE_SCOPE_MISMATCH')
    }
    if (!consumer?.commandAllowed(source, 'history')) {
      throw new Error('CHANNEL_POLICY_DENIED')
    }
    authorizeChannelResource(consumer.policy().policy, source)
    if (
      !current.accounts().some(account =>
        account.state === 'ready'
        && account.ref.adapterId === ref.adapterId && account.ref.accountId === ref.accountId
        && account.ref.tenantId === ref.tenantId
      )
    ) throw new Error('CONNECTION_NOT_READY')
  }
  authorize()
  if (!current.readMessage || !current.historicalResource) {
    return { status: 'unavailable', code: 'HISTORICAL_RESOURCE_UNAVAILABLE' }
  }
  const targetEvent: ChannelEventRef = {
    ...ref,
    conversationId,
    kind,
    threadId: conversationId,
    semantics: 'conversation',
    eventId: messageId,
    messageId,
    actor: source.actor,
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const refreshProgress = () => {
    if (expired) throw new Error('HISTORICAL_RESOURCE_TIMEOUT')
    timer?.refresh()
  }
  const work = async () => {
    const result = await current.readMessage!(targetEvent, messageId)
    authorize()
    refreshProgress()
    if (result.status !== 'ok') return result
    const resource = await current.historicalResource!(
      targetEvent,
      messageId,
      Number(input.index),
      operation === 'resource-refetch',
      context.caller,
      authorize,
      range,
      controller.signal,
      refreshProgress,
    )
    authorize()
    return resource
  }
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          expired = true
          controller.abort()
          reject(new Error('HISTORICAL_RESOURCE_TIMEOUT'))
        }, 75_000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
