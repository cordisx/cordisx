/**
 * Pure-JS SHA-256 + NIST P-256 ECDSA (IEEE-P1363) signature verifier used only
 * when WebCrypto `crypto.subtle` is unavailable on plain-HTTP LAN origins.
 * Capture all shared-realm intrinsics at module evaluation before plugins run.
 */
const BigIntCtor = BigInt
const Uint8ArrayCtor = Uint8Array
const Uint32ArrayCtor = Uint32Array
const DataViewCtor = DataView
const decodeBase64 = atob.bind(globalThis)

const K = new Uint32ArrayCtor([
  0x428a2f98,
  0x71374491,
  0xb5c0fbcf,
  0xe9b5dba5,
  0x3956c25b,
  0x59f111f1,
  0x923f82a4,
  0xab1c5ed5,
  0xd807aa98,
  0x12835b01,
  0x243185be,
  0x550c7dc3,
  0x72be5d74,
  0x80deb1fe,
  0x9bdc06a7,
  0xc19bf174,
  0xe49b69c1,
  0xefbe4786,
  0x0fc19dc6,
  0x240ca1cc,
  0x2de92c6f,
  0x4a7484aa,
  0x5cb0a9dc,
  0x76f988da,
  0x983e5152,
  0xa831c66d,
  0xb00327c8,
  0xbf597fc7,
  0xc6e00bf3,
  0xd5a79147,
  0x06ca6351,
  0x14292967,
  0x27b70a85,
  0x2e1b2138,
  0x4d2c6dfc,
  0x53380d13,
  0x650a7354,
  0x766a0abb,
  0x81c2c92e,
  0x92722c85,
  0xa2bfe8a1,
  0xa81a664b,
  0xc24b8b70,
  0xc76c51a3,
  0xd192e819,
  0xd6990624,
  0xf40e3585,
  0x106aa070,
  0x19a4c116,
  0x1e376c08,
  0x2748774c,
  0x34b0bcb5,
  0x391c0cb3,
  0x4ed8aa4a,
  0x5b9cca4f,
  0x682e6ff3,
  0x748f82ee,
  0x78a5636f,
  0x84c87814,
  0x8cc70208,
  0x90befffa,
  0xa4506ceb,
  0xbef9a3f7,
  0xc67178f2,
])

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

export function sha256Bytes(message: Uint8Array): Uint8Array {
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
  const len = message.byteLength
  const bitLenHi = Math.floor(len / 0x20000000)
  const bitLenLo = (len << 3) >>> 0
  const paddedLen = ((len + 9 + 63) >> 6) << 6
  const padded = new Uint8ArrayCtor(paddedLen)
  padded.set(message)
  padded[len] = 0x80
  const view = new DataViewCtor(padded.buffer)
  view.setUint32(paddedLen - 8, bitLenHi, false)
  view.setUint32(paddedLen - 4, bitLenLo, false)
  const w = new Uint32ArrayCtor(64)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ ((~e) & g)
      const temp1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  const out = new Uint8ArrayCtor(32)
  const outView = new DataViewCtor(out.buffer)
  const words = [h0, h1, h2, h3, h4, h5, h6, h7]
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, words[i]!, false)
  return out
}

const ZERO = BigIntCtor(0)
const ONE = BigIntCtor(1)
const TWO = BigIntCtor(2)
const THREE = BigIntCtor(3)
const P = BigIntCtor('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff')
const A = P - THREE
const B = BigIntCtor('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b')
const N = BigIntCtor('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
const GX = BigIntCtor('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296')
const GY = BigIntCtor('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5')

export interface PureP256PublicKey {
  readonly x: bigint
  readonly y: bigint
}

type JacobianPoint = readonly [bigint, bigint, bigint]
const INFINITY: JacobianPoint = [ZERO, ONE, ZERO]

function mod(a: bigint, m: bigint): bigint {
  const r = a % m
  return r >= ZERO ? r : r + m
}

function modInv(a: bigint, m: bigint): bigint {
  let t = ZERO, newT = ONE
  let r = m, newR = mod(a, m)
  while (newR !== ZERO) {
    const q = r / newR
    const nextT = t - q * newT
    t = newT
    newT = nextT
    const nextR = r - q * newR
    r = newR
    newR = nextR
  }
  if (r !== ONE) throw new Error('p256-non-invertible')
  return t < ZERO ? t + m : t
}

function bytesToBigInt(bytes: Uint8Array, start = 0, end = bytes.byteLength): bigint {
  let acc = ZERO
  for (let i = start; i < end; i++) acc = (acc << BigIntCtor(8)) | BigIntCtor(bytes[i]!)
  return acc
}

function decodeBase64Url32(value: unknown): bigint {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value)) {
    throw new Error('p256-jwk-invalid')
  }
  const raw = decodeBase64(value.replaceAll('-', '+').replaceAll('_', '/') + '=')
  if (raw.length !== 32) throw new Error('p256-jwk-invalid')
  let acc = ZERO
  for (let i = 0; i < 32; i++) acc = (acc << BigIntCtor(8)) | BigIntCtor(raw.charCodeAt(i))
  return acc
}

