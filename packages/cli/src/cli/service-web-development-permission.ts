import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { WebDevelopmentCandidate, WebDevelopmentGeneration } from '../launcher/web-development-generation.js'
import { isPermissionPolicyRecordV2, persistedPermissionRecordKey } from '../permission-persistence.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import { scopeAllows } from '../renderer/platform/platform-permission-types.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import { ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import { ownerTaskPolicy, type ServiceTaskRequest } from './service-renderer-task-operations.js'

/**
 * Capture one source-development permission from owner-held state. The caller
 * must first authenticate its renderer principal; the browser cannot provide
 * the generation, manifest, source identity, or policy snapshot to this function.
 */
export async function captureWebDevelopmentRuntime(input: {
  readonly owner: WebDevelopmentGeneration
  readonly candidate: WebDevelopmentCandidate
  readonly context: ManagerRendererChannelContext
  readonly principal: { readonly pluginId: string; readonly source: string; readonly moduleGeneration: string }
  /** Previously selected profile identity, supplied only by the owner for denial continuity. */
  readonly dataSource?: string
  readonly request: ServiceTaskRequest
  readonly current: () => boolean
  readonly loadPolicies: () => Promise<readonly CordisXPersistedPermissionPolicyRecord[]>
}): Promise<(() => Promise<boolean>) | undefined> {
  try {
    const { candidate, context, principal } = input
    const current = () =>
      input.owner.acceptsContext(context) && input.current() && input.owner.isCurrent(candidate)
      && principal.pluginId === candidate.build.id && principal.source === candidate.build.identitySource
      && principal.moduleGeneration === candidate.generation
    if (!current() || !candidate.build.manifest) return undefined
    const record = ownerTaskPolicy({
      request: input.request,
      manifest: candidate.build.manifest,
      identity: { id: principal.pluginId, source: principal.source },
      profileId: context.profileId,
    })
    if (
      !ownerDeclaredRuntimePolicy({ manifest: candidate.build.manifest, pluginId: principal.pluginId, record })
      || !scopeAllows(record.key.scope, input.request.requested)
    ) return undefined
    const snapshot = structuredClone(await input.loadPolicies())
    if (!current()) return undefined
    const previousKey = input.dataSource === undefined ? undefined : persistedPermissionRecordKey({
      ...record,
      key: { ...record.key, identity: { ...record.key.identity, source: input.dataSource } },
    })
    if (
      previousKey !== undefined
      && snapshot.some(policy =>
        policy.policy === 'deny-persistent' && persistedPermissionRecordKey(policy) === previousKey
      )
    ) return undefined
    const matching = snapshot.filter(policy =>
      persistedPermissionRecordKey(policy) === persistedPermissionRecordKey(record)
    )
    if (
      matching.length > 1
      || matching.some(policy => !isPermissionPolicyRecordV2(policy) || policy.policy === 'deny-persistent')
    ) return undefined
    return async () => {
      try {
        return current() && attachmentEqual(snapshot, await input.loadPolicies()) && current()
      } catch {
        return false
      }
    }
  } catch {
    return undefined
  }
}
