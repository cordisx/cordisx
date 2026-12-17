import type { ChannelConversationState } from './channel-conversation-store.js'

function containsRuntimeField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsRuntimeField)
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([name, item]) =>
    name === 'runtime' || name === 'runtimeIds'
    || name === 'fields' && Array.isArray(item) && item.includes('runtime')
    || containsRuntimeField(item)
  )
}

/** Once runtime data is written, an older Host must reject rather than misroute it. */
export function channelRuntimeStoreVersion(state: ChannelConversationState): void {
  if (
    state.schemaVersion === 8
    || state.coordinatorTasks !== undefined
    || state.coordinatorCallbacks !== undefined
    || state.policy?.dispatchMode !== undefined
    || (state.policy?.dispatchModes?.length ?? 0) > 0
    || state.policy?.coordinator !== undefined
  ) {
    state.schemaVersion = 8
    return
  }
  if (
    state.schemaVersion === 7 || Object.values(state.externalSessions ?? {}).some(session => session.continuationPolicy)
  ) {
    state.schemaVersion = 7
    return
  }
  if (state.schemaVersion === 6 || state.runtimeSwitches !== undefined) {
    state.schemaVersion = 6
    return
  }
  if (
    state.schemaVersion === 5
    || Object.values(state.externalSessions ?? {}).some(session =>
      session.effort !== undefined || session.pendingSelection?.effort !== undefined
    )
  ) {
    state.schemaVersion = 5
    return
  }
  if (
    state.schemaVersion === 4 || state.externalSessions !== undefined || state.externalTurns !== undefined
    || state.taskConfig?.externalRuntimePermissions !== undefined
    || containsRuntimeField(state.taskConfig) || containsRuntimeField(state.taskSettings)
    || containsRuntimeField(state.taskRequests)
  ) state.schemaVersion = 4
}
