import {
  isLocalOnlyMeshPath,
  isValidMeshId,
  isValidMeshNodeId,
  isValidMeshZoneId,
  type MeshNodeSelector,
  type MeshRuntimeId,
  type MeshZoneId,
} from './protocol-v1.js'

export const MESH_DESIRED_STATE_CONTRACT = 'cordisx.mesh-desired-state/v1' as const

export type MeshDesiredStateSignerRole = 'root-controller' | 'zone-controller' | 'admin'
export type MeshDesiredStateDomainKey = 'core' | 'plugins' | 'runtimes'
export type MeshDesiredStateLayerName = 'zone' | 'group' | 'node' | 'local-override'

export interface MeshDesiredStateCoreSlice {
  readonly releaseChannel?: 'stable' | 'dev' | 'pinned'
  readonly pinnedVersion?: string
  readonly webAccessTemplate?: {
    readonly enabled?: boolean
    readonly publicOriginPattern?: string
  }
  readonly executionDefaults?: Readonly<Record<string, unknown>>
  readonly marketplaceSources?: readonly Readonly<Record<string, unknown>>[]
  readonly skills?: readonly string[]
  readonly settings?: Readonly<Record<string, unknown>>
}

export interface MeshDesiredStatePluginTarget {
  readonly pluginId: string
  readonly enabled: boolean
  readonly targetVersion?: string
  readonly source?: {
    readonly kind: 'marketplace' | 'npm' | 'git'
    readonly ref: string
    readonly sourceId?: string
  }
  readonly selector?: MeshNodeSelector
  readonly config?: Readonly<Record<string, unknown>>
}

export interface MeshDesiredStateRuntimeTarget {
  readonly id: MeshRuntimeId
  readonly enabled: boolean
  readonly targetVersion?: string
  readonly installStrategy?: 'managed' | 'detect-only'
  readonly selector?: MeshNodeSelector
  readonly config?: Readonly<Record<string, unknown>>
}

export interface MeshDesiredStateLayerSlice {
  readonly core?: MeshDesiredStateCoreSlice
  readonly plugins?: Readonly<Record<string, Partial<MeshDesiredStatePluginTarget>>>
  readonly runtimes?: Readonly<Record<string, Partial<MeshDesiredStateRuntimeTarget>>>
}

export interface MeshDesiredStatePayload {
  readonly contract: typeof MESH_DESIRED_STATE_CONTRACT
  readonly meshId: string
  readonly zoneId: MeshZoneId
  readonly revision: number
  readonly publishedAtMs: number
  readonly signerNodeId: string
  readonly signerRole?: MeshDesiredStateSignerRole
  readonly lockedKeys?: readonly string[]
  readonly core?: MeshDesiredStateCoreSlice
  readonly plugins?: Readonly<Record<string, MeshDesiredStatePluginTarget>>
  readonly runtimes?: Readonly<Record<string, MeshDesiredStateRuntimeTarget>>
  readonly groupOverrides?: Readonly<Record<string, MeshDesiredStateLayerSlice>>
  readonly nodeOverrides?: Readonly<Record<string, MeshDesiredStateLayerSlice>>
}

export interface MeshSignedDesiredStateManifest extends MeshDesiredStatePayload {
  readonly contentHash: string
  readonly signature: string
}

export interface MeshNodeLocalOverrides extends MeshDesiredStateLayerSlice {
  readonly updatedAt?: string
}

export interface MeshEffectiveDesiredState {
  readonly zoneId: MeshZoneId
  readonly revision: number
  readonly core: MeshDesiredStateCoreSlice
  readonly plugins: Readonly<Record<string, MeshDesiredStatePluginTarget>>
  readonly runtimes: Readonly<Record<string, MeshDesiredStateRuntimeTarget>>
  readonly skippedUnsupported: readonly {
    readonly domain: 'plugins' | 'runtimes'
    readonly id: string
    readonly reason: string
  }[]
  readonly ignoredLockedOverrides: readonly string[]
  readonly layerSources: Readonly<Record<string, MeshDesiredStateLayerName>>
}

export type MeshDesiredStateDiffAction = 'add' | 'update' | 'remove' | 'locked' | 'skipped-unsupported'

export interface MeshDesiredStateDiffEntry {
  readonly domain: MeshDesiredStateDomainKey
  readonly path: string
  readonly action: MeshDesiredStateDiffAction
  readonly currentValue?: unknown
  readonly desiredValue?: unknown
  readonly sourceLayer: MeshDesiredStateLayerName
  readonly locked?: boolean
  readonly reason?: string
}

