import {
  type CertifiedWebSnapshot,
  certifiedWebSnapshotBytes,
  normalizeCertifiedWebSnapshot,
} from '../certified-web-snapshot.js'
import { importPureP256PublicKey, verifyPureP256Sha256 } from './p256-sha256-verify.js'

/** Construct before loading plugins; only signed owner snapshots may reach the sink. */
export async function createCertifiedWebVerifier(input: {
  readonly crypto?: Pick<Crypto, 'subtle'>
  readonly publicKey: JsonWebKey
  readonly scope: Readonly<{ rendererId: string; profileId: string; ownerGeneration: string }>
  readonly now?: () => number
  readonly sink: { replace(snapshot: CertifiedWebSnapshot): void; clear(): void }
}) {
  const rawSubtle = input.crypto?.subtle
  const subtle = typeof rawSubtle?.importKey === 'function' && typeof rawSubtle?.verify === 'function'
    ? rawSubtle
    : undefined
  const decode = atob.bind(globalThis)
  const parseDate = Date.parse.bind(Date)
  const verifySignature = subtle
    ? await (async () => {
      const verify = subtle.verify.bind(subtle)
      const key = await subtle.importKey(
        'jwk',
        input.publicKey,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      )
      return async (signature: Uint8Array<ArrayBuffer>, payload: Uint8Array<ArrayBuffer>) =>
        await verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, payload)
    })()
    : (() => {
      const pureKey = importPureP256PublicKey(input.publicKey)
      return async (signature: Uint8Array<ArrayBuffer>, payload: Uint8Array<ArrayBuffer>) =>
        verifyPureP256Sha256(pureKey, signature, payload)
    })()
  const now = input.now ?? Date.now.bind(Date)
  let lastSequence = 0, closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    input.sink.clear()
  }
  return Object.freeze({
    async accept(value: unknown): Promise<boolean> {
      try {
        if (closed || !value || typeof value !== 'object' || Array.isArray(value)) return false
        const envelope = value as Record<string, unknown>
        if (
          Object.keys(envelope).length !== 2 || typeof envelope.signature !== 'string'
          || !/^[A-Za-z0-9_-]{86}$/u.test(envelope.signature)
        ) return false
        const snapshot = normalizeCertifiedWebSnapshot(envelope.snapshot)
        const current = now()
        if (
          snapshot.rendererId !== input.scope.rendererId || snapshot.profileId !== input.scope.profileId
          || snapshot.ownerGeneration !== input.scope.ownerGeneration || snapshot.sequence <= lastSequence
          || snapshot.issuedAt > current + 5_000 || snapshot.expiresAt <= current
          || snapshot.artifacts.some(item => parseDate(item.reference.expiresAt) <= current)
        ) return false
        const decoded = decode(envelope.signature.replaceAll('-', '+').replaceAll('_', '/') + '==')
        if (decoded.length !== 64) return false
        const signature = Uint8Array.from(decoded, char => char.charCodeAt(0))
        if (!await verifySignature(signature, certifiedWebSnapshotBytes(snapshot))) {
          return false
        }
        if (
          closed || snapshot.sequence <= lastSequence || snapshot.expiresAt <= now()
          || snapshot.artifacts.some(item => parseDate(item.reference.expiresAt) <= now())
        ) return false
        lastSequence = snapshot.sequence
        if (timer !== undefined) clearTimeout(timer)
        try {
          input.sink.replace(snapshot)
        } catch {
          clear()
          return false
        }
        const until = Math.min(
          snapshot.expiresAt,
          ...snapshot.artifacts.map(item => parseDate(item.reference.expiresAt)),
        )
        timer = setTimeout(() => {
          if (lastSequence === snapshot.sequence) clear()
        }, Math.max(0, until - now()))
        return true
      } catch {
        return false
      }
    },
    clear,
    close() {
      if (!closed) {
        closed = true
        clear()
      }
    },
  })
}