function doubleJacobian(pt: JacobianPoint): JacobianPoint {
  const [X1, Y1, Z1] = pt
  if (Z1 === ZERO || Y1 === ZERO) return INFINITY
  const Y1Sq = mod(Y1 * Y1, P)
  const S = mod(BigIntCtor(4) * X1 * Y1Sq, P)
  const Z1Sq = mod(Z1 * Z1, P)
  const M = mod(THREE * mod(X1 + Z1Sq, P) * mod(X1 - Z1Sq, P), P)
  const X3 = mod(M * M - TWO * S, P)
  const Y1Fourth = mod(Y1Sq * Y1Sq, P)
  const Y3 = mod(M * (S - X3) - BigIntCtor(8) * Y1Fourth, P)
  const Z3 = mod(TWO * Y1 * Z1, P)
  return [X3, Y3, Z3]
}

function addJacobian(p1: JacobianPoint, p2: JacobianPoint): JacobianPoint {
  const [X1, Y1, Z1] = p1
  const [X2, Y2, Z2] = p2
  if (Z1 === ZERO) return p2
  if (Z2 === ZERO) return p1
  const Z1Sq = mod(Z1 * Z1, P)
  const Z2Sq = mod(Z2 * Z2, P)
  const U1 = mod(X1 * Z2Sq, P)
  const U2 = mod(X2 * Z1Sq, P)
  const S1 = mod(Y1 * mod(Z2Sq * Z2, P), P)
  const S2 = mod(Y2 * mod(Z1Sq * Z1, P), P)
  if (U1 === U2) return S1 === S2 ? doubleJacobian(p1) : INFINITY
  const H = mod(U2 - U1, P)
  const R = mod(S2 - S1, P)
  const HSq = mod(H * H, P)
  const HCube = mod(HSq * H, P)
  const U1HSq = mod(U1 * HSq, P)
  const X3 = mod(R * R - HCube - TWO * U1HSq, P)
  const Y3 = mod(R * (U1HSq - X3) - S1 * HCube, P)
  const Z3 = mod(H * Z1 * Z2, P)
  return [X3, Y3, Z3]
}

function mulPoint(k: bigint, px: bigint, py: bigint): JacobianPoint {
  let result: JacobianPoint = INFINITY
  let addend: JacobianPoint = [px, py, ONE]
  let scalar = k
  while (scalar > ZERO) {
    if ((scalar & ONE) === ONE) result = addJacobian(result, addend)
    addend = doubleJacobian(addend)
    scalar >>= ONE
  }
  return result
}

export function importPureP256PublicKey(jwk: JsonWebKey): PureP256PublicKey {
  if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    throw new Error('p256-jwk-invalid')
  }
  const x = decodeBase64Url32(jwk.x)
  const y = decodeBase64Url32(jwk.y)
  if (x < ZERO || x >= P || y < ZERO || y >= P) throw new Error('p256-jwk-invalid')
  const lhs = mod(y * y, P)
  const rhs = mod(mod(x * x, P) * x + A * x + B, P)
  if (lhs !== rhs) throw new Error('p256-jwk-off-curve')
  return { x, y }
}

export function verifyPureP256Sha256(
  key: PureP256PublicKey,
  signature: Uint8Array,
  message: Uint8Array,
): boolean {
  if (signature.byteLength !== 64) return false
  const r = bytesToBigInt(signature, 0, 32)
  const s = bytesToBigInt(signature, 32, 64)
  if (r <= ZERO || r >= N || s <= ZERO || s >= N) return false
  const e = mod(bytesToBigInt(sha256Bytes(message)), N)
  const w = modInv(s, N)
  const u1 = mod(e * w, N)
  const u2 = mod(r * w, N)
  const [rx, , rz] = addJacobian(mulPoint(u1, GX, GY), mulPoint(u2, key.x, key.y))
  if (rz === ZERO) return false
  const zInv = modInv(rz, P)
  const affineX = mod(rx * mod(zInv * zInv, P), P)
  return mod(affineX, N) === r
}
