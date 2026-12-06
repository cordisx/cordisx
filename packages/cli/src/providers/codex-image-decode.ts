import { crc32 } from 'node:zlib'

function validPngChunks(bytes: Buffer): boolean {
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + 8 + length
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false
    const last = bytes.toString('ascii', offset + 4, offset + 8) === 'IEND'
    offset = end + 4
    if (last) return length === 0 && offset === bytes.length
  }
  return false
}

/** The native runtime may replace an undecodable image with text. Check the supplied bytes before dispatch. */
export async function decodableCodexImages(inputs: readonly unknown[]): Promise<boolean> {
  const images = inputs.filter((item): item is { type: 'image'; url: string } =>
    !!item && typeof item === 'object' && 'type' in item && item.type === 'image'
  )
  if (!images.length) return true
  try {
    const { default: sharp } = await import('sharp')
    for (const { url } of images) {
      const comma = url.indexOf(',')
      const bytes = Buffer.from(url.slice(comma + 1), 'base64')
      const decoder = sharp(bytes, { failOn: 'warning' })
      const metadata = await decoder.metadata()
      const expected = url.startsWith('data:image/png;') ? 'png' : 'jpeg'
      if (metadata.format !== expected || expected === 'png' && !validPngChunks(bytes)) return false
      await decoder.resize(1, 1, { fit: 'inside' }).raw().toBuffer()
    }
    return true
  } catch {
    return false
  }
}
