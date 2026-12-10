import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { captureServiceCertifiedRuntime } from './service-certified-runtime.js'
import type { PlatformContinuationHostActor } from '../launcher/platform-conversation-continuation.js'
import { isPermissionPolicyRecordV2, persistedPermissionRecordKey } from '../permission-persistence.js'
import type { PlatformContinuationReviewAction } from '../platform-continuation-review.js'
import type {
  CordisXPlatformContinuationDisclosureV1,
  CordisXPlatformContinuationPreviewRequestV1,
  CordisXPlatformContinuationRequestV1,
  CordisXPlatformContinuationResultV1,
} from '../platform-continuation.js'
import type { CordisXPlatformResult } from '../platform-contracts.js'
import { managerRouteSource } from './manager-route-source.js'
import { ownerDeclaredRuntimePolicy, ownerRuntimeDeclaration } from './owner-adapter-runtime-declaration.js'
import { ownerTaskPolicy, parseServiceTaskRequest } from './service-renderer-task-operations.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import { runtimeGrantPolicyRevision } from './service-renderer-runtime-grants.js'
import { captureWebDevelopmentRuntime } from './service-web-development-permission.js'

type Selection = Pick<CordisXPlatformContinuationPreviewRequestV1, 'source' | 'target'>
export interface ReviewedContinuationAccess {
  readonly actor: PlatformContinuationHostActor
  readonly revision: string
  readonly selection: Selection
  readonly reviewed?: PlatformContinuationReviewAction
  readonly policyCurrent: () => boolean
  readonly current: () => boolean
  readonly allowsTarget: (cwd: string) => boolean | Promise<boolean>
}

