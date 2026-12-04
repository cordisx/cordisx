import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { certifiedWebSnapshotBytes, normalizeCertifiedWebSnapshot } from '../certified-web-snapshot.js'

/** Per-owner signing key; the private half is never included in a renderer bundle. */
export function createCertifiedWebSigner() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const key = createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const publicKey = createPublicKey(key).export({ format: 'jwk' })
  if (publicKey.kty !== 'EC' || publicKey.crv !== 'P-256' || !publicKey.x || !publicKey.y) {
    throw new Error('certified-web-key-unavailable')
  }
  return Object.freeze({
    publicKey: Object.freeze({ kty: 'EC', crv: 'P-256', x: publicKey.x, y: publicKey.y }),
    sign(value: unknown) {
      const snapshot = normalizeCertifiedWebSnapshot(value)
      const signature = sign('sha256', certifiedWebSnapshotBytes(snapshot), { key, dsaEncoding: 'ieee-p1363' })
        .toString('base64url')
      return Object.freeze({ snapshot, signature })
    },
  })
}
