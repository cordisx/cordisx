import { nativeFileInputs, type PlatformTurnFilesV1 } from '../platform-turn-files.js'

/** Convert only explicitly supplied, validated bytes to ACP prompt parts; no paths are accepted. */
export function acpFileInputs(message: string, files: PlatformTurnFilesV1): {
  readonly prompt: string
  readonly recordInput: string
  readonly images: readonly { readonly type: 'image'; readonly data: string; readonly mimeType: string }[]
} | undefined {
  const parts = nativeFileInputs(files)
  if (!parts) return undefined
  const text = [message]
  const images: { type: 'image'; data: string; mimeType: string }[] = []
  for (const part of parts) {
    if (part.type === 'text') text.push(part.text)
    else {
      const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/u.exec(part.url)
      if (!match) return undefined
      images.push({ type: 'image', mimeType: match[1]!, data: match[2]! })
    }
  }
  const filenames = files.items.map(item => `Attachment: ${item.name}`).join('\n')
  return {
    prompt: text.filter(Boolean).join('\n\n'),
    recordInput: [message, filenames].filter(Boolean).join('\n\n'),
    images,
  }
}