export interface ServiceWebContinuation {
  events?(
    origin: { profileId: string; pluginId: string; sourceLocator: string },
    session: Selection['source'],
    peerVisible: (peer: Selection['source']) => boolean,
  ): Promise<import('../platform-continuation.js').CordisXPlatformContinuationEventsV1>
  eventsForSessions?(
    origin: { profileId: string; pluginId: string; sourceLocator: string },
    sessions: readonly Selection['source'][],
    peerVisible: (peer: Selection['source']) => boolean,
  ): Promise<ReadonlyMap<string, import('../platform-continuation.js').CordisXPlatformContinuationEventsV1>>
  /** Rebind a still-valid review after this same plugin reopens its exact destination. No transfer is dispatched. */
  reconnect(
    destination: Selection['source'],
    principal: () => PlatformContinuationHostActor,
    prove: (review: PlatformContinuationReviewAction) => Promise<ReviewedContinuationAccess>,
  ): Promise<void>
  preview(
    access: ReviewedContinuationAccess,
    input: CordisXPlatformContinuationPreviewRequestV1,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationDisclosureV1>>
  start(
    access: ReviewedContinuationAccess,
    input: CordisXPlatformContinuationRequestV1,
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
  reconcile(
    actor: PlatformContinuationHostActor,
    input: { operationId: string },
  ): Promise<CordisXPlatformResult<CordisXPlatformContinuationResultV1>>
}

export interface ServiceWebContinuationPlatform {
  readonly webContinuation?: ServiceWebContinuation
}
type Options = {
  readonly homeDir: string
  readonly profileId: string
  readonly bootstrap: Pick<ServiceRendererBootstrap, 'permissionAccess'>
  readonly platform: ServiceWebContinuationPlatform
  readonly loadPackage?: typeof loadStagedPluginPackage
  readonly certifiedPermissionForArtifact?: CoordinatorOptions['certifiedPermissionForArtifact']
}

export function webContinuationPrincipal(input: Options, context: ManagerRendererChannelContext, pluginId: string) {
  const authority = input.bootstrap.permissionAccess
  const evidence = authority.evidence(context, pluginId)
  if (
    context.admitted !== true || context.signal.aborted || context.profileId !== input.profileId || evidence.policyOnly
    || evidence.identity.id !== pluginId || evidence.ownerIdentity.id !== pluginId
    || !authority.isCurrentEvidence(evidence)
  ) throw Error('CONTINUATION_PLUGIN_UNAVAILABLE')
  const sourceLocator = managerRouteSource(context.profileId, pluginId, evidence.ownerIdentity.source)
  const actor = {
    profileId: context.profileId,
    pluginId,
    actorKey: JSON.stringify([sourceLocator, evidence.artifact.integrity]),
  }
  return { evidence, sourceLocator, actor }
}

/** Derive the principal, declaration, and current policy from the service owner, independently of the reviewed UI. */
export async function webContinuationAccess(
  input: Options,
  context: ManagerRendererChannelContext,
  pluginId: string,
  selection: Selection,
  authorityInput: { reviewed: PlatformContinuationReviewAction } | { readGrant: string },
) {
  const { evidence, sourceLocator, actor } = webContinuationPrincipal(input, context, pluginId)
  const reviewed = 'reviewed' in authorityInput ? authorityInput.reviewed : undefined
  if (
    reviewed && (reviewed.sourceLocator !== sourceLocator || reviewed.moduleGeneration !== evidence.moduleGeneration
      || reviewed.artifactIntegrity !== evidence.artifact.integrity)
  ) throw Error('CONTINUATION_PLUGIN_CHANGED')
  const development = evidence.development
  const staged = development
    ? undefined
    : await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, evidence.digest)
  const source = development?.candidate.build.identitySource ?? staged?.identitySource
  const digest = development?.candidate.build.digest ?? staged?.digest
  const id = development?.candidate.build.id ?? staged?.manifest.id
  const version = development?.candidate.build.version ?? staged?.manifest.version
  const integrity = development?.candidate.build.digest ?? staged?.artifactIntegrity ?? staged?.digest
  const manifest = development?.candidate.build.manifest ?? staged?.manifest.runtimeManifest
  if (
    !manifest || source !== evidence.ownerIdentity.source || digest !== evidence.digest
    || id !== pluginId || version !== evidence.artifact.version || integrity !== evidence.artifact.integrity
  ) throw Error('CONTINUATION_ARTIFACT_CHANGED')
  const snapshot = () => input.bootstrap.permissionAccess.snapshot(context)
  const revision = runtimeGrantPolicyRevision(snapshot())
  const fences = new Map<string, () => boolean>()
  const policyCurrent = () => Array.from(fences.values()).every(stillCurrent => stillCurrent())
  const current = () => {
    try {
      return !context.signal.aborted && input.bootstrap.permissionAccess.isCurrentEvidence(evidence)
        && policyCurrent()
    } catch {
      return false
    }
  }
  let rejectionReason = 'ERROR'
  const allowed = async (request: ReturnType<typeof parseServiceTaskRequest>, requireReadGrant = false) => {
    try {
      const candidate = ownerTaskPolicy({
        request,
        profileId: context.profileId,
        identity: evidence.ownerIdentity,
        manifest,
      })
      if (!ownerRuntimeDeclaration({ record: candidate, manifest, pluginId }).exact) {
        rejectionReason = 'DECLARATION'
        return false
      }
      const key = persistedPermissionRecordKey(candidate)
      if (development?.dataSource) {
        const originalKey = persistedPermissionRecordKey({
          ...candidate,
          key: { ...candidate.key, identity: { ...candidate.key.identity, source: development.dataSource } },
        })
        if (!fences.has(originalKey)) {
          fences.set(originalKey, input.bootstrap.permissionAccess.runtimeOnceGrants.observePolicyKey(originalKey))
        }
      }
      const records = snapshot().filter(record => persistedPermissionRecordKey(record) === key)
      const record = records[0]
      if (
        records.length > 1
        || record && (!isPermissionPolicyRecordV2(record) || !ownerDeclaredRuntimePolicy({ manifest, pluginId, record })
            || record.policy !== 'allow-persistent' && record.policy !== 'ask')
      ) {
        rejectionReason = 'POLICY'
        return false
      }
      if (!fences.has(key)) fences.set(key, input.bootstrap.permissionAccess.runtimeOnceGrants.observePolicyKey(key))
      if (!current()) {
        rejectionReason = 'STALE'
        return false
      }
      if (development) {
        const developmentCurrent = await captureWebDevelopmentRuntime({
          ...development,
          context,
          principal: {
            pluginId: evidence.ownerIdentity.id,
            source: evidence.ownerIdentity.source,
            moduleGeneration: evidence.moduleGeneration,
          },
          request,
          current,
          loadPolicies: async () => snapshot(),
        })
        if (!developmentCurrent || !await developmentCurrent() || !current()) {
          rejectionReason = 'GRANT'
          return false
        }
        return true
      }
      if (!requireReadGrant || record?.policy === 'allow-persistent') return true
      if (staged) {
        const certifiedCurrent = await captureServiceCertifiedRuntime(staged, input.certifiedPermissionForArtifact)
        if (certifiedCurrent && await certifiedCurrent() && current()) return true
      }
      const granted = 'readGrant' in authorityInput
        && input.bootstrap.permissionAccess.runtimeOnceGrants.consume(context, {
          requestId: authorityInput.readGrant,
          record: candidate,
          moduleGeneration: evidence.moduleGeneration,
        })
      if (!granted) rejectionReason = 'GRANT'
      return granted
    } catch {
      return false
    }
  }
  if (!await allowed(parseServiceTaskRequest('read', { session: selection.source }), !reviewed)) {
    throw Error(`CONTINUATION_SOURCE_READ_${rejectionReason}`)
  }
  if (!await allowed(parseServiceTaskRequest('control-task', { session: selection.source, action: 'continue' }))) {
    throw Error(`CONTINUATION_SOURCE_CONTROL_${rejectionReason}`)
  }
  return {
    actor,
    selection,
    ...(reviewed ? { reviewed } : {}),
    policyCurrent,
    revision,
    current,
    allowsTarget: (cwd: string) => allowed(parseServiceTaskRequest('create', { model: selection.target, cwd })),
  }
}

/** Called only after the owner verified the dedicated action signature, issuer, expiry, and one-use reservation. */
export function createReviewedWebContinuation(input: Options) {
  return async (
    action: PlatformContinuationReviewAction,
    context: ManagerRendererChannelContext,
    current: () => boolean,
  ) => {
    const denied: CordisXPlatformResult<CordisXPlatformContinuationResultV1> = {
      ok: false,
      error: { code: 'permission-denied', message: 'The exact reviewed continuation is unavailable.' },
    }
    const platform = input.platform.webContinuation
    const access = platform && current()
      ? await webContinuationAccess(input, context, action.pluginId, action.request, { reviewed: action }).catch(() =>
        undefined
      )
      : undefined
    const result = platform && access && current() && access.current()
      ? await platform.start({ ...access, current: () => access.current() && current() }, action.request)
      : denied
    return { status: 'applied' as const, continuationResult: result }
  }
}
