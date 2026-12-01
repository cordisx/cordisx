import { isDeepStrictEqual } from 'node:util'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { callerTurnId } from './agent-bridge-context.js'
import { channelExact, channelRecord } from './channel-conversation-policy.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'
import type { ChannelAgentAccess } from './channel-agent-access.js'
import type { ChannelRuntimeSwitch } from './channel-runtime-switch.js'
import type { ChannelConversationConsumer } from './channel-conversation-consumer.js'
import type { ChannelConversationAccess } from './channel-conversation-access.js'
import { channelRuntimeSwitchHistory } from './channel-runtime-switch-history.js'

/** Resolve the originating Channel input from the Host's active source, never Agent arguments. */
export function requestAgentRuntimeSwitch(input: {
  readonly store: ChannelConversationStore
  readonly agent: ChannelAgentAccess
  readonly runtimeSwitch: ChannelRuntimeSwitch
  readonly event: ChannelEventRef
  readonly sessionId: string
  readonly value: unknown
  readonly metadata: unknown
}) {
  const args = channelRecord(input.value)
  channelExact(args, ['settings', 'summary'])
  const records = Object.values(input.store.snapshot().inputs).filter(record =>
    isDeepStrictEqual(record.input.source.event, input.event)
  )
  if (records.length !== 1 || args.summary !== undefined && typeof args.summary !== 'string') {
    throw new Error('CHANNEL_CONTEXT_UNAVAILABLE')
  }
  return input.runtimeSwitch.request({
    recordId: records[0]!.recordId,
    kind: 'agent',
    event: input.event,
    sessionId: input.sessionId,
    selection: args.settings,
    ...(typeof args.summary === 'string' ? { summary: args.summary } : {}),
    current: () =>
      isDeepStrictEqual(
        input.agent.caller(input.metadata)?.source ?? input.agent.source(input.sessionId, callerTurnId(input.metadata)),
        input.event,
      ),
  })
}

export async function channelRuntimeSwitchTool(
  operation: string,
  consumer: ChannelConversationConsumer | undefined,
  source: ChannelEventRef | undefined,
  sessionId: string | undefined,
  value: Record<string, unknown>,
  metadata: unknown,
  access?: ChannelConversationAccess,
) {
  const row = metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : {}
  if (!source || !consumer || !row['cordisx/channelContext'] && !callerTurnId(metadata)) {
    throw new Error('CHANNEL_CONTEXT_UNAVAILABLE')
  }
  if (operation === 'runtime-switch') {
    if (!sessionId) throw new Error('CHANNEL_CONTEXT_UNAVAILABLE')
    return await consumer.requestRuntimeSwitch(source, sessionId, value, metadata)
  }
  if (operation === 'runtime-switch-history') {
    if (!sessionId) throw new Error('CHANNEL_CONTEXT_UNAVAILABLE')
    return channelRuntimeSwitchHistory(
      consumer.profileLogicalOwner().store.snapshot(),
      access,
      source,
      sessionId,
      value,
    )
  }
  if (
    Object.keys(value).some(key => key !== 'operationId')
    || value.operationId !== undefined && typeof value.operationId !== 'string'
  ) {
    throw new Error('CHANNEL_CONTEXT_UNAVAILABLE')
  }
  return consumer.runtimeSwitchStatus(source, value.operationId as string | undefined)
}
