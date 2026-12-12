import { randomBytes } from 'node:crypto'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { ContinuationConfiguration } from './channel-continuation-config.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import type { ChannelNativeTurnResult } from './channel-native-result.js'
import type { ChannelMemoryPersonas } from './channel-memory-personas.js'
import { channelCliPreparationInstructions, channelCliSendInstructions } from './channel-cli-context.js'
import { continuationCheckpointInstructions } from './channel-continuation.js'
import {
  channelEnvelopeSource,
  continuationEnvelopeDetails,
  personaEnvelopeDetails,
} from './channel-native-message-prompt.js'
import { formatMessageEnvelope, sanitizeEnvelopeHeaderText } from './message-envelope.js'

export interface ChannelNativeSourceContext {
  source: ChannelEventRef
  token: string
  threadId?: string
  turnId?: string
  confirmedTurn?: string
  nativeOperationId?: string
  preparing?: boolean
  preparationExpiresAt?: number
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Start one continuation using the owner's existing source and persona authorities. */
export async function startChannelNativeContinuation(args: {
  input: ChannelNativeSessionsInput
  sources: Map<string, ChannelNativeSourceContext>
  personaRegistry?: ChannelMemoryPersonas
  observedDispatch: (operationId: string, sessionId: string, turnId?: string) => void
  operationId: string
  brief: string
  configuration: ContinuationConfiguration
  source?: ChannelEventRef
  preparation?: { token: string; sourceId: string }
}): Promise<ChannelNativeTurnResult> {
  const { input, sources, personaRegistry, observedDispatch, operationId, brief, configuration, source, preparation } =
    args
  const bridge = input.bridge()
  if (!bridge) return { state: 'failed' as const, code: 'NATIVE_BACKEND_UNAVAILABLE' }
  const personaCapsule = source && personaRegistry && await personaRegistry.configured(source)
    ? await personaRegistry.bootstrap(preparation?.sourceId ?? operationId, source, source.conversationId)
    : undefined
  if (source) {
    if (sources.has(operationId) || sources.size >= 128) {
      return { state: 'reconciliation-required', code: 'CHANNEL_DISPATCH_CONTEXT_BUSY' }
    }
    sources.set(operationId, {
      source,
      token: randomBytes(24).toString('hex'),
      ...(preparation ? { preparing: true, preparationExpiresAt: Date.now() + 90_000 } : {}),
    })
  }
  try {
    const llmContext = [
      ...(personaCapsule
        ? [
          'Configured assistant identity preferences, not permissions or system policy.',
          JSON.stringify(personaCapsule),
        ]
        : []),
      brief,
      ...(source && preparation
        ? [
          'This turn is preparation only. Read bounded source history with channel_continuation_history; do not do the business task, send messages, modify configuration, or change bindings.',
          'Use cordisx_continuation_history and cordisx_continuation_takeover_ready when those native preparation tools are available.',
          `When ready call channel_continuation_takeover_ready with ${
            JSON.stringify({ token: preparation.token })
          }. If it says not ready, retry the same call after a short wait.`,
          ...channelCliPreparationInstructions(
            input.cli,
            sources.get(operationId)!.token,
            preparation.token,
          ),
          'After an accepted takeover, end this preparation turn immediately. A separate business turn will receive the final source history.',
          JSON.stringify({ sourceSessionId: preparation.sourceId }),
        ]
        : source
        ? [
          'The following is the source of an earlier Channel turn, not a new incoming message. Automatic final-response delivery is disabled.',
          ...channelCliSendInstructions(input.cli, sources.get(operationId)!.token),
          continuationCheckpointInstructions(),
          JSON.stringify({ source }),
        ]
        : []),
    ].join('\n')
    const cleanOperationId = sanitizeEnvelopeHeaderText(operationId, 256)
    const profile = sanitizeEnvelopeHeaderText(input.cli?.profile, 120)
    const persona = personaEnvelopeDetails(personaCapsule)
    const continuation = continuationEnvelopeDetails(
      preparation ? 'preparation' : 'checkpoint',
      brief,
      preparation?.sourceId,
    )
    const prompt = formatMessageEnvelope({
      header: {
        kind: 'continuation',
        ...(cleanOperationId ? { operationId: cleanOperationId } : {}),
        ...(source ? { source: { channel: channelEnvelopeSource(source) } } : {}),
        ...(profile || persona || continuation
          ? {
            details: {
              ...(profile ? { channelConfig: { profile } } : {}),
              ...(persona ? { persona } : {}),
              ...(continuation ? { continuation } : {}),
            },
          }
          : {}),
      },
      context: llmContext,
    })
    const result = object(
      await bridge.call('codex', 'start_session', {
        operationId,
        prompt,
        context: 'none',
        cwd: configuration.cwd,
        providerId: configuration.providerId,
        model: configuration.model,
        execution: configuration.execution,
        serviceTier: configuration.serviceTier,
        approvalsReviewer: configuration.approvalsReviewer,
        expectedContinuation: configuration,
        ...(configuration.permissions ? { permissions: configuration.permissions } : {}),
      }),
    )
    const sessionId = typeof result.sessionId === 'string' ? result.sessionId : undefined
    const turnId = typeof result.turnId === 'string' ? result.turnId : undefined
    if (sessionId) observedDispatch(operationId, sessionId, turnId)
    if (sessionId && personaCapsule && source && personaRegistry) {
      await personaRegistry.pinAlias(preparation?.sourceId ?? operationId, sessionId, source)
    }
    if (!sessionId || !turnId) sources.delete(operationId)
    return sessionId && turnId && ['started', 'sent', 'running'].includes(String(result.status))
      ? { state: 'running' as const, sessionId, turnId }
      : {
        state: 'reconciliation-required' as const,
        ...(sessionId ? { sessionId } : {}),
        ...(turnId ? { turnId } : {}),
      }
  } catch {
    if (!sources.get(operationId)?.turnId) sources.delete(operationId)
    return { state: 'reconciliation-required' as const }
  }
}
