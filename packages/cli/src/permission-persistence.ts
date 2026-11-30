import type { CordisXPermissionPolicyRecordV1 } from './platform-contracts.js'
import type {
  CordisXPermissionPolicyRecordV2,
  CordisXPermissionPolicyRecordV3,
  CordisXPermissionPolicyRecordV4,
} from './permission-contracts.js'
import { normalizePermissionPolicyRecord, permissionRecordKey } from './permissions.js'
import { normalizePermissionPolicyRecordV2, permissionRecordKeyV2 } from './permission-model-v2.js'
import { normalizePermissionPolicyRecordV3, permissionRecordKeyV3 } from './permission-model-v3.js'
import { normalizePermissionPolicyRecordV4, permissionRecordKeyV4 } from './permission-model-v4.js'
import { type AgentCreatePolicy, agentCreatePolicyKey, normalizeAgentCreatePolicy } from './agent-create-policy.js'

export type CordisXPersistedPermissionPolicyRecord =
  | CordisXPermissionPolicyRecordV1
  | CordisXPermissionPolicyRecordV2
  | CordisXPermissionPolicyRecordV3
  | CordisXPermissionPolicyRecordV4
  | AgentCreatePolicy

export function isAgentCreatePolicy(value: unknown): value is AgentCreatePolicy {
  return value !== null && typeof value === 'object'
    && (value as { schemaVersion?: unknown }).schemaVersion === 6
}

export function isPermissionPolicyRecordV2(value: unknown): value is CordisXPermissionPolicyRecordV2 {
  return value !== null && typeof value === 'object'
    && (value as { schemaVersion?: unknown }).schemaVersion === 2
}

export function isPermissionPolicyRecordV3(value: unknown): value is CordisXPermissionPolicyRecordV3 {
  return value !== null && typeof value === 'object'
    && (value as { schemaVersion?: unknown }).schemaVersion === 3
}

export function isPermissionPolicyRecordV4(value: unknown): value is CordisXPermissionPolicyRecordV4 {
  return value !== null && typeof value === 'object'
    && (value as { schemaVersion?: unknown }).schemaVersion === 4
}

export function normalizePersistedPermissionPolicyRecord(
  value: unknown,
  label = 'permission policy',
): CordisXPersistedPermissionPolicyRecord {
  return isAgentCreatePolicy(value)
    ? normalizeAgentCreatePolicy(value, label)
    : isPermissionPolicyRecordV4(value)
    ? normalizePermissionPolicyRecordV4(value, label)
    : isPermissionPolicyRecordV3(value)
    ? normalizePermissionPolicyRecordV3(value, label)
    : isPermissionPolicyRecordV2(value)
    ? normalizePermissionPolicyRecordV2(value, label)
    : normalizePermissionPolicyRecord(value, label)
}

export function persistedPermissionRecordKey(record: CordisXPersistedPermissionPolicyRecord): string {
  return isAgentCreatePolicy(record)
    ? agentCreatePolicyKey(record)
    : isPermissionPolicyRecordV4(record)
    ? permissionRecordKeyV4(record)
    : isPermissionPolicyRecordV3(record)
    ? permissionRecordKeyV3(record)
    : isPermissionPolicyRecordV2(record)
    ? permissionRecordKeyV2(record)
    : permissionRecordKey(record)
}

/** Key shared only for retiring an exact v1 record after its v2 migration is durable. */
export function persistedPermissionMigrationKey(record: CordisXPersistedPermissionPolicyRecord): string {
  const normalized = normalizePersistedPermissionPolicyRecord(record)
  return JSON.stringify([
    normalized.key.profileId,
    normalized.key.identity.source,
    normalized.key.identity.pluginId,
    normalized.key.capability,
    normalized.key.scope,
  ])
}

/** Apply exact policy replacements and retire the matching v1 record only after v2 migration. */
export function mergePersistedPermissionPolicies(
  existing: readonly CordisXPersistedPermissionPolicyRecord[],
  updates: readonly CordisXPersistedPermissionPolicyRecord[],
): readonly CordisXPersistedPermissionPolicyRecord[] {
  const keys = new Set(updates.map(persistedPermissionRecordKey))
  const migrated = new Set(updates.filter(isPermissionPolicyRecordV2).map(persistedPermissionMigrationKey))
  const merged = [
    ...existing.filter(item =>
      !keys.has(persistedPermissionRecordKey(item))
      && !(migrated.has(persistedPermissionMigrationKey(item)) && !isPermissionPolicyRecordV2(item))
    ),
    ...updates,
  ]
  // The service reads legacy Home policies before the separate creation ledger.
  return [...merged.filter(item => !isAgentCreatePolicy(item)), ...merged.filter(isAgentCreatePolicy)]
}
