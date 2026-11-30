import type { CodexChatConfiguration } from './codex-chat-configuration.js'
import type { ChannelExternalSession } from './channel-external-records.js'
import type { ChannelTaskPatch } from './channel-task-config.js'
import { type ChatExecutionSettings, mergeChatExecutionSettings } from '../chat-execution-settings.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import { channelClaudeEffort } from './channel-acp-effort.js'

export async function channelConfigurationRevision(
  configuration: CodexChatConfiguration | undefined,
  threadId: string,
) {
  if (!configuration) throw new Error('CHAT_CONFIGURATION_UNAVAILABLE')
  const value: unknown = await configuration.call('fast', { sessionId: threadId })
  const current = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  if (current.status !== 'ok') throw new Error(String(current.code ?? 'CHAT_CONFIGURATION_UNAVAILABLE'))
  return Number(current.revision)
}

/** Verify the profile remains available; Channel execution overrides cannot be applied to ACP. */
export async function channelExternalExecutionPermitted(
  preferences: ChatExecutionPreferences | undefined,
  overrides: ChatExecutionSettings | undefined,
): Promise<boolean> {
  if (!preferences) return false
  try {
    await preferences.defaults()
    const settings = mergeChatExecutionSettings({}, overrides ?? {})
    return Object.values(settings).every(value => value === undefined || value === 'inherit')
  } catch {
    return false
  }
}

export async function validateChannelTaskConfiguration(input: {
  readonly settings: ChannelTaskPatch
  readonly available: boolean
  readonly configuration?: CodexChatConfiguration | undefined
  readonly caller?: string | undefined
}) {
  const { settings } = input
  if (settings.runtime && settings.runtime !== 'codex') {
    if (!['agy', 'dsh', 'claude-code'].includes(settings.runtime) || !input.available) {
      throw new Error('EXTERNAL_RUNTIME_UNAVAILABLE')
    }
    if (
      settings.fast === true || settings.effort && settings.effort !== 'inherit'
        && (settings.runtime !== 'claude-code' || !channelClaudeEffort(settings.effort))
    ) {
      throw new Error('EXTERNAL_SETTINGS_UNAVAILABLE')
    }
  } else if (settings.fast !== undefined && !input.configuration) {
    throw new Error('CHAT_CONFIGURATION_UNAVAILABLE')
  }
  if (settings.projectId) {
    if (!input.configuration) throw new Error('PROJECT_AUTHORITY_UNAVAILABLE')
    await input.configuration.validateProject(settings.projectId, input.caller)
  }
}

/** Resolve the project through the same local authority on every external dispatch. */
export async function channelExternalProject(input: {
  readonly configuration?: CodexChatConfiguration | undefined
  readonly projectId?: string | undefined
  readonly session?: ChannelExternalSession | undefined
}) {
  try {
    const projectId = input.session?.projectId ?? input.projectId
    if (!projectId) throw new Error('EXTERNAL_PROJECT_REQUIRED')
    if (input.session && input.projectId && input.projectId !== projectId) {
      throw new Error('EXTERNAL_PROJECT_CHANGE_REQUIRES_NEW_SESSION')
    }
    if (!input.configuration) throw new Error('PROJECT_AUTHORITY_UNAVAILABLE')
    const project = await input.configuration.prepareProject(projectId)
    if (input.session && input.session.cwd !== project.cwd) throw new Error('EXTERNAL_PROJECT_CHANGED')
    return { projectId, cwd: project.cwd }
  } catch (error) {
    return {
      code: error instanceof Error
          && ['EXTERNAL_PROJECT_REQUIRED', 'EXTERNAL_PROJECT_CHANGED', 'EXTERNAL_PROJECT_CHANGE_REQUIRES_NEW_SESSION']
            .includes(error.message)
        ? error.message
        : 'PROJECT_AUTHORITY_UNAVAILABLE',
    }
  }
}
