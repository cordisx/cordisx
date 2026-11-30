import { isDeepStrictEqual } from 'node:util'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { channelDispatchAllowed } from './channel-group-access.js'
import type { ChannelConversationState, ChannelConversationStore } from './channel-conversation-store.js'
import type { ChannelAcpSessions } from './channel-acp-sessions.js'
import type { ChannelExternalSession } from './channel-external-records.js'
import type { ChannelTaskPatch } from './channel-task-config.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatConfiguration } from './codex-chat-configuration.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import type { ChatExecutionSettings } from '../chat-execution-settings.js'
import { channelExternalExecutionPermitted, channelExternalProject } from './channel-external-project.js'
import { channelClaudeEffort } from './channel-acp-effort.js'
import { channelRuntimeHandoffHint } from './channel-runtime-handoff-hint.js'
import { channelRuntimeHandoffProject, channelRuntimeHandoffProjectCurrent } from './channel-runtime-handoff-project.js'

export interface ChannelExternalAuthority {
  readonly revision: number
  readonly policyRevision: number
  readonly job?: { readonly id: string; readonly event: ChannelEventRef }
  readonly handoff?: {
    readonly operationId: string
    readonly event: ChannelEventRef
    readonly runtime: ChannelExternalSession['runtime']
    readonly hint: NonNullable<ReturnType<typeof channelRuntimeHandoffHint>>
    readonly project?: {
      readonly projectId: string
      readonly cwd: string
      readonly providerId: string
      readonly model: string
    }
  }
}

function currentJob(state: ChannelConversationState, id: string, event: ChannelEventRef): boolean {
  const job = state.jobs[id], record = job && state.inputs[job.recordId]
  return !!job && job.state === 'dispatching' && !!record?.accepted && record.routed && state.policy.enabled
    && isDeepStrictEqual(record.input.source.event, event) && channelDispatchAllowed(state, event)
}

/** Fence the local consent and any durable Channel job immediately before a prompt. */
export function captureChannelExternalAuthority(
  state: ChannelConversationState,
  operationId: string,
  event: ChannelEventRef,
): ChannelExternalAuthority | undefined {
  if (state.taskConfig.externalRuntimePermissions !== 'runtime-managed') return undefined
  const job = state.jobs[operationId]
  if (job && !currentJob(state, operationId, event)) return undefined
  return {
    revision: state.taskConfigRevision,
    policyRevision: state.policyRevision,
    ...(job ? { job: { id: operationId, event } } : {}),
  }
}

export function channelExternalAuthorityCurrent(state: ChannelConversationState, authority: ChannelExternalAuthority) {
  const handoff = authority.handoff
  return state.taskConfigRevision === authority.revision && state.policyRevision === authority.policyRevision
    && state.taskConfig.externalRuntimePermissions === 'runtime-managed'
    && (!authority.job || currentJob(state, authority.job.id, authority.job.event))
    && (!handoff || isDeepStrictEqual(
          handoff.hint,
          channelRuntimeHandoffHint(state, handoff.operationId, handoff.event, handoff.runtime),
        ) && (!handoff.project || channelRuntimeHandoffProjectCurrent({
          state,
          event: handoff.event,
          hint: handoff.hint,
          runtime: handoff.runtime,
          providerId: handoff.project.providerId,
          model: handoff.project.model,
          project: handoff.project,
        })))
}

