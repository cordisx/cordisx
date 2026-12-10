import {
  type CordisXPlatformContinuationResultV1,
  validPlatformContinuationPreviewRequest,
} from '../../platform-continuation.js'
import { ownerContinuation } from './owner-continuation.js'
import type { RuntimeClosureScope } from '../runtime-closure-scope.js'
import type { CordisXPluginIdentity } from '../../platform-contracts.js'

export function runtimeOwnerContinuation(
  scope: RuntimeClosureScope,
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
  authorizeRead: (
    source: import('../../platform-contracts.js').CordisXPlatformSessionRef,
  ) => Promise<string | undefined>,
) {
  const broker = scope.ownerDocumentBroker()!,
    controller = scope.activeController()!(identity.id, identity.source)
  if (
    scope.metadata()!.hostKind !== 'standalone' || !controller?.principalLive || !broker.tasksAvailable()
  ) return undefined
  const generation = scope.moduleGenerationOf()!(controller)
  if (!generation) return undefined
  const current = () =>
    !scope.disposed && !signal.aborted && controller.principalLive
    && scope.activeController()!(identity.id, identity.source) === controller
    && scope.moduleGenerationOf()!(controller) === generation
  return ownerContinuation({
    pluginId: identity.id,
    generation,
    current,
    signal,
    read: async (operation, payload) => {
      const requestId = operation === 'continuation-preview' && validPlatformContinuationPreviewRequest(payload)
        ? await authorizeRead(payload.source)
        : crypto.randomUUID()
      if (!requestId || !current()) {
        return { ok: false, error: { code: 'permission-denied', message: 'The source read was not authorized.' } }
      }
      return await broker.runTask(identity, generation, requestId, operation, payload)
    },
    start: async action => {
      if (!current()) {
        return {
          ok: false,
          error: { code: 'adapter-unavailable', message: 'The current Host continuation is unavailable.' },
        }
      }
      return await broker.runTask<CordisXPlatformContinuationResultV1>(
        identity,
        generation,
        crypto.randomUUID(),
        'continuation-start',
        action,
      )
    },
  })
}
