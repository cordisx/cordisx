import type { ChannelEventRef, ChannelThreadRef } from '@cordisx/channel-runtime'
import type { ChannelConversationAccess } from './channel-conversation-access.js'
import { isThread } from './channel-conversation-consumer-contract.js'
import { conversationDisplayName } from './channel-conversation-display-store.js'
import { sameConversation } from './channel-conversation-refs.js'
import type {
  ChannelConversationInput,
  ChannelConversationState,
  ChannelConversationStore,
} from './channel-conversation-store.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'

const MAX_PER_PASS = 8

function latestDirectInput(
  inputs: Readonly<Record<string, ChannelConversationInput>>,
  channel: ChannelThreadRef,
): ChannelConversationInput | undefined {
  let latest: ChannelConversationInput | undefined
  for (const record of Object.values(inputs)) {
    if (!sameConversation(record.input.source.event, channel)) continue
    if (!latest || record.sequence > latest.sequence) latest = record
  }
  return latest
}

/**
 * Best-effort reconciliation for already-existing direct/DM sessions whose native
 * title fell back to a generic placeholder (e.g. `飞书 · 私聊`). Respects any
 * manual user rename via `refineDirectSessionTitle` / `refineGenericDirectTitle`.
 */
export async function reconcileDirectBindingTitles(
  state: ChannelConversationState,
  access: ChannelConversationAccess | undefined,
  native: Pick<ChannelNativeSessions, 'refineDirectSessionTitle'> | undefined,
  reconciled: Set<string>,
  signal?: AbortSignal,
): Promise<void> {
  if (!native || signal?.aborted) return
  const candidates = Object.values(state.bindings).filter(binding =>
    binding.channel.kind === 'direct' && isThread(binding.sessionId) && !reconciled.has(binding.sessionId)
  ).slice(0, MAX_PER_PASS)
  for (const binding of candidates) {
    if (signal?.aborted) return
    const latest = latestDirectInput(state.inputs, binding.channel)
    const event: ChannelEventRef = latest?.input.source.event ?? { ...binding.channel, eventId: 'title-reconcile' }
    const peerName = conversationDisplayName(access?.conversationDisplay?.(binding.channel)?.name, binding.channel)
      ?? conversationDisplayName(latest?.addressing?.senderName, binding.channel)
      ?? conversationDisplayName(access?.senderName?.(event), binding.channel)
      ?? conversationDisplayName(await access?.name?.(event).catch(() => undefined), binding.channel)
    if (!peerName) continue
    try {
      const outcome = await native.refineDirectSessionTitle(binding.sessionId, event, peerName)
      if (outcome === 'updated' || outcome === 'unchanged' || outcome === 'not-generic') {
        reconciled.add(binding.sessionId)
      }
    } catch {
      // Native backend may still be starting; retry on a later pump.
    }
  }
}

export async function reconcileDirectBindingTitlesIfNeeded(
  store: ChannelConversationStore,
  access: ChannelConversationAccess | undefined,
  native: Pick<ChannelNativeSessions, 'refineDirectSessionTitle'> | undefined,
  reconciled: Set<string>,
  signal?: AbortSignal,
): Promise<void> {
  if (!native || signal?.aborted) return
  const hasCandidate = store.read(state =>
    Object.values(state.bindings).some(binding =>
      binding.channel.kind === 'direct' && isThread(binding.sessionId) && !reconciled.has(binding.sessionId)
    )
  )
  if (!hasCandidate) return
  await reconcileDirectBindingTitles(store.snapshot(), access, native, reconciled, signal)
}