export function channelExternalPromptFence(
  store: ChannelConversationStore,
  input: ChannelNativeSessionsInput,
  sessions: ChannelAcpSessions,
  context: {
    readonly operationId: string
    readonly event: ChannelEventRef
    readonly sessionId: string | undefined
    readonly project: { projectId: string; cwd: string }
    readonly creationOverrides: ChatExecutionSettings | undefined
    readonly beforeDispatch: (() => Promise<boolean>) | undefined
    readonly handoff?: ReturnType<typeof channelRuntimeHandoffHint>
    readonly runtime?: ChannelExternalSession['runtime']
    readonly inheritedProject?: { readonly projectId: string; readonly cwd: string }
    readonly providerId?: string | undefined
    readonly model?: string | undefined
  },
) {
  return async () => {
    const state = store.snapshot()
    if (
      !await channelExternalExecutionPermitted(input.execution, context.creationOverrides)
      || context.beforeDispatch && !await context.beforeDispatch()
      || context.handoff && (!context.runtime || !isDeepStrictEqual(
          context.handoff,
          channelRuntimeHandoffHint(store.snapshot(), context.operationId, context.event, context.runtime),
        ))
    ) return undefined
    if (context.inheritedProject) {
      if (
        !context.handoff || !context.runtime || !isDeepStrictEqual(
          context.inheritedProject,
          await channelRuntimeHandoffProject({
            state: store.snapshot(),
            event: context.event,
            hint: context.handoff,
            configuration: input.configuration,
            runtime: context.runtime,
            providerId: context.providerId,
            model: context.model,
          }),
        )
      ) return undefined
    }
    const session = context.sessionId ? sessions.record(context.sessionId) : undefined
    if (context.sessionId && !session) return undefined
    const checked = await channelExternalProject({
      configuration: input.configuration,
      projectId: context.project.projectId,
      session,
    })
    if ('code' in checked || checked.cwd !== context.project.cwd) return undefined
    const authority = captureChannelExternalAuthority(state, context.operationId, context.event)
    if (!authority) return undefined
    if (context.inheritedProject && (!context.providerId || !context.model)) return undefined
    const fenced: ChannelExternalAuthority = context.handoff && context.runtime
      ? {
        ...authority,
        handoff: {
          operationId: context.operationId,
          event: context.event,
          runtime: context.runtime,
          hint: context.handoff,
          ...(context.inheritedProject
            ? {
              project: {
                ...context.inheritedProject,
                providerId: context.providerId!,
                model: context.model!,
              },
            }
            : {}),
        },
      }
      : authority
    return channelExternalAuthorityCurrent(store.snapshot(), fenced) ? fenced : undefined
  }
}

/** A model switch may start or resume a worker; fence consent and project authority too. */
export async function selectChannelExternalSession(input: {
  readonly sessions: ChannelAcpSessions
  readonly store: ChannelConversationStore
  readonly session: ChannelExternalSession
  readonly settings: ChannelTaskPatch
  readonly preferences?: ChatExecutionPreferences | undefined
  readonly configuration?: CodexChatConfiguration | undefined
  readonly beforeEffect?: (() => Promise<boolean>) | undefined
}) {
  const { session, settings, store } = input
  if (
    !settings.providerId || !settings.model || settings.fast === true
    || settings.effort && settings.effort !== 'inherit'
      && (session.runtime !== 'claude-code' || !channelClaudeEffort(settings.effort))
    || settings.projectId && settings.projectId !== session.projectId
  ) return { status: 'rejected' as const, reason: 'external-settings-unavailable' }
  const captured = store.snapshot()
  const current = (state: ChannelConversationState) =>
    state.taskConfig.externalRuntimePermissions === 'runtime-managed'
    && state.taskConfigRevision === captured.taskConfigRevision && state.policyRevision === captured.policyRevision
  const allowed = async () => {
    if (!current(store.snapshot()) || !await channelExternalExecutionPermitted(input.preferences, undefined)) {
      return false
    }
    const project = await channelExternalProject({ configuration: input.configuration, session })
    return !('code' in project) && (!input.beforeEffect || await input.beforeEffect())
  }
  if (!await allowed()) return { status: 'rejected' as const, reason: 'external-authorization-unavailable' }
  return await input.sessions.select(
    session.id,
    {
      providerId: settings.providerId,
      model: settings.model,
      ...(session.runtime === 'claude-code' && channelClaudeEffort(settings.effort) ? { effort: settings.effort } : {}),
    },
    allowed,
    current,
  )
}
