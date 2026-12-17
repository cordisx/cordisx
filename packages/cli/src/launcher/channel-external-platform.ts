import type {
  CordisXChannelTaskProjection,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskControlInput,
  CordisXTaskControlOutcome,
  CordisXTurnControlInput,
  CordisXTurnControlOutcome,
  CordisXTurnProjection,
  CordisXTurnStart,
  CordisXTurnSubmitInput,
} from '../contracts.js'
import { randomUUID } from 'node:crypto'
import type { CordisXPlatformMutationFence } from '../renderer/platform/platform-service.js'
import { failure } from '../providers/fleet-results.js'
import type { ChannelConversationState, ChannelConversationStore } from './channel-conversation-store.js'
import { channelExternalRuntimeLabel, type ChannelExternalSession } from './channel-external-records.js'
import type { ChannelAcpSessions } from './channel-acp-sessions.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import type { ChannelExternalInputJournal } from './channel-external-input-journal.js'
import { channelExternalExecutionPermitted, channelExternalProject } from './channel-external-project.js'
import { type ChannelExternalAuthority, channelExternalAuthorityCurrent } from './channel-external-authority.js'

interface ExternalTaskAuthority {
  readonly sessions: ChannelAcpSessions
  readonly store: ChannelConversationStore
  readonly input: ChannelNativeSessionsInput
}
const authorities = new WeakMap<object, ExternalTaskAuthority>()
export function registerChannelExternalTaskAuthority(owner: object, authority: ExternalTaskAuthority): void {
  authorities.set(owner, authority)
}
export function channelExternalTaskAuthority(owner: object | undefined): ExternalTaskAuthority | undefined {
  return owner ? authorities.get(owner) : undefined
}

