import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { isPermissionPolicyRecordV2, persistedPermissionRecordKey } from '../permission-persistence.js'
import { scopeAllows } from '../renderer/platform/platform-permission-types.js'
import type { CordisXPlatformAdapter } from '../renderer/platform/platform-service.js'
import type { CordisXTasksListInput } from '../contracts.js'
import { ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import { withDeclaredRuntimeAskPolicies } from './permission-decision-history.js'
import type { ManagerRendererChannel } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceRendererDocuments } from './service-renderer-documents.js'

/** List only tasks covered by the current service-owned plugin policy or one-use grant. */
export function createServiceRendererTasks(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly documents: ServiceRendererDocuments
  readonly bootstrap: ServiceRendererBootstrap
  readonly platform: CordisXPlatformAdapter
  readonly loadPackage?: typeof loadStagedPluginPackage
}): ManagerRendererChannel {
  return {
    prepare(payload, context) {
      if (typeof payload !== 'string' || Buffer.byteLength(payload) > 16 * 1024 || context.admitted !== true) {
        throw new Error('renderer-tasks-unavailable')
      }
      const raw: unknown = JSON.parse(payload)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('renderer-tasks-unavailable')
      const value = raw as Record<string, unknown>
      if (
        Object.keys(value).some(key =>
          !['version', 'requestId', 'token', 'authorizationRequestId', 'input'].includes(key)
        )
        || value.version !== 1 || typeof value.requestId !== 'string'
        || !/^[A-Za-z0-9._:-]{1,160}$/u.test(value.requestId)
        || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/u.test(value.token)
        || typeof value.authorizationRequestId !== 'string'
        || !/^[A-Za-z0-9-]{1,96}$/u.test(value.authorizationRequestId)
        || !value.input || typeof value.input !== 'object' || Array.isArray(value.input)
      ) throw new Error('renderer-tasks-unavailable')
      const request = value.input as Record<string, unknown>
      if (
        Object.keys(request).some(key => !['providerIds', 'cwd', 'searchTerm', 'cursor', 'limit'].includes(key))
        || request.providerIds !== undefined && (!Array.isArray(request.providerIds) || request.providerIds.length > 32
            || request.providerIds.some(id =>
              typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(id)
            )
            || new Set(request.providerIds).size !== request.providerIds.length)
        || request.cwd !== undefined && (typeof request.cwd !== 'string' || request.cwd.length > 4096
            || !(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(request.cwd)) || /[\u0000-\u001f\u007f]/u.test(request.cwd))
        || ['searchTerm', 'cursor'].some(key =>
          request[key] !== undefined && (typeof request[key] !== 'string'
            || !(request[key] as string).length || (request[key] as string).length > 4096)
        )
        || request.limit !== undefined
          && (!Number.isInteger(request.limit) || Number(request.limit) < 1 || Number(request.limit) > 500)
      ) throw new Error('renderer-tasks-unavailable')
      const requestId = value.requestId
      const authorizationRequestId = value.authorizationRequestId
      const listInput = request as CordisXTasksListInput
      const principal = input.documents.principal(context, value.token)
      if (principal.kind === 'candidate') throw new Error('renderer-tasks-unavailable')
      const evidence = input.bootstrap.permissionAccess.evidence(context, principal.identity.id)
      const snapshot = input.bootstrap.permissionAccess.snapshot(context)
      const current = () =>
        principal.isCurrent() && input.bootstrap.permissionAccess.isCurrentEvidence(evidence)
        && attachmentEqual(snapshot, input.bootstrap.permissionAccess.snapshot(context))
      if (
        context.profileId !== input.profileId || evidence.policyOnly === true || !current()
        || !attachmentEqual(principal.identity, evidence.identity)
        || !attachmentEqual(principal.ownerIdentity, evidence.ownerIdentity)
        || principal.moduleGeneration !== evidence.moduleGeneration
      ) throw new Error('renderer-tasks-unavailable')
      return {
        mode: 'write',
        channelConfigurationIndependent: true,
        dispatch: async () => {
          try {
            const staged = await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, evidence.digest)
            if (
              !current() || staged.digest !== evidence.digest || staged.identitySource !== evidence.ownerIdentity.source
              || staged.manifest.id !== principal.identity.id || staged.manifest.version !== evidence.artifact.version
              || (staged.artifactIntegrity ?? staged.digest) !== evidence.artifact.integrity
            ) throw new Error('renderer-tasks-unavailable')
            const matches = withDeclaredRuntimeAskPolicies(
              [],
              input.profileId,
              principal.ownerIdentity,
              staged.manifest.runtimeManifest,
            )
              .filter(record => isPermissionPolicyRecordV2(record) && record.key.capability === 'tasks.catalog.read')
            if (matches.length !== 1 || !isPermissionPolicyRecordV2(matches[0]!)) {
              throw new Error('renderer-tasks-unavailable')
            }
            const record = matches[0]!
            if (
              !scopeAllows(record.key.scope, {
                ...(listInput.providerIds === undefined ? {} : { providerIds: listInput.providerIds }),
                ...(listInput.cwd === undefined ? {} : { cwd: listInput.cwd }),
              })
            ) throw new Error('renderer-tasks-unavailable')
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
            if (
              policy?.policy !== 'allow-persistent' && (policy?.policy !== 'ask' && policy !== undefined
                || !input.bootstrap.permissionAccess.runtimeOnceGrants.consume(context, {
                  requestId: authorizationRequestId,
                  record,
                  moduleGeneration: principal.moduleGeneration,
                }))
            ) throw new Error('renderer-tasks-unavailable')
            const result = await input.platform.listTasks(listInput)
            if (!current()) throw new Error('renderer-tasks-unavailable')
            const filtered = result.ok
              ? {
                ...result,
                value: {
                  ...result.value,
                  sessions: result.value.sessions.filter(session =>
                    typeof session.ref?.providerId === 'string' && typeof session.ref.remoteSessionId === 'string'
                    && typeof session.cwd === 'string' && scopeAllows(record.key.scope, {
                      providerId: session.ref.providerId,
                      cwd: session.cwd,
                      session: session.ref,
                    })
                  ),
                },
              }
              : result
            if (Buffer.byteLength(JSON.stringify(filtered)) > 512 * 1024) throw new Error('renderer-tasks-unavailable')
            return { requestId, ok: true, value: filtered }
          } catch {
            return {
              requestId,
              ok: true,
              value: { ok: false, error: { code: 'adapter-unavailable', message: 'Service task catalog unavailable' } },
            }
          }
        },
      }
    },
  }
}
