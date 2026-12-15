import { AttachmentStagingError, verifyStagedAttachments } from '../launcher/attachment-staging.js'
import { appendEnvelopeContext, MESSAGE_ENVELOPE_PREFIX, parseMessageEnvelope } from '../launcher/message-envelope.js'
import {
  type CordisXFileReference,
  type CordisXStagedAttachment,
  formatTurnAttachmentReferences,
  isStagedImageMediaType,
  validFileReferences,
} from '../platform-attachments.js'
import { decodableCodexImages } from './codex-image-decode.js'
import type { CordisXPlatformResult, CordisXPlatformSessionRef } from '../contracts.js'
import { nativeFileInputs, type PlatformTurnFilesV1 } from '../platform-turn-files.js'
import type { LocalCodexProviderConfig, ProviderConnection } from './contracts.js'

export type CodexTurnInputItem =
  | { readonly type: 'text'; readonly text: string; readonly text_elements: never[] }
  | { readonly type: 'image'; readonly url: string }
  | { readonly type: 'localImage'; readonly path: string }

interface PreparedTurn {
  readonly input: readonly CodexTurnInputItem[]
  readonly model?: string
}

export async function prepareFileTurn(
  connection: Pick<ProviderConnection, 'readSession'>,
  session: CordisXPlatformSessionRef,
  message: string,
  files: PlatformTurnFilesV1,
  mappings: LocalCodexProviderConfig['modelMappings'],
  activeTurnId?: string,
): Promise<CordisXPlatformResult<PreparedTurn>> {
  const items = nativeFileInputs(files)
  if (!items) return { ok: false, error: { code: 'invalid-request', message: 'Invalid turn files' } }
  const current = await connection.readSession(session)
  if (!current.ok) return current
  if (
    current.value.ref.providerId !== session.providerId || current.value.ref.remoteSessionId !== session.remoteSessionId
    || current.value.state !== 'active' || current.value.connectionState === 'resume-required'
    || current.value.model.modelId !== files.expectedModelId
    || (activeTurnId === undefined
      ? current.value.turns.some(turn => turn.state === 'in-progress')
      : !current.value.turns.some(turn => turn.id === activeTurnId && turn.state === 'in-progress'))
  ) {
    return {
      ok: false,
      error: { code: 'invalid-request', message: 'The session or selected model cannot accept these files' },
    }
  }
  const hasImage = items.some(item => item.type === 'image')
  const mapping = mappings?.find(row => row.modelId === files.expectedModelId)
  const nativeModel = mapping?.sourceModelId ?? files.expectedModelId
  if (hasImage && !await decodableCodexImages(items)) {
    return { ok: false, error: { code: 'invalid-request', message: 'The selected image could not be decoded' } }
  }
  return {
    ok: true,
    value: {
      model: nativeModel,
      input: message ? [{ type: 'text', text: message, text_elements: [] }, ...items] : items,
    },
  }
}

/**
 * Project path-based staged attachments and workspace file/folder references for Codex App Server:
 * - Staged images -> native `{ type: 'localImage', path }` (zero Base64!)
 * - Non-image files and `@file`/`@folder` references -> clean structured text path lines.
 */
export async function prepareStagedTurnInput(options: {
  readonly message: string
  readonly stagedAttachments?: readonly CordisXStagedAttachment[]
  readonly fileReferences?: readonly CordisXFileReference[]
  readonly stagingDir?: string
}): Promise<CordisXPlatformResult<PreparedTurn>> {
  let verified: readonly CordisXStagedAttachment[] = []
  if (options.stagedAttachments !== undefined && options.stagedAttachments.length > 0) {
    try {
      verified = await verifyStagedAttachments({
        attachments: options.stagedAttachments,
        ...(options.stagingDir === undefined ? {} : { stagingDir: options.stagingDir }),
      })
    } catch (error) {
      const message = error instanceof AttachmentStagingError ? error.message : 'Invalid staged attachments'
      return { ok: false, error: { code: 'invalid-request', message } }
    }
  }
  if (
    options.fileReferences !== undefined && options.fileReferences.length > 0
    && !validFileReferences(options.fileReferences)
  ) {
    return { ok: false, error: { code: 'invalid-request', message: 'Invalid workspace file references' } }
  }

  const refBlock = formatTurnAttachmentReferences(verified, options.fileReferences, { includeImages: false })
  const combinedText = refBlock.length > 0 && options.message.startsWith(MESSAGE_ENVELOPE_PREFIX)
      && parseMessageEnvelope(options.message).version === 2
    ? appendEnvelopeContext(options.message, refBlock)
    : [options.message, refBlock].filter(part => part.length > 0).join('\n\n')
  const items: CodexTurnInputItem[] = []
  if (combinedText.length > 0) {
    items.push({ type: 'text', text: combinedText, text_elements: [] })
  }
  for (const item of verified) {
    if (item.isImage && isStagedImageMediaType(item.mediaType)) {
      items.push({ type: 'localImage', path: item.path })
    }
  }
  if (items.length === 0) {
    return { ok: false, error: { code: 'invalid-request', message: 'Turn input must not be empty' } }
  }
  return { ok: true, value: { input: items } }
}

/** Unified Codex turn/steer input builder supporting legacy `files`, path-based `stagedAttachments`, and `fileReferences`. */
export async function prepareCodexTurnInput(
  connection: Pick<ProviderConnection, 'readSession'>,
  input: {
    readonly session: CordisXPlatformSessionRef
    readonly message: string
    readonly files?: PlatformTurnFilesV1
    readonly stagedAttachments?: readonly CordisXStagedAttachment[]
    readonly fileReferences?: readonly CordisXFileReference[]
  },
  mappings: LocalCodexProviderConfig['modelMappings'],
  activeTurnId?: string,
): Promise<CordisXPlatformResult<PreparedTurn>> {
  if (input.files && input.stagedAttachments?.length) {
    return {
      ok: false,
      error: { code: 'invalid-request', message: 'Cannot combine legacy files with staged attachments' },
    }
  }
  if (input.files) {
    const legacy = await prepareFileTurn(connection, input.session, input.message, input.files, mappings, activeTurnId)
    if (!legacy.ok || !input.fileReferences?.length) return legacy
    if (!validFileReferences(input.fileReferences)) {
      return { ok: false, error: { code: 'invalid-request', message: 'Invalid workspace file references' } }
    }
    const refBlock = formatTurnAttachmentReferences(undefined, input.fileReferences)
    return {
      ok: true,
      value: {
        ...legacy.value,
        input: [...legacy.value.input, { type: 'text', text: refBlock, text_elements: [] }],
      },
    }
  }
  if (input.stagedAttachments?.length || input.fileReferences?.length) {
    return await prepareStagedTurnInput({
      message: input.message,
      ...(input.stagedAttachments ? { stagedAttachments: input.stagedAttachments } : {}),
      ...(input.fileReferences ? { fileReferences: input.fileReferences } : {}),
    })
  }
  return { ok: true, value: { input: [{ type: 'text', text: input.message, text_elements: [] }] } }
}
