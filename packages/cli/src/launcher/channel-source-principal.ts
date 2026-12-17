import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { ChannelNativeSourceContext } from './channel-native-start-continuation.js'

/** A bound conversation keeps the same sender across ordinary messages, quotes and topics. */
export function sameChannelConversationSender(left: ChannelEventRef, right: ChannelEventRef): boolean {
  return !!left.actor?.userId?.trim() && left.actor.userId === right.actor?.userId
    && (['adapterId', 'accountId', 'tenantId', 'conversationId'] as const)
      .every(key => left[key] === right[key])
}

/** Equality excludes the message ID but retains the sender and complete conversation scope. */
export function sameChannelPrincipal(left: ChannelEventRef, right: ChannelEventRef): boolean {
  return sameChannelConversationSender(left, right) && left.kind === right.kind
    // Direct replies keep the same chat identity even when quoting creates a reply-chain ID.
    && (left.kind === 'direct' || left.threadId === right.threadId && left.semantics === right.semantics)
}

export function channelPrincipalSource(entries: readonly { source: ChannelEventRef }[]): ChannelEventRef | undefined {
  const first = entries[0]?.source
  return first && entries.every(entry => entry.source === first || sameChannelConversationSender(first, entry.source))
    ? first
    : undefined
}

export function waitForChannelSource(waitersByThread: Map<string, Set<() => void>>, threadId: string): Promise<void> {
  return new Promise(resolve => {
    const waiters = waitersByThread.get(threadId) ?? new Set<() => void>()
    const finish = () => {
      clearTimeout(timer)
      waiters.delete(finish)
      if (!waiters.size) waitersByThread.delete(threadId)
      resolve()
    }
    const timer = setTimeout(finish, 2_000)
    waiters.add(finish)
    waitersByThread.set(threadId, waiters)
  })
}

export function signalChannelSource(waitersByThread: Map<string, Set<() => void>>, threadId: string): void {
  const waiters = waitersByThread.get(threadId)
  waitersByThread.delete(threadId)
  waiters?.forEach(resolve => resolve())
}

export async function channelLogicalTurnSource(
  sources: Map<string, ChannelNativeSourceContext>,
  active: Map<string, string>,
  waiters: Map<string, Set<() => void>>,
  threadId: string,
  turnId: string,
) {
  const matching = () =>
    [...sources.values()].filter(entry => entry.threadId === threadId && entry.confirmedTurn === turnId)
  let entries = matching()
  if (
    !entries.length && active.get(threadId) === turnId
    && [...sources.values()].some(entry => entry.threadId === threadId && !entry.confirmedTurn)
  ) {
    await waitForChannelSource(waiters, threadId)
    entries = matching()
  }
  return channelPrincipalSource(entries)
}
