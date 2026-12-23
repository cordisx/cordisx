import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { isPermissionPolicyRecordV2, persistedPermissionRecordKey } from '../permission-persistence.js'
import { ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import { MAX_PLATFORM_PROVIDER_IDS } from '../renderer/platform/platform-manifest.js'
import { withDeclaredRuntimeAskPolicies } from './permission-decision-history.js'
import type { ManagerRendererChannel } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceRendererDocuments } from './service-renderer-documents.js'
import type { startServiceModelApi } from '../launcher/service-model-api.js'
import { runtimeGrantPolicyRevision } from './service-renderer-runtime-grants.js'
import { captureServiceCertifiedRuntime } from './service-certified-runtime.js'
import { captureWebDevelopmentRuntime } from './service-web-development-permission.js'
import { parseServiceTaskRequest } from './service-renderer-task-operations.js'
import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'

function raceReadAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('renderer-models-aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('renderer-models-aborted'))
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

/** A plugin may read only the core catalog covered by its current owner policy or one-use receipt. */
export function createServiceRendererModels(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly documents: ServiceRendererDocuments
  readonly bootstrap: ServiceRendererBootstrap
  readonly catalog: Awaited<ReturnType<typeof startServiceModelApi>>['catalog']
  readonly loadPackage?: typeof loadStagedPluginPackage
  readonly certifiedPermissionForArtifact?: CoordinatorOptions['certifiedPermissionForArtifact']
}): ManagerRendererChannel {
  return {
    prepare(payload, context) {
      if (typeof payload !== 'string' || Buffer.byteLength(payload) > 32 * 1024) {
        throw new Error('renderer-models-unavailable')
      }
      const raw: unknown = JSON.parse(payload)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('renderer-models-unavailable')
      const request = raw as Record<string, unknown>
      if (
        Object.keys(request).some(key =>
          !['version', 'requestId', 'token', 'authorizationRequestId', 'providerIds'].includes(key)
        )
        || request.version !== 1 || typeof request.requestId !== 'string'
        || !/^[A-Za-z0-9._:-]{1,160}$/u.test(request.requestId)
        || typeof request.token !== 'string' || !/^[a-f0-9]{64}$/u.test(request.token)
        || typeof request.authorizationRequestId !== 'string'
        || !/^[A-Za-z0-9-]{1,96}$/u.test(request.authorizationRequestId)
        || request.providerIds !== undefined && (
            !Array.isArray(request.providerIds) || request.providerIds.length > MAX_PLATFORM_PROVIDER_IDS
            || request.providerIds.some(id =>
              typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(id)
            )
            || new Set(request.providerIds).size !== request.providerIds.length
          )
      ) throw new Error('renderer-models-unavailable')
      const requestId = request.requestId
      const authorizationRequestId = request.authorizationRequestId
      const providerIds = (request.providerIds ?? []) as string[]
      const initial = context.admitted !== true
      const principal = input.documents.principal(context, request.token, initial ? { initialRead: true } : {})
      const initialModel = initial
        ? input.bootstrap.permissionAccess.initialModel(context, principal.identity.id)
        : undefined
      const evidence = principal.kind === 'candidate' ? undefined : initialModel?.evidence
        ?? input.bootstrap.permissionAccess.evidence(context, principal.identity.id)
      const snapshot = initialModel?.snapshot ?? input.bootstrap.permissionAccess.snapshot(context)
      const current = () =>
        principal.isCurrent() && (initialModel
          ? initialModel.isCurrent()
          : (evidence === undefined || input.bootstrap.permissionAccess.isCurrentEvidence(evidence))
            && attachmentEqual(snapshot, input.bootstrap.permissionAccess.snapshot(context)))
      if (
        !current() || context.profileId !== input.profileId || evidence?.policyOnly === true
        || evidence && (!attachmentEqual(principal.identity, evidence.identity)
            || !attachmentEqual(principal.ownerIdentity, evidence.ownerIdentity)
            || principal.moduleGeneration !== evidence.moduleGeneration)
      ) throw new Error('renderer-models-unavailable')
      const digest = principal.kind === 'candidate' ? principal.digest : evidence!.digest
      const version = principal.kind === 'candidate' ? principal.version : evidence!.artifact.version
      return {
        mode: 'read',
        ...(principal.kind === 'candidate' ? {} : { requiresIdleMutationFence: true as const }),
        channelConfigurationIndependent: true,
        dispatch: async () => {
          const runDispatch = async () => {
            if (initialModel && !await initialModel.verifyCurrent()) throw new Error('renderer-models-unavailable')
            const development = evidence?.development
            const staged = development
              ? undefined
              : await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, digest)
            const source = development?.candidate.build.identitySource ?? staged?.identitySource
            const manifest = development?.candidate.build.manifest ?? staged?.manifest.runtimeManifest
            const actualDigest = development?.candidate.build.digest ?? staged?.digest
            const actualId = development?.candidate.build.id ?? staged?.manifest.id
            const actualVersion = development?.candidate.build.version ?? staged?.manifest.version
            const integrity = development?.candidate.build.digest ?? staged?.artifactIntegrity ?? staged?.digest
            if (
              !current() || !manifest || source !== principal.ownerIdentity.source
              || actualDigest !== digest || actualId !== principal.identity.id
              || actualVersion !== version || evidence && integrity !== evidence.artifact.integrity
            ) throw new Error('renderer-models-unavailable')
            const records = withDeclaredRuntimeAskPolicies(
              [],
              input.profileId,
              principal.ownerIdentity,
              manifest,
            )
              .filter(record => isPermissionPolicyRecordV2(record) && record.key.capability === 'models.read')
            if (records.length !== 1 || !isPermissionPolicyRecordV2(records[0]!)) {
              throw new Error('renderer-models-unavailable')
            }
            const record = records[0]!
            if (Object.keys(record.key.scope).some(key => key !== 'providers')) {
              throw new Error('renderer-models-unavailable')
            }
            const allowedProviders = record.key.scope.providers
            if (allowedProviders && providerIds.some(id => !allowedProviders.includes(id))) {
              throw new Error('renderer-models-unavailable')
            }
            const matches = snapshot.filter(policy =>
              persistedPermissionRecordKey(policy) === persistedPermissionRecordKey(record)
            )
            if (matches.length > 1) throw new Error('renderer-models-unavailable')
            const policy = matches[0]
            if (
              policy
              && (!isPermissionPolicyRecordV2(policy)
                || !ownerDeclaredRuntimePolicy({
                  manifest,
                  pluginId: principal.identity.id,
                  record: policy,
                }))
            ) {
              throw new Error('renderer-models-unavailable')
            }
            let certifiedCurrent: (() => Promise<boolean>) | undefined
            let developmentCurrent: (() => Promise<boolean>) | undefined
            if (policy?.policy !== 'allow-persistent' || development !== undefined) {
              if (policy !== undefined && !['ask', 'allow-persistent'].includes(policy.policy)) {
                throw new Error('renderer-models-unavailable')
              }
              if (development) {
                developmentCurrent = await captureWebDevelopmentRuntime({
                  ...development,
                  context,
                  principal: {
                    pluginId: principal.ownerIdentity.id,
                    source: principal.ownerIdentity.source,
                    moduleGeneration: principal.moduleGeneration,
                  },
                  request: parseServiceTaskRequest('models', request.providerIds === undefined ? {} : { providerIds }),
                  current,
                  loadPolicies: async () => {
                    if (initialModel) {
                      if (!await initialModel.verifyCurrent()) throw new Error('renderer-models-unavailable')
                      return snapshot
                    }
                    return input.bootstrap.permissionAccess.snapshot(context)
                  },
                })
                if (!developmentCurrent) throw new Error('renderer-models-unavailable')
              } else if (staged) {
                certifiedCurrent = await captureServiceCertifiedRuntime(staged, input.certifiedPermissionForArtifact)
              }
              const runtimeGrant = certifiedCurrent === undefined && developmentCurrent === undefined
                && principal.kind !== 'candidate'
                && input.bootstrap.permissionAccess.runtimeOnceGrants.consume(context, {
                  requestId: authorizationRequestId,
                  record,
                  moduleGeneration: principal.moduleGeneration,
                  ...(initial ? { initial: true as const } : {}),
                })
              const activationGrant = certifiedCurrent !== undefined || developmentCurrent !== undefined || runtimeGrant
                || input.bootstrap.permissionAccess.runtimeOnceGrants.consumeActivation({
                  ...(principal.kind === 'candidate' ? { transactionId: principal.transactionId } : {}),
                  record,
                  moduleGeneration: principal.moduleGeneration,
                  digest,
                  rendererId: context.rendererId,
                  policyRevision: runtimeGrantPolicyRevision(snapshot),
                })
              if (!activationGrant) throw new Error('renderer-models-unavailable')
            }
            if (
              !current() || certifiedCurrent && !await certifiedCurrent()
              || developmentCurrent && !await developmentCurrent()
            ) {
              throw new Error('renderer-models-unavailable')
            }
            const providers = await input.catalog()
            if (
              !current() || certifiedCurrent && !await certifiedCurrent()
              || developmentCurrent && !await developmentCurrent()
              || initialModel && !await initialModel.verifyCurrent()
            ) {
              throw new Error('renderer-models-unavailable')
            }
            const models = providers.filter(provider =>
              (providerIds.length === 0 || providerIds.includes(provider.providerId))
              && (!allowedProviders || allowedProviders.includes(provider.providerId))
            ).flatMap(provider =>
              provider.models.map(model => ({
                contract: 'cordisx.platform-model/v1' as const,
                schemaVersion: 1 as const,
                ref: { providerId: provider.providerId, modelId: model.id },
                hostId: 'cordisx-service',
                label: model.label,
              }))
            )
            if (models.length > 10_000 || Buffer.byteLength(JSON.stringify(models)) > 512 * 1024) {
              throw new Error('renderer-models-unavailable')
            }
            return {
              requestId,
              ok: true,
              value: {
                ok: true,
                value: {
                  contract: 'cordisx.platform-model-page/v1',
                  schemaVersion: 1,
                  providerIds,
                  models,
                },
              },
            }
          }
          try {
            return await raceReadAbort(runDispatch(), context.signal)
          } catch {
            // Catalog reads and one-use grants have no durable write to reconcile.
            return {
              requestId,
              ok: true,
              value: {
                ok: false,
                error: { code: 'adapter-unavailable', message: 'Service model catalog unavailable' },
              },
            }
          }
        },
      }
    },
  }
}
