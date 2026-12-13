import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto'
import { formatMeshHlc, isValidMeshNodeId, parseMeshHlc } from './protocol-v1.js'

export interface MeshEd25519JwkPrivate {
  readonly kty: 'OKP'
  readonly crv: 'Ed25519'
  readonly x: string
  readonly d: string
}

export interface GeneratedMeshKeypair {
  readonly nodeId: string
  readonly publicKey: string
  readonly rawPublicKey: Buffer
  readonly privateKeyObject: KeyObject
  readonly publicKeyObject: KeyObject
  readonly jwk: MeshEd25519JwkPrivate
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

export function deriveMeshNodeIdFromRawPublicKey(rawPublicKey: Uint8Array): string {
  if (rawPublicKey.byteLength !== 32) {
    throw new TypeError(`Ed25519 raw public key must be 32 bytes (received ${rawPublicKey.byteLength})`)
  }
  return `node_${sha256Hex(rawPublicKey).slice(0, 24)}`
}

export function formatMeshPublicKey(rawPublicKey: Uint8Array): string {
  if (rawPublicKey.byteLength !== 32) {
    throw new TypeError('Ed25519 raw public key must be 32 bytes')
  }
  return `ed25519:${Buffer.from(rawPublicKey).toString('base64')}`
}

export function parseRawMeshPublicKey(publicKey: string): Buffer | null {
  if (typeof publicKey !== 'string' || !publicKey.startsWith('ed25519:')) return null
  const encoded = publicKey.slice('ed25519:'.length).trim()
  if (!encoded || !/^[A-Za-z0-9+/=_-]{32,128}$/u.test(encoded)) return null
  const normalized = encoded.includes('-') || encoded.includes('_') ? 'base64url' : 'base64'
  const decoded = Buffer.from(encoded, normalized)
  if (decoded.byteLength !== 32) return null
  return decoded
}

export function deriveMeshNodeId(publicKey: string): string | null {
  const raw = parseRawMeshPublicKey(publicKey)
  return raw ? deriveMeshNodeIdFromRawPublicKey(raw) : null
}

export function importMeshPublicKey(publicKey: string): KeyObject | null {
  const raw = parseRawMeshPublicKey(publicKey)
  if (!raw) return null
  try {
    return createPublicKey({
      key: {
        kty: 'OKP',
        crv: 'Ed25519',
        x: raw.toString('base64url'),
      },
      format: 'jwk',
    })
  } catch {
    return null
  }
}

export function importMeshPrivateKeyJwk(jwk: MeshEd25519JwkPrivate): GeneratedMeshKeypair {
  if (
    !jwk
    || jwk.kty !== 'OKP'
    || jwk.crv !== 'Ed25519'
    || typeof jwk.x !== 'string'
    || typeof jwk.d !== 'string'
  ) {
    throw new TypeError('Invalid Ed25519 private key JWK')
  }
  const rawPublicKey = Buffer.from(jwk.x, 'base64url')
  const rawPrivateKey = Buffer.from(jwk.d, 'base64url')
  if (rawPublicKey.byteLength !== 32 || rawPrivateKey.byteLength !== 32) {
    throw new TypeError('Ed25519 JWK x and d components must decode to 32 bytes')
  }
  const privateKeyObject = createPrivateKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x, d: jwk.d },
    format: 'jwk',
  })
  const publicKeyObject = createPublicKey(privateKeyObject)
  const derivedJwk = publicKeyObject.export({ format: 'jwk' }) as { x?: string }
  if (derivedJwk.x !== jwk.x) {
    throw new TypeError('Ed25519 JWK public component does not match private scalar')
  }
  const publicKey = formatMeshPublicKey(rawPublicKey)
  const nodeId = deriveMeshNodeIdFromRawPublicKey(rawPublicKey)
  return {
    nodeId,
    publicKey,
    rawPublicKey,
    privateKeyObject,
    publicKeyObject,
    jwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x, d: jwk.d },
  }
}

export function generateMeshKeypair(): GeneratedMeshKeypair {
  const { publicKey: publicKeyObject, privateKey: privateKeyObject } = generateKeyPairSync('ed25519')
  const exported = privateKeyObject.export({ format: 'jwk' }) as {
    kty?: string
    crv?: string
    x?: string
    d?: string
  }
  if (exported.kty !== 'OKP' || exported.crv !== 'Ed25519' || !exported.x || !exported.d) {
    throw new Error('Failed to export generated Ed25519 keypair as JWK')
  }
  return importMeshPrivateKeyJwk({
    kty: 'OKP',
    crv: 'Ed25519',
    x: exported.x,
    d: exported.d,
  })
}

