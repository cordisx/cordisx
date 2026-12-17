import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canonicalJson,
  type GeneratedMeshKeypair,
  generateMeshId,
  generateMeshKeypair,
  importMeshPrivateKeyJwk,
  type MeshEd25519JwkPrivate,
  MeshHlcClock,
  sha256Hex,
} from './crypto.js'
import {
  isValidMeshId,
  isValidMeshNodeDescriptor,
  isValidMeshNodeId,
  isValidMeshZoneId,
  MESH_DEFAULT_ZONE_ID,
  MESH_SCHEMA_VERSION,
  type MeshArch,
  type MeshEndpoint,
  type MeshInstalledRuntime,
  type MeshNodeCapabilities,
  type MeshNodeDescriptor,
  type MeshNodeHealth,
  type MeshOs,
  type MeshTransport,
  type MeshZoneId,
} from './protocol-v1.js'

const GROUP_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u

let cachedDefaultCordisxVersion: string | undefined

export function resolveDefaultCordisxVersion(): string {
  if (cachedDefaultCordisxVersion) return cachedDefaultCordisxVersion
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url))
    while (true) {
      const pkgPath = path.join(dir, 'package.json')
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown; version?: unknown }
        if (parsed.name === 'cordisx' && typeof parsed.version === 'string' && parsed.version.trim()) {
          cachedDefaultCordisxVersion = parsed.version.trim()
          return cachedDefaultCordisxVersion
        }
      } catch {
        // Keep walking up until the owning cordisx package manifest is found.
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // Fall through to safe version placeholder.
  }
  cachedDefaultCordisxVersion = '0.0.0'
  return cachedDefaultCordisxVersion
}

interface StoredIdentityKeyDocument {
  readonly version: 1
  readonly kty: 'OKP'
  readonly crv: 'Ed25519'
  readonly x: string
  readonly d: string
  readonly createdAt: string
}

export interface StoredMeshZoneMembership {
  readonly zoneId: MeshZoneId
  readonly meshId: string
  readonly displayName?: string
}

export interface StoredMeshNodeMetadata {
  readonly schemaVersion: 'mesh/v1'
  readonly meshId: string
  readonly nodeId: string
  readonly displayName: string
  readonly publicKey: string
  readonly groups: readonly string[]
  readonly tags: Readonly<Record<string, string>>
  readonly zoneIds: readonly MeshZoneId[]
  readonly zones: Readonly<Record<string, StoredMeshZoneMembership>>
  readonly createdAt: string
  readonly updatedAt: string
}

export interface LoadedMeshIdentity {
  readonly meshId: string
  readonly nodeId: string
  readonly displayName: string
  readonly publicKey: string
  readonly groups: readonly string[]
  readonly tags: Readonly<Record<string, string>>
  readonly zoneIds: readonly MeshZoneId[]
  readonly zones: Readonly<Record<string, StoredMeshZoneMembership>>
  readonly keypair: GeneratedMeshKeypair
  readonly createdAt: string
  readonly updatedAt: string
}

export interface MeshInitOptions {
  readonly meshId?: string
  readonly displayName?: string
  readonly groups?: readonly string[]
  readonly tags?: Readonly<Record<string, string>>
  readonly zoneId?: MeshZoneId
  readonly zoneDisplayName?: string
}

