import {
  CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
  validPlatformContinuationPreviewRequest,
  validPlatformContinuationReconcileInput,
} from '../platform-continuation.js'
import { normalizePlatformContinuationReview } from '../platform-continuation-review.js'
import {
  type ServiceWebContinuationPlatform,
  webContinuationAccess,
  webContinuationPrincipal,
} from './service-reviewed-continuation.js'
import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'
import type { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceRendererDocuments } from './service-renderer-documents.js'

function raceReadAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('CONTINUATION_UNAVAILABLE'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('CONTINUATION_UNAVAILABLE'))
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

type ContinuationChannelInput = {
  readonly homeDir: string
  readonly profileId: string
  readonly documents: ServiceRendererDocuments
  readonly bootstrap: ServiceRendererBootstrap
  readonly platform: ServiceWebContinuationPlatform
  readonly loadPackage?: typeof loadStagedPluginPackage
  readonly certifiedPermissionForArtifact?: CoordinatorOptions['certifiedPermissionForArtifact']
}

/** These two token-bound reads cannot mint a signed decision or dispatch a native mutation. */
export function prepareContinuationObservation(
  input: ContinuationChannelInput,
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
      const runObservation = async () => {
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
      }
      try {
        return await raceReadAbort(runObservation(), context.signal)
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

/** Execute a validated linked continuation directly under the service owner's principal and exact permission checks. */
export function prepareContinuationStart(
  input: ContinuationChannelInput,
  context: ManagerRendererChannelContext,
  token: string,
  requestId: string,
  payload: unknown,
) {
  if (context.admitted !== true) throw Error('CONTINUATION_REQUEST_INVALID')
  const action = normalizePlatformContinuationReview(payload)
  const principal = input.documents.principal(context, token)
  if (principal.kind === 'candidate') throw Error('CONTINUATION_PLUGIN_UNAVAILABLE')
  if (action.pluginId !== principal.identity.id || action.moduleGeneration !== principal.moduleGeneration) {
    throw Error('CONTINUATION_PLUGIN_CHANGED')
  }
  const current = () => principal.isCurrent() && !context.signal.aborted
  return {
    mode: 'write' as const,
    requiresIdleMutationFence: true as const,
    channelConfigurationIndependent: true as const,
    dispatch: async () => {
      let effectDispatched = false
      const unknown = {
        ok: true as const,
        value: {
          contract: CORDISX_PLATFORM_CONTINUATION_RESULT_CONTRACT_V1,
          state: 'unknown' as const,
          operationId: action.request.operationId,
        },
      }
      try {
        const service = input.platform.webContinuation
        const person = webContinuationPrincipal(input, context, principal.identity.id)
        if (
          !service || !current() || person.evidence.moduleGeneration !== principal.moduleGeneration
          || person.evidence.ownerIdentity.source !== principal.ownerIdentity.source
          || action.sourceLocator !== person.sourceLocator
          || action.artifactIntegrity !== person.evidence.artifact.integrity
        ) throw Error('CONTINUATION_UNAVAILABLE')
        const access = await webContinuationAccess(input, context, action.pluginId, action.request, {
          reviewed: action,
        })
        if (!current() || !access.current()) throw Error('CONTINUATION_PLUGIN_CHANGED')
        effectDispatched = true
        const result = await service.start(
          { ...access, current: () => access.current() && current() },
          action.request,
        )
        if (!current()) return { requestId, ok: true, value: unknown }
        return { requestId, ok: true, value: result }
      } catch {
        return {
          requestId,
          ok: true,
          value: effectDispatched
            ? unknown
            : {
              ok: false,
              error: { code: 'permission-denied', message: 'The exact continuation is unavailable.' },
            },
        }
      }
    },
  }
}
