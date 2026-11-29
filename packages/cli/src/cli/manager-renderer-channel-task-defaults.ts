import { normalizeChannelTaskDefaultsAction } from '../channel-task-defaults-proof.js'
import type { ManagerPermissionProofAuthority } from './manager-permission-proof-authority.js'
import { rejectedUndispatchedRendererWrite } from './manager-renderer-sessions.js'
import type { ManagerRendererChannel, ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import { serviceChannelTaskDefaults } from './service-channel-task-defaults.js'

/** Signed Host settings requests are handled by the service, independent of plugin code. */
export function createManagerRendererChannelTaskDefaults(input: {
  readonly profileId: string
  readonly generation: string
  readonly isCurrent: (context: ManagerRendererChannelContext) => boolean
  readonly proof: ManagerPermissionProofAuthority
  readonly call: () =>
    | ((operation: string, args: unknown, beforeEffect?: () => boolean) => Promise<unknown>)
    | undefined
  readonly other?: ManagerRendererChannel
}): ManagerRendererChannel {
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
      if (typeof payload !== 'string' || Buffer.byteLength(payload) > 230 * 1024) {
        throw new Error('CHANNEL_TASK_INVALID')
      }
      const value: unknown = JSON.parse(payload)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CHANNEL_TASK_INVALID')
      const request = value as Record<string, unknown>
      if (request.action !== 'channel-task-defaults') {
        if (!input.other) throw new Error('CHANNEL_TASK_SETTINGS_UNAVAILABLE')
        return input.other.prepare(payload, context)
      }
      const keys = ['version', 'token', 'requestId', 'action', 'operation', 'proof']
      if (
        !current(context) || Object.keys(request).length !== keys.length
        || Object.keys(request).some(key => !keys.includes(key)) || request.version !== 1
        || request.token !== 'renderer-binding-placeholder' || typeof request.requestId !== 'string'
        || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
      ) throw new Error('CHANNEL_TASK_INVALID')
      const requestId = request.requestId, action = normalizeChannelTaskDefaultsAction(request.operation)
      const write = action.kind === 'save'
      return {
        mode: write ? 'write' : 'read',
        channelConfigurationIndependent: true,
        dispatch: async () => {
          if (
            !current(context) || !input.proof.authorizeChannelTaskDefaults({
              context,
              requestId,
              action,
              proof: request.proof,
            })
          ) {
            if (write) return rejectedUndispatchedRendererWrite(requestId, 'unavailable')
            throw new Error('CHANNEL_TASK_SETTINGS_UNAVAILABLE')
          }
          const call = input.call()
          const value = await serviceChannelTaskDefaults({
            action,
            current: () => current(context) && call === input.call(),
            ...(call === undefined ? {} : { call }),
          })
          return { requestId, ok: true, value }
        },
      }
    },
  }
}
