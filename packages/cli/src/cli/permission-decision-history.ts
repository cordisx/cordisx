import type { PermissionDecisionHistoryItem, PluginAuthorizationHistoryItem } from '../permission-decision-history.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import { type PermissionDecisionJournal, permissionDecisionKey } from './permission-decision-journal.js'
import {
  CORDISX_CAPABILITY_CATALOG_VERSION,
  CORDISX_CAPABILITY_CATALOG_VERSION_V4,
} from '../capability-risk-catalog.js'
import {
  CORDISX_PERMISSION_POLICY_SCHEMA_V2,
  CORDISX_PERMISSION_POLICY_SCHEMA_V3,
  CORDISX_PERMISSION_POLICY_SCHEMA_V4,
} from '../permission-contracts.js'
import { domPermissionAuthorizationKeyV3, normalizePermissionPolicyRecordV3 } from '../permission-model-v3.js'
import { normalizePermissionPolicyRecordV2, permissionSecurityFingerprint } from '../permission-model-v2.js'
import {
  agentPolicySessionRoute,
  agentPolicyTaskCommand,
  isAgentRuntimePermission,
  manifestDeclarationsV2,
  manifestHostDomDeclarationsV4,
} from '../renderer/platform/platform-permission-types.js'
import { hostDomPermissionAuthorizationKeyV4, normalizePermissionPolicyRecordV4 } from '../permission-model-v4.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import { agentRuntimePolicyRecord } from '../agent-runtime-policy.js'
import { agentCreatePolicyRecord } from '../agent-create-policy.js'
import { nativeSessionOwnerSessionIds } from '../launcher/native-agent-session-rpc.js'
import { ownerHasAgentSessionPolicy } from './owner-agent-runtime-policy.js'

/** Reconstruct exact, owner-declared Session keys without storing Session IDs in the journal. */
export async function withDeclaredAgentRuntimeAskPolicies(
  records: readonly CordisXPersistedPermissionPolicyRecord[],
  profileId: string,
  identity: { readonly id: string; readonly source: string },
  manifest: unknown,
  homeDir?: string,
): Promise<readonly CordisXPersistedPermissionPolicyRecord[]> {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return records
  const normalized = normalizePluginManifest(manifest, identity.id)
  if (normalized.schemaVersion === 1 || normalized.schemaVersion === 4) return records
  const ownerSessions = homeDir && ownerHasAgentSessionPolicy(manifest, identity.id)
    ? await nativeSessionOwnerSessionIds({
      homeDir,
      profileId,
      identity: { pluginId: identity.id, source: identity.source },
    })
    : []
  const selected = new Map(records.map(record => [permissionDecisionKey(record), record]))
  for (const declaration of normalized.capabilities) {
    if (!isAgentRuntimePermission(declaration.name)) continue
    const scope = declaration.scope as Record<string, unknown>
    const ids = Array.isArray(scope.sessionIds) && scope.task === undefined && scope.taskRequester === undefined
        && scope.authorityRequester === undefined
      ? scope.sessionIds
      : agentPolicySessionRoute(declaration.name, scope) !== undefined
      ? ownerSessions
      : []
    const taskPolicy = agentPolicyTaskCommand(declaration.name, scope)
    const add = (candidate: CordisXPersistedPermissionPolicyRecord) => {
      const key = permissionDecisionKey(candidate)
      if (!selected.has(key)) selected.set(key, candidate)
      if (selected.size > 4096) throw new Error('permission-history-unavailable')
    }
    if (declaration.name === 'agents.create' && Object.keys(scope).length === 0) {
      add(agentCreatePolicyRecord({
        profileId,
        identity: { pluginId: identity.id, source: identity.source },
        declaration,
        policy: 'ask',
      }))
    }
    for (const sessionId of ids) {
      if (typeof sessionId !== 'string') continue
      add(agentRuntimePolicyRecord({
        profileId,
        identity: { pluginId: identity.id, source: identity.source },
        capability: declaration.name,
        sessionId,
        policy: 'ask',
      }))
    }
    if (taskPolicy) {
      for (const sessionId of ownerSessions) {
        add(agentRuntimePolicyRecord({
          profileId,
          identity: { pluginId: identity.id, source: identity.source },
          capability: declaration.name,
          sessionId,
          policy: 'ask',
          taskPolicy,
          manifestScope: { declaration },
        }))
      }
    }
  }
  return [...selected.values()]
}

/** The journal bounds each lookup; merge chunks without dropping a shared decision. */
async function recentPolicies(
  journal: PermissionDecisionJournal,
  records: readonly CordisXPersistedPermissionPolicyRecord[],
) {
  const events = new Map<string, Awaited<ReturnType<PermissionDecisionJournal['recent']>>[number]>()
  for (let index = 0; index < records.length; index += 256) {
    for (const event of await journal.recent(records.slice(index, index + 256))) {
      const prior = events.get(event.entry.id)
      events.set(
        event.entry.id,
        prior
          ? {
            ...prior,
            entry: { ...prior.entry, changes: [...prior.entry.changes, ...event.entry.changes] },
          }
          : event,
      )
    }
  }
  return [...events.values()].sort((a, b) =>
    b.entry.requestedAt.localeCompare(a.entry.requestedAt) || b.entry.id.localeCompare(a.entry.id)
  ).slice(0, 100)
}

