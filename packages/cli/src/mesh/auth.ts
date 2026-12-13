import type { IncomingHttpHeaders } from 'node:http'
import type { KeyObject } from 'node:crypto'
import type { ManagerAccountStore } from '../cli/manager-account-store.js'
import type { ManagerPrincipal } from '../cli/manager-auth-principal.js'
import {
  canonicalJson,
  deriveMeshNodeId,
  generateMeshNonce,
  MeshHlcClock,
  sha256Hex,
  signEd25519,
  verifyEd25519,
} from './crypto.js'
import {
  buildMeshRequestSigningPayload,
  canMeshPrincipalPerform,
  formatMeshProviderId,
  isMeshHlcWithinReplayWindow,
  isValidMeshHlc,
  isValidMeshId,
  isValidMeshNodeDescriptor,
  isValidMeshNodeId,
  isValidMeshPublicKey,
  MESH_HTTP_HEADERS,
  MESH_PRINCIPAL_ASSERTION_TTL_MS,
  MESH_REPLAY_WINDOW_MS,
  MESH_SCHEMA_VERSION,
  type MeshEndpoint,
  type MeshHttpMethod,
  type MeshInvitePayload,
  type MeshNodeDescriptor,
  type MeshPrincipalAssertion,
  type MeshPrincipalRole,
  type MeshRbacAction,
  type MeshRbacTarget,
  parseMeshHlc,
  parseMeshProviderId,
  type PeerMembershipPatch,
  type PeerRevocationRecord,
  validateMeshPrincipalAssertion,
} from './protocol-v1.js'

const INVITE_TOKEN_PREFIX = 'cxmesh1_'
const ROLE_RANK: Readonly<Record<MeshPrincipalRole, number>> = {
  viewer: 1,
  member: 2,
  admin: 3,
}

export class MeshNonceReplayCache {
  private readonly entries = new Map<string, number>()

  constructor(
    private readonly ttlMs: number = MESH_REPLAY_WINDOW_MS * 2,
    private readonly maxEntries = 16_384,
  ) {}

  private prune(nowMs: number): void {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= nowMs) this.entries.delete(key)
      else break
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  /** Returns `true` if `(nodeId, nonce)` is fresh and records it; `false` if replayed. */
  checkAndRecord(nodeId: string, nonce: string, nowMs: number): boolean {
    this.prune(nowMs)
    const key = `${nodeId}\0${nonce}`
    const existing = this.entries.get(key)
    if (existing !== undefined && existing > nowMs) {
      return false
    }
    this.entries.delete(key)
    this.entries.set(key, nowMs + this.ttlMs)
    return true
  }
}

export interface SignedMeshHttpHeaders {
  readonly [MESH_HTTP_HEADERS.node]: string
  readonly [MESH_HTTP_HEADERS.hlc]: string
  readonly [MESH_HTTP_HEADERS.nonce]: string
  readonly [MESH_HTTP_HEADERS.signature]: string
  readonly [MESH_HTTP_HEADERS.principalAssertion]?: string
}

export function encodePrincipalAssertionHeader(assertion: MeshPrincipalAssertion): string {
  return Buffer.from(JSON.stringify(assertion), 'utf8').toString('base64url')
}

export function decodePrincipalAssertionHeader(encoded: string | undefined): MeshPrincipalAssertion | null {
  if (!encoded || typeof encoded !== 'string' || encoded.length > 8192) return null
  try {
    const json = Buffer.from(encoded.trim(), 'base64url').toString('utf8')
    return JSON.parse(json) as MeshPrincipalAssertion
  } catch {
    return null
  }
}

export function encodeMeshInviteToken(invite: MeshInvitePayload): string {
  return `${INVITE_TOKEN_PREFIX}${Buffer.from(JSON.stringify(invite), 'utf8').toString('base64url')}`
}

export function decodeMeshInviteToken(token: string): MeshInvitePayload | null {
  const trimmed = token.trim()
  if (!trimmed) return null
  try {
    if (trimmed.startsWith('{')) {
      return JSON.parse(trimmed) as MeshInvitePayload
    }
    const raw = trimmed.startsWith(INVITE_TOKEN_PREFIX)
      ? trimmed.slice(INVITE_TOKEN_PREFIX.length)
      : trimmed
    const decoded = Buffer.from(raw, 'base64url').toString('utf8')
    return JSON.parse(decoded) as MeshInvitePayload
  } catch {
    return null
  }
}