export function signEd25519(payload: string | Uint8Array, privateKey: KeyObject): string {
  const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
  const sig = cryptoSign(null, bytes, privateKey)
  return `ed25519:${sig.toString('base64url')}`
}

export function verifyEd25519(
  payload: string | Uint8Array,
  signature: string,
  publicKeyOrString: KeyObject | string,
): boolean {
  if (typeof signature !== 'string' || !/^(ed25519:)?[A-Za-z0-9+/=_-]{40,248}$/u.test(signature)) {
    return false
  }
  const rawSigStr = signature.startsWith('ed25519:') ? signature.slice('ed25519:'.length) : signature
  const encoding = rawSigStr.includes('-') || rawSigStr.includes('_') ? 'base64url' : 'base64'
  const sigBytes = Buffer.from(rawSigStr, encoding)
  if (sigBytes.byteLength !== 64) return false

  const keyObject = typeof publicKeyOrString === 'string'
    ? importMeshPublicKey(publicKeyOrString)
    : publicKeyOrString
  if (!keyObject) return false

  try {
    const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
    return cryptoVerify(null, bytes, keyObject, sigBytes)
  } catch {
    return false
  }
}

export function generateMeshId(): string {
  return `mesh_${randomBytes(12).toString('hex')}`
}

export function generateMeshNonce(bytes = 16): string {
  return randomBytes(bytes).toString('base64url')
}

/** Deterministic RFC-8785-style canonical JSON serialization for signing structured Mesh documents. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError('Non-finite numbers cannot be serialized in canonical JSON')
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item ?? null)).join(',')}]`
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter(key => record[key] !== undefined)
      .sort()
    const entries = keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    return `{${entries.join(',')}}`
  }
  throw new TypeError(`Unsupported canonical JSON value type: ${typeof value}`)
}

/** Monotonic Hybrid Logical Clock per node (`<wallMs-13digits>:<logical-4digits>:<nodeId>`). */
export class MeshHlcClock {
  private lastWallMs = 0
  private lastLogical = 0

  constructor(
    readonly nodeId: string,
    private readonly clock: () => number = Date.now,
  ) {
    if (!isValidMeshNodeId(nodeId)) {
      throw new TypeError(`Invalid Mesh nodeId for HLC clock: ${nodeId}`)
    }
  }

  now(wallMsOverride?: number): string {
    const physical = Math.max(0, Math.trunc(wallMsOverride ?? this.clock()))
    if (physical > this.lastWallMs) {
      this.lastWallMs = physical
      this.lastLogical = 0
    } else if (this.lastLogical < 9_999) {
      this.lastLogical += 1
    } else {
      this.lastWallMs += 1
      this.lastLogical = 0
    }
    return formatMeshHlc({
      wallMs: this.lastWallMs,
      logical: this.lastLogical,
      nodeId: this.nodeId,
    })
  }

  observe(remoteHlc: string, wallMsOverride?: number): string {
    const parsed = parseMeshHlc(remoteHlc)
    if (!parsed) return this.now(wallMsOverride)
    const physical = Math.max(0, Math.trunc(wallMsOverride ?? this.clock()))
    const maxWall = Math.max(physical, this.lastWallMs, parsed.wallMs)
    if (maxWall === this.lastWallMs && maxWall === parsed.wallMs) {
      this.lastLogical = Math.min(9_999, Math.max(this.lastLogical, parsed.logical) + 1)
    } else if (maxWall === this.lastWallMs) {
      if (this.lastLogical < 9_999) this.lastLogical += 1
      else {
        this.lastWallMs += 1
        this.lastLogical = 0
      }
    } else if (maxWall === parsed.wallMs) {
      this.lastWallMs = maxWall
      this.lastLogical = Math.min(9_999, parsed.logical + 1)
    } else {
      this.lastWallMs = maxWall
      this.lastLogical = 0
    }
    return formatMeshHlc({
      wallMs: this.lastWallMs,
      logical: this.lastLogical,
      nodeId: this.nodeId,
    })
  }
}
