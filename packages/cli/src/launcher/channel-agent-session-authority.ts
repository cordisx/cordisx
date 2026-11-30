import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import { channelDispatchAllowed } from './channel-group-access.js'
import { channelCommandDenied } from './channel-conversation-policy.js'
import { channelLogicalActor } from './channel-logical-actor.js'
import { eventThread } from './channel-conversation-refs.js'
import {
  channelTaskChangeAllowed,
  channelTaskChangeDenied,
  channelTaskFields,
  type ChannelTaskPatch,
  parseChannelTaskPatch,
} from './channel-task-config.js'
import type { ChannelAgentAccess } from './channel-agent-access.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'
import type { ChannelTaskSettings } from './channel-task-settings.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Derive an agent session owner from the authenticated active Channel turn and field grants. */
export async function channelAgentSessionAuthority(input: {
  store: ChannelConversationStore
  agent: ChannelAgentAccess
  tasks: ChannelTaskSettings
  value: unknown
  metadata: unknown
}) {
  const args = object(input.value), metadata = object(input.metadata)
  if (!['resolve', 'check'].includes(String(args.action))) return { status: 'rejected', code: 'INVALID_REQUEST' }
  if (args.targetRuntime !== undefined && args.targetRuntime !== 'codex') {
    return { status: 'rejected', code: 'INVALID_REQUEST' }
  }
  const codexTarget = args.targetRuntime === 'codex'
  const scoped = input.agent.caller(metadata)
  if (metadata['cordisx/channelContext'] !== undefined && !scoped) {
    return { status: 'rejected', code: 'CHANNEL_CONTEXT_UNAVAILABLE' }
  }
  const threadId = scoped?.threadId ?? callerThreadId(metadata)
  const turnId = scoped?.turnId ?? callerTurnId(metadata)
  const event = scoped?.source ?? (threadId && turnId ? input.agent.source(threadId, turnId) : undefined)
  const state = input.store.snapshot()
  if (
    !threadId || !turnId || !event?.actor?.userId || event.actor.adapterId !== event.adapterId
    || event.actor.accountId !== event.accountId || event.actor.tenantId !== event.tenantId
    || !['direct', 'group'].includes(event.kind) || !state.policy.enabled
    || !channelDispatchAllowed(state, event)
    || !codexTarget && state.taskConfig.externalRuntimePermissions !== 'runtime-managed'
    || input.agent.preparation(metadata)
  ) return { status: 'rejected', code: 'CHANNEL_SESSION_AUTHORITY_UNAVAILABLE' }
  const records = Object.values(state.inputs).filter(record => isDeepStrictEqual(record.input.source.event, event))
  const bindings = Object.values(state.bindings).filter(binding =>
    binding.state === 'active' && binding.sessionId === threadId && binding.hostId === 'local'
    && isDeepStrictEqual(binding.channel, eventThread(event))
  )
  if (
    records.length !== 1 || !records[0]!.persisted || !records[0]!.accepted || !records[0]!.routed
    || bindings.length !== 1 || !input.tasks.isBound(threadId)
  ) return { status: 'rejected', code: 'CHANNEL_SESSION_AUTHORITY_UNAVAILABLE' }
  const owner = `channel-${
    createHash('sha256').update(JSON.stringify([
      bindings[0]!.profileId,
      threadId,
      channelLogicalActor(event),
    ])).digest('hex')
  }`
  const read = await input.tasks.read(threadId)
  const current = input.store.snapshot()
  if (
    read.application !== 'applied' || read.pending || current.taskConfigRevision !== state.taskConfigRevision
    || current.policyRevision !== state.policyRevision || input.agent.source(threadId, turnId) !== event
      && !isDeepStrictEqual(input.agent.source(threadId, turnId), event)
    || codexTarget && read.settings.runtime !== undefined && read.settings.runtime !== 'codex'
      && state.taskConfig.externalRuntimePermissions !== 'runtime-managed'
  ) return { status: 'rejected', code: 'CHANNEL_SESSION_AUTHORITY_CHANGED' }
  if (args.action === 'check') {
    if (
      args.owner !== owner || args.taskRevision !== state.taskConfigRevision
      || args.policyRevision !== state.policyRevision
      || codexTarget && args.selectionRevision !== read.revision
    ) return { status: 'rejected', code: 'CHANNEL_SESSION_AUTHORITY_CHANGED' }
    let selection
    try {
      selection = parseChannelTaskPatch(args.selection)
    } catch {
      return { status: 'rejected', code: 'INVALID_TASK_CONFIGURATION' }
    }
    const baseline = { ...read.settings, runtime: read.settings.runtime ?? 'codex' }
    const changed = Object.fromEntries(
      Object.entries(selection).filter(([key, value]) => baseline[key as keyof typeof baseline] !== value),
    ) as ChannelTaskPatch
    if (
      !selection.runtime || (selection.runtime === 'codex') !== codexTarget || !selection.providerId || !selection.model
      || !selection.projectId || ![4, 5].includes(Object.keys(selection).length)
      || Object.keys(selection).length === 5 && selection.effort === undefined
      || channelTaskFields(selection).some(command => channelCommandDenied(state.policy, event, command))
      || codexTarget && (channelTaskChangeDenied(state.taskConfig, state.policy, event, selection, selection)
          || !channelTaskChangeAllowed(state.taskConfig, state.policy, event, changed, selection))
      || !codexTarget && !channelTaskChangeAllowed(state.taskConfig, state.policy, event, selection, selection)
    ) return { status: 'rejected', code: 'CHANNEL_SESSION_SELECTION_DENIED' }
    return { status: 'ok' }
  }
  return {
    status: 'ok',
    owner,
    threadId,
    turnId,
    sourceSelection: read.settings,
    taskRevision: state.taskConfigRevision,
    policyRevision: state.policyRevision,
    ...(codexTarget ? { selectionRevision: read.revision } : {}),
  }
}
