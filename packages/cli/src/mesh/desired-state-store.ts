import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  computeDesiredStatePlan,
  verifyDesiredStateManifest,
  type VerifyDesiredStateManifestOptions,
} from './desired-state-engine.js'
import {
  findForbiddenDesiredStatePath,
  type MeshDesiredStateApplyResult,
  type MeshDesiredStatePlan,
  type MeshDesiredStateRollbackSnapshot,
  type MeshDesiredStateZoneStatus,
  type MeshEffectiveDesiredState,
  type MeshNodeLocalOverrides,
  type MeshSignedDesiredStateManifest,
} from './desired-state-types.js'
import { isValidMeshZoneId, MESH_DEFAULT_ZONE_ID, type MeshNodeDescriptor, type MeshZoneId } from './protocol-v1.js'

interface DesiredStateDbDocument {
  readonly version: 1
  readonly zoneId: MeshZoneId
  readonly meshId?: string
  readonly latestManifest: MeshSignedDesiredStateManifest | null
  readonly appliedRevision: number
  readonly appliedState: MeshEffectiveDesiredState | null
  readonly lastAppliedAt?: string
  readonly history: readonly {
    readonly revision: number
    readonly contentHash: string
    readonly signerNodeId: string
    readonly publishedAtMs: number
  }[]
}

function zoneDirectorySegment(zoneId: MeshZoneId): string {
  return process.platform === 'win32' ? zoneId.replace(/:/gu, '_') : zoneId
}

async function writeAtomic0600(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => undefined)
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, content, { mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, filePath)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

function countOverrideEntries(overrides: MeshNodeLocalOverrides | undefined): number {
  if (!overrides) return 0
  let count = 0
  if (overrides.core) count += Object.keys(overrides.core).length
  if (overrides.plugins) count += Object.keys(overrides.plugins).length
  if (overrides.runtimes) count += Object.keys(overrides.runtimes).length
  return count
}

/**
 * Atomic 0600 store for machine-local Layer 4 overrides (`<CORDISX_HOME>/mesh/local-overrides.json`).
 * Strictly local-only: never replicated across peers or zones.
 */
export class MeshLocalOverridesStore {
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(readonly homeDir: string) {
    this.filePath = path.join(homeDir, 'mesh', 'local-overrides.json')
  }

  private serialized<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(op, op)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  async load(): Promise<MeshNodeLocalOverrides> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as MeshNodeLocalOverrides
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {}
      throw error
    }
  }

  async save(overrides: MeshNodeLocalOverrides): Promise<MeshNodeLocalOverrides> {
    for (const section of ['core', 'plugins', 'runtimes'] as const) {
      if (overrides[section] !== undefined) {
        const forbidden = findForbiddenDesiredStatePath(overrides[section], section)
        if (forbidden) {
          throw new Error(`Forbidden secret or local-only path in overrides: ${forbidden}`)
        }
      }
    }
    return await this.serialized(async () => {
      const doc: MeshNodeLocalOverrides = {
        ...(overrides.core ? { core: overrides.core } : {}),
        ...(overrides.plugins ? { plugins: overrides.plugins } : {}),
        ...(overrides.runtimes ? { runtimes: overrides.runtimes } : {}),
        updatedAt: new Date().toISOString(),
      }
      await writeAtomic0600(this.filePath, `${JSON.stringify(doc, null, 2)}\n`)
      return doc
    })
  }
}

/**
 * Zone-isolated desired-state persistence & atomic apply/rollback engine:
 *   `<CORDISX_HOME>/mesh/desired-state.db.json` (legacy default zone)
 *   `<CORDISX_HOME>/mesh/zones/<zoneId>/desired-state.db.json` (named zones)
 *   `<CORDISX_HOME>/mesh/[zones/<zoneId>/]desired-state-rollback.json`
 */
export class MeshDesiredStateStore {
  readonly zoneId: MeshZoneId
  readonly storageDir: string
  readonly dbPath: string
  readonly rollbackPath: string
  private writeQueue: Promise<void> = Promise.resolve()
  private loaded = false
  private doc: DesiredStateDbDocument

  constructor(
    readonly homeDir: string,
    options: { readonly zoneId?: MeshZoneId; readonly isLegacyDefault?: boolean } = {},
  ) {
    const zoneId = options.zoneId ?? MESH_DEFAULT_ZONE_ID
    if (!isValidMeshZoneId(zoneId)) {
      throw new Error(`Invalid zoneId "${String(zoneId)}"`)
    }
    this.zoneId = zoneId
    const meshDir = path.join(homeDir, 'mesh')
    this.storageDir = options.isLegacyDefault
      ? meshDir
      : path.join(meshDir, 'zones', zoneDirectorySegment(zoneId))
    this.dbPath = path.join(this.storageDir, 'desired-state.db.json')
    this.rollbackPath = path.join(this.storageDir, 'desired-state-rollback.json')
    this.doc = {
      version: 1,
      zoneId,
      latestManifest: null,
      appliedRevision: 0,
      appliedState: null,
      history: [],
    }
  }

