export interface AnnexBNalUnit {
  readonly startCodeLength: 3 | 4
  readonly nalType: number
  /** NAL unit bytes WITHOUT leading Annex-B start code. */
  readonly payload: Uint8Array
}

export interface ParsedH264AccessUnit {
  /** Complete Annex-B byte buffer (4-byte start codes; SPS+PPS prepended on IDR keyframes). */
  readonly data: Uint8Array
  readonly isKeyframe: boolean
  readonly codec?: string | undefined
  readonly nalTypes: readonly number[]
}

export interface JpegPixelDimensions {
  readonly width: number
  readonly height: number
}

const START_CODE_4 = Uint8Array.from([0x00, 0x00, 0x00, 0x01])
const NAL_TYPE_NON_IDR = 1
const NAL_TYPE_IDR = 5
const NAL_TYPE_SEI = 6
const NAL_TYPE_SPS = 7
const NAL_TYPE_PPS = 8
const NAL_TYPE_AUD = 9

function isVclNal(nalType: number): boolean {
  return nalType === NAL_TYPE_NON_IDR || nalType === NAL_TYPE_IDR
}

function isJpegSofMarker(marker: number): boolean {
  if (marker < 0xc0 || marker > 0xcf) return false
  // 0xC4 = DHT, 0xC8 = JPG extension, 0xCC = DAC — all other 0xC0..0xCF markers are Start Of Frame (SOF0..SOF15).
  return marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
}

/**
 * Parse the true encoded pixel dimensions (`width`, `height`) from a JPEG buffer's SOF0/SOF2 marker.
 * Avoids relying on CSS `deviceWidth`/`deviceHeight` so Retina 2x `captureScreenshot` vs 1.5x
 * `startScreencast` mixed resolutions are always detected accurately.
 */
export function parseJpegDimensions(bytes: Uint8Array): JpegPixelDimensions | undefined {
  const len = bytes.byteLength
  if (len < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return undefined
  }
  let offset = 2
  while (offset + 1 < len) {
    // Advance to next 0xFF marker prefix.
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    while (offset < len && bytes[offset] === 0xff) {
      offset += 1
    }
    if (offset >= len) break
    const marker = bytes[offset]!
    offset += 1

    // EOI (0xD9) or SOS (0xDA) means we reached the end of headers without finding SOF.
    if (marker === 0xd9 || marker === 0xda) {
      break
    }
    // Standalone markers with no length payload: stuffed 0x00, TEM 0x01, RST0..7 0xD0..0xD7, SOI 0xD8.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue
    }
    if (offset + 2 > len) break
    const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!
    if (segmentLength < 2 || offset + segmentLength > len) {
      break
    }
    if (isJpegSofMarker(marker) && segmentLength >= 7) {
      // Layout after marker: [lenHi, lenLo, samplePrecision, heightHi, heightLo, widthHi, widthLo, ...]
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!
      if (width > 0 && height > 0) {
        return { width, height }
      }
      return undefined
    }
    offset += segmentLength
  }
  return undefined
}

/**
 * Derive an RFC 6381 `avc1.PPCCLL` WebCodecs codec string from a raw H.264 SPS NAL unit
 * (excluding the Annex-B start code). Returns `undefined` if bytes are too short or not an SPS.
 */
export function deriveAvcCodecFromSps(spsPayload: Uint8Array): string | undefined {
  if (spsPayload.byteLength < 4 || (spsPayload[0]! & 0x1f) !== NAL_TYPE_SPS) {
    return undefined
  }
  const profileIdc = spsPayload[1]!.toString(16).padStart(2, '0').toUpperCase()
  const constraintFlags = spsPayload[2]!.toString(16).padStart(2, '0').toUpperCase()
  const levelIdc = spsPayload[3]!.toString(16).padStart(2, '0').toUpperCase()
  return `avc1.${profileIdc}${constraintFlags}${levelIdc}`
}

/**
 * Find the byte offset and length (3 or 4) of the next Annex-B start code (`0x000001` or `0x00000001`)
 * starting at or after `fromIndex`.
 */
