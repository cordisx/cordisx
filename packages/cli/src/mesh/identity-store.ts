import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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
  MESH_SCHEMA_VERSION,
  type MeshArch,
  type MeshEndpoint,
  type MeshInstalledRuntime,
  type MeshNodeCapabilities,
  type MeshNodeDescriptor,
  type MeshNodeHealth,
  type MeshOs,
  type MeshTransport,
} from './protocol-v1.js'

const GROUP_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u

interface StoredIdentityKeyDocument {
  readonly version: 1
  readonly kty: 'OKP'
  readonly crv: 'Ed25519'
  readonly x: string
  readonly d: string
  readonly createdAt: string
}

export interface StoredMeshNodeMetadata {
  readonly schemaVersion: 'mesh/v1'
  readonly meshId: string
  readonly nodeId: string
  readonly displayName: string
  readonly publicKey: string
  readonly groups: readonly string[]
  readonly tags: Readonly<Record<string, string>>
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
  readonly keypair: GeneratedMeshKeypair
  readonly createdAt: string
  readonly updatedAt: string
}

export interface MeshInitOptions {
  readonly meshId?: string
  readonly displayName?: string
  readonly groups?: readonly string[]
  readonly tags?: Readonly<Record<string, string>>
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
      return {
        schemaVersion: MESH_SCHEMA_VERSION,
        meshId: parsed.meshId,
        nodeId: parsed.nodeId,
        displayName: normalizeMeshDisplayName(parsed.displayName),
        publicKey: parsed.publicKey,
        groups: normalizeMeshGroups(parsed.groups),
        tags,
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
      const meshId = options.meshId ?? existing?.meshId ?? generateMeshId()
      if (!isValidMeshId(meshId)) {
        throw new Error(`Invalid meshId "${meshId}"`)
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
        meshId,
        nodeId: keypair.nodeId,
        displayName,
        publicKey: keypair.publicKey,
        groups,
        tags,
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
  readonly cordisxVersion?: string
  readonly capabilities?: MeshNodeCapabilities
  readonly endpoints?: readonly MeshEndpoint[]
  readonly activeSessionCount?: number
  readonly health?: MeshNodeHealth
  readonly observedStateHash?: string
  readonly lastSeenHlc?: string
  readonly hlcClock?: MeshHlcClock
}): MeshNodeDescriptor {
  const capabilities = input.capabilities ?? detectLocalMeshCapabilities()
  const endpoints = input.endpoints ? [...input.endpoints] : []
  const activeSessionCount = Math.max(0, Math.trunc(input.activeSessionCount ?? 0))
  const health: MeshNodeHealth = input.health ?? 'healthy'
  const lastSeenHlc = input.lastSeenHlc
    ?? input.hlcClock?.now()
    ?? new MeshHlcClock(input.identity.nodeId).now()
  const observedStateHash = input.observedStateHash
    ?? sha256Hex(
      canonicalJson({
        meshId: input.identity.meshId,
        nodeId: input.identity.nodeId,
        groups: input.identity.groups,
        tags: input.identity.tags,
        cordisxVersion: input.cordisxVersion ?? '1.1.1',
        capabilities,
      }),
    )
  const descriptor: MeshNodeDescriptor = {
    schemaVersion: MESH_SCHEMA_VERSION,
    meshId: input.identity.meshId,
    nodeId: input.identity.nodeId,
    displayName: input.identity.displayName,
    publicKey: input.identity.publicKey,
    cordisxVersion: input.cordisxVersion ?? '1.1.1',
    groups: [...input.identity.groups],
    tags: { ...input.identity.tags },
    capabilities,
    endpoints,
    activeSessionCount,
    health,
    observedStateHash,
    lastSeenHlc,
  }
  if (!isValidMeshNodeDescriptor(descriptor)) {
    throw new Error(`Constructed invalid MeshNodeDescriptor for ${input.identity.nodeId}`)
  }
  return descriptor
}