/** Reconstruct ask keys from the owner-verified package without storing private scopes in the journal. */
export function withDeclaredRuntimeAskPolicies(
  records: readonly CordisXPersistedPermissionPolicyRecord[],
  profileId: string,
  identity: { readonly id: string; readonly source: string },
  manifest: unknown,
): readonly CordisXPersistedPermissionPolicyRecord[] {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return records
  const normalized = normalizePluginManifest(manifest, identity.id)
  if (normalized.schemaVersion === 1) return records
  const selected = new Map(records.map(record => [permissionDecisionKey(record), record]))
  for (const declaration of manifestDeclarationsV2(normalized)) {
    const candidate = normalizePermissionPolicyRecordV2({
      $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
      schemaVersion: 2,
      key: {
        profileId,
        identity: { pluginId: identity.id, source: identity.source },
        capability: declaration.name,
        scope: declaration.scope,
        securityFingerprint: permissionSecurityFingerprint(CORDISX_CAPABILITY_CATALOG_VERSION, declaration),
      },
      policy: 'ask',
    })
    const key = permissionDecisionKey(candidate)
    if (!selected.has(key)) selected.set(key, candidate)
  }
  return [...selected.values()]
}

/** Reconstruct Host UI keys for provenance even when their policy is still ask. */
export function withDeclaredHostDomAskPolicies(
  records: readonly CordisXPersistedPermissionPolicyRecord[],
  profileId: string,
  identity: { readonly id: string; readonly source: string },
  manifest: unknown,
): readonly CordisXPersistedPermissionPolicyRecord[] {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return records
  const normalized = normalizePluginManifest(manifest, identity.id)
  if (normalized.schemaVersion === 1) return records
  const selected = new Map(records.map(record => [permissionDecisionKey(record), record]))
  for (const declaration of manifestHostDomDeclarationsV4(normalized)) {
    const candidate = normalizePermissionPolicyRecordV4({
      $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V4,
      schemaVersion: 4,
      key: hostDomPermissionAuthorizationKeyV4({
        profileId,
        identity: { pluginId: identity.id, source: identity.source },
        declaration,
        catalogVersion: CORDISX_CAPABILITY_CATALOG_VERSION_V4,
      }),
      policy: 'ask',
    })
    const key = permissionDecisionKey(candidate)
    if (!selected.has(key)) selected.set(key, candidate)
  }
  return [...selected.values()]
}

/** Show runtime origins without sending source paths or permission scopes to another client. */
export async function projectRuntimeDecisionHistory(
  journal: PermissionDecisionJournal,
  records: readonly CordisXPersistedPermissionPolicyRecord[],
): Promise<readonly PluginAuthorizationHistoryItem[]> {
  const selected = new Map(records.map(record => [permissionDecisionKey(record), record]))
  const events = await recentPolicies(journal, [...selected.values()])
  return events.filter(event => event.entry.lifecycle === undefined).flatMap(event => {
    const decisions = event.entry.changes.flatMap(change => {
      const record = selected.get(change.key)
      if (!record || change.pluginId !== record.key.identity.pluginId || change.capability !== record.key.capability) {
        return []
      }
      return [{ capability: change.capability, decision: change.policy }]
    })
    if (decisions.length === 0) return []
    return [{
      operation: 'runtime' as const,
      client: event.entry.client,
      requestedAt: event.entry.requestedAt,
      ...(event.committedAt === undefined ? {} : { committedAt: event.committedAt }),
      decisions,
    }]
  })
}

/** Include unsaved ask policies so one-time decisions can be found before any persistent write. */
export function withManagerDomAskPolicies(
  records: readonly CordisXPersistedPermissionPolicyRecord[],
  profileId: string,
  identity: { readonly id: string; readonly source: string },
): readonly CordisXPersistedPermissionPolicyRecord[] {
  const selected = new Map(records.map(record => [permissionDecisionKey(record), record]))
  for (const pointId of ['manager.settings.navigation-items', 'manager.content']) {
    const candidate = normalizePermissionPolicyRecordV3({
      $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V3,
      schemaVersion: 3,
      key: domPermissionAuthorizationKeyV3({
        profileId,
        identity: { pluginId: identity.id, source: identity.source },
        pointId,
        catalogVersion: CORDISX_CAPABILITY_CATALOG_VERSION,
      }),
      policy: 'ask',
    })
    const key = permissionDecisionKey(candidate)
    if (!selected.has(key)) selected.set(key, candidate)
  }
  return [...selected.values()]
}

/** Project only owner-selected identities; never return an owner's private source to a Web renderer. */
export async function projectPermissionDecisionHistory(input: {
  readonly journal: PermissionDecisionJournal
  readonly records: readonly CordisXPersistedPermissionPolicyRecord[]
  readonly project: (
    record: CordisXPersistedPermissionPolicyRecord,
  ) => CordisXPersistedPermissionPolicyRecord | undefined
}): Promise<readonly PermissionDecisionHistoryItem[]> {
  const selected = new Map<string, {
    readonly owner: CordisXPersistedPermissionPolicyRecord
    readonly projected: CordisXPersistedPermissionPolicyRecord
  }>()
  for (const owner of input.records) {
    const projected = input.project(owner)
    if (!projected) continue
    const key = permissionDecisionKey(owner)
    if (selected.has(key)) throw new Error('permission-history-unavailable')
    selected.set(key, { owner, projected })
  }
  const events = await recentPolicies(input.journal, [...selected.values()].map(item => item.owner))
  const result: PermissionDecisionHistoryItem[] = []
  for (const event of events) {
    for (const change of event.entry.changes) {
      const value = selected.get(change.key)
      if (
        !value || change.pluginId !== value.owner.key.identity.pluginId
        || change.capability !== value.owner.key.capability
      ) throw new Error('permission-history-unavailable')
      result.push({
        record: value.projected,
        decision: change.policy,
        client: event.entry.client,
        requestedAt: event.entry.requestedAt,
        ...(event.committedAt === undefined ? {} : { committedAt: event.committedAt }),
      })
    }
  }
  return result
}