function summary(session: ChannelExternalSession): CordisXSessionSummary {
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ref: { providerId: session.providerId, remoteSessionId: session.id },
    hostId: `channel-${session.runtime}`,
    runtimeId: session.runtime,
    runtimeLabel: channelExternalRuntimeLabel(session.runtime),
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
  // The store appends turns when they are reserved for dispatch. Its JSON
  // representation preserves insertion order, including turns submitted by
  // different clients between Channel messages. Sorting by Channel input
  // sequence or random turn ID would put those later turns out of order.
  const turns = Object.values(state.externalTurns ?? {}).filter(turn => turn.sessionId === session.id)
    .map((turn): CordisXTurnProjection => {
      const job = state.jobs[turn.operationId]
      const input = job?.turnId === turn.id && job.sessionId === session.id ? state.inputs[job.recordId] : undefined
      const text = input?.accepted
        ? input.input.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        : ''
      return {
        id: turn.id,
        state: turn.state === 'completed' ? 'completed' : turn.state === 'failed'
          ? turn.code === 'CANCELLED' ? 'interrupted' : 'failed'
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

export function channelExternalTaskView(
  snapshot: () => ChannelConversationState,
  authority: () => ExternalTaskAuthority | undefined,
  coordinator?: {
    readonly projections: () => ReadonlyMap<string, CordisXChannelTaskProjection>
    readonly markArchived: (ref: CordisXPlatformSessionRef) => Promise<void>
  },
) {
  const summaries = () => channelExternalTaskSummaries(snapshot())
  const read = (ref: CordisXPlatformSessionRef) => channelExternalTaskRead(snapshot(), ref)
  const coordinatorHooks = coordinator
    ? {
      coordinatorTaskProjections: () => coordinator.projections(),
      markTaskArchived: (ref: CordisXPlatformSessionRef) => coordinator.markArchived(ref),
    }
    : {}
  return {
    externalTaskSummaries: summaries,
    externalTaskRead: read,
    ...coordinatorHooks,
    withJournal(journal: ChannelExternalInputJournal) {
      return {
        externalTaskSummaries: summaries,
        ...coordinatorHooks,
        externalTaskRead: async (ref: CordisXPlatformSessionRef) => {
          const state = snapshot()
          const projection = channelExternalTaskRead(state, ref)
          if (!projection) return undefined
          const owner = authority()
          const turns = [...projection.turns]
          for (let offset = 0; offset < turns.length; offset += 16) {
            await Promise.all(
              turns.slice(offset, offset + 16).map(async (turn, index) => {
                const operationId = state.externalTurns?.[turn.id]?.operationId
                if (
                  !operationId?.startsWith('cx-platform:') || turn.items.some(item => item.kind === 'user-message')
                ) return
                const text = await journal.read(operationId, ref.remoteSessionId)
                if (text === undefined) throw new Error('CHANNEL_PLATFORM_INPUT_UNAVAILABLE')
                turns[offset + index] = {
                  ...turn,
                  items: [{ id: `${turn.id}:input`, kind: 'user-message', text }, ...turn.items],
                }
              }),
            )
          }
          // Stream only the exact owner's current turn. Persisted output and
          // the operation journal remain the source of completed history.
          if (
            owner && authority() === owner && owner.sessions.record(ref.remoteSessionId)?.providerId === ref.providerId
          ) {
            for (const [index, turn] of turns.entries()) {
              if (turn.state !== 'in-progress') continue
              const text = owner.sessions.liveOutput(ref.remoteSessionId, turn.id)
              if (text) {
                turns[index] = {
                  ...turn,
                  items: [...turn.items, { id: `${turn.id}:output`, kind: 'assistant-message', text }],
                }
              }
            }
          }
          return { ...projection, turns }
        },
        externalTaskContinue: async (
          request: CordisXTaskControlInput,
          fence: CordisXPlatformMutationFence,
        ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> => {
          const owner = authority()
          const current = () => {
            try {
              return !!owner && authority() === owner && fence.isCurrent() === true
                && (fence.source === 'web' || fence.source === 'codex')
            } catch {
              return false
            }
          }
          if (!owner || !current() || request.action !== 'continue') {
            return failure('adapter-unavailable', 'The task control is unavailable')
          }
          const session = owner.sessions.record(request.session.remoteSessionId)
          if (!session || session.providerId !== request.session.providerId) {
            return failure('task-not-found', 'The Channel task is unavailable')
          }
          const state = owner.store.snapshot()
          const captured = { revision: state.taskConfigRevision, policyRevision: state.policyRevision }
          const allowed = async () => {
            if (
              !current() || !channelExternalAuthorityCurrent(owner.store.snapshot(), captured)
              || !await channelExternalExecutionPermitted(owner.input.execution, undefined)
            ) return false
            const latest = owner.sessions.record(session.id)
            if (
              !latest || latest.state !== 'ready' || latest.providerId !== session.providerId
              || latest.model !== session.model || latest.runtime !== session.runtime || latest.cwd !== session.cwd
              || latest.projectId !== session.projectId
            ) return false
            const project = await channelExternalProject({ configuration: owner.input.configuration, session: latest })
            return !('code' in project) && project.cwd === session.cwd && current()
              && channelExternalAuthorityCurrent(owner.store.snapshot(), captured)
          }
          if (!await allowed()) return failure('adapter-unavailable', 'The task authorization changed')
          const result = await owner.sessions.resume(session.id, allowed)
          const latest = owner.sessions.record(session.id)
          return result.status === 'ready' && latest && await allowed()
            ? { ok: true, value: { action: 'continue', session: summary(latest) } }
            : failure('adapter-unavailable', 'The task runtime could not confirm continuation')
        },
        externalTaskControl: async (
          request: CordisXTurnControlInput,
          fence: CordisXPlatformMutationFence,
        ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>> => {
          const owner = authority()
          const current = () => {
            try {
              return !!owner && authority() === owner && fence.isCurrent() === true
                && (fence.source === 'web' || fence.source === 'codex')
            } catch {
              return false
            }
          }
          if (!owner || !current() || request.action !== 'interrupt') {
            return failure('adapter-unavailable', 'The task control is unavailable')
          }
          const session = owner.sessions.record(request.session.remoteSessionId)
          if (!session || session.providerId !== request.session.providerId) {
            return failure('task-not-found', 'The Channel task is unavailable')
          }
          const result = await owner.sessions.interrupt(session.id, request.turnId, current)
          return result.status === 'interrupted' && current()
            ? { ok: true, value: { action: 'interrupt', session: request.session, turnId: result.turnId } }
            : failure(
              'adapter-unavailable',
              result.status === 'unknown'
                ? 'The runtime did not confirm the interruption'
                : 'The task control is unavailable',
            )
        },
        externalTaskSubmit: async (
          request: CordisXTurnSubmitInput,
          fence: CordisXPlatformMutationFence,
        ): Promise<CordisXPlatformResult<CordisXTurnStart>> => {
          const owner = authority()
          const current = () => {
            try {
              return !!owner && authority() === owner && fence.isCurrent() === true
            } catch {
              return false
            }
          }
          if (!owner || !current() || fence.source !== 'web' && fence.source !== 'codex') {
            return failure('adapter-unavailable', 'The task owner changed')
          }
          const session = owner.sessions.record(request.session.remoteSessionId)
          if (!session || session.providerId !== request.session.providerId) {
            return failure('task-not-found', 'The Channel task is unavailable')
          }
          const project = await channelExternalProject({ configuration: owner.input.configuration, session })
          if ('code' in project || !await channelExternalExecutionPermitted(owner.input.execution, undefined)) {
            return failure('adapter-unavailable', 'The Channel task project or execution settings are unavailable')
          }
          const operationId = `cx-platform:${randomUUID()}`
          if (!current()) return failure('adapter-unavailable', 'The task authorization changed')
          await journal.record({ operationId, sessionId: session.id, message: request.message, source: fence.source })
          let captured: ChannelExternalAuthority | undefined
          const beforePrompt = async () => {
            if (!current() || !await channelExternalExecutionPermitted(owner.input.execution, undefined)) {
              return undefined
            }
            const latest = owner.sessions.record(session.id)
            if (!latest || latest.providerId !== request.session.providerId) return undefined
            const checked = await channelExternalProject({ configuration: owner.input.configuration, session: latest })
            const state = owner.store.snapshot()
            if (
              !current() || 'code' in checked || checked.cwd !== project.cwd || checked.projectId !== project.projectId
              || state.taskConfig.externalRuntimePermissions !== 'runtime-managed'
            ) return undefined
            captured = { revision: state.taskConfigRevision, policyRevision: state.policyRevision }
            return captured
          }
          const result = await owner.sessions.start({
            operationId,
            sessionId: session.id,
            ...project,
            prompt: request.message,
            beforePrompt,
            beforeDispatch: () =>
              current() && captured !== undefined
              && channelExternalAuthorityCurrent(owner.store.snapshot(), captured),
          })
          return result.state === 'running' && result.sessionId === session.id && result.turnId
            ? { ok: true, value: { session: request.session, turnId: result.turnId } }
            : failure('adapter-unavailable', 'The Channel runtime did not accept the task turn')
        },
      }
    },
  }
}
