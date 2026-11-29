import { parseChatExecutionSettings } from '../chat-execution-settings.js'
import type { ManagerPermissionProofAuthority } from './manager-permission-proof-authority.js'
import { rejectedUndispatchedRendererWrite } from './manager-renderer-sessions.js'
import { projectExecutionDefaultsResult } from './execution-defaults-owner-result.js'
import type { ManagerRendererChannel, ManagerRendererChannelContext } from './manager-renderer-sessions.js'

/** Profile defaults are owned by the service and do not depend on Channel being installed. */
export function createManagerRendererExecutionDefaults(input: {
  readonly profileId: string
  readonly generation: string
  readonly isCurrent: (context: ManagerRendererChannelContext) => boolean
  readonly proof: ManagerPermissionProofAuthority
  readonly call: (operation: string, args: unknown) => Promise<unknown>
  readonly other?: ManagerRendererChannel
}): ManagerRendererChannel {
  const seen = new WeakMap<AbortSignal, Set<string>>()
  const current = (context: ManagerRendererChannelContext) => {
    try {
      return context.admitted === true && !context.signal.aborted && context.profileId === input.profileId
        && context.ownerGeneration === input.generation && input.isCurrent(context)
    } catch {
      return false
    }
  }
  return {
    prepare(payload, context) {
      if (typeof payload !== 'string' || Buffer.byteLength(payload) > 8192) {
        throw new Error('EXECUTION_SETTINGS_INVALID')
      }
      const value: unknown = JSON.parse(payload)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('EXECUTION_SETTINGS_INVALID')
      const request = value as Record<string, unknown>
      if (request.action !== 'execution-defaults' && request.action !== 'execution-defaults-set') {
        if (!input.other) throw new Error('EXECUTION_SETTINGS_UNAVAILABLE')
        return input.other.prepare(payload, context)
      }
      const write = request.action === 'execution-defaults-set'
      const keys = write
        ? ['version', 'token', 'requestId', 'action', 'settings', 'expectedRevision', 'proof']
        : ['version', 'token', 'requestId', 'action']
      if (
        !current(context) || Object.keys(request).length !== keys.length
        || Object.keys(request).some(key => !keys.includes(key))
        || request.version !== 1 || request.token !== 'renderer-binding-placeholder'
        || typeof request.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
        || write && (!Number.isSafeInteger(request.expectedRevision) || Number(request.expectedRevision) < 0
            || !request.settings || typeof request.settings !== 'object' || Array.isArray(request.settings))
      ) throw new Error('EXECUTION_SETTINGS_INVALID')
      const requestId = request.requestId
      const settings = write ? parseChatExecutionSettings(request.settings) : undefined
      const expectedRevision = write ? Number(request.expectedRevision) : undefined
      return {
        mode: write ? 'write' : 'read',
        channelConfigurationIndependent: true,
        dispatch: async () => {
          if (!current(context)) {
            if (write) return rejectedUndispatchedRendererWrite(requestId, 'unavailable')
            throw new Error('EXECUTION_SETTINGS_UNAVAILABLE')
          }
          const requests = seen.get(context.signal) ?? new Set<string>()
          if (requests.has(requestId) || requests.size >= 4096) {
            if (write) return rejectedUndispatchedRendererWrite(requestId, 'unavailable')
            throw new Error('EXECUTION_SETTINGS_UNAVAILABLE')
          }
          requests.add(requestId)
          seen.set(context.signal, requests)
          if (
            write && !input.proof.authorizeExecutionDefaults({
              context,
              requestId,
              settings,
              expectedRevision: expectedRevision!,
              proof: request.proof,
            })
          ) return rejectedUndispatchedRendererWrite(requestId, 'unavailable')
          let raw: unknown
          try {
            raw = await input.call(`execution:${request.action}`, write ? { settings, expectedRevision } : {})
          } catch {
            throw new Error(write ? 'EXECUTION_SETTINGS_RESULT_UNKNOWN' : 'EXECUTION_SETTINGS_UNAVAILABLE')
          }
          if (!current(context)) {
            throw new Error(write ? 'EXECUTION_SETTINGS_RESULT_UNKNOWN' : 'EXECUTION_SETTINGS_UNAVAILABLE')
          }
          return {
            requestId,
            ok: true,
            value: projectExecutionDefaultsResult(
              raw,
              write ? { settings: settings!, revision: expectedRevision! } : undefined,
            ),
          }
        },
      }
    },
  }
}
