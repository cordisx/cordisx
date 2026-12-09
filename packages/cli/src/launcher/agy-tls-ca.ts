import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  X509Certificate,
} from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'

export interface AgyLoopbackTlsBundle {
  readonly directory: string
  readonly caCertPath: string
  readonly serverCertPath: string
  readonly serverKeyPath: string
  readonly combinedCaBundlePath: string
  readonly caCertPem: string
  readonly serverCertPem: string
  readonly serverKeyPem: string
}

const SYSTEM_CA_CANDIDATES: readonly string[] = [
  '/etc/ssl/cert.pem',
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
]

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let remaining = length
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining >>>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

function derSequence(items: readonly Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items))
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items))
}

function derInteger(bytes: Buffer): Buffer {
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1
  const trimmed = bytes.subarray(start)
  const padded = (trimmed[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed
  return derTlv(0x02, padded)
}

function derSmallInteger(value: number): Buffer {
  return derTlv(0x02, Buffer.from([value]))
}

function derBoolean(value: boolean): Buffer {
  return derTlv(0x01, Buffer.from([value ? 0xff : 0x00]))
}

function derOctetString(content: Buffer): Buffer {
  return derTlv(0x04, content)
}

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), content]))
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00])
}

function derUtf8String(text: string): Buffer {
  return derTlv(0x0c, Buffer.from(text, 'utf8'))
}

function derUtcOrGeneralizedTime(date: Date): Buffer {
  const iso = date.toISOString()
  const compact = iso.replace(/[-:T]/gu, '').slice(0, 14) + 'Z'
  const year = date.getUTCFullYear()
  if (year >= 1950 && year <= 2049) {
    return derTlv(0x17, Buffer.from(compact.slice(2), 'ascii'))
  }
  return derTlv(0x18, Buffer.from(compact, 'ascii'))
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(part => Number.parseInt(part, 10))
  const bytes: number[] = [40 * parts[0]! + parts[1]!]
  for (const arc of parts.slice(2)) {
    if (arc === 0) {
      bytes.push(0)
      continue
    }
    const encoded: number[] = []
    let value = arc
    while (value > 0) {
      encoded.unshift((value & 0x7f) | (encoded.length > 0 ? 0x80 : 0))
      value = Math.floor(value / 128)
    }
    bytes.push(...encoded)
  }
  return derTlv(0x06, Buffer.from(bytes))
}

function derExplicit(tagNumber: number, inner: Buffer): Buffer {
  return derTlv(0xa0 | tagNumber, inner)
}

function derName(commonName: string, organization: string): Buffer {
  const attr = (oid: string, value: string) => derSet([derSequence([derOid(oid), derUtf8String(value)])])
  return derSequence([
    attr('2.5.4.10', organization),
    attr('2.5.4.3', commonName),
  ])
}

function derExtension(oid: string, critical: boolean, value: Buffer): Buffer {
  return derSequence([
    derOid(oid),
    ...(critical ? [derBoolean(true)] : []),
    derOctetString(value),
  ])
}

/** ECDSA-with-SHA256 OID 1.2.840.10045.4.3.2 (absent parameters per RFC 5758). */
const ECDSA_SHA256_ALGORITHM = derSequence([derOid('1.2.840.10045.4.3.2')])

function extractSpkiBitStringBytes(spkiDer: Buffer): Buffer {
  // SubjectPublicKeyInfo ::= SEQUENCE { algorithm AlgorithmIdentifier, subjectPublicKey BIT STRING }
  const bitStringIndex = spkiDer.lastIndexOf(0x03)
  if (bitStringIndex < 0) throw new Error('Invalid EC SPKI DER structure')
  const lengthByte = spkiDer[bitStringIndex + 1]!
  const headerSkip = lengthByte < 0x80 ? 2 : 2 + (lengthByte & 0x7f)
  // Skip unused-bits octet (0x00) to hash raw subjectPublicKey bytes per RFC 5280 4.2.1.2.
  return spkiDer.subarray(bitStringIndex + headerSkip + 1)
}

