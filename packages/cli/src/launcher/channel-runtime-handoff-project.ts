import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { ChannelConversationState } from './channel-conversation-store.js'
import type { CodexChatConfiguration } from './codex-chat-configuration.js'
import type { ChannelExternalRuntime, ChannelExternalSession } from './channel-external-records.js'
import { isChannelExternalSession } from './channel-external-records.js'
import { channelCommandDenied } from './channel-conversation-policy.js'
import { channelTaskChangeAllowed } from './channel-task-config.js'
import { channelRuntimeHandoffHint } from './channel-runtime-handoff-hint.js'
export { channelRuntimeHandoffPrompt } from './channel-runtime-handoff-hint.js'
import { channelExternalProject } from './channel-external-project.js'

type Handoff = NonNullable<ReturnType<typeof channelRuntimeHandoffHint>>

function settledSource(state: ChannelConversationState, hint: Handoff) {
  const setting = state.taskSettings?.[hint.sessionId]
  if (setting && (setting.application !== 'applied' || setting.pending || setting.pendingPatch)) return false
  if (
    Object.values(state.taskRequests ?? {}).some(request =>
      request.threadId === hint.sessionId && !['applied', 'denied', 'expired'].includes(request.state)
    )
  ) return false
  const continuation = state.continuations?.[hint.sessionId]?.intent
  if (continuation && continuation.state !== 'completed') return false
  if (
    Object.values(state.liveTakeovers ?? {}).some(intent =>
      intent.source === hint.sessionId && !['finished', 'abandoned'].includes(intent.state)
    )
  ) return false
  return true
}

/** Recheck durable source state and the sender's project grant inside the dispatch fence. */
export function channelRuntimeHandoffProjectCurrent(input: {
  readonly state: ChannelConversationState
  readonly event: ChannelEventRef
  readonly hint: Handoff
  readonly runtime: ChannelExternalRuntime
  readonly providerId: string
  readonly model: string
  readonly project: { readonly projectId: string; readonly cwd: string }
}) {
  if (!settledSource(input.state, input.hint)) return false
  const { projectId, cwd } = input.project
  if (isChannelExternalSession(input.hint.sessionId)) {
    const session = input.state.externalSessions?.[input.hint.sessionId]
    if (
      !session || session.state !== 'ready' || session.projectId !== projectId || session.cwd !== cwd
      || Object.values(input.state.externalTurns ?? {}).some(turn =>
        turn.sessionId === session.id && ['dispatching', 'running', 'unknown'].includes(turn.state)
      )
    ) return false
  }
  const selection = { runtime: input.runtime, providerId: input.providerId, model: input.model, projectId }
  return !channelCommandDenied(input.state.policy, input.event, 'project')
    && channelTaskChangeAllowed(input.state.taskConfig, input.state.policy, input.event, { projectId }, selection)
}

/** Reuse only an observed, still-authorized project with the same working directory. */
export async function channelRuntimeHandoffProject(input: {
  readonly state: ChannelConversationState
  readonly event: ChannelEventRef
  readonly hint: Handoff
  readonly configuration?: CodexChatConfiguration | undefined
  readonly runtime: ChannelExternalRuntime
  readonly providerId: string | undefined
  readonly model: string | undefined
}) {
  if (!input.configuration || !input.providerId || !input.model || !settledSource(input.state, input.hint)) {
    return undefined
  }
  const session = input.state.externalSessions?.[input.hint.sessionId]
  let projectId: unknown, cwd: unknown
  try {
    if (isChannelExternalSession(input.hint.sessionId)) {
      projectId = session?.projectId
      cwd = session?.cwd
    } else {
      const result = await input.configuration.observedProjectForHandoff(input.hint.sessionId)
      projectId = result?.projectId
      cwd = result?.cwd
    }
    if (typeof projectId !== 'string' || !projectId || typeof cwd !== 'string' || !cwd) return undefined
    if (
      !channelRuntimeHandoffProjectCurrent({
        ...input,
        providerId: input.providerId,
        model: input.model,
        project: { projectId, cwd },
      })
    ) return undefined
    const project = await input.configuration.prepareProject(projectId)
    return project.cwd === cwd ? { projectId, cwd } : undefined
  } catch {
    return undefined
  }
}

export async function channelRuntimeHandoffSetup(input: {
  readonly state: ChannelConversationState | undefined
  readonly operationId: string
  readonly event: ChannelEventRef
  readonly configuration?: CodexChatConfiguration | undefined
  readonly runtime: ChannelExternalRuntime
  readonly providerId: string | undefined
  readonly model: string | undefined
  readonly projectId: string | undefined
  readonly session?: ChannelExternalSession | undefined
}) {
  const hint = channelRuntimeHandoffHint(input.state, input.operationId, input.event, input.runtime)
  const inherited = hint && input.state?.taskConfig.externalRuntimePermissions === 'runtime-managed'
      && !input.projectId && !input.session
    ? await channelRuntimeHandoffProject({ ...input, state: input.state, hint })
    : undefined
  const project = await channelExternalProject({
    configuration: input.configuration,
    projectId: input.projectId ?? inherited?.projectId,
    session: input.session,
  })
  if (typeof project.projectId !== 'string' || typeof project.cwd !== 'string') {
    return { code: project.code ?? 'PROJECT_AUTHORITY_UNAVAILABLE' }
  }
  return { project: { projectId: project.projectId, cwd: project.cwd }, hint, inherited }
}
