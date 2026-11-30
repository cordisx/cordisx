import {
  type ChannelExternalRuntime,
  type ChannelExternalSession,
  isChannelExternalSession,
} from './channel-external-records.js'
import type { ChannelTaskPatch } from './channel-task-config.js'
import type { ChatExecutionSettings } from '../chat-execution-settings.js'
import { channelClaudeEffort } from './channel-acp-effort.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export async function channelExternalCreationSelection(runtime: ChannelExternalRuntime, list: () => Promise<unknown>) {
  const providers = object(await list()).providers
  const first = Array.isArray(providers) ? object(providers[0]) : {}
  const model = Array.isArray(first.models) ? object(first.models[0]) : {}
  return {
    runtime,
    ...(typeof first.providerId === 'string' ? { providerId: first.providerId } : {}),
    ...(typeof model.id === 'string' ? { model: model.id } : {}),
  }
}

export function channelExternalSessionLabel(runtime?: ChannelExternalRuntime) {
  return runtime === 'agy'
    ? 'Antigravity 对话'
    : runtime === 'dsh'
    ? 'DeepSeek Harness 对话'
    : runtime === 'claude-code'
    ? 'Claude Code 对话'
    : '对话'
}

export function channelExternalTaskSelection(session: ChannelExternalSession): ChannelTaskPatch {
  return {
    runtime: session.runtime,
    providerId: session.providerId,
    model: session.model,
    ...(session.effort ? { effort: session.effort } : {}),
    ...(session.projectId ? { projectId: session.projectId } : {}),
  }
}

export function channelExternalStartSelection(
  sessionId: string | undefined,
  runtime: ChannelExternalRuntime,
  providerId: string | undefined,
  model: string | undefined,
  settings: ChannelTaskPatch | undefined,
) {
  return sessionId ? { sessionId } : {
    runtime,
    providerId: providerId!,
    model: model!,
    ...(runtime === 'claude-code' && channelClaudeEffort(settings?.effort) ? { effort: settings.effort } : {}),
  }
}

/** Validate a dispatch against its durable runtime identity before reserving a turn. */
export function channelExternalDispatchSelection(input: {
  sessionId?: string
  session?: ChannelExternalSession | undefined
  settings?: ChannelTaskPatch
  creationOverrides?: ChatExecutionSettings | undefined
  hasExternal: boolean
  hasContinuation: boolean
}) {
  const { sessionId, session, settings } = input
  const runtime = session?.runtime ?? settings?.runtime
  const external = runtime === 'agy' || runtime === 'dsh' || runtime === 'claude-code'
  if (sessionId && isChannelExternalSession(sessionId) && !session) return { error: 'EXTERNAL_SESSION_UNAVAILABLE' }
  if (settings?.runtime && settings.runtime !== 'codex' && !external) return { error: 'EXTERNAL_RUNTIME_UNAVAILABLE' }
  if (external && (!input.hasExternal || input.hasContinuation)) return { error: 'EXTERNAL_CONTINUATION_UNAVAILABLE' }
  if (
    external && Object.values(input.creationOverrides ?? {}).some(value => value !== undefined && value !== 'inherit')
  ) {
    return { error: 'EXTERNAL_EXECUTION_SETTINGS_UNAVAILABLE' }
  }
  if (session && settings?.runtime && settings.runtime !== session.runtime) {
    return { error: 'RUNTIME_CHANGE_REQUIRES_NEW_SESSION' }
  }
  if (
    session && (settings?.providerId && settings.providerId !== session.providerId
      || settings?.model && settings.model !== session.model
      || settings?.effort && settings.effort !== 'inherit' && settings.effort !== session.effort)
  ) return { error: 'EXTERNAL_MODEL_CHANGE_UNAVAILABLE' }
  return { runtime: external ? runtime : undefined, external }
}