function toPem(label: string, der: Buffer): string {
  const base64 = der.toString('base64')
  const lines = base64.match(/.{1,64}/gu) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

/** DER `extnID` for nameConstraints (2.5.29.30), used to detect legacy unconstrained CAs. */
const NAME_CONSTRAINTS_OID_DER = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x1e])

/**
 * nameConstraints permitting only `localhost`, `127.0.0.1/32` and `::1/128`, so the profile CA
 * can never vouch for a non-loopback host even though `SSL_CERT_FILE` trusts it process-wide.
 */
function loopbackNameConstraints(): Buffer {
  const subtree = (generalName: Buffer) => derSequence([generalName])
  const permitted = Buffer.concat([
    subtree(derTlv(0x82, Buffer.from('localhost', 'ascii'))),
    subtree(derTlv(0x87, Buffer.from([127, 0, 0, 1, 255, 255, 255, 255]))),
    subtree(derTlv(0x87, Buffer.concat([Buffer.from([...Array(15).fill(0), 1]), Buffer.alloc(16, 0xff)]))),
  ])
  // NameConstraints ::= SEQUENCE { permittedSubtrees [0] IMPLICIT GeneralSubtrees }
  return derSequence([derTlv(0xa0, permitted)])
}

export function generateAgyLoopbackCertificates(profileId: string): {
  readonly caKeyPem: string
  readonly caCertPem: string
  readonly serverKeyPem: string
  readonly serverCertPem: string
} {
  const now = Date.now()
  const notBefore = new Date(now - 5 * 60_000)
  const caNotAfter = new Date(now + 3650 * 24 * 60 * 60_000)
  const leafNotAfter = new Date(now + 825 * 24 * 60 * 60_000)

  const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const leafKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })

  const caSpki = caKeys.publicKey.export({ type: 'spki', format: 'der' })
  const leafSpki = leafKeys.publicKey.export({ type: 'spki', format: 'der' })

  const caSki = createHash('sha1').update(extractSpkiBitStringBytes(caSpki)).digest()
  const leafSki = createHash('sha1').update(extractSpkiBitStringBytes(leafSpki)).digest()

  const caName = derName(`CordisX AGY Local CA (${profileId})`, 'CordisX Local Profile Authority')
  const leafName = derName('127.0.0.1', `CordisX AGY Gateway (${profileId})`)

  const caExtensions = derSequence([
    // basicConstraints: critical, cA=TRUE, pathLenConstraint=0
    derExtension('2.5.29.19', true, derSequence([derBoolean(true), derSmallInteger(0)])),
    // keyUsage: critical, keyCertSign (bit 5) | cRLSign (bit 6) => 0x06 with 1 unused bit
    derExtension('2.5.29.15', true, derBitString(Buffer.from([0x06]), 1)),
    // nameConstraints: critical, loopback-only permitted subtrees
    derExtension('2.5.29.30', true, loopbackNameConstraints()),
    // subjectKeyIdentifier
    derExtension('2.5.29.14', false, derOctetString(caSki)),
  ])

  const caSerial = randomBytes(16)
  caSerial[0] = (caSerial[0]! & 0x7f) | 0x01
  const caTbs = derSequence([
    derExplicit(0, derSmallInteger(2)),
    derInteger(caSerial),
    ECDSA_SHA256_ALGORITHM,
    caName,
    derSequence([derUtcOrGeneralizedTime(notBefore), derUtcOrGeneralizedTime(caNotAfter)]),
    caName,
    caSpki,
    derExplicit(3, caExtensions),
  ])
  const caSignature = cryptoSign('sha256', caTbs, caKeys.privateKey)
  const caCertDer = derSequence([caTbs, ECDSA_SHA256_ALGORITHM, derBitString(caSignature, 0)])

  const sanItems = [
    // dNSName [2] IMPLICIT IA5String "localhost"
    derTlv(0x82, Buffer.from('localhost', 'ascii')),
    // iPAddress [7] IMPLICIT OCTET STRING 127.0.0.1
    derTlv(0x87, Buffer.from([127, 0, 0, 1])),
    // iPAddress [7] IMPLICIT OCTET STRING ::1
    derTlv(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])),
  ]

  const leafExtensions = derSequence([
    // basicConstraints: critical, cA=FALSE
    derExtension('2.5.29.19', true, derSequence([])),
    // keyUsage: critical, digitalSignature (bit 0) => 0x80 with 7 unused bits
    derExtension('2.5.29.15', true, derBitString(Buffer.from([0x80]), 7)),
    // extKeyUsage: serverAuth (1.3.6.1.5.5.7.3.1)
    derExtension('2.5.29.37', false, derSequence([derOid('1.3.6.1.5.5.7.3.1')])),
    // subjectKeyIdentifier
    derExtension('2.5.29.14', false, derOctetString(leafSki)),
    // authorityKeyIdentifier: keyIdentifier [0] IMPLICIT OCTET STRING
    derExtension('2.5.29.35', false, derSequence([derTlv(0x80, caSki)])),
    // subjectAltName
    derExtension('2.5.29.17', false, derSequence(sanItems)),
  ])

  const leafSerial = randomBytes(16)
  leafSerial[0] = (leafSerial[0]! & 0x7f) | 0x01
  const leafTbs = derSequence([
    derExplicit(0, derSmallInteger(2)),
    derInteger(leafSerial),
    ECDSA_SHA256_ALGORITHM,
    caName,
    derSequence([derUtcOrGeneralizedTime(notBefore), derUtcOrGeneralizedTime(leafNotAfter)]),
    leafName,
    leafSpki,
    derExplicit(3, leafExtensions),
  ])
  const leafSignature = cryptoSign('sha256', leafTbs, caKeys.privateKey)
  const serverCertDer = derSequence([leafTbs, ECDSA_SHA256_ALGORITHM, derBitString(leafSignature, 0)])

  return {
    caKeyPem: caKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    caCertPem: toPem('CERTIFICATE', caCertDer),
    serverKeyPem: leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    serverCertPem: toPem('CERTIFICATE', serverCertDer),
  }
}

