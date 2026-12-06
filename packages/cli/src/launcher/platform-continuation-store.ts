import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { acquireKernelOperationLock } from './kernel-operation-lock.js'
import {
  canonicalContinuationCategories,
  type CordisXContinuationHistoryCategoryV1,
  type CordisXPlatformContinuationModelRefV1,
  type CordisXPlatformContinuationModeV1,
  type CordisXPlatformContinuationSessionRefV1,
} from '../platform-continuation.js'

const STORE_VERSION = 1
const MAX_CHAIN_HOPS = 32
const SECRET_HEX_PATTERN = /^[0-9a-f]{64}$/u

export type PlatformContinuationOperationState = 'creating' | 'applied' | 'rejected' | 'unknown'

export interface PlatformContinuationRelationRecord {
  readonly operationId: string
  readonly logicalConversationId: string
  readonly revision: number
  readonly mode: CordisXPlatformContinuationModeV1
  readonly source: CordisXPlatformContinuationSessionRefV1
  readonly destination: CordisXPlatformContinuationSessionRefV1
  readonly historyCategories?: readonly [
    CordisXContinuationHistoryCategoryV1,
    ...CordisXContinuationHistoryCategoryV1[],
  ]
  readonly sourceVersion: string
  readonly actor: string
  readonly createdAt: string
}

export interface PlatformContinuationOperationRecord {
  readonly operationId: string
  readonly actor: string
  readonly requestFingerprint: string
  readonly requestedEffort?: string
  readonly source: CordisXPlatformContinuationSessionRefV1
  readonly target: CordisXPlatformContinuationModelRefV1
  readonly mode: CordisXPlatformContinuationModeV1
  readonly historyCategories?: readonly [
    CordisXContinuationHistoryCategoryV1,
    ...CordisXContinuationHistoryCategoryV1[],
  ]
  readonly disclosureDigest: string
  readonly logicalConversationId: string
  readonly expectedRevision: number
  readonly sourceVersion: string
  readonly sourceConfigFingerprint: string
  readonly state: PlatformContinuationOperationState
  readonly destination?: CordisXPlatformContinuationSessionRefV1
  readonly code?: string
  readonly updatedAt: string
}

export interface PlatformContinuationStoreState {
  readonly version: typeof STORE_VERSION
  readonly secret: string
  readonly revisions: Record<string, number>
  readonly relations: Record<string, PlatformContinuationRelationRecord>
  readonly operations: Record<string, PlatformContinuationOperationRecord>
}

export interface PlatformContinuationHistoryHop {
  readonly relation: PlatformContinuationRelationRecord
  readonly source: CordisXPlatformContinuationSessionRefV1
  readonly historyCategories: readonly [
    CordisXContinuationHistoryCategoryV1,
    ...CordisXContinuationHistoryCategoryV1[],
  ]
}

export function platformContinuationSessionKey(session: CordisXPlatformContinuationSessionRefV1): string {
  return `${encodeURIComponent(session.providerId)}/${encodeURIComponent(session.remoteSessionId)}`
}

export function samePlatformContinuationSession(
  left: CordisXPlatformContinuationSessionRefV1,
  right: CordisXPlatformContinuationSessionRefV1,
): boolean {
  return left.providerId === right.providerId && left.remoteSessionId === right.remoteSessionId
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseSessionRef(value: unknown): CordisXPlatformContinuationSessionRefV1 | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.providerId !== 'string' || !value.providerId) return undefined
  if (typeof value.remoteSessionId !== 'string' || !value.remoteSessionId) return undefined
  return { providerId: value.providerId, remoteSessionId: value.remoteSessionId }
}

function parseModelRef(value: unknown): CordisXPlatformContinuationModelRefV1 | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.providerId !== 'string' || !value.providerId) return undefined
  if (typeof value.modelId !== 'string' || !value.modelId) return undefined
  return { providerId: value.providerId, modelId: value.modelId }
}

function parseCategories(
  value: unknown,
): readonly [CordisXContinuationHistoryCategoryV1, ...CordisXContinuationHistoryCategoryV1[]] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return undefined
  return canonicalContinuationCategories(value as CordisXContinuationHistoryCategoryV1[])
}

