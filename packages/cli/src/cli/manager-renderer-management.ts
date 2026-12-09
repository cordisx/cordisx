import {
  handlePluginManagementRpcRequest,
  MAX_MANAGEMENT_REQUEST_BYTES,
  parsePluginManagementRpcRequest,
} from '../launcher/management-rpc.js'
import type { PluginManagementService } from '../management/service.js'
import type { ManagerRendererChannel, ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import { isRendererManagementRead } from '../management/renderer-operation-mode.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'

function raceReadAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('MANAGER_RENDERER_ABORTED'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('MANAGER_RENDERER_ABORTED'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Project only the existing management operations. Mutations require this
 * exact renderer to have joined the owner's live lifecycle federation.
 */
export function createManagerRendererManagementChannel(
  service: PluginManagementService,
  authority?: Pick<ServiceRendererBootstrap, 'managementRequest' | 'allowsManagementWrite'>,
  review?: (
    operation: Extract<PluginManagementRpcOperation, { readonly kind: 'plugin-review-apply' }>,
    requestId: string,
    context: ManagerRendererChannelContext,
  ) => Promise<unknown>,
): ManagerRendererChannel {
  return {
    prepare(payload, context) {
      if (typeof payload !== 'string' || Buffer.byteLength(payload) > MAX_MANAGEMENT_REQUEST_BYTES) {
        throw new Error('MANAGER_RENDERER_INVALID')
      }
      const value = JSON.parse(payload) as unknown
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('MANAGER_RENDERER_INVALID')
      }
      const item = value as Record<string, unknown>
      if (
        Object.keys(item).length !== 5
        || Object.keys(item).some(key => !['version', 'requestId', 'token', 'profileId', 'operation'].includes(key))
        || item.profileId !== context.profileId || typeof item.token !== 'string' || item.token.length > 256
      ) {
        throw new Error('MANAGER_RENDERER_INVALID')
      }
      // The outer authenticated session, not a renderer-controlled token, is
      // the authority. Normalize the legacy binding token only for its parser.
      const parserToken = 'owner-internal-parser-sentinel'
      const request = parsePluginManagementRpcRequest({ ...item, token: parserToken }, {
        token: parserToken,
        profileId: context.profileId,
      })
      const kind = request.operation.kind
      if (request.operation.kind === 'plugin-review-apply') {
        const operation = request.operation
        if (
          !review || context.admitted !== true || Object.keys(operation).length !== 4
          || !Object.hasOwn(operation, 'decision') || !Object.hasOwn(operation, 'proof')
          || typeof operation.reviewToken !== 'string'
          || !/^renderer-review-[a-f0-9-]{36}$/u.test(operation.reviewToken)
        ) throw new Error('MANAGER_RENDERER_UNAVAILABLE')
        return { mode: 'write', dispatch: async () => await review(operation, request.requestId, context) }
      }
      const writes = [
        'refresh-catalog',
        'plan',
        'execute',
        'plugin-operation-submit',
        'plugin-operation-review',
        'migrate-legacy-sources',
      ]
      const keys: Readonly<Record<string, readonly string[]>> = {
        query: ['kind'],
        'query-catalog': ['kind', 'query'],
        'plugin-info': ['kind', 'query'],
        'refresh-catalog': ['kind', 'sourceUrl'],
        plan: ['kind', 'request'],
        execute: ['kind', 'request', 'expectedRevision'],
        'plugin-operation-submit': ['kind', 'operationId', 'executionToken', 'expectedRevision'],
        'plugin-operation-status': ['kind', 'operationId'],
        'plugin-operation-review': ['kind', 'operationId'],
        'migrate-legacy-sources': ['kind', 'input'],
      }
      if (
        !isRendererManagementRead(kind) && !writes.includes(kind) || writes.includes(kind) && context.admitted !== true
        || kind === 'plugin-operation-review' && authority === undefined
        || Object.keys(request.operation).some(key => !keys[kind]?.includes(key))
      ) {
        throw new Error('MANAGER_RENDERER_UNAVAILABLE')
      }
      if (
        writes.includes(kind) && authority !== undefined
        && !authority.allowsManagementWrite(context, request.operation)
      ) {
        // No write was dispatched. Return a definite refusal so the browser
        // does not retire a healthy session as an unknown mutation result.
        return {
          mode: 'read',
          dispatch: async () => ({
            requestId: request.requestId,
            ok: false,
            error: 'Plugin changes are unavailable while this Manager uses a read-only plugin snapshot.',
          }),
        }
      }
      const isWrite = writes.includes(kind)
      return {
        mode: isWrite ? 'write' : 'read',
        dispatch: async () => {
          const dispatch = async (operation = request.operation) =>
            await handlePluginManagementRpcRequest(service, { ...request, operation }, { source: 'web' })
          const run = () =>
            authority === undefined
              ? dispatch()
              : authority.managementRequest(context, request.operation, dispatch)
          return {
            requestId: request.requestId,
            ok: true,
            value: isWrite ? await run() : await raceReadAbort(run(), context.signal),
          }
        },
      }
    },
  }
}
