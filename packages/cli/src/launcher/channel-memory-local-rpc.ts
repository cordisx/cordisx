import type { ChannelConversationConsumer } from './channel-conversation-consumer.js'
import { object } from './channel-conversation-tool-values.js'

/** Local-only persona & memory authority management RPCs (never callable with agent metadata). */
export async function channelMemoryLocalRpc(
  consumer: ChannelConversationConsumer | undefined,
  operation: string,
  value: unknown,
  metadata: unknown,
): Promise<unknown> {
  if (
    operation === 'memory-persona-profile' || operation === 'memory-persona-bind'
    || operation === 'memory-persona-context'
  ) {
    if (metadata !== undefined) return { status: 'rejected', code: 'LOCAL_USER_REQUIRED' }
    if (!consumer?.personas) return { status: 'unavailable', code: 'CHANNEL_CONSUMER_UNAVAILABLE' }
    try {
      const input = object(value)
      const allowed = operation === 'memory-persona-profile'
        ? ['personaId', 'name', 'identity', 'style', 'expectedRevision']
        : operation === 'memory-persona-context'
        ? ['personaId', 'conversationId', 'style', 'expectedRevision']
        : ['account', 'personaId', 'expectedRevision']
      if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('PERSONA_INVALID_REQUEST')
      const result = operation === 'memory-persona-context'
        ? await consumer.personas.contextSettings(
          String(input.personaId),
          String(input.conversationId),
          input.style as never,
          input.expectedRevision as number,
        )
        : operation === 'memory-persona-profile'
        ? await consumer.personas.profile(
          String(input.personaId),
          String(input.name),
          String(input.identity),
          input.expectedRevision as number,
          input.style as never,
        )
        : await consumer.personas.bind(
          input.account as never,
          String(input.personaId),
          input.expectedRevision as number,
        )
      return { status: 'ok', result }
    } catch (error) {
      return { status: 'rejected', code: error instanceof Error ? error.message : 'PERSONA_INVALID_REQUEST' }
    }
  }
  if (operation === 'memory-authority-set') {
    if (metadata !== undefined) return { status: 'rejected', code: 'LOCAL_USER_REQUIRED' }
    if (!consumer?.memoryAuthority) return { status: 'unavailable', code: 'CHANNEL_CONSUMER_UNAVAILABLE' }
    try {
      const input = object(value)
      if (Object.keys(input).some(key => !['account', 'scopes', 'expectedRevision'].includes(key))) {
        throw new Error('MEMORY_INVALID_REQUEST')
      }
      const revision = await consumer.memoryAuthority.configure(
        input.account as never,
        input.scopes as never,
        input.expectedRevision as number,
      )
      return { status: 'ok', revision }
    } catch (error) {
      return { status: 'rejected', code: error instanceof Error ? error.message : 'MEMORY_INVALID_REQUEST' }
    }
  }
  return undefined
}
