import { normalizeChannelTaskDefaultsAction } from '../channel-task-defaults-proof.js'
import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'
import type { OwnerAdapterPermissionProof } from './owner-adapter-permission-proof.js'
import { serviceChannelTaskDefaults } from './service-channel-task-defaults.js'

export function createOwnerAdapterChannelTaskDefaults(input: {
  readonly proof: OwnerAdapterPermissionProof
  readonly call: () =>
    | ((operation: string, args: unknown, beforeEffect?: () => boolean) => Promise<unknown>)
    | undefined
}) {
  return async (value: unknown, context: OwnerAdapterManagementContext) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !context.live() || !context.current(true)) {
      return { status: 'unavailable' as const, code: 'CHANNEL_TASK_SETTINGS_UNAVAILABLE' }
    }
    const request = value as Record<string, unknown>
    const keys = ['kind', 'requestId', 'operation', 'proof']
    if (
      request.kind !== 'channel-task-defaults' || Object.keys(request).length !== keys.length
      || Object.keys(request).some(key => !keys.includes(key)) || typeof request.requestId !== 'string'
      || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
    ) return { status: 'unavailable' as const, code: 'CHANNEL_TASK_INVALID' }
    const action = normalizeChannelTaskDefaultsAction(request.operation)
    if (
      !input.proof.authorizeChannelTaskDefaults({ context, requestId: request.requestId, action, proof: request.proof })
    ) {
      return { status: 'unavailable' as const, code: 'CHANNEL_TASK_SETTINGS_UNAVAILABLE' }
    }
    const call = input.call()
    return await serviceChannelTaskDefaults({
      action,
      current: () => context.live() && context.current(true) && call === input.call(),
      ...(call === undefined ? {} : { call }),
    })
  }
}