export function normalizeMeshGroups(groups: readonly string[] | undefined): readonly string[] {
  if (!groups || groups.length === 0) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of groups) {
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed) continue
    if (!GROUP_NAME_RE.test(trimmed)) {
      throw new Error(`Invalid Mesh group name "${raw}" (must match [a-z0-9][a-z0-9._-]{0,63})`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

export function normalizeMeshDisplayName(displayName: string | undefined, fallback?: string): string {
  const candidate = (displayName ?? fallback ?? os.hostname() ?? 'cordisx-node').trim()
  const sanitized = candidate.replace(/[\u0000-\u001f\u007f]/gu, '').slice(0, 128).trim()
  return sanitized || 'cordisx-node'
}

export function detectLocalMeshCapabilities(options: {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly hasDesktopUi?: boolean
  readonly installedRuntimes?: readonly MeshInstalledRuntime[]
  readonly supportedTransports?: readonly MeshTransport[]
  readonly env?: NodeJS.ProcessEnv
} = {}): MeshNodeCapabilities {
  const rawPlatform = options.platform ?? process.platform
  const meshOs: MeshOs = rawPlatform === 'darwin'
    ? 'darwin'
    : rawPlatform === 'win32'
    ? 'win32'
    : 'linux'
  const rawArch = options.arch ?? process.arch
  const meshArch: MeshArch = rawArch === 'arm64' ? 'arm64' : 'x64'
  const env = options.env ?? process.env
  const hasDesktopUi = options.hasDesktopUi
    ?? (meshOs === 'darwin' || meshOs === 'win32' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY))
  const supportedTransports: readonly MeshTransport[] = options.supportedTransports?.length
    ? [...options.supportedTransports]
    : ['https', 'lan-http', 'tailscale']
  return {
    os: meshOs,
    arch: meshArch,
    hasDesktopUi,
    installedRuntimes: options.installedRuntimes ? [...options.installedRuntimes] : [],
    supportedTransports,
  }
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

/**
 * Manages `<CORDISX_HOME>/mesh/identity.key` (0600 local-only Ed25519 private key)
 * and `<CORDISX_HOME>/mesh/node.json` (0600 local node metadata).
 */
export class MeshIdentityStore {
  readonly meshDir: string
  readonly keyPath: string
  readonly nodePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(readonly homeDir: string) {
    this.meshDir = path.join(homeDir, 'mesh')
    this.keyPath = path.join(this.meshDir, 'identity.key')
    this.nodePath = path.join(this.meshDir, 'node.json')
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  async isInitialized(): Promise<boolean> {
    try {
      const [keyStat, nodeStat] = await Promise.all([stat(this.keyPath), stat(this.nodePath)])
      return keyStat.isFile() && nodeStat.isFile()
    } catch {
      return false
    }
  }

  private async loadOrCreateKeypair(nowIso: string): Promise<GeneratedMeshKeypair> {
    try {
      const raw = await readFile(this.keyPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredIdentityKeyDocument>
      if (
        parsed.version !== 1
        || parsed.kty !== 'OKP'
        || parsed.crv !== 'Ed25519'
        || typeof parsed.x !== 'string'
        || typeof parsed.d !== 'string'
      ) {
        throw new Error('Corrupted Mesh identity.key format')
      }
      return importMeshPrivateKeyJwk({
        kty: 'OKP',
        crv: 'Ed25519',
        x: parsed.x,
        d: parsed.d,
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error
      }
    }

    const generated = generateMeshKeypair()
    const doc: StoredIdentityKeyDocument = {
      version: 1,
      kty: 'OKP',
      crv: 'Ed25519',
      x: generated.jwk.x,
      d: generated.jwk.d,
      createdAt: nowIso,
    }
    await writeAtomic0600(this.keyPath, `${JSON.stringify(doc, null, 2)}\n`)
    return generated
  }

  private async readNodeMetadata(): Promise<StoredMeshNodeMetadata | undefined> {
    try {
      const raw = await readFile(this.nodePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredMeshNodeMetadata>
      if (
        parsed.schemaVersion !== MESH_SCHEMA_VERSION
        || !isValidMeshId(parsed.meshId)
        || !isValidMeshNodeId(parsed.nodeId)
        || typeof parsed.displayName !== 'string'
        || typeof parsed.publicKey !== 'string'
        || !Array.isArray(parsed.groups)
      ) {
        throw new Error('Invalid Mesh node.json document')
      }
      const tags: Record<string, string> = {}
      if (parsed.tags && typeof parsed.tags === 'object' && !Array.isArray(parsed.tags)) {
        for (const [k, v] of Object.entries(parsed.tags)) {
          if (typeof v === 'string' && v.length <= 256) tags[k] = v
        }
      }
      const zones: Record<string, StoredMeshZoneMembership> = {}
      const zoneIds: MeshZoneId[] = []
      const seenZones = new Set<string>()
      if (parsed.zones && typeof parsed.zones === 'object' && !Array.isArray(parsed.zones)) {
        for (const [key, entry] of Object.entries(parsed.zones)) {
          if (
            entry
            && isValidMeshZoneId(key)
            && entry.zoneId === key
            && isValidMeshId(entry.meshId)
          ) {
            zones[key] = {
              zoneId: key,
              meshId: entry.meshId,
              ...(typeof entry.displayName === 'string' && entry.displayName.trim()
                ? { displayName: entry.displayName.trim() }
                : {}),
            }
            if (!seenZones.has(key)) {
              seenZones.add(key)
              zoneIds.push(key)
            }
          }
        }
      }
      if (Array.isArray(parsed.zoneIds)) {
        for (const z of parsed.zoneIds) {
          if (isValidMeshZoneId(z) && !seenZones.has(z)) {
            seenZones.add(z)
            zoneIds.push(z)
            if (!zones[z]) {
              zones[z] = { zoneId: z, meshId: parsed.meshId }
            }
          }
        }
      }
      if (zoneIds.length === 0) {
        zoneIds.push(MESH_DEFAULT_ZONE_ID)
        zones[MESH_DEFAULT_ZONE_ID] = { zoneId: MESH_DEFAULT_ZONE_ID, meshId: parsed.meshId }
      }
      return {
        schemaVersion: MESH_SCHEMA_VERSION,
        meshId: parsed.meshId,
        nodeId: parsed.nodeId,
        displayName: normalizeMeshDisplayName(parsed.displayName),
        publicKey: parsed.publicKey,
        groups: normalizeMeshGroups(parsed.groups),
        tags,
        zoneIds,
        zones,
        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
      throw error
    }
  }

  async load(): Promise<LoadedMeshIdentity | undefined> {
    return await this.serialized(async () => {
      let jwkDoc: Partial<StoredIdentityKeyDocument>
      try {
        jwkDoc = JSON.parse(await readFile(this.keyPath, 'utf8')) as Partial<StoredIdentityKeyDocument>
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
        throw error
      }
      const meta = await this.readNodeMetadata()
      if (!meta) return undefined
      const keypair = importMeshPrivateKeyJwk(jwkDoc as MeshEd25519JwkPrivate)
      if (meta.nodeId !== keypair.nodeId || meta.publicKey !== keypair.publicKey) {
        throw new Error(
          `Mesh node.json identity mismatch (expected ${keypair.nodeId}, found ${meta.nodeId})`,
        )
      }
      return {
        meshId: meta.meshId,
        nodeId: keypair.nodeId,
        displayName: meta.displayName,
        publicKey: keypair.publicKey,
        groups: meta.groups,
        tags: meta.tags,
        zoneIds: meta.zoneIds,
        zones: meta.zones,
        keypair,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
      }
    })
  }

  async init(options: MeshInitOptions = {}): Promise<LoadedMeshIdentity> {
    return await this.serialized(async () => {
      const nowIso = new Date().toISOString()
      const keypair = await this.loadOrCreateKeypair(nowIso)
      const existing = await this.readNodeMetadata()
      if (existing && (existing.nodeId !== keypair.nodeId || existing.publicKey !== keypair.publicKey)) {
        throw new Error('Existing node.json does not match identity.key')
      }
      if (options.zoneId !== undefined && !isValidMeshZoneId(options.zoneId)) {
        throw new Error(`Invalid zoneId "${String(options.zoneId)}"`)
      }
      const zones: Record<string, StoredMeshZoneMembership> = { ...(existing?.zones ?? {}) }
      const zoneIds: MeshZoneId[] = [...(existing?.zoneIds ?? [])]
      let primaryMeshId: string

      if (options.zoneId) {
        const existingZone = zones[options.zoneId]
        const zoneMeshId = options.meshId ?? existingZone?.meshId ?? generateMeshId()
        if (!isValidMeshId(zoneMeshId)) {
          throw new Error(`Invalid meshId "${zoneMeshId}"`)
        }
        zones[options.zoneId] = {
          zoneId: options.zoneId,
          meshId: zoneMeshId,
          ...(options.zoneDisplayName !== undefined
            ? { displayName: options.zoneDisplayName }
            : existingZone?.displayName
            ? { displayName: existingZone.displayName }
            : {}),
        }
        if (!zoneIds.includes(options.zoneId)) {
          zoneIds.push(options.zoneId)
        }
        primaryMeshId = existing?.meshId ?? zoneMeshId
      } else {
        primaryMeshId = options.meshId ?? existing?.meshId ?? generateMeshId()
        if (!isValidMeshId(primaryMeshId)) {
          throw new Error(`Invalid meshId "${primaryMeshId}"`)
        }
        if (zoneIds.length === 0) {
          zoneIds.push(MESH_DEFAULT_ZONE_ID)
          zones[MESH_DEFAULT_ZONE_ID] = { zoneId: MESH_DEFAULT_ZONE_ID, meshId: primaryMeshId }
        } else if (options.meshId && zones[MESH_DEFAULT_ZONE_ID]) {
          zones[MESH_DEFAULT_ZONE_ID] = {
            ...zones[MESH_DEFAULT_ZONE_ID]!,
            meshId: primaryMeshId,
          }
        }
      }

      const displayName = normalizeMeshDisplayName(options.displayName, existing?.displayName)
      const groups = options.groups !== undefined
        ? normalizeMeshGroups(options.groups)
        : (existing?.groups ?? [])
      const tags: Record<string, string> = options.tags !== undefined
        ? { ...options.tags }
        : { ...(existing?.tags ?? {}) }
      const doc: StoredMeshNodeMetadata = {
        schemaVersion: MESH_SCHEMA_VERSION,
        meshId: primaryMeshId,
        nodeId: keypair.nodeId,
        displayName,
        publicKey: keypair.publicKey,
        groups,
        tags,
        zoneIds,
        zones,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      }
      await writeAtomic0600(this.nodePath, `${JSON.stringify(doc, null, 2)}\n`)
      return {
        meshId: doc.meshId,
        nodeId: doc.nodeId,
        displayName: doc.displayName,
        publicKey: doc.publicKey,
        groups: doc.groups,
        tags: doc.tags,
        zoneIds: doc.zoneIds,
        zones: doc.zones,
        keypair,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      }
    })
  }

  async updateMetadata(patch: MeshInitOptions): Promise<LoadedMeshIdentity> {
    return await this.init(patch)
  }
}

export function buildMeshNodeDescriptor(input: {
  readonly identity: Pick<LoadedMeshIdentity, 'meshId' | 'nodeId' | 'displayName' | 'publicKey' | 'groups' | 'tags'>
  readonly meshIdOverride?: string
  readonly zoneId?: MeshZoneId
  readonly zoneIds?: readonly MeshZoneId[]
  readonly cordisxVersion?: string
  readonly capabilities?: MeshNodeCapabilities
  readonly endpoints?: readonly MeshEndpoint[]
  readonly activeSessionCount?: number
  readonly health?: MeshNodeHealth
  readonly observedStateHash?: string
  readonly lastSeenHlc?: string
  readonly hlcClock?: MeshHlcClock
}): MeshNodeDescriptor {
  const effectiveMeshId = input.meshIdOverride ?? input.identity.meshId
  const capabilities = input.capabilities ?? detectLocalMeshCapabilities()
  const endpoints = input.endpoints ? [...input.endpoints] : []
  const activeSessionCount = Math.max(0, Math.trunc(input.activeSessionCount ?? 0))
  const health: MeshNodeHealth = input.health ?? 'healthy'
  const lastSeenHlc = input.lastSeenHlc
    ?? input.hlcClock?.now()
    ?? new MeshHlcClock(input.identity.nodeId).now()
  const effectiveCordisxVersion = input.cordisxVersion?.trim() || resolveDefaultCordisxVersion()
  const observedStateHash = input.observedStateHash
    ?? sha256Hex(
      canonicalJson({
        meshId: effectiveMeshId,
        nodeId: input.identity.nodeId,
        groups: input.identity.groups,
        tags: input.identity.tags,
        ...(input.zoneId ? { zoneId: input.zoneId } : {}),
        cordisxVersion: effectiveCordisxVersion,
        capabilities,
      }),
    )
  const descriptor: MeshNodeDescriptor = {
    schemaVersion: MESH_SCHEMA_VERSION,
    meshId: effectiveMeshId,
    nodeId: input.identity.nodeId,
    displayName: input.identity.displayName,
    publicKey: input.identity.publicKey,
    cordisxVersion: effectiveCordisxVersion,
    groups: [...input.identity.groups],
    tags: { ...input.identity.tags },
    capabilities,
    endpoints,
    activeSessionCount,
    health,
    observedStateHash,
    lastSeenHlc,
    ...(input.zoneId ? { zoneId: input.zoneId } : {}),
    ...(input.zoneIds ? { zoneIds: [...input.zoneIds] } : {}),
  }
  if (!isValidMeshNodeDescriptor(descriptor)) {
    throw new Error(`Constructed invalid MeshNodeDescriptor for ${input.identity.nodeId}`)
  }
  return descriptor
}
