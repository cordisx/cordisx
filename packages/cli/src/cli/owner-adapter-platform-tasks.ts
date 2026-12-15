import { permittedTaskBindingSize } from '../platform-turn-files.js'
import type { CordisXConfig } from '../launcher/config.js'
import { verifyOwnerDocumentPrincipalToken } from '../launcher/owner-document-rpc.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import {
  type CordisXPersistedPermissionPolicyRecord,
  isPermissionPolicyRecordV2,
  persistedPermissionRecordKey,
} from '../permission-persistence.js'
import type { CordisXPlatformAdapter } from '../renderer/platform/platform-service.js'
import { ownerAdapterConfiguredPermissionTarget } from './owner-adapter-configured-permission.js'
import { ownerAdapterInstalledPermissionTarget } from './owner-adapter-permission-target.js'
import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'
import { ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import type { OwnerRendererLifecycle } from './owner-renderer-lifecycle.js'
import {
  executeServiceTaskRequest,
  ownerTaskPolicy,
  parseServiceTaskRequest,
} from './service-renderer-task-operations.js'
import { runtimeGrantPolicyRevision, type ServiceRendererRuntimeGrants } from './service-renderer-runtime-grants.js'
import { captureServiceCertifiedRuntime } from './service-certified-runtime.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'

/** Native plugins use the same service policies, task runtime and one-use receipts as Web. */
export function createOwnerAdapterPlatformTasks(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly generation: string
  readonly lifecycle: OwnerRendererLifecycle
  readonly loadPackage?: typeof loadStagedPluginPackage
  readonly certifiedPermissionForArtifact?: CoordinatorOptions['certifiedPermissionForArtifact']
  readonly loadPolicies: () => Promise<readonly CordisXPersistedPermissionPolicyRecord[]>
  readonly configured: () => { readonly config: CordisXConfig; readonly signal: AbortSignal } | undefined
  readonly runtime: () =>
    | { readonly platform: CordisXPlatformAdapter; readonly grants: ServiceRendererRuntimeGrants }
    | undefined
}) {
  return async (value: unknown, context: OwnerAdapterManagementContext): Promise<unknown> => {
    let effectDispatched = false
    try {
      if (
        typeof value !== 'string' || !permittedTaskBindingSize(value, Buffer.byteLength(value), 256 * 1024)
        || !context.current(true)
      ) {
        throw new Error()
      }
      const parsed: unknown = JSON.parse(value)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
      const envelope = parsed as Record<string, unknown>
      if (
        Object.keys(envelope).some(key =>
          !['version', 'requestId', 'token', 'authorizationRequestId', 'operation', 'input'].includes(key)
        )
        || envelope.version !== 1 || typeof envelope.requestId !== 'string'
        || !/^[A-Za-z0-9._:-]{1,160}$/u.test(envelope.requestId)
        || typeof envelope.token !== 'string' || envelope.token.length > 4096
        || typeof envelope.authorizationRequestId !== 'string'
        || !/^[A-Za-z0-9-]{1,96}$/u.test(envelope.authorizationRequestId)
      ) throw new Error()
      const request = parseServiceTaskRequest(envelope.operation, envelope.input)
      const principal = verifyOwnerDocumentPrincipalToken(context.secret, envelope.token)
      if (!principal || principal.profileId !== input.profileId || principal.generation !== input.generation) {
        throw new Error()
      }
      let target = await ownerAdapterInstalledPermissionTarget({
        ...input,
        pluginId: principal.identity.pluginId,
        context,
      }).catch(() => undefined)
      if (!target) {
        const configured = input.configured()
        if (!configured) throw new Error()
        target = await ownerAdapterConfiguredPermissionTarget({
          ...input,
          ...configured,
          pluginId: principal.identity.pluginId,
          moduleGeneration: principal.moduleGeneration,
          context,
        })
      }
      const current = () => context.current(true) && target!.isCurrent()
      const verifyCurrent = async () => current() && (!target!.verifyCurrent || await target!.verifyCurrent())
      if (
        target.identity.id !== principal.identity.pluginId || target.identity.source !== principal.identity.source
        || target.moduleGeneration !== principal.moduleGeneration || !await verifyCurrent()
      ) throw new Error()
      const staged = await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, target.digest)
      if (
        !await verifyCurrent() || staged.digest !== target.digest || staged.identitySource !== target.identity.source
        || staged.manifest.id !== target.identity.id || staged.manifest.version !== target.artifact.version
        || (staged.artifactIntegrity ?? staged.digest) !== target.artifact.integrity
      ) throw new Error()
      const record = ownerTaskPolicy({
        request,
        manifest: staged.manifest.runtimeManifest,
        identity: target.identity,
        profileId: input.profileId,
      })
      const snapshot = await input.loadPolicies()
      const policies = snapshot.filter(policy =>
        persistedPermissionRecordKey(policy) === persistedPermissionRecordKey(record)
      )
      if (!await verifyCurrent() || policies.length > 1) throw new Error()
      const policy = policies[0]
      if (
        policy && (!isPermissionPolicyRecordV2(policy)
          || !ownerDeclaredRuntimePolicy({
            manifest: staged.manifest.runtimeManifest,
            pluginId: target.identity.id,
            record: policy,
          }))
      ) throw new Error()
      const runtime = input.runtime()
      if (!runtime) throw new Error()
      const certifiedCurrent = policy?.policy === 'ask' || policy === undefined
        ? await captureServiceCertifiedRuntime(staged, input.certifiedPermissionForArtifact)
        : undefined
      if (
        policy?.policy !== 'allow-persistent' && (policy?.policy !== 'ask' && policy !== undefined
          || !(certifiedCurrent || runtime.grants.consume({
            rendererId: context.rendererId,
            profileId: input.profileId,
            ownerGeneration: input.generation,
            signal: context.signal,
            admitted: true,
          }, {
            requestId: envelope.authorizationRequestId,
            record,
            moduleGeneration: principal.moduleGeneration,
            policyRevision: runtimeGrantPolicyRevision(snapshot),
          }) || runtime.grants.consumeActivation({
            record,
            moduleGeneration: principal.moduleGeneration,
            digest: target.digest,
            rendererId: context.rendererId,
            policyRevision: runtimeGrantPolicyRevision(snapshot),
          })))
      ) throw new Error()
      const certifiedAndPoliciesCurrent = async () =>
        certifiedCurrent === undefined
        || await certifiedCurrent() && attachmentEqual(snapshot, await input.loadPolicies())
      if (!await verifyCurrent() || !await certifiedAndPoliciesCurrent()) throw new Error()
      const execute = async (platform: Parameters<typeof executeServiceTaskRequest>[0]['platform']) => {
        if (!await verifyCurrent() || !await certifiedAndPoliciesCurrent()) throw new Error()
        return await executeServiceTaskRequest({
          request,
          scope: record.key.scope,
          platform,
          current,
          source: 'codex',
          attachmentScope: { homeDir: input.homeDir, profileId: input.profileId },
          markEffect: () => {
            effectDispatched = true
          },
        })
      }
      let result: unknown
      if (request.kind === 'list' || request.kind === 'models' || request.kind === 'runtime-targets') {
        result = await execute(runtime.platform)
      } else {
        if (!runtime.platform.withExactProviderGeneration) throw new Error()
        const providerId = request.kind === 'create' ? request.input.model.providerId : request.input.session.providerId
        result = await runtime.platform.withExactProviderGeneration(
          providerId,
          async adapter => await execute({ ...adapter, listTasks: list => runtime.platform.listTasks(list) }),
        )
      }
      const maxResponseBytes = request.kind === 'runtime-targets' ? 8 * 1024 * 1024 : 2 * 1024 * 1024
      if (Buffer.byteLength(JSON.stringify(result)) > maxResponseBytes) throw new Error()
      return result
    } catch {
      return effectDispatched
        ? {
          ok: false,
          error: {
            code: 'adapter-failure',
            message: 'The service could not confirm whether the task operation completed.',
            retryable: false,
          },
        }
        : { ok: false, error: { code: 'adapter-unavailable', message: 'Service task unavailable' } }
    }
  }
}
