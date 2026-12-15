import type { KeyObject } from 'node:crypto'
import { canonicalJson, sha256Hex, signEd25519, verifyEd25519 } from './crypto.js'
import {
  MESH_DESIRED_STATE_CONTRACT,
  type MeshDesiredStateCoreSlice,
  type MeshDesiredStateDiffEntry,
  type MeshDesiredStateLayerName,
  type MeshDesiredStateLayerSlice,
  type MeshDesiredStatePayload,
  type MeshDesiredStatePlan,
  type MeshDesiredStatePluginTarget,
  type MeshDesiredStateRuntimeTarget,
  type MeshEffectiveDesiredState,
  type MeshNodeLocalOverrides,
  type MeshSignedDesiredStateManifest,
  validateDesiredStatePayloadStructure,
  validateSignedManifestStructure,
} from './desired-state-types.js'
import { matchesMeshNodeSelector, type MeshNodeDescriptor, type MeshRuntimeId, type MeshZoneId } from './protocol-v1.js'

const DESIRED_STATE_SIGN_DOMAIN = 'cordisx.mesh-desired-state/v1\n'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extractUnsignedPayload(manifest: MeshDesiredStatePayload): MeshDesiredStatePayload {
  return {
    contract: MESH_DESIRED_STATE_CONTRACT,
    meshId: manifest.meshId,
    zoneId: manifest.zoneId,
    revision: manifest.revision,
    publishedAtMs: manifest.publishedAtMs,
    signerNodeId: manifest.signerNodeId,
    ...(manifest.signerRole !== undefined ? { signerRole: manifest.signerRole } : {}),
    ...(manifest.lockedKeys !== undefined ? { lockedKeys: [...manifest.lockedKeys] } : {}),
    ...(manifest.core !== undefined ? { core: manifest.core } : {}),
    ...(manifest.plugins !== undefined ? { plugins: manifest.plugins } : {}),
    ...(manifest.runtimes !== undefined ? { runtimes: manifest.runtimes } : {}),
    ...(manifest.groupOverrides !== undefined ? { groupOverrides: manifest.groupOverrides } : {}),
    ...(manifest.nodeOverrides !== undefined ? { nodeOverrides: manifest.nodeOverrides } : {}),
  }
}

export function computeDesiredStateContentHash(payload: MeshDesiredStatePayload): string {
  const canonical = canonicalJson(extractUnsignedPayload(payload))
  return sha256Hex(canonical)
}

/** Sign a desired-state manifest (`cordisx.mesh-desired-state/v1`) with the controller's Ed25519 private key. */
export function signDesiredStateManifest(
  payload: MeshDesiredStatePayload,
  privateKey: KeyObject,
): MeshSignedDesiredStateManifest {
  const checked = validateDesiredStatePayloadStructure(payload)
  if (!checked.ok) {
    throw new Error(`Invalid desired-state manifest payload: ${checked.reason}`)
  }
  const unsigned = extractUnsignedPayload(checked.payload)
  const canonical = canonicalJson(unsigned)
  const contentHash = sha256Hex(canonical)
  const signature = signEd25519(`${DESIRED_STATE_SIGN_DOMAIN}${contentHash}\n${canonical}`, privateKey)
  return {
    ...unsigned,
    contentHash,
    signature,
  }
}

export interface VerifyDesiredStateManifestOptions {
  readonly expectedZoneId?: MeshZoneId
  readonly expectedMeshId?: string
  readonly resolveSignerPublicKey: (signerNodeId: string) => string | undefined
  readonly isSignerRevoked?: (signerNodeId: string) => boolean
  readonly currentRevision?: number
  readonly currentContentHash?: string
  readonly allowIdempotentSameRevision?: boolean
}

export type VerifyDesiredStateManifestResult =
  | { readonly ok: true; readonly manifest: MeshSignedDesiredStateManifest; readonly idempotent: boolean }
  | { readonly ok: false; readonly reason: string; readonly status: 400 | 401 | 403 | 409 }