export function findNextAnnexBStartCode(
  bytes: Uint8Array,
  fromIndex = 0,
): { readonly index: number; readonly length: 3 | 4 } | undefined {
  const len = bytes.byteLength
  let i = Math.max(0, fromIndex)
  while (i + 2 < len) {
    if (bytes[i] === 0x00 && bytes[i + 1] === 0x00) {
      if (bytes[i + 2] === 0x01) {
        return { index: i, length: 3 }
      }
      if (i + 3 < len && bytes[i + 2] === 0x00 && bytes[i + 3] === 0x01) {
        return { index: i, length: 4 }
      }
    }
    i += 1
  }
  return undefined
}

/** Parse a complete Annex-B byte buffer into individual NAL units (start codes stripped). */
export function parseAnnexBNalUnits(bytes: Uint8Array): readonly AnnexBNalUnit[] {
  const result: AnnexBNalUnit[] = []
  let current = findNextAnnexBStartCode(bytes, 0)
  while (current) {
    const nalStart = current.index + current.length
    const next = findNextAnnexBStartCode(bytes, nalStart)
    const nalEnd = next ? next.index : bytes.byteLength
    if (nalEnd > nalStart) {
      const payload = bytes.subarray(nalStart, nalEnd)
      result.push({
        startCodeLength: current.length,
        nalType: payload[0]! & 0x1f,
        payload,
      })
    }
    current = next
  }
  return result
}

function concatAnnexBNals(nals: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const nal of nals) {
    total += START_CODE_4.byteLength + nal.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const nal of nals) {
    out.set(START_CODE_4, offset)
    offset += START_CODE_4.byteLength
    out.set(nal, offset)
    offset += nal.byteLength
  }
  return out
}

function isFirstSliceOfPicture(nalPayload: Uint8Array): boolean {
  // In H.264 slice_header, first_mb_in_slice is ue(v). Value 0 encodes as a single leading '1' bit (0x80).
  return nalPayload.byteLength >= 2 && (nalPayload[1]! & 0x80) !== 0
}

/**
 * Streaming Annex-B H.264 Access Unit splitter.
 * - Handles arbitrary chunk splits across 3-byte and 4-byte start codes
 * - Splits Access Units deterministically on AUD (type 9), parameter-set headers, or first-slice boundaries
 * - Caches latest SPS (7) and PPS (8) NALUs
 * - Prepends cached SPS+PPS (strictly after any leading AUD) to every IDR keyframe (5) that lacks them
 *   so late-joining or reset WebCodecs decoders can initialize immediately
 */
export class AnnexBAccessUnitSplitter {
  private pendingBytes = new Uint8Array(0)
  private currentAuNals: AnnexBNalUnit[] = []
  private currentAuHasVcl = false
  private seenAud = false
  private latestSps?: Uint8Array | undefined
  private latestPps?: Uint8Array | undefined
  private latestCodec?: string | undefined

  get sps(): Uint8Array | undefined {
    return this.latestSps
  }

  get pps(): Uint8Array | undefined {
    return this.latestPps
  }

  get codec(): string | undefined {
    return this.latestCodec
  }

  get hasSeenAud(): boolean {
    return this.seenAud
  }

  get hasPendingData(): boolean {
    return this.pendingBytes.byteLength > 0 || this.currentAuHasVcl
  }

  private emitCurrentAu(out: ParsedH264AccessUnit[]): void {
    if (this.currentAuNals.length === 0 || !this.currentAuHasVcl) {
      return
    }
    const nals = this.currentAuNals
    this.currentAuNals = []
    this.currentAuHasVcl = false

    let hasIdr = false
    let hasSps = false
    let hasPps = false
    for (const nal of nals) {
      if (nal.nalType === NAL_TYPE_IDR) hasIdr = true
      else if (nal.nalType === NAL_TYPE_SPS) hasSps = true
      else if (nal.nalType === NAL_TYPE_PPS) hasPps = true
    }

    const orderedPayloads: Uint8Array[] = []
    const nalTypes: number[] = []
    const needsPrependedHeaders = hasIdr && (!hasSps || !hasPps) && this.latestSps && this.latestPps
    let startIdx = 0

    // Per H.264 Annex-B spec, an AUD NAL unit MUST remain the very first NAL in the Access Unit.
    if (needsPrependedHeaders && nals[0]?.nalType === NAL_TYPE_AUD) {
      orderedPayloads.push(nals[0].payload)
      nalTypes.push(NAL_TYPE_AUD)
      startIdx = 1
    }
    if (needsPrependedHeaders) {
      if (!hasSps && this.latestSps) {
        orderedPayloads.push(this.latestSps)
        nalTypes.push(NAL_TYPE_SPS)
      }
      if (!hasPps && this.latestPps) {
        orderedPayloads.push(this.latestPps)
        nalTypes.push(NAL_TYPE_PPS)
      }
    }
    for (let i = startIdx; i < nals.length; i += 1) {
      const nal = nals[i]!
      orderedPayloads.push(nal.payload)
      nalTypes.push(nal.nalType)
    }

    out.push({
      data: concatAnnexBNals(orderedPayloads),
      isKeyframe: hasIdr,
      codec: this.latestCodec,
      nalTypes,
    })
  }

