import { AttachmentStagingError, verifyStagedAttachments } from '../launcher/attachment-staging.js'
import { appendEnvelopeContext, MESSAGE_ENVELOPE_PREFIX, parseMessageEnvelope } from '../launcher/message-envelope.js'
import {
  type CordisXFileReference,
  type CordisXStagedAttachment,
  formatTurnAttachmentReferences,
  validFileReferences,
} from '../platform-attachments.js'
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

/**
 * Format path-based staged attachments (images + arbitrary files) and workspace `@file`/`@folder` references
 * for ACP runtimes (Claude Code, AGY, Aiden) using verified local file paths on disk.
 */
export async function acpStagedInputs(options: {
  readonly message: string
  readonly stagedAttachments?: readonly CordisXStagedAttachment[]
  readonly fileReferences?: readonly CordisXFileReference[]
  readonly stagingDir?: string
}): Promise<
  | { readonly ok: true; readonly prompt: string; readonly recordInput: string }
  | { readonly ok: false; readonly message: string }
> {
  let verified: readonly CordisXStagedAttachment[] = []
  if (options.stagedAttachments !== undefined && options.stagedAttachments.length > 0) {
    try {
      verified = await verifyStagedAttachments({
        attachments: options.stagedAttachments,
        ...(options.stagingDir === undefined ? {} : { stagingDir: options.stagingDir }),
      })
    } catch (error) {
      return {
        ok: false,
        message: error instanceof AttachmentStagingError ? error.message : 'Invalid staged attachments',
      }
    }
  }
  if (
    options.fileReferences !== undefined && options.fileReferences.length > 0
    && !validFileReferences(options.fileReferences)
  ) {
    return { ok: false, message: 'Invalid workspace file references' }
  }
  const refs = formatTurnAttachmentReferences(verified, options.fileReferences, { includeImages: true })
  const isV2Envelope = options.message.startsWith(MESSAGE_ENVELOPE_PREFIX)
    && parseMessageEnvelope(options.message).version === 2
  const prompt = refs && isV2Envelope
    ? appendEnvelopeContext(options.message, refs)
    : [options.message, refs].filter(Boolean).join('\n\n')
  const summaryLines = [
    ...verified.map(item => `Attachment: ${item.name}`),
    ...(options.fileReferences ?? []).map(ref =>
      ref.kind === 'directory' ? `Folder: ${ref.relativePath}/` : `File: ${ref.relativePath}`
    ),
  ].join('\n')
  const recordInput = summaryLines && isV2Envelope
    ? appendEnvelopeContext(options.message, summaryLines)
    : [options.message, summaryLines].filter(Boolean).join('\n\n')
  if (!prompt) return { ok: false, message: 'Turn input must not be empty' }
  return { ok: true, prompt, recordInput }
}
