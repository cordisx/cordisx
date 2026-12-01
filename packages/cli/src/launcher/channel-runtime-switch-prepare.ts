import { isDeepStrictEqual } from 'node:util'
import { type ChatExecutionSettings, mergeChatExecutionSettings } from '../chat-execution-settings.js'
import { channelClaudeEffort } from './channel-acp-effort.js'
import type { ChannelAcpSessions } from './channel-acp-sessions.js'
import type { ChannelConversationState, ChannelConversationStore } from './channel-conversation-store.js'
import { isChannelExternalSession } from './channel-external-records.js'
import { channelExternalExecutionPermitted, channelExternalProject } from './channel-external-project.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import type { ChannelTaskPatch } from './channel-task-config.js'
import type { ChannelPreparedCodexResult } from './agent-bridge-channel-prepare.js'

export interface ChannelRuntimeSwitchPreparation {
  readonly operationId: string
  readonly sourceSessionId: string
  readonly selection: ChannelTaskPatch
  readonly store: ChannelConversationStore
  readonly current: (state: ChannelConversationState) => boolean
  readonly projectCurrent?: (() => Promise<boolean>) | undefined
  readonly creationOverrides?: ChatExecutionSettings | undefined
  readonly creationOverridesCurrent?: (() => boolean) | undefined
  readonly signal: AbortSignal
}

export type ChannelRuntimePreparedResult = ChannelPreparedCodexResult & {
  readonly authority?: (() => Promise<boolean>) | undefined
}

/** Prepare a target without sending any user or business instruction to it. */
export async function prepareChannelRuntimeDestination(
  native: ChannelNativeSessions,
  input: ChannelNativeSessionsInput,
  external: ChannelAcpSessions | undefined,
  args: ChannelRuntimeSwitchPreparation,
): Promise<ChannelRuntimePreparedResult> {
  const { selection, store, current, signal } = args
  const runtime = selection.runtime ?? 'codex'
  if (!selection.providerId || !selection.model || !selection.projectId) {
    return { state: 'failed', code: 'RUNTIME_SWITCH_SELECTION_REQUIRED' }
  }
  if (signal.aborted || !current(store.snapshot())) return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
  let preparedSession: string | undefined, creationAttempted = false
  let fullAccessAuthority: (() => Promise<boolean>) | undefined
  try {
    await native.validateTaskConfiguration(selection, args.sourceSessionId)
    const project = await channelExternalProject({ configuration: input.configuration, projectId: selection.projectId })
    if ('code' in project) return { state: 'failed', code: project.code ?? 'PROJECT_AUTHORITY_UNAVAILABLE' }
    const allowed = async () => {
      if (signal.aborted || !current(store.snapshot())) return false
      if (args.projectCurrent && !await args.projectCurrent()) return false
      if (fullAccessAuthority && !await fullAccessAuthority()) return false
      await native.validateTaskConfiguration(selection, args.sourceSessionId)
      const checked = await channelExternalProject({
        configuration: input.configuration,
        projectId: selection.projectId,
      })
      if ('code' in checked || checked.cwd !== project.cwd) return false
      return runtime === 'codex' || await channelExternalExecutionPermitted(input.execution, args.creationOverrides)
    }
    if (!await allowed()) return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
    if (runtime !== 'codex') {
      if (!external) return { state: 'failed', code: 'EXTERNAL_RUNTIME_UNAVAILABLE' }
      creationAttempted = true
      return await external.prepareSwitch({
        operationId: args.operationId,
        runtime,
        providerId: selection.providerId,
        model: selection.model,
        projectId: project.projectId,
        cwd: project.cwd,
        ...(runtime === 'claude-code' && channelClaudeEffort(selection.effort) ? { effort: selection.effort } : {}),
        allowed,
        current,
        signal,
      })
    }
    const bridge = input.bridge()
    if (!bridge?.prepareChannelSession || !input.execution) {
      return { state: 'failed', code: 'CHANNEL_PREPARATION_UNAVAILABLE' }
    }
    const source = isChannelExternalSession(args.sourceSessionId)
      ? undefined
      : await native.continuationConfiguration(args.sourceSessionId)
    if (!isChannelExternalSession(args.sourceSessionId) && !source) {
      return { state: 'failed', code: 'SOURCE_EXECUTION_UNCONFIRMED' }
    }
    if (source && source.cwd !== project.cwd) return { state: 'failed', code: 'SOURCE_PROJECT_CHANGED' }
    const defaultsSnapshot = source ? undefined : await input.execution.defaults()
    const defaults = source?.execution ?? defaultsSnapshot!.settings
    const execution = mergeChatExecutionSettings(
      mergeChatExecutionSettings(defaults, args.creationOverrides ?? {}),
      selection.effort === undefined ? {} : { effort: selection.effort },
    )
    // Only a configured, explicit full-access choice for an external-to-Codex
    // handoff may preserve unrestricted execution with a project association.
    const fullAccess = !source && execution.execution === 'full-access'
      && (defaults.execution === 'full-access' || args.creationOverrides?.execution === 'full-access')
    if (fullAccess) {
      fullAccessAuthority = async () =>
        (!args.creationOverridesCurrent || args.creationOverridesCurrent())
        && isDeepStrictEqual(await input.execution!.defaults(), defaultsSnapshot)
        && (!args.creationOverridesCurrent || args.creationOverridesCurrent())
    }
    creationAttempted = true
    const result = await bridge.prepareChannelSession(
      {
        operationId: args.operationId,
        providerId: selection.providerId,
        model: selection.model,
        projectId: selection.projectId,
        execution,
        ...(fullAccess ? { fullAccessProject: true } : {}),
        ...(selection.fast === undefined ? {} : { serviceTier: selection.fast ? 'priority' : null }),
        ...(source ? { source } : {}),
      },
      allowed,
      () => !signal.aborted && current(store.snapshot()),
    )
    if (result.state !== 'prepared') return result
    preparedSession = result.sessionId
    if (!await allowed()) {
      return { state: 'unknown', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED', sessionId: result.sessionId }
    }
    const prior = input.execution.read('local', result.sessionId)
    if (prior?.override) return { state: 'unknown', code: 'TARGET_EXECUTION_UNCONFIRMED', sessionId: result.sessionId }
    const saved = await input.execution.set('local', result.sessionId, execution, prior?.revision ?? 0)
    if (!isDeepStrictEqual(saved.override, execution) || !await allowed()) {
      return { state: 'unknown', code: 'TARGET_EXECUTION_UNCONFIRMED', sessionId: result.sessionId }
    }
    await input.execution.recordModelSelection(result.sessionId, {
      providerId: selection.providerId,
      model: selection.model,
    })
    return await allowed()
      ? { ...result, ...(fullAccessAuthority ? { authority: fullAccessAuthority } : {}) }
      : { state: 'unknown', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED', sessionId: result.sessionId }
  } catch {
    return creationAttempted
      ? {
        state: 'unknown',
        code: 'TARGET_CONFIGURATION_UNCONFIRMED',
        ...(preparedSession ? { sessionId: preparedSession } : {}),
      }
      : { state: 'failed', code: 'RUNTIME_SWITCH_PREPARATION_UNAVAILABLE' }
  }
}