function inviteSigningPayload(invite: Omit<MeshInvitePayload, 'signature'>): string {
  return `cordisx.mesh/v1/invite\n${canonicalJson(invite)}`
}

export function buildJoinProofOfPossessionPayload(input: {
  readonly meshId: string
  readonly inviterNodeId: string
  readonly inviteNonce: string
  readonly joinerNodeId: string
  readonly joinerPublicKey: string
}): string {
  return [
    'cordisx.mesh/v1/pair-pop',
    input.meshId,
    input.inviterNodeId,
    input.inviteNonce,
    input.joinerNodeId,
    input.joinerPublicKey,
  ].join('\n')
}

function membershipPatchSigningPayload(patch: Omit<PeerMembershipPatch, 'signature'>): string {
  return `cordisx.mesh/v1/membership-patch\n${canonicalJson(patch)}`
}

function revocationSigningPayload(record: Omit<PeerRevocationRecord, 'signature'>): string {
  return `cordisx.mesh/v1/revocation\n${canonicalJson(record)}`
}

function principalAssertionSigningPayload(assertion: Omit<MeshPrincipalAssertion, 'originSignature'>): string {
  return `cordisx.mesh/v1/principal-assertion\n${canonicalJson(assertion)}`
}

function readSingleHeader(headers: IncomingHttpHeaders, lowerName: string): string | undefined {
  const val = headers[lowerName]
  if (typeof val === 'string') return val.trim()
  if (Array.isArray(val) && val.length === 1 && typeof val[0] === 'string') return val[0].trim()
  return undefined
}

export interface MeshAuthVerifyRequestResult {
  readonly ok: true
  readonly senderNodeId: string
  readonly senderPublicKey: string
  readonly hlc: string
}

export interface MeshAuthFailure {
  readonly ok: false
  readonly status: 401 | 403
  readonly code: 'UNAUTHORIZED' | 'FORBIDDEN'
  readonly reason: string
}

export interface MeshAuthOptions {
  readonly meshId: string
  readonly nodeId: string
  readonly publicKey: string
  readonly privateKey: KeyObject
  readonly hlcClock?: MeshHlcClock
  readonly now?: () => number
  readonly replayWindowMs?: number
  readonly resolvePeerPublicKey: (nodeId: string) => string | undefined
  readonly isNodeRevoked: (nodeId: string) => boolean
  readonly accountStore?: ManagerAccountStore
}

/**
 * Mutual Ed25519 request authenticator, invite/PoP verifier, membership/revocation
 * signer, and `MeshPrincipalAssertion` RBAC validator.
 */
export class MeshAuth {
  readonly hlcClock: MeshHlcClock
  private readonly now: () => number
  private readonly replayWindowMs: number
  private readonly replayCache: MeshNonceReplayCache
  private readonly consumedInviteNonces = new Map<string, number>()

  constructor(private readonly options: MeshAuthOptions) {
    this.now = options.now ?? Date.now
    this.hlcClock = options.hlcClock ?? new MeshHlcClock(options.nodeId, this.now)
    this.replayWindowMs = options.replayWindowMs ?? MESH_REPLAY_WINDOW_MS
    this.replayCache = new MeshNonceReplayCache(this.replayWindowMs * 2)
  }

  get meshId(): string {
    return this.options.meshId
  }

  get nodeId(): string {
    return this.options.nodeId
  }

  signHttpRequest(input: {
    readonly method: MeshHttpMethod
    readonly pathAndQuery: string
    readonly body?: string | Uint8Array
    readonly principalAssertion?: MeshPrincipalAssertion
    readonly hlc?: string
    readonly nonce?: string
  }): SignedMeshHttpHeaders {
    const bodyBytes = input.body === undefined
      ? Buffer.alloc(0)
      : typeof input.body === 'string'
      ? Buffer.from(input.body, 'utf8')
      : input.body
    const bodySha256 = sha256Hex(bodyBytes)
    const hlc = input.hlc ?? this.hlcClock.now()
    const nonce = input.nonce ?? generateMeshNonce(16)
    const signingPayload = buildMeshRequestSigningPayload({
      method: input.method,
      pathAndQuery: input.pathAndQuery,
      bodySha256,
      hlc,
      nonce,
    })
    const signature = signEd25519(signingPayload, this.options.privateKey)
    return {
      [MESH_HTTP_HEADERS.node]: this.options.nodeId,
      [MESH_HTTP_HEADERS.hlc]: hlc,
      [MESH_HTTP_HEADERS.nonce]: nonce,
      [MESH_HTTP_HEADERS.signature]: signature,
      ...(input.principalAssertion
        ? { [MESH_HTTP_HEADERS.principalAssertion]: encodePrincipalAssertionHeader(input.principalAssertion) }
        : {}),
    }
  }