export interface MeshDesiredStatePlan {
  readonly zoneId: MeshZoneId
  readonly meshId: string
  readonly currentRevision: number
  readonly appliedRevision: number
  readonly targetRevision: number
  readonly status: 'in-sync' | 'drifted' | 'not-configured'
  readonly driftCount: number
  readonly diffs: readonly MeshDesiredStateDiffEntry[]
  readonly effectiveState: MeshEffectiveDesiredState
  readonly ignoredLockedOverrides: readonly string[]
  readonly generatedAt: string
}

export interface MeshDesiredStateRollbackSnapshot {
  readonly snapshotId: string
  readonly zoneId: MeshZoneId
  readonly previousAppliedRevision: number
  readonly previousEffectiveState: MeshEffectiveDesiredState | null
  readonly createdAt: string
}

export interface MeshDesiredStateApplyResult {
  readonly ok: true
  readonly zoneId: MeshZoneId
  readonly appliedRevision: number
  readonly appliedChanges: number
  readonly rollbackSnapshotId: string
  readonly appliedAt: string
  readonly effectiveState: MeshEffectiveDesiredState
}

export interface MeshDesiredStateZoneStatus {
  readonly zoneId: MeshZoneId
  readonly meshId: string
  readonly latestRevision: number
  readonly appliedRevision: number
  readonly signerNodeId?: string
  readonly signerRole?: MeshDesiredStateSignerRole
  readonly publishedAtMs?: number
  readonly contentHash?: string
  readonly status: 'in-sync' | 'drifted' | 'not-configured'
  readonly driftCount: number
  readonly lockedKeys: readonly string[]
  readonly hasRollbackSnapshot: boolean
  readonly localOverridesCount: number
  readonly lastAppliedAt?: string
}

export interface MeshDesiredStatePublishResult {
  readonly ok: true
  readonly zoneId: MeshZoneId
  readonly manifest: MeshSignedDesiredStateManifest
  readonly propagatedPeers: readonly string[]
  readonly failedPeers: readonly { readonly nodeId: string; readonly reason: string }[]
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const RUNTIME_ID_SET = new Set<string>(['codex', 'claude-code', 'agy', 'dsh', 'aiden', 'cli-proxy-api'])
const SIGNATURE_RE = /^(ed25519:)?[A-Za-z0-9+/=_-]{40,248}$/u
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u
const SECRET_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|cookie|private[-_]?key|client[-_]?secret|oauth|credential|bearer|auth[-_]?header)/iu
const LOCAL_ONLY_FIELD_NAMES = new Set([
  'bindHost',
  'port',
  'tlsCertPath',
  'tlsKeyPath',
  'dataMode',
  'codexHome',
  'stateDirectory',
  'dataDir',
  'sshAgentSocket',
  'ipcSocket',
  'identityKey',
  'identity.key',
  'localOverrides',
  'apiKeyEnv',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Fail-closed check blocking secrets, local-only host paths, and prototype-pollution keys
 * from ever entering signed desired-state bundles or replication payloads.
 */
export function isForbiddenDesiredStateKey(key: string): boolean {
  if (FORBIDDEN_OBJECT_KEYS.has(key)) return true
  if (LOCAL_ONLY_FIELD_NAMES.has(key)) return true
  if (SECRET_KEY_RE.test(key)) return true
  const pointer = key.startsWith('/') ? key : `/${key.replace(/\./gu, '/')}`
  if (isLocalOnlyMeshPath(pointer)) return true
  return false
}

export function findForbiddenDesiredStatePath(value: unknown, prefix = '', depth = 0): string | null {
  if (depth > 16) return `${prefix || '<root>'} (max-depth-exceeded)`
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findForbiddenDesiredStatePath(value[i], `${prefix}[${i}]`, depth + 1)
      if (found) return found
    }
    return null
  }
  if (!isPlainRecord(value)) return null
  for (const key of Object.getOwnPropertyNames(value)) {
    const nextPath = prefix ? `${prefix}.${key}` : key
    if (isForbiddenDesiredStateKey(key) || isForbiddenDesiredStateKey(nextPath)) {
      return nextPath
    }
    const found = findForbiddenDesiredStatePath(value[key], nextPath, depth + 1)
    if (found) return found
  }
  return null
}

