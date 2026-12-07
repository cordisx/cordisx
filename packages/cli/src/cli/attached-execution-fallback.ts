import path from 'node:path'
import { ChatExecutionPreferences } from '../launcher/chat-execution-preferences.js'

const hasSelection = (value: object | undefined): boolean =>
  value !== undefined && Object.values(value).some(item => item !== undefined && item !== 'inherit')

/** If the owner is absent before a request, preserve native settings only when no saved setting awaits application. */
export async function attachedExecutionWithoutOwner(
  input: { homeDir: string; profileId: string },
  value: Record<string, unknown>,
  skipDispatchRecovery = false,
): Promise<unknown> {
  if (value.type !== 'execution-observed' && value.type !== 'execution-prepare') {
    throw new Error('EXECUTION_OWNER_RESULT_UNKNOWN')
  }
  if (
    value.type === 'execution-prepare'
    && !['thread/start', 'thread/resume', 'turn/start'].includes(String(value.method))
  ) {
    throw new Error('EXECUTION_REQUEST_INVALID')
  }
  const params = value.params && typeof value.params === 'object' && !Array.isArray(value.params)
    ? value.params as Record<string, unknown>
    : {}
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(input.homeDir, 'apps', 'codex', 'profiles', input.profileId, 'chat-execution.json'),
    configPath: path.join(input.homeDir, 'config.json'),
    appId: 'codex',
    profileId: input.profileId,
    skipDispatchRecovery,
  })
  try {
    if (value.type === 'execution-observed') {
      if (typeof value.threadId !== 'string') throw new Error('EXECUTION_REQUEST_INVALID')
      await preferences.invalidateObservation(value.threadId, value.settings)
      return undefined
    }
    if (value.method === 'thread/start') {
      const [defaults, creation] = await Promise.all([preferences.defaults(), preferences.creationDefaults()])
      if (hasSelection(defaults.settings) || hasSelection(creation.settings)) {
        throw new Error('EXECUTION_OWNER_UNAVAILABLE')
      }
    } else if (typeof params.threadId === 'string') {
      const current = preferences.read('local', params.threadId)
      if (
        current?.code === 'NATIVE_EFFECT_UNCERTAIN' || hasSelection(current?.pendingCreation)
        || current?.application !== 'applied' && hasSelection(current?.override)
      ) {
        throw new Error('EXECUTION_OWNER_UNAVAILABLE')
      }
    } else throw new Error('EXECUTION_REQUEST_INVALID')
    return { fields: {} }
  } finally {
    await preferences.close()
  }
}