function emptyState(secret = randomBytes(32).toString('hex')): PlatformContinuationStoreState {
  return {
    version: STORE_VERSION,
    secret,
    revisions: {},
    relations: {},
    operations: {},
  }
}

function parseState(raw: unknown): { readonly state: PlatformContinuationStoreState; readonly recovered: boolean } {
  if (!isRecord(raw) || raw.version !== STORE_VERSION) {
    throw new Error('PLATFORM_CONTINUATION_STORE_CORRUPT')
  }
  if (typeof raw.secret !== 'string' || !SECRET_HEX_PATTERN.test(raw.secret)) {
    throw new Error('PLATFORM_CONTINUATION_STORE_CORRUPT')
  }
  if (!isRecord(raw.revisions) || !isRecord(raw.relations) || !isRecord(raw.operations)) {
    throw new Error('PLATFORM_CONTINUATION_STORE_CORRUPT')
  }

  const revisions: Record<string, number> = {}
  for (const [id, revision] of Object.entries(raw.revisions)) {
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
      throw new Error('PLATFORM_CONTINUATION_STORE_CORRUPT')
    }
    revisions[id] = revision
  }

  const relations: Record<string, PlatformContinuationRelationRecord> = {}
  for (const [key, value] of Object.entries(raw.relations)) {
    if (!isRecord(value)) throw new Error('PLATFORM_CONTINUATION_STORE_CORRUPT')
    const source = parseSessionRef(value.source)
    const destination = parseSessionRef(value.destination)
    const mode = value.mode === 'linked' || value.mode === 'fork' ? value.mode : undefined
    const categories = value.historyCategories === undefined ? undefined : parseCategories(value.historyCategories)
    if (
      typeof value.operationId !== 'string' || !value.operationId
      || typeof value.logicalConversationId !== 'string' || !value.logicalConversationId
      || typeof value.revision !== 'number' || !Number.isInteger(value.revision) || value.revision < 1
      || !mode || !source || !destination
      || (mode === 'linked' && !categories)
      || typeof value.sourceVersion !== 'string' || !value.sourceVersion
      || typeof value.actor !== 'string' || !value.actor
      || typeof value.createdAt !== 'string' || !value.createdAt
    ) {
      throw new Error('PLATFORM_CONTINUATION_STORE_CORRUPT')
    }
    relations[key] = {
      operationId: value.operationId,
      logicalConversationId: value.logicalConversationId,
      revision: value.revision,
      mode,
      source,
      destination,
      ...(categories ? { historyCategories: categories } : {}),
      sourceVersion: value.sourceVersion,
      actor: value.actor,
      createdAt: value.createdAt,
    }
  }

  let recovered = false
  const operations: Record<string, PlatformContinuationOperationRecord> = {}
  for (const [key, value] of Object.entries(raw.operations)) {
    if (!isRecord(value)) throw new Error('PLATFORM_CONTINUATION_STORE_CORRUPT')
    const source = parseSessionRef(value.source)
    const target = parseModelRef(value.target)
    const destination = value.destination === undefined ? undefined : parseSessionRef(value.destination)
    const mode = value.mode === 'linked' || value.mode === 'fork' ? value.mode : undefined
    const categories = value.historyCategories === undefined ? undefined : parseCategories(value.historyCategories)
    const rawState = value.state
    if (
      typeof value.operationId !== 'string' || value.operationId !== key
      || typeof value.actor !== 'string' || !value.actor
      || typeof value.requestFingerprint !== 'string' || !value.requestFingerprint
      || (value.requestedEffort !== undefined
        && (typeof value.requestedEffort !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(value.requestedEffort)))
      || !source || !target || !mode
      || (mode === 'linked' && !categories)
      || typeof value.disclosureDigest !== 'string' || !value.disclosureDigest
      || typeof value.logicalConversationId !== 'string' || !value.logicalConversationId
      || typeof value.expectedRevision !== 'number' || !Number.isInteger(value.expectedRevision)
      || value.expectedRevision < 0
      || typeof value.sourceVersion !== 'string' || !value.sourceVersion
      || typeof value.sourceConfigFingerprint !== 'string' || !value.sourceConfigFingerprint
      || (rawState !== 'creating' && rawState !== 'applied' && rawState !== 'rejected' && rawState !== 'unknown')
      || (value.destination !== undefined && !destination)
      || (value.code !== undefined && typeof value.code !== 'string')
      || typeof value.updatedAt !== 'string' || !value.updatedAt
    ) {
      throw new Error('PLATFORM_CONTINUATION_STORE_CORRUPT')
    }
    // Recovery invariant: an interrupted pre-commit creation never retries automatically.
    const state: PlatformContinuationOperationState = rawState === 'creating' ? 'unknown' : rawState
    if (rawState === 'creating') recovered = true
    operations[key] = {
      operationId: value.operationId,
      actor: value.actor,
      requestFingerprint: value.requestFingerprint,
      ...(typeof value.requestedEffort === 'string' ? { requestedEffort: value.requestedEffort } : {}),
      source,
      target,
      mode,
      ...(categories ? { historyCategories: categories } : {}),
      disclosureDigest: value.disclosureDigest,
      logicalConversationId: value.logicalConversationId,
      expectedRevision: value.expectedRevision,
      sourceVersion: value.sourceVersion,
      sourceConfigFingerprint: value.sourceConfigFingerprint,
      state,
      ...(destination ? { destination } : {}),
      ...(typeof value.code === 'string' ? { code: value.code } : {}),
      updatedAt: value.updatedAt,
    }
  }

  return {
    state: {
      version: STORE_VERSION,
      secret: raw.secret,
      revisions,
      relations,
      operations,
    },
    recovered,
  }
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  const fd = await open(tempPath, 'wx', 0o600)
  try {
    try {
      await fd.writeFile(JSON.stringify(payload, null, 2), 'utf8')
      await fd.sync()
    } finally {
      await fd.close()
    }
    await rename(tempPath, filePath)
    const parent = await open(dir, 'r')
    try {
      await parent.sync()
    } finally {
      await parent.close()
    }
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

/**
 * Durable single-host store for Platform continuation intents, relations, and Host-private
 * disclosure HMAC keying material. Serializes mutations in-process and recovers interrupted
 * `creating` intents to `unknown` on startup.
 */
export class PlatformContinuationStore {
  private loaded: PlatformContinuationStoreState | undefined
  private durabilityUncertain = false
  private queue: Promise<unknown> = Promise.resolve()
  private closing: Promise<void> | undefined
  private closed = false

  private constructor(private readonly filePath: string, private readonly unlock: () => Promise<void>) {}

  /** Keep exactly one owner of the journal until all queued mutations finish. */
  static async open(filePath: string): Promise<PlatformContinuationStore> {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const unlock = await acquireKernelOperationLock(`${filePath}.mutex`)
    const store = new PlatformContinuationStore(filePath, unlock)
    try {
      await store.load()
      return store
    } catch (error) {
      await unlock()
      throw error
    }
  }

  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = (async () => {
        await this.queue
        this.closed = true
        await this.unlock()
      })()
    }
    await this.closing
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closing || this.closed) throw new Error('PLATFORM_CONTINUATION_STORE_CLOSED')
    const next = this.queue.then(fn, fn)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  async load(): Promise<PlatformContinuationStoreState> {
    if (this.closed) throw new Error('PLATFORM_CONTINUATION_STORE_CLOSED')
    if (this.durabilityUncertain) throw new Error('PLATFORM_CONTINUATION_STORE_DURABILITY_UNCERTAIN')
    if (this.loaded) return this.loaded
    let rawText: string
    try {
      rawText = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const fresh = emptyState()
        await atomicWriteJson(this.filePath, fresh)
        this.loaded = fresh
        return fresh
      }
      throw error
    }
    const parsed = parseState(JSON.parse(rawText) as unknown)
    if (parsed.recovered) {
      await atomicWriteJson(this.filePath, parsed.state)
    }
    this.loaded = parsed.state
    return parsed.state
  }

  async save(state: PlatformContinuationStoreState): Promise<void> {
    if (this.closed) throw new Error('PLATFORM_CONTINUATION_STORE_CLOSED')
    if (this.durabilityUncertain) throw new Error('PLATFORM_CONTINUATION_STORE_DURABILITY_UNCERTAIN')
    try {
      await atomicWriteJson(this.filePath, state)
      this.loaded = state
    } catch (error) {
      // A rename may already be visible when synchronizing its directory fails.
      this.durabilityUncertain = true
      throw error
    }
  }

  logicalConversationFor(
    state: PlatformContinuationStoreState,
    session: CordisXPlatformContinuationSessionRefV1,
  ): { readonly logicalConversationId: string; readonly expectedRevision: number } {
    const relation = state.relations[platformContinuationSessionKey(session)]
    const logicalConversationId = relation
      ? relation.logicalConversationId
      : `logical:${platformContinuationSessionKey(session)}`
    const expectedRevision = state.revisions[logicalConversationId] ?? 0
    return { logicalConversationId, expectedRevision }
  }

  relationFor(
    state: PlatformContinuationStoreState,
    session: CordisXPlatformContinuationSessionRefV1,
  ): PlatformContinuationRelationRecord | undefined {
    return state.relations[platformContinuationSessionKey(session)]
  }

  hasInFlightOrUncertainForSource(
    state: PlatformContinuationStoreState,
    source: CordisXPlatformContinuationSessionRefV1,
    ignoreOperationId?: string,
  ): boolean {
    return Object.values(state.operations).some((operation) =>
      operation.operationId !== ignoreOperationId
      && (operation.state === 'creating' || operation.state === 'unknown')
      && samePlatformContinuationSession(operation.source, source)
    )
  }

  /**
   * Resolves the confirmed `linked` ancestry chain from newest parent to oldest ancestor,
   * intersecting authorized history categories across every hop so downstream sessions never
   * widen access beyond what an upstream continuation authorized.
   */
  linkedHistoryChainFor(
    state: PlatformContinuationStoreState,
    session: CordisXPlatformContinuationSessionRefV1,
  ): readonly PlatformContinuationHistoryHop[] {
    const hops: PlatformContinuationHistoryHop[] = []
    const visited = new Set<string>([platformContinuationSessionKey(session)])
    let current = session
    let allowed: Set<CordisXContinuationHistoryCategoryV1> | undefined

    for (let depth = 0; depth < MAX_CHAIN_HOPS; depth++) {
      const relation = state.relations[platformContinuationSessionKey(current)]
      if (!relation || relation.mode !== 'linked' || !relation.historyCategories) break
      const operation = state.operations[relation.operationId]
      if (
        !operation || operation.state !== 'applied' || operation.mode !== 'linked' || !operation.destination
        || !samePlatformContinuationSession(operation.source, relation.source)
        || !samePlatformContinuationSession(operation.destination, current)
        || !samePlatformContinuationSession(relation.destination, current)
        || operation.target.providerId !== current.providerId || relation.actor !== operation.actor
        || relation.sourceVersion !== operation.sourceVersion
        || relation.logicalConversationId !== operation.logicalConversationId
        || relation.revision !== operation.expectedRevision + 1
        || !relation.historyCategories.every(category => operation.historyCategories?.includes(category))
      ) break
      const parentKey = platformContinuationSessionKey(relation.source)
      if (visited.has(parentKey)) break
      visited.add(parentKey)

      if (!allowed) {
        allowed = new Set(relation.historyCategories)
      } else {
        const nextAllowed = new Set<CordisXContinuationHistoryCategoryV1>()
        for (const category of relation.historyCategories) {
          if (allowed.has(category)) nextAllowed.add(category)
        }
        allowed = nextAllowed
      }

      const intersected = canonicalContinuationCategories([...allowed])
      if (!intersected) break
      hops.push({
        relation,
        source: relation.source,
        historyCategories: intersected,
      })
      current = relation.source
    }

    return hops
  }
}
