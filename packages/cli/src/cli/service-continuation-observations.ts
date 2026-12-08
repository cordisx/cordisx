import {
  validPlatformContinuationPreviewRequest,
  validPlatformContinuationReconcileInput,
} from '../platform-continuation.js'
import {
  type ServiceWebContinuationPlatform,
  webContinuationAccess,
  webContinuationPrincipal,
} from './service-reviewed-continuation.js'
import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceRendererDocuments } from './service-renderer-documents.js'

/** These two token-bound reads cannot mint a signed decision or dispatch a native mutation. */
export function prepareContinuationObservation(
  input: {
    readonly homeDir: string
    readonly profileId: string
    readonly documents: ServiceRendererDocuments
    readonly bootstrap: ServiceRendererBootstrap
    readonly platform: ServiceWebContinuationPlatform
    readonly certifiedPermissionForArtifact?: CoordinatorOptions['certifiedPermissionForArtifact']
  },
  context: ManagerRendererChannelContext,
  operation: unknown,
  token: string,
  requestId: string,
  authorizationRequestId: string,
  payload: unknown,
) {
  const preview = operation === 'continuation-preview' && validPlatformContinuationPreviewRequest(payload)
    ? payload
    : undefined
  const reconcile = operation === 'continuation-reconcile' && validPlatformContinuationReconcileInput(payload)
    ? payload
    : undefined
  if (context.admitted !== true || !(preview || reconcile)) throw Error('CONTINUATION_REQUEST_INVALID')
  const principal = input.documents.principal(context, token)
  if (principal.kind === 'candidate') throw Error('CONTINUATION_PLUGIN_UNAVAILABLE')
  const current = () => principal.isCurrent() && !context.signal.aborted
  return {
    mode: 'read' as const,
    requiresIdleMutationFence: true as const,
    channelConfigurationIndependent: true as const,
    dispatch: async () => {
      try {
        const service = input.platform.webContinuation
        const person = webContinuationPrincipal(input, context, principal.identity.id)
        if (
          !service || !current() || person.evidence.moduleGeneration !== principal.moduleGeneration
          || person.evidence.ownerIdentity.source !== principal.ownerIdentity.source
        ) throw Error('CONTINUATION_UNAVAILABLE')
        if (preview) {
          const access = await webContinuationAccess(input, context, principal.identity.id, preview, {
            readGrant: authorizationRequestId,
          })
          if (!current()) throw Error('CONTINUATION_PLUGIN_CHANGED')
          const result = await service.preview(access, preview)
          if (!current() || !access.current()) throw Error('CONTINUATION_PLUGIN_CHANGED')
          const value = result.ok
            ? {
              ok: true,
              value: {
                disclosure: result.value,
                owner: {
                  pluginId: access.actor.pluginId,
                  sourceLocator: person.sourceLocator,
                  moduleGeneration: person.evidence.moduleGeneration,
                  artifactIntegrity: person.evidence.artifact.integrity,
                },
              },
            }
            : result
          return { requestId, ok: true, value }
        }
        const result = await service.reconcile(person.actor, reconcile!)
        if (!current() || !input.bootstrap.permissionAccess.isCurrentEvidence(person.evidence)) {
          throw Error(
            'CONTINUATION_PLUGIN_CHANGED',
          )
        }
        return { requestId, ok: true, value: result }
      } catch (error) {
        const safeReasons = new Set([
          'CONTINUATION_PLUGIN_UNAVAILABLE',
          'CONTINUATION_ARTIFACT_CHANGED',
          'CONTINUATION_SOURCE_READ_UNAVAILABLE',
          'CONTINUATION_UNAVAILABLE',
          'CONTINUATION_PLUGIN_CHANGED',
          ...['READ', 'CONTROL'].flatMap(operation =>
            ['DECLARATION', 'POLICY', 'STALE', 'GRANT', 'ERROR'].map(reason =>
              `CONTINUATION_SOURCE_${operation}_${reason}`
            )
          ),
        ])
        const reason = error instanceof Error && safeReasons.has(error.message)
          ? error.message
          : error instanceof Error && 'code' in error && error.code === 'ENOENT'
          ? 'MISSING_RESOURCE'
          : 'OTHER'
        return {
          requestId,
          ok: true,
          value: {
            ok: false,
            error: {
              code: 'adapter-unavailable',
              message: `The current plugin, source permission or continuation owner is unavailable. (${reason})`,
            },
          },
        }
      }
    },
  }
}
