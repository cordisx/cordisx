import type {
  CordisXPlatformSessionRef,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTurnProjection,
} from '../contracts.js'
import type { ChannelConversationState } from './channel-conversation-store.js'
import type { ChannelExternalSession, ChannelExternalTurn } from './channel-external-records.js'

function summary(session: ChannelExternalSession): CordisXSessionSummary {
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ref: { providerId: session.providerId, remoteSessionId: session.id },
    hostId: `channel-${session.runtime}`,
    model: { providerId: session.providerId, modelId: session.model },
    cwd: session.cwd,
    title: `${session.runtime}: ${session.model}`,
    state: session.state === 'ready' ? 'active' : 'unknown',
  }
}

/** Only project task data: native session IDs, credentials and Channel metadata stay with the owner. */
export function channelExternalTaskSummaries(state: ChannelConversationState): readonly CordisXSessionSummary[] {
  return Object.values(state.externalSessions ?? {}).map(summary)
}

export function channelExternalTaskRead(
  state: ChannelConversationState,
  ref: CordisXPlatformSessionRef,
): CordisXSessionProjection | undefined {
  const session = state.externalSessions?.[ref.remoteSessionId]
  if (!session || session.providerId !== ref.providerId) return undefined
  const turns = Object.values(state.externalTurns ?? {}).filter(turn => turn.sessionId === session.id)
    .sort((left, right) => {
      const sequence = (turn: ChannelExternalTurn) => {
        const job = state.jobs[turn.operationId]
        return job?.turnId === turn.id && job.sessionId === session.id
          ? state.inputs[job.recordId]?.sequence ?? Number.MAX_SAFE_INTEGER
          : Number.MAX_SAFE_INTEGER
      }
      return sequence(left) - sequence(right) || left.id.localeCompare(right.id)
    })
    .map((turn): CordisXTurnProjection => {
      const job = state.jobs[turn.operationId]
      const input = job?.turnId === turn.id && job.sessionId === session.id ? state.inputs[job.recordId] : undefined
      const text = input?.accepted
        ? input.input.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        : ''
      return {
        id: turn.id,
        state: turn.state === 'completed' ? 'completed' : turn.state === 'failed'
          ? 'failed'
          : turn.state === 'dispatching' || turn.state === 'running'
          ? 'in-progress'
          : 'unknown',
        items: [
          ...(text ? [{ id: `${turn.id}:input`, kind: 'user-message' as const, text }] : []),
          ...(turn.text ? [{ id: `${turn.id}:output`, kind: 'assistant-message' as const, text: turn.text }] : []),
        ],
      }
    })
  return { ...summary(session), turns }
}

export function channelExternalTaskView(snapshot: () => ChannelConversationState) {
  return {
    externalTaskSummaries: () => channelExternalTaskSummaries(snapshot()),
    externalTaskRead: (ref: CordisXPlatformSessionRef) => channelExternalTaskRead(snapshot(), ref),
  }
}
