import { parseChatExecutionSettings } from '../chat-execution-settings.js'
import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'
import type { OwnerAdapterPermissionProof } from './owner-adapter-permission-proof.js'
import { projectExecutionDefaultsResult } from './execution-defaults-owner-result.js'

/** Service-owned native adapter path for the same profile execution defaults as Web. */
export function createOwnerAdapterExecutionDefaults(input: {
  readonly proof: OwnerAdapterPermissionProof
  readonly call: (operation: string, args: unknown) => Promise<unknown>
}) {
  return async (value: unknown, context: OwnerAdapterManagementContext) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !context.live() || !context.current(true)) {
      return { status: 'unavailable' as const, code: 'EXECUTION_SETTINGS_UNAVAILABLE' }
    }
    const request = value as Record<string, unknown>
    const write = request.action === 'execution-defaults-set'
    const keys = write
      ? ['kind', 'action', 'requestId', 'settings', 'expectedRevision', 'proof']
      : ['kind', 'action', 'requestId']
    if (
      request.kind !== 'execution-defaults'
      || !['execution-defaults', 'execution-defaults-set'].includes(String(request.action))
      || Object.keys(request).length !== keys.length || Object.keys(request).some(key => !keys.includes(key))
      || typeof request.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
      || write && (!Number.isSafeInteger(request.expectedRevision) || Number(request.expectedRevision) < 0
          || !request.settings || typeof request.settings !== 'object' || Array.isArray(request.settings))
    ) return { status: 'unavailable' as const, code: 'EXECUTION_SETTINGS_INVALID' }
    let settings: ReturnType<typeof parseChatExecutionSettings> | undefined
    try {
      settings = write ? parseChatExecutionSettings(request.settings) : undefined
    } catch {
      return { status: 'unavailable' as const, code: 'EXECUTION_SETTINGS_INVALID' }
    }
    const expectedRevision = write ? Number(request.expectedRevision) : undefined
    if (
      write && !input.proof.authorizeExecutionDefaults({
        context,
        requestId: request.requestId,
        settings,
        expectedRevision: expectedRevision!,
        proof: request.proof,
      })
    ) return { status: 'unavailable' as const, code: 'EXECUTION_SETTINGS_UNAVAILABLE' }
    let raw: unknown
    try {
      raw = await input.call(`execution:${request.action}`, write ? { settings, expectedRevision } : {})
    } catch {
      throw new Error(write ? 'EXECUTION_SETTINGS_RESULT_UNKNOWN' : 'EXECUTION_SETTINGS_UNAVAILABLE')
    }
    if (!context.live() || !context.current(true)) {
      throw new Error(write ? 'EXECUTION_SETTINGS_RESULT_UNKNOWN' : 'EXECUTION_SETTINGS_UNAVAILABLE')
    }
    return projectExecutionDefaultsResult(raw, write ? { settings: settings!, revision: expectedRevision! } : undefined)
  }
}