  verifyHttpRequest(input: {
    readonly method: string
    readonly pathAndQuery: string
    readonly headers: IncomingHttpHeaders
    readonly rawBody: Uint8Array
  }): MeshAuthVerifyRequestResult | MeshAuthFailure {
    const senderNodeId = readSingleHeader(input.headers, MESH_HTTP_HEADERS.node.toLowerCase())
    const hlc = readSingleHeader(input.headers, MESH_HTTP_HEADERS.hlc.toLowerCase())
    const nonce = readSingleHeader(input.headers, MESH_HTTP_HEADERS.nonce.toLowerCase())
    const signature = readSingleHeader(input.headers, MESH_HTTP_HEADERS.signature.toLowerCase())

    if (!senderNodeId || !hlc || !nonce || !signature) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'missing-mesh-auth-headers' }
    }
    if (!isValidMeshNodeId(senderNodeId)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-node-id' }
    }
    if (this.options.isNodeRevoked(senderNodeId)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'peer-revoked' }
    }
    const senderPublicKey = senderNodeId === this.options.nodeId
      ? this.options.publicKey
      : this.options.resolvePeerPublicKey(senderNodeId)
    if (!senderPublicKey) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'unknown-peer-node' }
    }

    const parsedHlc = parseMeshHlc(hlc)
    if (!parsedHlc || parsedHlc.nodeId !== senderNodeId) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-mesh-hlc' }
    }
    const nowMs = this.now()
    if (!isMeshHlcWithinReplayWindow(hlc, nowMs, this.replayWindowMs)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'hlc-outside-replay-window' }
    }

    let signingPayload: string
    try {
      signingPayload = buildMeshRequestSigningPayload({
        method: input.method.toUpperCase() as MeshHttpMethod,
        pathAndQuery: input.pathAndQuery,
        bodySha256: sha256Hex(input.rawBody),
        hlc,
        nonce,
      })
    } catch {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'malformed-signing-components' }
    }

    if (!verifyEd25519(signingPayload, signature, senderPublicKey)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-request-signature' }
    }

    if (!this.replayCache.checkAndRecord(senderNodeId, nonce, nowMs)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'replayed-request-nonce' }
    }

    this.hlcClock.observe(hlc, nowMs)
    return { ok: true, senderNodeId, senderPublicKey, hlc }
  }

  mintInvite(input: {
    readonly inviterEndpoints: readonly MeshEndpoint[]
    readonly ttlMs?: number
    readonly defaultGroups?: readonly string[]
  }): { readonly invite: MeshInvitePayload; readonly token: string } {
    if (input.inviterEndpoints.length === 0) {
      throw new Error('Cannot mint Mesh invite without at least one reachable inviter endpoint')
    }
    const ttlMs = Math.max(1_000, Math.min(input.ttlMs ?? 10 * 60_000, 7 * 24 * 60 * 60_000))
    const unsigned: Omit<MeshInvitePayload, 'signature'> = {
      schemaVersion: MESH_SCHEMA_VERSION,
      meshId: this.options.meshId,
      inviterNodeId: this.options.nodeId,
      inviterPublicKey: this.options.publicKey,
      inviterEndpoints: [...input.inviterEndpoints],
      nonce: `inv_${generateMeshNonce(16)}`,
      exp: this.now() + ttlMs,
      defaultGroups: input.defaultGroups ? [...input.defaultGroups] : [],
    }
    const signature = signEd25519(inviteSigningPayload(unsigned), this.options.privateKey)
    const invite: MeshInvitePayload = { ...unsigned, signature }
    return { invite, token: encodeMeshInviteToken(invite) }
  }

  verifyInvite(
    invite: unknown,
    options: { readonly requireLocalMeshMatch?: boolean; readonly consumeNonce?: boolean } = {},
  ): { readonly ok: true; readonly invite: MeshInvitePayload } | MeshAuthFailure {
    if (!invite || typeof invite !== 'object' || Array.isArray(invite)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-invite-structure' }
    }
    const candidate = invite as Partial<MeshInvitePayload>
    if (
      candidate.schemaVersion !== MESH_SCHEMA_VERSION
      || !isValidMeshId(candidate.meshId)
      || !isValidMeshNodeId(candidate.inviterNodeId)
      || !isValidMeshPublicKey(candidate.inviterPublicKey)
      || deriveMeshNodeId(candidate.inviterPublicKey) !== candidate.inviterNodeId
      || !Array.isArray(candidate.inviterEndpoints)
      || candidate.inviterEndpoints.length === 0
      || typeof candidate.nonce !== 'string'
      || candidate.nonce.length < 8
      || typeof candidate.exp !== 'number'
      || !Number.isFinite(candidate.exp)
      || !Array.isArray(candidate.defaultGroups)
      || typeof candidate.signature !== 'string'
    ) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'malformed-invite-payload' }
    }

    if (options.requireLocalMeshMatch !== false) {
      if (candidate.meshId !== this.options.meshId) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invite-mesh-mismatch' }
      }
      if (this.options.isNodeRevoked(candidate.inviterNodeId)) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'inviter-revoked' }
      }
      const knownKey = candidate.inviterNodeId === this.options.nodeId
        ? this.options.publicKey
        : this.options.resolvePeerPublicKey(candidate.inviterNodeId)
      if (!knownKey || knownKey !== candidate.inviterPublicKey) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'untrusted-inviter' }
      }
    }

    const nowMs = this.now()
    if (nowMs > candidate.exp) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invite-expired' }
    }

    const { signature, ...unsigned } = candidate as MeshInvitePayload
    if (!verifyEd25519(inviteSigningPayload(unsigned), signature, candidate.inviterPublicKey)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-invite-signature' }
    }

    if (options.consumeNonce) {
      for (const [k, exp] of this.consumedInviteNonces) {
        if (exp <= nowMs) this.consumedInviteNonces.delete(k)
      }
      if (this.consumedInviteNonces.has(candidate.nonce)) {
        return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invite-already-used' }
      }
      this.consumedInviteNonces.set(candidate.nonce, candidate.exp + 60_000)
    }

    return { ok: true, invite: candidate as MeshInvitePayload }
  }

  signJoinProofOfPossession(invite: MeshInvitePayload): string {
    const payload = buildJoinProofOfPossessionPayload({
      meshId: invite.meshId,
      inviterNodeId: invite.inviterNodeId,
      inviteNonce: invite.nonce,
      joinerNodeId: this.options.nodeId,
      joinerPublicKey: this.options.publicKey,
    })
    return signEd25519(payload, this.options.privateKey)
  }

  verifyJoinProofOfPossession(input: {
    readonly invite: MeshInvitePayload
    readonly joiner: unknown
    readonly proofOfPossession: unknown
  }): { readonly ok: true; readonly joiner: MeshNodeDescriptor } | MeshAuthFailure {
    if (!isValidMeshNodeDescriptor(input.joiner)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-joiner-descriptor' }
    }
    if (input.joiner.meshId !== input.invite.meshId) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'joiner-mesh-mismatch' }
    }
    if (deriveMeshNodeId(input.joiner.publicKey) !== input.joiner.nodeId) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'joiner-node-id-key-mismatch' }
    }
    if (this.options.isNodeRevoked(input.joiner.nodeId)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'joiner-revoked' }
    }
    if (typeof input.proofOfPossession !== 'string') {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'missing-proof-of-possession' }
    }
    const payload = buildJoinProofOfPossessionPayload({
      meshId: input.invite.meshId,
      inviterNodeId: input.invite.inviterNodeId,
      inviteNonce: input.invite.nonce,
      joinerNodeId: input.joiner.nodeId,
      joinerPublicKey: input.joiner.publicKey,
    })
    if (!verifyEd25519(payload, input.proofOfPossession, input.joiner.publicKey)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-proof-of-possession' }
    }
    return { ok: true, joiner: input.joiner }
  }

  signMembershipPatch(input: {
    readonly action: 'admit' | 'update'
    readonly node: MeshNodeDescriptor
    readonly inviteNonce?: string
    readonly signerPrincipalId?: string
  }): PeerMembershipPatch {
    const hlc = this.hlcClock.now()
    const base = {
      schemaVersion: MESH_SCHEMA_VERSION,
      meshId: this.options.meshId,
      action: input.action,
      node: input.node,
      ...(input.inviteNonce ? { inviteNonce: input.inviteNonce } : {}),
      hlc,
      signerNodeId: this.options.nodeId,
      signerPrincipalId: input.signerPrincipalId ?? 'owner',
    }
    const patchId = sha256Hex(canonicalJson(base))
    const unsigned: Omit<PeerMembershipPatch, 'signature'> = {
      ...base,
      patchId,
    }
    const signature = signEd25519(membershipPatchSigningPayload(unsigned), this.options.privateKey)
    return { ...unsigned, signature }
  }

  verifyMembershipPatch(patch: unknown): boolean {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false
    const candidate = patch as Partial<PeerMembershipPatch>
    if (
      candidate.schemaVersion !== MESH_SCHEMA_VERSION
      || candidate.meshId !== this.options.meshId
      || (candidate.action !== 'admit' && candidate.action !== 'update')
      || !isValidMeshNodeDescriptor(candidate.node)
      || deriveMeshNodeId(candidate.node.publicKey) !== candidate.node.nodeId
      || candidate.node.meshId !== this.options.meshId
      || !isValidMeshHlc(candidate.hlc)
      || !isValidMeshNodeId(candidate.signerNodeId)
      || typeof candidate.signerPrincipalId !== 'string'
      || !candidate.signerPrincipalId.trim()
      || typeof candidate.patchId !== 'string'
      || typeof candidate.signature !== 'string'
    ) {
      return false
    }
    if (this.options.isNodeRevoked(candidate.signerNodeId) || this.options.isNodeRevoked(candidate.node.nodeId)) {
      return false
    }
    const signerPublicKey = candidate.signerNodeId === this.options.nodeId
      ? this.options.publicKey
      : this.options.resolvePeerPublicKey(candidate.signerNodeId)
    if (!signerPublicKey) return false
    const { signature, ...unsigned } = candidate as PeerMembershipPatch
    return verifyEd25519(membershipPatchSigningPayload(unsigned), signature, signerPublicKey)
  }

  signRevocationRecord(input: {
    readonly revokedNodeId: string
    readonly revokedPublicKey: string
    readonly reason: string
    readonly signerPrincipalId?: string
  }): PeerRevocationRecord {
    const nowMs = this.now()
    const hlc = this.hlcClock.now(nowMs)
    const base = {
      schemaVersion: MESH_SCHEMA_VERSION,
      meshId: this.options.meshId,
      revokedNodeId: input.revokedNodeId,
      revokedPublicKey: input.revokedPublicKey,
      reason: input.reason.trim() || 'Revoked by administrator',
      hlc,
      revokedAtMs: nowMs,
      signerNodeId: this.options.nodeId,
      signerPrincipalId: input.signerPrincipalId ?? 'owner',
    }
    const revocationId = sha256Hex(canonicalJson(base))
    const unsigned: Omit<PeerRevocationRecord, 'signature'> = {
      ...base,
      revocationId,
    }
    const signature = signEd25519(revocationSigningPayload(unsigned), this.options.privateKey)
    return { ...unsigned, signature }
  }

  verifyRevocationRecord(record: unknown): boolean {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false
    const candidate = record as Partial<PeerRevocationRecord>
    if (
      candidate.schemaVersion !== MESH_SCHEMA_VERSION
      || candidate.meshId !== this.options.meshId
      || !isValidMeshNodeId(candidate.revokedNodeId)
      || !isValidMeshPublicKey(candidate.revokedPublicKey)
      || deriveMeshNodeId(candidate.revokedPublicKey) !== candidate.revokedNodeId
      || typeof candidate.reason !== 'string'
      || !isValidMeshHlc(candidate.hlc)
      || typeof candidate.revokedAtMs !== 'number'
      || !isValidMeshNodeId(candidate.signerNodeId)
      || typeof candidate.signerPrincipalId !== 'string'
      || typeof candidate.revocationId !== 'string'
      || typeof candidate.signature !== 'string'
    ) {
      return false
    }
    if (this.options.isNodeRevoked(candidate.signerNodeId)) return false
    const signerPublicKey = candidate.signerNodeId === this.options.nodeId
      ? this.options.publicKey
      : this.options.resolvePeerPublicKey(candidate.signerNodeId)
    if (!signerPublicKey) return false
    const { signature, ...unsigned } = candidate as PeerRevocationRecord
    return verifyEd25519(revocationSigningPayload(unsigned), signature, signerPublicKey)
  }

  signPrincipalAssertion(
    principal: ManagerPrincipal,
    options: { readonly ttlMs?: number } = {},
  ): MeshPrincipalAssertion {
    const issuedAtMs = this.now()
    const ttlMs = Math.max(
      1_000,
      Math.min(options.ttlMs ?? MESH_PRINCIPAL_ASSERTION_TTL_MS, MESH_PRINCIPAL_ASSERTION_TTL_MS),
    )
    const expiresAtMs = issuedAtMs + ttlMs

    let unsigned: Omit<MeshPrincipalAssertion, 'originSignature'>
    if (principal.kind === 'owner') {
      unsigned = {
        version: 1,
        meshId: this.options.meshId,
        originNodeId: this.options.nodeId,
        principalKind: 'owner',
        accountId: principal.accountId,
        role: 'admin',
        issuedAtMs,
        expiresAtMs,
      }
    } else if (principal.kind === 'member') {
      unsigned = {
        version: 1,
        meshId: this.options.meshId,
        originNodeId: this.options.nodeId,
        principalKind: 'member',
        accountId: principal.accountId,
        role: principal.role,
        issuedAtMs,
        expiresAtMs,
      }
    } else {
      unsigned = {
        version: 1,
        meshId: this.options.meshId,
        originNodeId: this.options.nodeId,
        principalKind: 'guest',
        role: 'viewer',
        guestScope: {
          shareId: principal.shareId,
          providerId: principal.scope.providerId,
          remoteSessionId: principal.scope.remoteSessionId,
          allowLiveStream: principal.scope.allowLiveStream,
        },
        issuedAtMs,
        expiresAtMs,
      }
    }

    const originSignature = signEd25519(principalAssertionSigningPayload(unsigned), this.options.privateKey)
    return { ...unsigned, originSignature }
  }

  async verifyPrincipalAssertion(
    assertionInput: unknown,
    expectedOriginNodeId: string,
  ): Promise<{ readonly ok: true; readonly assertion: MeshPrincipalAssertion } | MeshAuthFailure> {
    const nowMs = this.now()
    const validated = validateMeshPrincipalAssertion(assertionInput, {
      nowMs,
      expectedMeshId: this.options.meshId,
    })
    if (!validated.ok) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: `invalid-principal:${validated.reason}` }
    }
    const assertion = validated.value
    if (assertion.originNodeId !== expectedOriginNodeId) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'principal-origin-mismatch' }
    }
    if (this.options.isNodeRevoked(assertion.originNodeId)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'principal-origin-revoked' }
    }
    const originPublicKey = assertion.originNodeId === this.options.nodeId
      ? this.options.publicKey
      : this.options.resolvePeerPublicKey(assertion.originNodeId)
    if (!originPublicKey) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'principal-origin-unknown' }
    }

    const { originSignature, ...unsigned } = assertion
    if (!verifyEd25519(principalAssertionSigningPayload(unsigned), originSignature, originPublicKey)) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-principal-signature' }
    }

    // Cross-check against local ManagerAccountStore if the account is registered locally.
    if (this.options.accountStore && assertion.accountId && assertion.accountId !== 'local-owner') {
      const localRecord = await this.options.accountStore.getAccount(assertion.accountId)
      if (localRecord) {
        if (localRecord.status !== 'active') {
          return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'account-not-active' }
        }
        if (ROLE_RANK[localRecord.role] < ROLE_RANK[assertion.role]) {
          return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'account-role-downgraded' }
        }
      }
    }

    return { ok: true, assertion }
  }

  /**
   * Evaluate RBAC on either the origin or target node, normalizing `mesh:<selfNodeId>:<localProviderId>`
   * vs `<localProviderId>` for guest single-session share scopes.
   */
  authorizeAction(
    assertion: MeshPrincipalAssertion,
    action: MeshRbacAction,
    target?: { readonly localOrMeshProviderId?: string; readonly remoteSessionId?: string },
  ): { readonly ok: true } | MeshAuthFailure {
    if (!target?.localOrMeshProviderId) {
      return canMeshPrincipalPerform(
          assertion,
          action,
          target?.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : undefined,
        )
        ? { ok: true }
        : { ok: false, status: 403, code: 'FORBIDDEN', reason: `rbac-denied:${action}` }
    }

    const rawProviderId = target.localOrMeshProviderId
    const parsed = parseMeshProviderId(rawProviderId)
    const candidateProviderIds = parsed
      ? (parsed.nodeId === this.options.nodeId ? [rawProviderId, parsed.remoteProviderId] : [rawProviderId])
      : [rawProviderId, formatMeshProviderId(this.options.nodeId, rawProviderId)]

    for (const providerId of candidateProviderIds) {
      const rbacTarget: MeshRbacTarget = {
        providerId,
        ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
      }
      if (canMeshPrincipalPerform(assertion, action, rbacTarget)) {
        return { ok: true }
      }
    }
    return { ok: false, status: 403, code: 'FORBIDDEN', reason: `rbac-denied:${action}` }
  }
}
