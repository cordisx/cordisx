import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import type { ChannelConversationConsumer } from './channel-conversation-consumer.js'

/** Resolve one Channel caller from the active Host context before handling its operations. */
export function channelConversationToolScope(consumer: ChannelConversationConsumer | undefined, metadata: unknown) {
  const scopedCaller = consumer?.agentAccess.caller(metadata)
  const nativeCaller = callerThreadId(metadata)
  const row = metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : {}
  if (row['cordisx/channelContext'] !== undefined && !scopedCaller) throw new Error('CHANNEL_CONTEXT_UNAVAILABLE')
  const source = scopedCaller?.source
    ?? (nativeCaller ? consumer?.agentAccess.source(nativeCaller, callerTurnId(metadata)) : undefined)
  return { scopedCaller, nativeCaller, source, callerSession: scopedCaller?.threadId ?? nativeCaller }
}