/**
 * Fail-closed verification of a signed desired-state manifest:
 * structure, secret/local-only fence, zone/mesh binding, monotonic revision,
 * content hash, and Ed25519 signature by a non-revoked authorized node.
 */
export function verifyDesiredStateManifest(
  input: unknown,
  options: VerifyDesiredStateManifestOptions,
): VerifyDesiredStateManifestResult {
  const structural = validateSignedManifestStructure(input)
  if (!structural.ok) {
    return { ok: false, reason: structural.reason, status: 400 }
  }
  const { manifest } = structural
  if (options.expectedZoneId !== undefined && manifest.zoneId !== options.expectedZoneId) {
    return { ok: false, reason: 'cross-zone-manifest-rejected', status: 403 }
  }
  if (options.expectedMeshId !== undefined && manifest.meshId !== options.expectedMeshId) {
    return { ok: false, reason: 'mesh-id-mismatch', status: 403 }
  }
  if (options.isSignerRevoked?.(manifest.signerNodeId)) {
    return { ok: false, reason: 'signer-revoked', status: 403 }
  }
  const publicKey = options.resolveSignerPublicKey(manifest.signerNodeId)
  if (!publicKey) {
    return { ok: false, reason: 'unknown-signer-node', status: 401 }
  }
  const unsigned = extractUnsignedPayload(manifest)
  const canonical = canonicalJson(unsigned)
  const expectedHash = sha256Hex(canonical)
  if (expectedHash !== manifest.contentHash) {
    return { ok: false, reason: 'content-hash-mismatch', status: 401 }
  }
  const sigValid = verifyEd25519(
    `${DESIRED_STATE_SIGN_DOMAIN}${manifest.contentHash}\n${canonical}`,
    manifest.signature,
    publicKey,
  )
  if (!sigValid) {
    return { ok: false, reason: 'invalid-signature', status: 401 }
  }

  const currentRev = options.currentRevision ?? 0
  if (manifest.revision < currentRev) {
    return { ok: false, reason: 'stale-revision', status: 409 }
  }
  if (manifest.revision === currentRev) {
    if (options.allowIdempotentSameRevision && options.currentContentHash === manifest.contentHash) {
      return { ok: true, manifest, idempotent: true }
    }
    return { ok: false, reason: 'stale-revision', status: 409 }
  }

  return { ok: true, manifest, idempotent: false }
}

function normalizeLockKey(key: string): string {
  return key.trim().replace(/^\/+/u, '').replace(/\//gu, '.')
}

export function isPathLocked(path: string, lockedKeys: readonly string[]): boolean {
  const normalizedPath = normalizeLockKey(path)
  for (const raw of lockedKeys) {
    const lock = normalizeLockKey(raw)
    if (!lock) continue
    if (normalizedPath === lock || normalizedPath.startsWith(`${lock}.`)) {
      return true
    }
  }
  return false
}

function deepMergeWithLockTracking(input: {
  readonly base: Record<string, unknown>
  readonly overlay: Record<string, unknown>
  readonly prefix: string
  readonly layer: MeshDesiredStateLayerName
  readonly respectLocks: boolean
  readonly lockedKeys: readonly string[]
  readonly layerSources: Record<string, MeshDesiredStateLayerName>
  readonly ignoredLockedOverrides: Set<string>
}): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input.base }
  for (const key of Object.keys(input.overlay).sort()) {
    const val = input.overlay[key]
    if (val === undefined) continue
    const fullPath = input.prefix ? `${input.prefix}.${key}` : key
    if (input.respectLocks && isPathLocked(fullPath, input.lockedKeys)) {
      input.ignoredLockedOverrides.add(fullPath)
      continue
    }
    const existing = out[key]
    if (isPlainObject(existing) && isPlainObject(val)) {
      out[key] = deepMergeWithLockTracking({
        base: existing,
        overlay: val,
        prefix: fullPath,
        layer: input.layer,
        respectLocks: input.respectLocks,
        lockedKeys: input.lockedKeys,
        layerSources: input.layerSources,
        ignoredLockedOverrides: input.ignoredLockedOverrides,
      })
    } else {
      out[key] = structuredClone(val)
      input.layerSources[fullPath] = input.layer
    }
  }
  return out
}

