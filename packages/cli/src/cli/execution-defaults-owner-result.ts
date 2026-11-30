import { isDeepStrictEqual } from 'node:util'
import { type ChatExecutionSettings, parseChatExecutionSettings } from '../chat-execution-settings.js'

/** Confirm the owner's exact saved revision; unknown write results are never replayed. */
export function projectExecutionDefaultsResult(
  value: unknown,
  expected?: { readonly settings: ChatExecutionSettings; readonly revision: number },
) {
  const write = expected !== undefined
  const result = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  if (
    result.status === 'ok' && result.scope === 'creation-defaults'
    && Number.isSafeInteger(result.revision) && Number(result.revision) >= 0
    && result.settings && typeof result.settings === 'object' && !Array.isArray(result.settings)
  ) {
    try {
      const settings = parseChatExecutionSettings(result.settings)
      if (expected && (result.revision !== expected.revision + 1 || !isDeepStrictEqual(settings, expected.settings))) {
        throw new Error('EXECUTION_SETTINGS_RESULT_UNKNOWN')
      }
      return { status: 'applied' as const, execution: { status: 'ok', revision: Number(result.revision), settings } }
    } catch {
      if (write) throw new Error('EXECUTION_SETTINGS_RESULT_UNKNOWN')
    }
  }
  const code = typeof result.code === 'string' && /^[A-Z_]{3,80}$/u.test(result.code)
    ? result.code
    : 'EXECUTION_SETTINGS_UNAVAILABLE'
  if (
    write
    && !['REVISION_CONFLICT', 'INVALID_REQUEST', 'INVALID_EXECUTION_SETTINGS', 'PROFILE_UNAVAILABLE'].includes(code)
  ) throw new Error('EXECUTION_SETTINGS_RESULT_UNKNOWN')
  return { status: 'unavailable' as const, code }
}