  private serialized<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(op, op)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    try {
      const raw = await readFile(this.dbPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<DesiredStateDbDocument>
      if (parsed && parsed.version === 1 && parsed.zoneId === this.zoneId) {
        this.doc = {
          version: 1,
          zoneId: this.zoneId,
          ...(parsed.meshId ? { meshId: parsed.meshId } : {}),
          latestManifest: parsed.latestManifest ?? null,
          appliedRevision: typeof parsed.appliedRevision === 'number' ? parsed.appliedRevision : 0,
          appliedState: parsed.appliedState ?? null,
          ...(parsed.lastAppliedAt ? { lastAppliedAt: parsed.lastAppliedAt } : {}),
          history: Array.isArray(parsed.history) ? parsed.history : [],
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
    this.loaded = true
  }

  private async persist(): Promise<void> {
    await writeAtomic0600(this.dbPath, `${JSON.stringify(this.doc, null, 2)}\n`)
  }

  async getLatestManifest(): Promise<MeshSignedDesiredStateManifest | null> {
    await this.ensureLoaded()
    return this.doc.latestManifest
  }

  async getAppliedState(): Promise<MeshEffectiveDesiredState | null> {
    await this.ensureLoaded()
    return this.doc.appliedState
  }

  async getRollbackSnapshot(): Promise<MeshDesiredStateRollbackSnapshot | null> {
    try {
      const raw = await readFile(this.rollbackPath, 'utf8')
      const parsed = JSON.parse(raw) as MeshDesiredStateRollbackSnapshot
      if (parsed && typeof parsed.snapshotId === 'string' && parsed.zoneId === this.zoneId) {
        return parsed
      }
      return null
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    }
  }

  /**
   * Verify and accept a signed desired-state manifest into this zone store.
   * Rejects tampered signatures, cross-zone manifests, and stale/conflicting revisions fail-closed.
   */
  async acceptManifest(
    manifestInput: unknown,
    verifyOptions: Omit<VerifyDesiredStateManifestOptions, 'expectedZoneId' | 'currentRevision' | 'currentContentHash'>,
  ): Promise<
    | { readonly ok: true; readonly manifest: MeshSignedDesiredStateManifest; readonly idempotent: boolean }
    | { readonly ok: false; readonly reason: string; readonly status: 400 | 401 | 403 | 409 }
  > {
    return await this.serialized(async () => {
      await this.ensureLoaded()
      const currentRev = this.doc.latestManifest?.revision ?? 0
      const currentHash = this.doc.latestManifest?.contentHash
      const verified = verifyDesiredStateManifest(manifestInput, {
        ...verifyOptions,
        expectedZoneId: this.zoneId,
        currentRevision: currentRev,
        ...(currentHash ? { currentContentHash: currentHash } : {}),
      })
      if (!verified.ok) return verified
      if (verified.idempotent) return verified

      const historyEntry = {
        revision: verified.manifest.revision,
        contentHash: verified.manifest.contentHash,
        signerNodeId: verified.manifest.signerNodeId,
        publishedAtMs: verified.manifest.publishedAtMs,
      }
      this.doc = {
        ...this.doc,
        meshId: verified.manifest.meshId,
        latestManifest: verified.manifest,
        history: [...this.doc.history.slice(-31), historyEntry],
      }
      await this.persist()
      return verified
    })
  }

  /** Dry-run diff / drift calculator: never mutates disk or applied state. */
  async plan(input: {
    readonly meshId: string
    readonly node: Pick<MeshNodeDescriptor, 'nodeId' | 'groups' | 'capabilities'>
    readonly localOverrides?: MeshNodeLocalOverrides | undefined
    readonly nowMs?: number
  }): Promise<MeshDesiredStatePlan> {
    await this.ensureLoaded()
    return computeDesiredStatePlan({
      zoneId: this.zoneId,
      meshId: this.doc.meshId ?? input.meshId,
      manifest: this.doc.latestManifest,
      appliedRevision: this.doc.appliedRevision,
      currentState: this.doc.appliedState,
      node: input.node,
      localOverrides: input.localOverrides,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    })
  }

  /**
   * Atomically apply the latest verified desired-state manifest for this zone.
   * Persists a pre-apply rollback snapshot first and restores it if the apply hook throws.
   */
  async apply(input: {
    readonly meshId: string
    readonly node: Pick<MeshNodeDescriptor, 'nodeId' | 'groups' | 'capabilities'>
    readonly localOverrides?: MeshNodeLocalOverrides | undefined
    readonly nowMs?: number
    readonly onCommitEffectiveState?: (
      effectiveState: MeshEffectiveDesiredState,
      plan: MeshDesiredStatePlan,
    ) => Promise<void> | void
  }): Promise<MeshDesiredStateApplyResult> {
    return await this.serialized(async () => {
      await this.ensureLoaded()
      const manifest = this.doc.latestManifest
      if (!manifest) {
        throw new Error(`No signed desired-state manifest available for zone "${this.zoneId}"`)
      }
      const nowMs = input.nowMs ?? Date.now()
      const plan = computeDesiredStatePlan({
        zoneId: this.zoneId,
        meshId: this.doc.meshId ?? input.meshId,
        manifest,
        appliedRevision: this.doc.appliedRevision,
        currentState: this.doc.appliedState,
        node: input.node,
        localOverrides: input.localOverrides,
        nowMs,
      })

      const previousDoc = this.doc
      const snapshot: MeshDesiredStateRollbackSnapshot = {
        snapshotId: `rb_${randomBytes(8).toString('hex')}`,
        zoneId: this.zoneId,
        previousAppliedRevision: previousDoc.appliedRevision,
        previousEffectiveState: previousDoc.appliedState,
        createdAt: new Date(nowMs).toISOString(),
      }
      await writeAtomic0600(this.rollbackPath, `${JSON.stringify(snapshot, null, 2)}\n`)

      try {
        await input.onCommitEffectiveState?.(plan.effectiveState, plan)
        const appliedAt = new Date(nowMs).toISOString()
        this.doc = {
          ...this.doc,
          appliedRevision: manifest.revision,
          appliedState: plan.effectiveState,
          lastAppliedAt: appliedAt,
        }
        await this.persist()
        return {
          ok: true,
          zoneId: this.zoneId,
          appliedRevision: manifest.revision,
          appliedChanges: plan.driftCount,
          rollbackSnapshotId: snapshot.snapshotId,
          appliedAt,
          effectiveState: plan.effectiveState,
        }
      } catch (error) {
        this.doc = previousDoc
        await this.persist().catch(() => undefined)
        throw error
      }
    })
  }

  /** Roll back applied desired state to the last captured pre-apply snapshot. */
  async rollback(nowMs?: number): Promise<{
    readonly ok: true
    readonly zoneId: MeshZoneId
    readonly restoredRevision: number
    readonly snapshotId: string
  }> {
    return await this.serialized(async () => {
      await this.ensureLoaded()
      const snapshot = await this.getRollbackSnapshot()
      if (!snapshot) {
        throw new Error(`No rollback snapshot available for zone "${this.zoneId}"`)
      }
      this.doc = {
        ...this.doc,
        appliedRevision: snapshot.previousAppliedRevision,
        appliedState: snapshot.previousEffectiveState,
        lastAppliedAt: new Date(nowMs ?? Date.now()).toISOString(),
      }
      await this.persist()
      return {
        ok: true,
        zoneId: this.zoneId,
        restoredRevision: snapshot.previousAppliedRevision,
        snapshotId: snapshot.snapshotId,
      }
    })
  }

  async getStatus(input: {
    readonly meshId: string
    readonly node: Pick<MeshNodeDescriptor, 'nodeId' | 'groups' | 'capabilities'>
    readonly localOverrides?: MeshNodeLocalOverrides | undefined
    readonly nowMs?: number
  }): Promise<MeshDesiredStateZoneStatus> {
    await this.ensureLoaded()
    const [plan, rollback] = await Promise.all([
      this.plan(input),
      this.getRollbackSnapshot(),
    ])
    const manifest = this.doc.latestManifest
    return {
      zoneId: this.zoneId,
      meshId: this.doc.meshId ?? input.meshId,
      latestRevision: manifest?.revision ?? 0,
      appliedRevision: this.doc.appliedRevision,
      ...(manifest ? { signerNodeId: manifest.signerNodeId } : {}),
      ...(manifest?.signerRole ? { signerRole: manifest.signerRole } : {}),
      ...(manifest ? { publishedAtMs: manifest.publishedAtMs } : {}),
      ...(manifest ? { contentHash: manifest.contentHash } : {}),
      status: plan.status,
      driftCount: plan.driftCount,
      lockedKeys: manifest?.lockedKeys ? [...manifest.lockedKeys] : [],
      hasRollbackSnapshot: rollback !== null,
      localOverridesCount: countOverrideEntries(input.localOverrides),
      ...(this.doc.lastAppliedAt ? { lastAppliedAt: this.doc.lastAppliedAt } : {}),
    }
  }
}