function recordLeafSources(
  obj: unknown,
  prefix: string,
  layer: MeshDesiredStateLayerName,
  layerSources: Record<string, MeshDesiredStateLayerName>,
): void {
  if (!isPlainObject(obj)) {
    if (prefix) layerSources[prefix] = layer
    return
  }
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key]
    if (val === undefined) continue
    const nextPath = prefix ? `${prefix}.${key}` : key
    if (isPlainObject(val)) {
      recordLeafSources(val, nextPath, layer, layerSources)
    } else {
      layerSources[nextPath] = layer
    }
  }
}

/**
 * Deterministic 3-layer merge per node:
 *   Layer 1: Zone desired-state (+ matching group/node slices from manifest)
 *   Layer 2: Node local overrides (`local-overrides.json`)
 *   Layer 3: Controller `lockedKeys` enforcement (local overrides cannot override locked keys)
 */
export function resolveEffectiveDesiredState(input: {
  readonly manifest: MeshSignedDesiredStateManifest
  readonly node: Pick<MeshNodeDescriptor, 'nodeId' | 'groups' | 'capabilities'>
  readonly localOverrides?: MeshNodeLocalOverrides | undefined
}): MeshEffectiveDesiredState {
  const { manifest, node, localOverrides } = input
  const lockedKeys = manifest.lockedKeys ?? []
  const layerSources: Record<string, MeshDesiredStateLayerName> = {}
  const ignoredLockedOverrides = new Set<string>()
  const skippedUnsupported: {
    readonly domain: 'plugins' | 'runtimes'
    readonly id: string
    readonly reason: string
  }[] = []

  // Layer 1a: Zone baseline
  let mergedCore: Record<string, unknown> = structuredClone((manifest.core ?? {}) as Record<string, unknown>)
  recordLeafSources(mergedCore, 'core', 'zone', layerSources)

  const mergedPlugins: Record<string, Record<string, unknown>> = {}
  for (const [pluginId, target] of Object.entries(manifest.plugins ?? {})) {
    mergedPlugins[pluginId] = structuredClone({ ...target, pluginId } as Record<string, unknown>)
    recordLeafSources(mergedPlugins[pluginId], `plugins.${pluginId}`, 'zone', layerSources)
  }

  const mergedRuntimes: Record<string, Record<string, unknown>> = {}
  for (const [runtimeId, target] of Object.entries(manifest.runtimes ?? {})) {
    mergedRuntimes[runtimeId] = structuredClone({ ...target, id: runtimeId } as Record<string, unknown>)
    recordLeafSources(mergedRuntimes[runtimeId], `runtimes.${runtimeId}`, 'zone', layerSources)
  }

  const applySlice = (
    slice: MeshDesiredStateLayerSlice | undefined,
    layer: MeshDesiredStateLayerName,
    respectLocks: boolean,
  ) => {
    if (!slice) return
    if (slice.core && isPlainObject(slice.core)) {
      mergedCore = deepMergeWithLockTracking({
        base: mergedCore,
        overlay: slice.core as Record<string, unknown>,
        prefix: 'core',
        layer,
        respectLocks,
        lockedKeys,
        layerSources,
        ignoredLockedOverrides,
      })
    }
    if (slice.plugins && isPlainObject(slice.plugins)) {
      for (const pluginId of Object.keys(slice.plugins).sort()) {
        const patch = slice.plugins[pluginId]
        if (!patch || !isPlainObject(patch)) continue
        const basePlugin = mergedPlugins[pluginId] ?? { pluginId, enabled: true }
        mergedPlugins[pluginId] = deepMergeWithLockTracking({
          base: basePlugin,
          overlay: patch as Record<string, unknown>,
          prefix: `plugins.${pluginId}`,
          layer,
          respectLocks,
          lockedKeys,
          layerSources,
          ignoredLockedOverrides,
        })
      }
    }
    if (slice.runtimes && isPlainObject(slice.runtimes)) {
      for (const runtimeId of Object.keys(slice.runtimes).sort()) {
        const patch = slice.runtimes[runtimeId]
        if (!patch || !isPlainObject(patch)) continue
        const baseRuntime = mergedRuntimes[runtimeId] ?? { id: runtimeId as MeshRuntimeId, enabled: true }
        mergedRuntimes[runtimeId] = deepMergeWithLockTracking({
          base: baseRuntime,
          overlay: patch as Record<string, unknown>,
          prefix: `runtimes.${runtimeId}`,
          layer,
          respectLocks,
          lockedKeys,
          layerSources,
          ignoredLockedOverrides,
        })
      }
    }
  }

  // Layer 1b: Group slices in deterministic alphabetical order
  if (manifest.groupOverrides) {
    const sortedGroups = [...node.groups].sort()
    for (const group of sortedGroups) {
      applySlice(manifest.groupOverrides[group], 'group', false)
    }
  }

  // Layer 1c: Node-specific slice from controller manifest
  if (manifest.nodeOverrides?.[node.nodeId]) {
    applySlice(manifest.nodeOverrides[node.nodeId], 'node', false)
  }

  // Layer 2 & 3: Node local overrides (respecting lockedKeys!)
  applySlice(localOverrides, 'local-override', true)

  // Capability selector projection
  const finalPlugins: Record<string, MeshDesiredStatePluginTarget> = {}
  for (const pluginId of Object.keys(mergedPlugins).sort()) {
    const candidate = mergedPlugins[pluginId] as unknown as MeshDesiredStatePluginTarget
    if (candidate.selector && !matchesMeshNodeSelector(node, candidate.selector)) {
      skippedUnsupported.push({
        domain: 'plugins',
        id: pluginId,
        reason: 'node-selector-mismatch',
      })
      continue
    }
    finalPlugins[pluginId] = candidate
  }

  const finalRuntimes: Record<string, MeshDesiredStateRuntimeTarget> = {}
  for (const runtimeId of Object.keys(mergedRuntimes).sort()) {
    const candidate = mergedRuntimes[runtimeId] as unknown as MeshDesiredStateRuntimeTarget
    if (candidate.selector && !matchesMeshNodeSelector(node, candidate.selector)) {
      skippedUnsupported.push({
        domain: 'runtimes',
        id: runtimeId,
        reason: 'node-selector-mismatch',
      })
      continue
    }
    finalRuntimes[runtimeId] = candidate
  }

  return {
    zoneId: manifest.zoneId,
    revision: manifest.revision,
    core: mergedCore as MeshDesiredStateCoreSlice,
    plugins: finalPlugins,
    runtimes: finalRuntimes,
    skippedUnsupported,
    ignoredLockedOverrides: [...ignoredLockedOverrides].sort(),
    layerSources,
  }
}