  private ingestNal(nal: AnnexBNalUnit, out: ParsedH264AccessUnit[]): void {
    const nalType = nal.nalType
    if (nalType === NAL_TYPE_AUD) {
      this.seenAud = true
    } else if (nalType === NAL_TYPE_SPS) {
      this.latestSps = Uint8Array.from(nal.payload)
      this.latestCodec = deriveAvcCodecFromSps(this.latestSps) ?? this.latestCodec
    } else if (nalType === NAL_TYPE_PPS) {
      this.latestPps = Uint8Array.from(nal.payload)
    }

    // Standard H.264 AU boundary detection:
    // If the active AU already contains a VCL slice and we hit a non-VCL delimiter/header (AUD/SPS/PPS/SEI)
    // or a new VCL slice whose first_mb_in_slice == 0, flush the completed AU first.
    if (this.currentAuHasVcl) {
      const startsNewAu = nalType === NAL_TYPE_AUD
        || nalType === NAL_TYPE_SPS
        || nalType === NAL_TYPE_PPS
        || nalType === NAL_TYPE_SEI
        || (isVclNal(nalType) && isFirstSliceOfPicture(nal.payload))
      if (startsNewAu) {
        this.emitCurrentAu(out)
      }
    }

    this.currentAuNals.push({
      startCodeLength: nal.startCodeLength,
      nalType,
      payload: Uint8Array.from(nal.payload),
    })
    if (isVclNal(nalType)) {
      this.currentAuHasVcl = true
    }
  }

  /** Push raw Annex-B bytes from ffmpeg stdout; returns any complete Access Units ready now. */
  push(chunk: Uint8Array): readonly ParsedH264AccessUnit[] {
    if (chunk.byteLength === 0) return []
    const combined = new Uint8Array(this.pendingBytes.byteLength + chunk.byteLength)
    combined.set(this.pendingBytes, 0)
    combined.set(chunk, this.pendingBytes.byteLength)

    const out: ParsedH264AccessUnit[] = []
    let current = findNextAnnexBStartCode(combined, 0)
    if (!current) {
      // Keep only the last 3 bytes in case a 4-byte start code straddles the chunk boundary.
      this.pendingBytes = combined.byteLength > 3 ? combined.subarray(combined.byteLength - 3) : combined
      return out
    }

    while (current) {
      const nalStart = current.index + current.length
      const next = findNextAnnexBStartCode(combined, nalStart)
      if (!next) {
        // Incomplete trailing NAL — keep from this start code onward for the next chunk or flush().
        this.pendingBytes = Uint8Array.from(combined.subarray(current.index))
        return out
      }
      if (next.index > nalStart) {
        const payload = combined.subarray(nalStart, next.index)
        this.ingestNal(
          {
            startCodeLength: current.length,
            nalType: payload[0]! & 0x1f,
            payload,
          },
          out,
        )
      }
      current = next
    }

    this.pendingBytes = new Uint8Array(0)
    return out
  }

  /**
   * Flush any buffered trailing NAL / Access Unit (e.g. at end-of-stream or after a safe idle pause
   * when no AUD delimiter followed the final frame).
   */
  flush(): readonly ParsedH264AccessUnit[] {
    const out: ParsedH264AccessUnit[] = []
    if (this.pendingBytes.byteLength > 0) {
      const trailing = parseAnnexBNalUnits(this.pendingBytes)
      this.pendingBytes = new Uint8Array(0)
      for (const nal of trailing) {
        this.ingestNal(nal, out)
      }
    }
    this.emitCurrentAu(out)
    return out
  }

  reset(): void {
    this.pendingBytes = new Uint8Array(0)
    this.currentAuNals = []
    this.currentAuHasVcl = false
    this.seenAud = false
    this.latestSps = undefined
    this.latestPps = undefined
    this.latestCodec = undefined
  }
}
