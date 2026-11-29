import type { ChannelActionsBridgeHandler } from '../launcher/channel-actions-rpc.js'
import type { OwnerAdapterClient } from './owner-adapter-client.js'

/** Forward only Host execution-default controls to the already attached service. */
export function createOwnerAdapterExecutionBridge(
  token: string,
  owner: Pick<OwnerAdapterClient, 'permission' | 'invalidate'>,
): ChannelActionsBridgeHandler {
  return {
    token,
    async handle(value) {
      if (
        !value || typeof value !== 'object' || Array.isArray(value)
        || Buffer.byteLength(JSON.stringify(value)) > 230 * 1024
      ) {
        throw new Error('EXECUTION_SETTINGS_INVALID')
      }
      const request = value as Record<string, unknown>
      if (request.action !== 'channel-task-defaults' && Buffer.byteLength(JSON.stringify(value)) > 8192) {
        throw new Error('EXECUTION_SETTINGS_INVALID')
      }
      if (request.action === 'channel-task-defaults') {
        const keys = ['version', 'token', 'requestId', 'action', 'operation', 'proof']
        if (
          request.version !== 1 || request.token !== token || Object.keys(request).length !== keys.length
          || Object.keys(request).some(key => !keys.includes(key)) || typeof request.requestId !== 'string'
          || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
          || !request.operation || typeof request.operation !== 'object' || Array.isArray(request.operation)
        ) throw new Error('CHANNEL_TASK_INVALID')
        const write = (request.operation as Record<string, unknown>).kind === 'save'
        try {
          const result = await owner.permission({
            kind: 'channel-task-defaults',
            requestId: request.requestId,
            operation: request.operation,
            proof: request.proof,
          })
          if (
            !result || typeof result !== 'object' || Array.isArray(result)
            || !['applied', 'unavailable'].includes(String((result as { status?: unknown }).status))
          ) throw new Error('CHANNEL_TASK_RESULT_UNKNOWN')
          return result as Awaited<ReturnType<ChannelActionsBridgeHandler['handle']>>
        } catch (error) {
          if (write) owner.invalidate()
          throw error
        }
      }
      if (request.action === 'runtime-approvals') {
        const keys = ['version', 'token', 'requestId', 'action', 'operation', 'proof']
        if (
          request.version !== 1 || request.token !== token || Object.keys(request).length !== keys.length
          || Object.keys(request).some(key => !keys.includes(key)) || typeof request.requestId !== 'string'
          || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
          || !request.operation || typeof request.operation !== 'object' || Array.isArray(request.operation)
        ) throw new Error('RUNTIME_APPROVAL_INVALID')
        const write = (request.operation as Record<string, unknown>).kind === 'answer'
        try {
          const result = await owner.permission({
            kind: 'runtime-approvals',
            requestId: request.requestId,
            operation: request.operation,
            proof: request.proof,
          })
          if (
            !result || typeof result !== 'object' || Array.isArray(result)
            || !['applied', 'unavailable'].includes(String((result as { status?: unknown }).status))
          ) throw new Error('RUNTIME_APPROVAL_RESULT_UNKNOWN')
          return result as Awaited<ReturnType<ChannelActionsBridgeHandler['handle']>>
        } catch (error) {
          if (write) owner.invalidate()
          throw error
        }
      }
      const write = request.action === 'execution-defaults-set'
      const keys = write
        ? ['version', 'token', 'requestId', 'action', 'settings', 'expectedRevision', 'proof']
        : ['version', 'token', 'requestId', 'action']
      if (
        request.version !== 1 || request.token !== token
        || !['execution-defaults', 'execution-defaults-set'].includes(String(request.action))
        || Object.keys(request).length !== keys.length || Object.keys(request).some(key => !keys.includes(key))
        || typeof request.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(request.requestId)
      ) throw new Error('EXECUTION_SETTINGS_INVALID')
      try {
        const result = await owner.permission({
          kind: 'execution-defaults',
          action: request.action,
          requestId: request.requestId,
          ...(write
            ? { settings: request.settings, expectedRevision: request.expectedRevision, proof: request.proof }
            : {}),
        })
        if (
          !result || typeof result !== 'object' || Array.isArray(result)
          || !['applied', 'unavailable'].includes(String((result as { status?: unknown }).status))
        ) {
          throw new Error('EXECUTION_SETTINGS_RESULT_UNKNOWN')
        }
        return result as Awaited<ReturnType<ChannelActionsBridgeHandler['handle']>>
      } catch (error) {
        if (write) owner.invalidate()
        throw error
      }
    },
  }
}