async function writePrivateFileAtomic(target: string, contents: string): Promise<void> {
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(8).toString('hex')}.tmp`)
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  const handle = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600)
  try {
    await handle.chmod(0o600)
    await handle.writeFile(contents, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error(`Refusing to overwrite non-regular TLS file: ${target}`)
    }
    await rename(temp, target)
    if (process.platform !== 'win32') await chmod(target, 0o600)
  } finally {
    await rm(temp, { force: true }).catch(() => undefined)
  }
}

async function readPrivateRegularFile(target: string): Promise<string | undefined> {
  try {
    const metadata = await lstat(target)
    if (!metadata.isFile() || metadata.isSymbolicLink()) return undefined
    if (process.platform !== 'win32' && (metadata.mode & 0o077) !== 0) return undefined
    return await readFile(target, 'utf8')
  } catch {
    return undefined
  }
}

function validateExistingPair(caCertPem: string, serverCertPem: string, serverKeyPem: string): boolean {
  try {
    const ca = new X509Certificate(caCertPem)
    const leaf = new X509Certificate(serverCertPem)
    if (!ca.ca || leaf.ca) return false
    if (!ca.raw.includes(NAME_CONSTRAINTS_OID_DER)) return false
    if (!leaf.verify(ca.publicKey)) return false
    if (!leaf.checkIP('127.0.0.1') || !leaf.checkHost('localhost')) return false
    const minRemainingMs = 7 * 24 * 60 * 60_000
    if (Date.parse(ca.validTo) - Date.now() < minRemainingMs) return false
    if (Date.parse(leaf.validTo) - Date.now() < minRemainingMs) return false
    const derivedPub = createPublicKey(serverKeyPem).export({ type: 'spki', format: 'der' })
    const certPub = leaf.publicKey.export({ type: 'spki', format: 'der' })
    return derivedPub.equals(certPub)
  } catch {
    return false
  }
}

async function readSystemCaBundle(env: NodeJS.ProcessEnv): Promise<string> {
  const candidates = [
    ...(env.SSL_CERT_FILE ? [env.SSL_CERT_FILE] : []),
    ...SYSTEM_CA_CANDIDATES,
  ]
  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate, 'utf8')
      if (text.includes('-----BEGIN CERTIFICATE-----')) return text
    } catch { /* Try next platform bundle location. */ }
  }
  return ''
}

export async function ensureAgyLoopbackTlsBundle(
  profileRoot: string,
  profileId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgyLoopbackTlsBundle> {
  const directory = path.join(profileRoot, 'tls')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(directory, 0o700)
  const dirInfo = await lstat(directory)
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
    throw new Error('Invalid Antigravity profile TLS directory')
  }

  const caCertPath = path.join(directory, 'ca-cert.pem')
  const legacyCaKeyPath = path.join(directory, 'ca-key.pem')
  const serverCertPath = path.join(directory, 'server-cert.pem')
  const serverKeyPath = path.join(directory, 'server-key.pem')
  const combinedCaBundlePath = path.join(directory, 'ca-bundle.pem')

  let caCertPem = await readPrivateRegularFile(caCertPath)
  let serverCertPem = await readPrivateRegularFile(serverCertPath)
  let serverKeyPem = await readPrivateRegularFile(serverKeyPath)

  if (
    !caCertPem || !serverCertPem || !serverKeyPem
    || !validateExistingPair(caCertPem, serverCertPem, serverKeyPem)
  ) {
    // The CA private key is used only to sign this leaf and is never persisted;
    // both certificates are regenerated together on expiry or invalidation.
    const generated = generateAgyLoopbackCertificates(profileId)
    caCertPem = generated.caCertPem
    serverCertPem = generated.serverCertPem
    serverKeyPem = generated.serverKeyPem
    await writePrivateFileAtomic(caCertPath, caCertPem)
    await writePrivateFileAtomic(serverKeyPath, serverKeyPem)
    await writePrivateFileAtomic(serverCertPath, serverCertPem)
  }
  const legacyKey = await lstat(legacyCaKeyPath).catch(() => undefined)
  if (legacyKey && !legacyKey.isDirectory()) await rm(legacyCaKeyPath, { force: true })

  const systemBundle = await readSystemCaBundle(env)
  const combined = systemBundle
    ? `${systemBundle.trimEnd()}\n\n${caCertPem}`
    : caCertPem
  await writePrivateFileAtomic(combinedCaBundlePath, combined)

  return {
    directory,
    caCertPath,
    serverCertPath,
    serverKeyPath,
    combinedCaBundlePath,
    caCertPem,
    serverCertPem,
    serverKeyPem,
  }
}

/** Inject loopback CA trust and NO_PROXY bypass without mutating system keychains. */
export function applyAgyTlsTrustEnvironment(
  env: NodeJS.ProcessEnv,
  tlsBundle: Pick<AgyLoopbackTlsBundle, 'caCertPath' | 'combinedCaBundlePath'>,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  next.AGY_LLM_GATEWAY_CA_CERT = tlsBundle.caCertPath
  next.NODE_EXTRA_CA_CERTS = tlsBundle.caCertPath
  next.SSL_CERT_FILE = tlsBundle.combinedCaBundlePath
  const bypass = ['localhost', '127.0.0.1', '::1']
  for (const key of ['NO_PROXY', 'no_proxy'] as const) {
    const existing = (next[key] ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
    const seen = new Set(existing.map(item => item.toLowerCase()))
    for (const host of bypass) {
      if (!seen.has(host)) existing.push(host)
    }
    next[key] = existing.join(',')
  }
  return next
}
