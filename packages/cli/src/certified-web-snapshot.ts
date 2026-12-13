import type { HostCertifiedArtifactReferenceV1 } from './certified-policy-v8.js'

/** A reference is scoped to an owner-issued renderer alias, never a private source URL. */
export interface CertifiedWebSnapshot {
  readonly contract: 'cordisx.certified-web-snapshot/v1'
  readonly rendererId: string
  readonly profileId: string
  readonly ownerGeneration: string
  readonly sequence: number
  readonly issuedAt: number
  readonly expiresAt: number
  readonly artifacts: readonly { readonly alias: string; readonly reference: HostCertifiedArtifactReferenceV1 }[]
}

const bytes = new TextEncoder()
// Plugins share the renderer realm; capture serialization before any plugin runs.
const stringify = JSON.stringify.bind(JSON)
const encode = bytes.encode.bind(bytes)
const freeze = Object.freeze.bind(Object)
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const digest = /^sha256:[a-f0-9]{64}$/u
const alias = /^https:\/\/renderer\.cordisx\.invalid\/plugin\/[a-f0-9]{64}$/u

export const MAX_CERTIFIED_WEB_SNAPSHOT_TTL_MS = 300_000

/** Reconstruct the signed form; unknown or malformed data never reaches the broker. */
export function normalizeCertifiedWebSnapshot(value: unknown): CertifiedWebSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('certified-snapshot-invalid')
  const input = value as Record<string, unknown>
  const keys = [
    'contract',
    'rendererId',
    'profileId',
    'ownerGeneration',
    'sequence',
    'issuedAt',
    'expiresAt',
    'artifacts',
  ]
  if (
    Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))
    || input.contract !== 'cordisx.certified-web-snapshot/v1'
    || typeof input.rendererId !== 'string' || !/^[a-f0-9]{64}$/u.test(input.rendererId)
    || typeof input.profileId !== 'string' || !id.test(input.profileId)
    || typeof input.ownerGeneration !== 'string' || !id.test(input.ownerGeneration)
    || !Number.isSafeInteger(input.sequence) || Number(input.sequence) < 1
    || !Number.isSafeInteger(input.issuedAt) || !Number.isSafeInteger(input.expiresAt)
    || Number(input.issuedAt) < 0 || Number(input.expiresAt) <= Number(input.issuedAt)
    || Number(input.expiresAt) - Number(input.issuedAt) > MAX_CERTIFIED_WEB_SNAPSHOT_TTL_MS
    || !Array.isArray(input.artifacts) || input.artifacts.length > 256
  ) throw new Error('certified-snapshot-invalid')
  const artifacts = input.artifacts.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('certified-snapshot-invalid')
    const item = value as Record<string, unknown>, ref = item.reference as Record<string, unknown>
    if (
      Object.keys(item).length !== 2 || typeof item.alias !== 'string' || !alias.test(item.alias)
      || !ref || typeof ref !== 'object' || Array.isArray(ref)
      || Object.keys(ref).length !== 7 || ref.kind !== 'host-verified-certified-artifact'
      || typeof ref.pluginId !== 'string' || !id.test(ref.pluginId)
      || typeof ref.version !== 'string' || ref.version.length < 1 || ref.version.length > 128
      || typeof ref.integrity !== 'string' || !digest.test(ref.integrity)
      || typeof ref.fingerprint !== 'string' || !digest.test(ref.fingerprint)
      || typeof ref.revision !== 'string' || !Number.isFinite(Date.parse(ref.revision))
      || typeof ref.expiresAt !== 'string' || !Number.isFinite(Date.parse(ref.expiresAt))
    ) {
      throw new Error('certified-snapshot-invalid')
    }
    return freeze({
      alias: item.alias,
      reference: freeze({
        kind: 'host-verified-certified-artifact' as const,
        pluginId: ref.pluginId,
        version: ref.version,
        integrity: ref.integrity as `sha256:${string}`,
        fingerprint: ref.fingerprint as `sha256:${string}`,
        revision: ref.revision,
        expiresAt: ref.expiresAt,
      }),
    })
  })
  if (
    new Set(artifacts.map(item => item.alias)).size !== artifacts.length
    || artifacts.some((item, index) => index > 0 && artifacts[index - 1]!.alias >= item.alias)
  ) {
    throw new Error('certified-snapshot-invalid')
  }
  return freeze({
    contract: 'cordisx.certified-web-snapshot/v1',
    rendererId: input.rendererId,
    profileId: input.profileId,
    ownerGeneration: input.ownerGeneration,
    sequence: Number(input.sequence),
    issuedAt: Number(input.issuedAt),
    expiresAt: Number(input.expiresAt),
    artifacts: freeze(artifacts),
  })
}

/** Serialize only the already-normalized immutable object without consulting prototype toJSON hooks. */
export function certifiedWebSnapshotBytes(value: CertifiedWebSnapshot): Uint8Array<ArrayBuffer> {
  let artifacts = ''
  for (let i = 0; i < value.artifacts.length; i++) {
    const item = value.artifacts[i]!, ref = item.reference
    if (i) artifacts += ','
    artifacts += `{"alias":${stringify(item.alias)},"reference":{"kind":${stringify(ref.kind)},`
      + `"pluginId":${stringify(ref.pluginId)},"version":${stringify(ref.version)},`
      + `"integrity":${stringify(ref.integrity)},"fingerprint":${stringify(ref.fingerprint)},`
      + `"revision":${stringify(ref.revision)},"expiresAt":${stringify(ref.expiresAt)}}}`
  }
  return encode(
    `{"contract":${stringify(value.contract)},"rendererId":${stringify(value.rendererId)},`
      + `"profileId":${stringify(value.profileId)},"ownerGeneration":${stringify(value.ownerGeneration)},`
      + `"sequence":${value.sequence},"issuedAt":${value.issuedAt},"expiresAt":${value.expiresAt},`
      + `"artifacts":[${artifacts}]}`,
  )
}