export function validateDesiredStatePayloadStructure(
  value: unknown,
): { readonly ok: true; readonly payload: MeshDesiredStatePayload } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(value)) return { ok: false, reason: 'invalid-manifest-object' }
  if (value.contract !== MESH_DESIRED_STATE_CONTRACT) return { ok: false, reason: 'unsupported-contract' }
  if (!isValidMeshId(value.meshId)) return { ok: false, reason: 'invalid-mesh-id' }
  if (!isValidMeshZoneId(value.zoneId)) return { ok: false, reason: 'invalid-zone-id' }
  if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1) {
    return { ok: false, reason: 'invalid-revision' }
  }
  if (
    typeof value.publishedAtMs !== 'number'
    || !Number.isSafeInteger(value.publishedAtMs)
    || value.publishedAtMs <= 0
  ) {
    return { ok: false, reason: 'invalid-published-at' }
  }
  if (!isValidMeshNodeId(value.signerNodeId)) return { ok: false, reason: 'invalid-signer-node-id' }
  if (
    value.signerRole !== undefined
    && value.signerRole !== 'root-controller'
    && value.signerRole !== 'zone-controller'
    && value.signerRole !== 'admin'
  ) {
    return { ok: false, reason: 'invalid-signer-role' }
  }
  if (value.lockedKeys !== undefined) {
    if (
      !Array.isArray(value.lockedKeys)
      || !value.lockedKeys.every(k => typeof k === 'string' && k.trim().length > 0 && k.length <= 256)
    ) {
      return { ok: false, reason: 'invalid-locked-keys' }
    }
  }
  if (value.core !== undefined && !isPlainRecord(value.core)) {
    return { ok: false, reason: 'invalid-core-slice' }
  }
  if (value.plugins !== undefined) {
    if (!isPlainRecord(value.plugins)) return { ok: false, reason: 'invalid-plugins-map' }
    for (const [pluginId, entry] of Object.entries(value.plugins)) {
      if (!isPlainRecord(entry) || typeof entry.enabled !== 'boolean') {
        return { ok: false, reason: `invalid-plugin-entry:${pluginId}` }
      }
      if (entry.pluginId !== undefined && entry.pluginId !== pluginId) {
        return { ok: false, reason: `mismatched-plugin-id:${pluginId}` }
      }
    }
  }
  if (value.runtimes !== undefined) {
    if (!isPlainRecord(value.runtimes)) return { ok: false, reason: 'invalid-runtimes-map' }
    for (const [runtimeId, entry] of Object.entries(value.runtimes)) {
      if (!RUNTIME_ID_SET.has(runtimeId) || !isPlainRecord(entry) || typeof entry.enabled !== 'boolean') {
        return { ok: false, reason: `invalid-runtime-entry:${runtimeId}` }
      }
      if (entry.id !== undefined && entry.id !== runtimeId) {
        return { ok: false, reason: `mismatched-runtime-id:${runtimeId}` }
      }
    }
  }
  if (value.groupOverrides !== undefined && !isPlainRecord(value.groupOverrides)) {
    return { ok: false, reason: 'invalid-group-overrides' }
  }
  if (value.nodeOverrides !== undefined && !isPlainRecord(value.nodeOverrides)) {
    return { ok: false, reason: 'invalid-node-overrides' }
  }

  for (const section of ['core', 'plugins', 'runtimes', 'groupOverrides', 'nodeOverrides'] as const) {
    if (value[section] !== undefined) {
      const forbidden = findForbiddenDesiredStatePath(value[section], section)
      if (forbidden) {
        return { ok: false, reason: `forbidden-secret-or-local-only-path:${forbidden}` }
      }
    }
  }

  return { ok: true, payload: value as unknown as MeshDesiredStatePayload }
}

export function validateSignedManifestStructure(
  value: unknown,
): { readonly ok: true; readonly manifest: MeshSignedDesiredStateManifest } | {
  readonly ok: false
  readonly reason: string
} {
  if (!isPlainRecord(value)) return { ok: false, reason: 'invalid-manifest-object' }
  if (typeof value.contentHash !== 'string' || !SHA256_HEX_RE.test(value.contentHash)) {
    return { ok: false, reason: 'invalid-content-hash' }
  }
  if (typeof value.signature !== 'string' || !SIGNATURE_RE.test(value.signature)) {
    return { ok: false, reason: 'invalid-signature-format' }
  }
  const baseCheck = validateDesiredStatePayloadStructure(value)
  if (!baseCheck.ok) return baseCheck
  return { ok: true, manifest: value as unknown as MeshSignedDesiredStateManifest }
}
