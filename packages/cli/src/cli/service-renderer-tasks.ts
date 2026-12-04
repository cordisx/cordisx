import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { isPermissionPolicyRecordV2, persistedPermissionRecordKey } from '../permission-persistence.js'
import type { CordisXPlatformAdapter } from '../renderer/platform/platform-service.js'
import { ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import {
  executeServiceTaskRequest,
  ownerTaskPolicy,
  parseServiceTaskRequest,
} from './service-renderer-task-operations.js'
import type { ManagerRendererChannel } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceRendererDocuments } from './service-renderer-documents.js'
import { runtimeGrantPolicyRevision } from './service-renderer-runtime-grants.js'
import { captureServiceCertifiedRuntime } from './service-certified-runtime.js'
import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'

/** Route task operations under the current service-owned plugin policy or one-use grant. */
export function createServiceRendererTasks(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly documents: ServiceRendererDocuments
  readonly bootstrap: ServiceRendererBootstrap
  readonly platform: CordisXPlatformAdapter
  readonly loadPackage?: typeof loadStagedPluginPackage
  readonly certifiedPermissionForArtifact?: CoordinatorOptions['certifiedPermissionForArtifact']
}): ManagerRendererChannel {
  return {
    prepare(payload, context) {
      if (typeof payload !== 'string' || Buffer.byteLength(payload) > 256 * 1024) {
        throw new Error('renderer-tasks-unavailable')
      }
      const raw: unknown = JSON.parse(payload)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('renderer-tasks-unavailable')
      const value = raw as Record<string, unknown>
      if (
        Object.keys(value).some(key =>
          !['version', 'requestId', 'token', 'authorizationRequestId', 'operation', 'input'].includes(key)
        )
        || value.version !== 1 || typeof value.requestId !== 'string'
        || !/^[A-Za-z0-9._:-]{1,160}$/u.test(value.requestId)
        || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/u.test(value.token)
        || typeof value.authorizationRequestId !== 'string'
        || !/^[A-Za-z0-9-]{1,96}$/u.test(value.authorizationRequestId)
        || !value.input || typeof value.input !== 'object' || Array.isArray(value.input)
      ) throw new Error('renderer-tasks-unavailable')
      const request = parseServiceTaskRequest(value.operation, value.input)
      const initial = context.admitted !== true
      if (initial && request.kind !== 'list') throw new Error('renderer-tasks-unavailable')
      const requestId = value.requestId
      const authorizationRequestId = value.authorizationRequestId
      const principal = input.documents.principal(context, value.token, initial ? { initialRead: true } : {})
      if (principal.kind === 'candidate' && request.kind !== 'list') throw new Error('renderer-tasks-unavailable')
      const initialRead = initial
        ? input.bootstrap.permissionAccess.initialModel(context, principal.identity.id)
        : undefined
      const evidence = principal.kind === 'candidate'
        ? undefined
        : initialRead?.evidence ?? input.bootstrap.permissionAccess.evidence(context, principal.identity.id)
      const snapshot = initialRead?.snapshot ?? input.bootstrap.permissionAccess.snapshot(context)
      const current = () =>
        principal.isCurrent() && (initialRead
          ? initialRead.isCurrent()
          : (evidence === undefined || input.bootstrap.permissionAccess.isCurrentEvidence(evidence))
            && attachmentEqual(snapshot, input.bootstrap.permissionAccess.snapshot(context)))
      if (
        context.profileId !== input.profileId || evidence?.policyOnly === true || !current()
        || evidence && (!attachmentEqual(principal.identity, evidence.identity)
            || !attachmentEqual(principal.ownerIdentity, evidence.ownerIdentity)
            || principal.moduleGeneration !== evidence.moduleGeneration)
      ) throw new Error('renderer-tasks-unavailable')
      const digest = principal.kind === 'candidate' ? principal.digest : evidence!.digest
      const version = principal.kind === 'candidate' ? principal.version : evidence!.artifact.version
      return {
        // Candidate catalog reads are fenced by the lifecycle transaction and cannot dispatch effects.
        mode: principal.kind === 'candidate' ? 'read' : 'write',
        channelConfigurationIndependent: true,
        dispatch: async () => {
          let effectDispatched = false
          try {
            if (initialRead && !await initialRead.verifyCurrent()) throw new Error('renderer-tasks-unavailable')
            const staged = await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, digest)
            if (
              !current() || staged.digest !== digest || staged.identitySource !== principal.ownerIdentity.source
              || staged.manifest.id !== principal.identity.id || staged.manifest.version !== version
              || evidence && (staged.artifactIntegrity ?? staged.digest) !== evidence.artifact.integrity
            ) throw new Error('renderer-tasks-unavailable')
            const record = ownerTaskPolicy({
              request,
              profileId: input.profileId,
              identity: principal.ownerIdentity,
              manifest: staged.manifest.runtimeManifest,
            })
            const policies = snapshot.filter(policy =>
              persistedPermissionRecordKey(policy) === persistedPermissionRecordKey(record)
            )
            if (policies.length > 1) throw new Error('renderer-tasks-unavailable')
            const policy = policies[0]
            if (
              policy && (!isPermissionPolicyRecordV2(policy)
                || !ownerDeclaredRuntimePolicy({
                  manifest: staged.manifest.runtimeManifest,
                  pluginId: principal.identity.id,
                  record: policy,
                }))
            ) {
              throw new Error('renderer-tasks-unavailable')
            }
            let certifiedCurrent: (() => Promise<boolean>) | undefined
            if (policy?.policy !== 'allow-persistent') {
              if (policy !== undefined && policy.policy !== 'ask') throw new Error('renderer-tasks-unavailable')
              certifiedCurrent = await captureServiceCertifiedRuntime(staged, input.certifiedPermissionForArtifact)
              const runtimeGrant = certifiedCurrent === undefined && principal.kind !== 'candidate'
                && input.bootstrap.permissionAccess.runtimeOnceGrants.consume(context, {
                  requestId: authorizationRequestId,
                  record,
                  moduleGeneration: principal.moduleGeneration,
                  ...(initial ? { initial: true as const } : {}),
                })
              const activationGrant = certifiedCurrent !== undefined || runtimeGrant
                || input.bootstrap.permissionAccess.runtimeOnceGrants.consumeActivation({
                  ...(principal.kind === 'candidate' ? { transactionId: principal.transactionId } : {}),
                  record,
                  moduleGeneration: principal.moduleGeneration,
                  digest,
                  rendererId: context.rendererId,
                  policyRevision: runtimeGrantPolicyRevision(snapshot),
                })
              if (!activationGrant) throw new Error('renderer-tasks-unavailable')
            }
            if (!current() || certifiedCurrent && !await certifiedCurrent()) {
              throw new Error('renderer-tasks-unavailable')
            }
            const execute = async (platform: Parameters<typeof executeServiceTaskRequest>[0]['platform']) => {
              if (!current() || certifiedCurrent && !await certifiedCurrent()) {
                throw new Error('renderer-tasks-unavailable')
              }
              return await executeServiceTaskRequest({
                request,
                scope: record.key.scope,
                platform,
                current,
                source: 'web',
                markEffect: () => {
                  effectDispatched = true
                },
              })
            }
            let result: unknown
            if (request.kind === 'list' || request.kind === 'models') {
              result = await execute(input.platform)
            } else {
              if (!input.platform.withExactProviderGeneration) throw new Error('renderer-tasks-unavailable')
              const providerId = request.kind === 'create'
                ? request.input.model.providerId
                : request.input.session.providerId
              result = await input.platform.withExactProviderGeneration(
                providerId,
                async adapter => await execute({ ...adapter, listTasks: value => input.platform.listTasks(value) }),
              )
            }
            if (initialRead && !await initialRead.verifyCurrent()) throw new Error('renderer-tasks-unavailable')
            if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) throw new Error('renderer-tasks-unavailable')
            return { requestId, ok: true, value: result }
          } catch {
            return {
              requestId,
              ok: true,
              value: effectDispatched
                ? {
                  ok: false,
                  error: {
                    code: 'adapter-failure',
                    message: 'The service could not confirm whether the task operation completed.',
                    retryable: false,
                  },
                }
                : { ok: false, error: { code: 'adapter-unavailable', message: 'Service task unavailable' } },
            }
          }
        },
      }
    },
  }
}