function flattenLeaves(value: unknown, prefix: string, out: Map<string, unknown>): void {
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    if (keys.length === 0 && prefix) {
      out.set(prefix, {})
      return
    }
    for (const key of keys) {
      const child = value[key]
      if (child === undefined) continue
      const next = prefix ? `${prefix}.${key}` : key
      flattenLeaves(child, next, out)
    }
    return
  }
  if (prefix) out.set(prefix, value)
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null)
}

/**
 * Dry-run diff / drift calculator comparing current applied state against the
 * resolved effective desired state for a node.
 */
export function computeDesiredStatePlan(input: {
  readonly zoneId: MeshZoneId
  readonly meshId: string
  readonly manifest: MeshSignedDesiredStateManifest | null
  readonly appliedRevision: number
  readonly currentState: MeshEffectiveDesiredState | null
  readonly node: Pick<MeshNodeDescriptor, 'nodeId' | 'groups' | 'capabilities'>
  readonly localOverrides?: MeshNodeLocalOverrides | undefined
  readonly nowMs?: number
}): MeshDesiredStatePlan {
  const generatedAt = new Date(input.nowMs ?? Date.now()).toISOString()
  if (!input.manifest) {
    const emptyEffective: MeshEffectiveDesiredState = {
      zoneId: input.zoneId,
      revision: 0,
      core: {},
      plugins: {},
      runtimes: {},
      skippedUnsupported: [],
      ignoredLockedOverrides: [],
      layerSources: {},
    }
    return {
      zoneId: input.zoneId,
      meshId: input.meshId,
      currentRevision: 0,
      appliedRevision: input.appliedRevision,
      targetRevision: 0,
      status: 'not-configured',
      driftCount: 0,
      diffs: [],
      effectiveState: emptyEffective,
      ignoredLockedOverrides: [],
      generatedAt,
    }
  }

  const effective = resolveEffectiveDesiredState({
    manifest: input.manifest,
    node: input.node,
    localOverrides: input.localOverrides,
  })
  const lockedKeys = input.manifest.lockedKeys ?? []
  const diffs: MeshDesiredStateDiffEntry[] = []

  const domains: readonly ('core' | 'plugins' | 'runtimes')[] = ['core', 'plugins', 'runtimes']
  for (const domain of domains) {
    const currentLeaves = new Map<string, unknown>()
    const desiredLeaves = new Map<string, unknown>()
    flattenLeaves(input.currentState?.[domain] ?? {}, domain, currentLeaves)
    flattenLeaves(effective[domain], domain, desiredLeaves)

    const allPaths = [...new Set([...currentLeaves.keys(), ...desiredLeaves.keys()])].sort()
    for (const fullPath of allPaths) {
      const hasCurrent = currentLeaves.has(fullPath)
      const hasDesired = desiredLeaves.has(fullPath)
      const currentVal = currentLeaves.get(fullPath)
      const desiredVal = desiredLeaves.get(fullPath)
      const sourceLayer = effective.layerSources[fullPath] ?? 'zone'
      const locked = isPathLocked(fullPath, lockedKeys)

      if (!hasCurrent && hasDesired) {
        diffs.push({
          domain,
          path: fullPath,
          action: 'add',
          desiredValue: desiredVal,
          sourceLayer,
          ...(locked ? { locked: true } : {}),
        })
      } else if (hasCurrent && !hasDesired) {
        diffs.push({
          domain,
          path: fullPath,
          action: 'remove',
          currentValue: currentVal,
          sourceLayer,
          ...(locked ? { locked: true } : {}),
        })
      } else if (!valuesEqual(currentVal, desiredVal)) {
        diffs.push({
          domain,
          path: fullPath,
          action: 'update',
          currentValue: currentVal,
          desiredValue: desiredVal,
          sourceLayer,
          ...(locked ? { locked: true } : {}),
        })
      }
    }
  }

  for (const lockedPath of effective.ignoredLockedOverrides) {
    const domain = lockedPath.startsWith('plugins.')
      ? 'plugins'
      : lockedPath.startsWith('runtimes.')
      ? 'runtimes'
      : 'core'
    diffs.push({
      domain,
      path: lockedPath,
      action: 'locked',
      sourceLayer: 'local-override',
      locked: true,
      reason: 'overridden-by-controller-lock',
    })
  }

  for (const skipped of effective.skippedUnsupported) {
    diffs.push({
      domain: skipped.domain,
      path: `${skipped.domain}.${skipped.id}`,
      action: 'skipped-unsupported',
      sourceLayer: 'zone',
      reason: skipped.reason,
    })
  }

  const actionableDriftCount = diffs.filter(
    d => d.action === 'add' || d.action === 'update' || d.action === 'remove',
  ).length
  const status = actionableDriftCount > 0 || input.appliedRevision < input.manifest.revision
    ? 'drifted'
    : 'in-sync'

  return {
    zoneId: input.zoneId,
    meshId: input.meshId,
    currentRevision: input.manifest.revision,
    appliedRevision: input.appliedRevision,
    targetRevision: input.manifest.revision,
    status,
    driftCount: actionableDriftCount,
    diffs,
    effectiveState: effective,
    ignoredLockedOverrides: effective.ignoredLockedOverrides,
    generatedAt,
  }
}
