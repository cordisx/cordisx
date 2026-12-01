import { channelDispatchAllowed } from './channel-group-access.js'
import { channelCommandDenied } from './channel-conversation-policy.js'
import { channelTaskChangeAllowed, channelTaskFields } from './channel-task-config.js'
import { identity, sameConversation } from './channel-conversation-refs.js'
import type { ChannelConversationJob, ChannelConversationState } from './channel-conversation-store.js'
import type { ChannelRuntimeSwitchRecord } from './channel-runtime-switch-records.js'

const open = (intent: ChannelRuntimeSwitchRecord) => ['queued', 'dispatching', 'unknown'].includes(intent.state)

/** A switch owns this input's status; finishing the old turn does not mean the switch succeeded. */
export function channelRuntimeSwitchOwnsFeedback(state: ChannelConversationState, recordId: string) {
  return Object.values(state.runtimeSwitches ?? {}).some(intent => intent.recordId === recordId)
}

/** Revalidate the original authenticated user, binding and exact field/value grant. */
export function channelRuntimeSwitchAuthorized(state: ChannelConversationState, intent: ChannelRuntimeSwitchRecord) {
  const record = state.inputs[intent.recordId], event = record?.input.source.event
  const binding = state.bindings[intent.sourceBindingId]
  return !!record?.persisted && record.accepted && record.routed
    && record.input.contract === 'cordisx.channel-user-input/v1' && record.input.schemaVersion === 1
    && record.input.role === 'user' && record.input.source.kind === 'channel'
    && !!event?.actor?.userId && !event.eventId.startsWith('reaction:')
    && event.actor.adapterId === event.adapterId && event.actor.accountId === event.accountId
    && event.actor.tenantId === event.tenantId && identity(event) === intent.sourceEventFingerprint
    && !!binding && binding.state === 'active' && binding.mode === 'deliver'
    && binding.sessionId === (intent.bindingCommitted ? intent.targetSessionId : intent.sourceSessionId)
    && identity({ ...binding, sessionId: intent.sourceSessionId }) === intent.sourceBindingFingerprint
    && identity(state.taskSettings[intent.sourceSessionId] ?? null) === intent.sourceTaskSettingsFingerprint
    && state.policyRevision === intent.policyRevision && state.taskConfigRevision === intent.taskConfigRevision
    && sameConversation(binding.channel, event) && state.policy.enabled && channelDispatchAllowed(state, event)
    && !channelCommandDenied(state.policy, event, 'runtime')
    && !channelTaskFields(intent.selection).some(command => channelCommandDenied(state.policy, event, command))
    && channelTaskChangeAllowed(state.taskConfig, state.policy, event, intent.selection, intent.selection)
    && (intent.selection.runtime === 'codex' || state.taskConfig.externalRuntimePermissions === 'runtime-managed')
}

/** Inputs after a pending switch stay queued until it commits or fails. */
export function channelRuntimeSwitchBlocksJob(state: ChannelConversationState, job: ChannelConversationJob) {
  const record = state.inputs[job.recordId]
  return !!record && Object.values(state.runtimeSwitches ?? {}).some(intent => {
    const source = state.inputs[intent.recordId]
    return open(intent) && intent.sourceBindingId === job.bindingId && !!source && record.sequence > source.sequence
  })
}

/** Drain prior work without moving or replaying a pending/unknown operation. */
export function channelRuntimeSwitchSourceSettled(state: ChannelConversationState, intent: ChannelRuntimeSwitchRecord) {
  const input = state.inputs[intent.recordId]
  if (!input) return false
  return !Object.values(state.jobs).some(job => {
    if (job.sessionId !== intent.sourceSessionId || ['completed', 'failed', 'cancelled'].includes(job.state)) {
      return false
    }
    const later = state.inputs[job.recordId]?.sequence
    return job.state !== 'queued' || job.bindingId !== intent.sourceBindingId || later === undefined
      || later <= input.sequence
  })
}

export function channelRuntimeSwitchPending(state: ChannelConversationState, bindingId: string) {
  return Object.values(state.runtimeSwitches ?? {}).some(intent => intent.sourceBindingId === bindingId && open(intent))
}
