import {
  canonicalContinuationCategories,
  type CordisXPlatformContinuationRequestV1,
  validPlatformContinuationRequest,
} from './platform-continuation.js'

/** Private Host decision signed only for one current plugin artifact and one exact transfer. */
export interface PlatformContinuationReviewAction {
  readonly kind: 'start-session-continuation-v1'
  readonly pluginId: string
  readonly sourceLocator: string
  readonly moduleGeneration: string
  readonly artifactIntegrity: `sha256:${string}`
  readonly request: CordisXPlatformContinuationRequestV1
}

export function normalizePlatformContinuationReview(value: unknown): PlatformContinuationReviewAction {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw Error('continuation-review-invalid')
  const item = value as Record<string, unknown>
  const keys = ['kind', 'pluginId', 'sourceLocator', 'moduleGeneration', 'artifactIntegrity', 'request']
  if (
    Object.keys(item).length !== keys.length || Object.keys(item).some(key => !keys.includes(key))
    || item.kind !== 'start-session-continuation-v1'
    || typeof item.pluginId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(item.pluginId)
    || typeof item.sourceLocator !== 'string' || !/^[a-f0-9]{64}$/u.test(item.sourceLocator)
    || typeof item.moduleGeneration !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/u.test(item.moduleGeneration)
    || typeof item.artifactIntegrity !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(item.artifactIntegrity)
    || !validPlatformContinuationRequest(item.request) || item.request.mode !== 'linked'
  ) throw Error('continuation-review-invalid')
  const request = item.request
  return {
    kind: 'start-session-continuation-v1',
    pluginId: item.pluginId,
    sourceLocator: item.sourceLocator,
    moduleGeneration: item.moduleGeneration,
    artifactIntegrity: item.artifactIntegrity as `sha256:${string}`,
    request: {
      contract: request.contract,
      operationId: request.operationId,
      mode: 'linked',
      source: { providerId: request.source.providerId, remoteSessionId: request.source.remoteSessionId },
      target: { providerId: request.target.providerId, modelId: request.target.modelId },
      disclosureDigest: request.disclosureDigest,
      historyCategories: canonicalContinuationCategories(request.historyCategories!)!,
      ...(request.settings
        ? {
          settings: {
            contract: request.settings.contract,
            schemaVersion: 1,
            reasoningEffort: request.settings.reasoningEffort,
          },
        }
        : {}),
    },
  }
}
