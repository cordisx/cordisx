import type { PlatformTurnFilesV1 } from '@cordisx/protocol/platform-turn-files/v1'

export type { PlatformTurnFilesV1 }

type NativeFileInput = { type: 'text'; text: string; text_elements: never[] } | { type: 'image'; url: string }

const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

function validFileName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && [...value].length <= 128
    && value !== '.' && value !== '..' && !/[\\/]/u.test(value) && !/\p{Cc}/u.test(value)
}

/** Decode only explicitly supplied bytes. The transport cannot designate a path or URL. */
export function nativeFileInputs(value: unknown): readonly NativeFileInput[] | undefined {
  if (
    !exact(value, ['contract', 'schemaVersion', 'expectedModelId', 'items'])
    || value.contract !== 'cordisx.platform-turn-files/v1' || value.schemaVersion !== 1
    || typeof value.expectedModelId !== 'string' || !value.expectedModelId.trim()
    || [...value.expectedModelId].length > 256
    || !Array.isArray(value.items) || value.items.length < 1 || value.items.length > 2
  ) return undefined
  const native: NativeFileInput[] = []
  let total = 0
  for (const item of value.items) {
    if (
      !exact(item, ['name', 'mediaType', 'data']) || !validFileName(item.name)
      || typeof item.data !== 'string' || item.data.length < 4 || item.data.length > 174_764
    ) return undefined
    try {
      const raw = atob(item.data)
      if (!raw.length || raw.length > 131_072 || btoa(raw) !== item.data || (total += raw.length) > 196_608) {
        return undefined
      }
      const bytes = Uint8Array.from(raw, char => char.charCodeAt(0))
      if (item.mediaType === 'text/plain') {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        if (text.includes('\u0000')) return undefined
        native.push({
          type: 'text',
          text: 'Attached text file ' + JSON.stringify(item.name) + '\n' + text,
          text_elements: [],
        })
      } else {
        const signature = item.mediaType === 'image/png'
          ? [137, 80, 78, 71, 13, 10, 26, 10]
          : item.mediaType === 'image/jpeg'
          ? [255, 216, 255]
          : undefined
        if (!signature?.every((byte, index) => bytes[index] === byte)) return undefined
        native.push({ type: 'image', url: 'data:' + item.mediaType + ';base64,' + item.data })
      }
    } catch {
      return undefined
    }
  }
  return native
}

/** Reserve room for the Host principal and request IDs in the outer binding envelope. */
export function turnFilesFitBinding(input: unknown): boolean {
  const encoded = JSON.stringify(input)
  return typeof encoded === 'string' && new TextEncoder().encode(JSON.stringify(encoded)).length <= 480 * 1024
}

/** Only a bounded file submit can use the additional task transport allowance. */
export function permittedTaskBindingSize(payload: string, size: number, limit: number): boolean {
  if (size <= limit) return true
  if (size > 512 * 1024) return false
  try {
    const envelope = JSON.parse(payload)
    return (envelope?.operation === 'submit'
      || envelope?.operation === 'control-turn' && envelope.input?.action === 'steer'
        && typeof envelope.input?.turnId === 'string')
      && typeof envelope.input?.message === 'string'
      && validTurnFiles(envelope.input.files) && turnFilesFitBinding(envelope.input)
  } catch {
    return false
  }
}

export function validTurnFiles(value: unknown): value is PlatformTurnFilesV1 {
  return nativeFileInputs(value) !== undefined
}
