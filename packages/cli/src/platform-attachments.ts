export const CORDISX_PLATFORM_ATTACHMENTS_CONTRACT = 'cordisx.platform-attachments/v1' as const
export const CORDISX_PLATFORM_WORKSPACE_CONTRACT = 'cordisx.platform-workspace/v1' as const

export const ATTACHMENT_MAX_FILE_BYTES = 25 * 1024 * 1024
export const ATTACHMENT_MAX_TURN_FILES = 10
export const ATTACHMENT_MAX_TURN_TOTAL_BYTES = 50 * 1024 * 1024
export const FILE_REFERENCE_MAX_PER_TURN = 50

export const STAGED_IMAGE_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

/** Metadata for a Host-staged local binary attachment on disk under `~/.cordisx/attachments/<profileId>/`. */
export interface CordisXStagedAttachment {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly mediaType: string
  readonly size: number
  readonly sha256: string
  readonly isImage: boolean
}

/** Input to stage a binary file on the local Host disk without Base64 JSON RPC. */
export interface CordisXAttachmentUploadInput {
  readonly file: Blob | Uint8Array | ArrayBuffer
  readonly name: string
  readonly mediaType?: string
}

export type CordisXAttachmentUploadResult =
  | { readonly ok: true; readonly attachment: CordisXStagedAttachment }
  | { readonly ok: false; readonly error: string; readonly code: string }

export type CordisXAttachmentRemoveResult =
  | { readonly ok: true; readonly removed: boolean }
  | { readonly ok: false; readonly error: string; readonly code: string }

/** Host-owned path-based local binary attachment staging API exposed on `ctx.platform.attachments`. */
export interface CordisXPlatformAttachments {
  readonly contract: typeof CORDISX_PLATFORM_ATTACHMENTS_CONTRACT
  readonly schemaVersion: 1
  readonly limits: {
    readonly maxFileBytes: number
    readonly maxFilesPerTurn: number
    readonly maxTotalBytesPerTurn: number
  }
  upload(input: CordisXAttachmentUploadInput): Promise<CordisXAttachmentUploadResult>
  remove(input: { readonly id: string }): Promise<CordisXAttachmentRemoveResult>
}

/** Lightweight workspace file or directory reference (from `@` mention or `+` browse). */
export interface CordisXFileReference {
  readonly path: string
  readonly relativePath: string
  readonly name: string
  readonly kind: 'file' | 'directory'
  readonly size?: number
}

export interface CordisXWorkspaceSearchEntriesInput {
  readonly cwd: string
  readonly query?: string
  readonly limit?: number
}

export type CordisXWorkspaceSearchEntriesResult =
  | { readonly ok: true; readonly entries: readonly CordisXFileReference[] }
  | { readonly ok: false; readonly error: string; readonly code: string }

/** Fast workspace file and folder search API exposed on `ctx.platform.workspace`. */
export interface CordisXPlatformWorkspace {
  readonly contract: typeof CORDISX_PLATFORM_WORKSPACE_CONTRACT
  readonly schemaVersion: 1
  searchEntries(input: CordisXWorkspaceSearchEntriesInput): Promise<CordisXWorkspaceSearchEntriesResult>
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const STAGED_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u
const MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanPathString(value: unknown, maxLength = 4096): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength
    && !CONTROL_CHAR_PATTERN.test(value)
}

function cleanNameString(value: unknown, maxLength = 256): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength
    && !CONTROL_CHAR_PATTERN.test(value) && value !== '.' && value !== '..' && !/[\\/]/u.test(value)
}

function isAbsolutePathString(value: string): boolean {
  return value.startsWith('/') || /^[a-zA-Z]:[\\/]/u.test(value) || value.startsWith('\\\\')
}

export function isStagedImageMediaType(mediaType: string): boolean {
  return STAGED_IMAGE_MEDIA_TYPES.has(mediaType.toLowerCase())
}

export function validStagedAttachment(value: unknown): value is CordisXStagedAttachment {
  if (!isPlainObject(value)) return false
  const allowed = ['id', 'name', 'path', 'mediaType', 'size', 'sha256', 'isImage']
  if (Object.keys(value).some(key => !allowed.includes(key))) return false
  return typeof value.id === 'string' && STAGED_ID_PATTERN.test(value.id)
    && !value.id.includes('..')
    && cleanNameString(value.name, 256)
    && cleanPathString(value.path, 4096) && isAbsolutePathString(value.path)
    && typeof value.mediaType === 'string' && MEDIA_TYPE_PATTERN.test(value.mediaType)
    && typeof value.size === 'number' && Number.isSafeInteger(value.size)
    && value.size >= 0 && value.size <= ATTACHMENT_MAX_FILE_BYTES
    && typeof value.sha256 === 'string' && SHA256_HEX_PATTERN.test(value.sha256)
    && typeof value.isImage === 'boolean'
}

export function validStagedAttachments(value: unknown): value is readonly CordisXStagedAttachment[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > ATTACHMENT_MAX_TURN_FILES) return false
  let totalBytes = 0
  const seen = new Set<string>()
  for (const item of value) {
    if (!validStagedAttachment(item)) return false
    if (seen.has(item.id)) return false
    seen.add(item.id)
    totalBytes += item.size
    if (totalBytes > ATTACHMENT_MAX_TURN_TOTAL_BYTES) return false
  }
  return true
}

export function validFileReference(value: unknown): value is CordisXFileReference {
  if (!isPlainObject(value)) return false
  const allowed = ['path', 'relativePath', 'name', 'kind', 'size']
  if (Object.keys(value).some(key => !allowed.includes(key))) return false
  if (
    !cleanPathString(value.path, 4096)
    || !cleanPathString(value.relativePath, 4096)
    || !cleanNameString(value.name, 256)
    || (value.kind !== 'file' && value.kind !== 'directory')
  ) {
    return false
  }
  if (
    value.size !== undefined
    && (typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0)
  ) {
    return false
  }
  const segments = value.relativePath.replaceAll('\\', '/').split('/')
  if (segments.some(segment => segment === '..')) return false
  return true
}

export function validFileReferences(value: unknown): value is readonly CordisXFileReference[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_REFERENCE_MAX_PER_TURN) return false
  const seen = new Set<string>()
  for (const item of value) {
    if (!validFileReference(item)) return false
    if (seen.has(item.path)) return false
    seen.add(item.path)
  }
  return true
}

/** Validate optional stagedAttachments/fileReferences on create/submit/steer inputs. Returns error text or undefined. */
export function validateTurnAttachmentFields(input: {
  readonly files?: unknown
  readonly stagedAttachments?: unknown
  readonly fileReferences?: unknown
}): string | undefined {
  if (input.stagedAttachments !== undefined && !validStagedAttachments(input.stagedAttachments)) {
    return 'stagedAttachments must be valid staged attachment references'
  }
  if (input.fileReferences !== undefined && !validFileReferences(input.fileReferences)) {
    return 'fileReferences must be valid workspace file or folder references'
  }
  if (input.files !== undefined && input.stagedAttachments !== undefined) {
    return 'Cannot combine legacy files with stagedAttachments'
  }
  return undefined
}

export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

export function formatStagedAttachmentLine(item: CordisXStagedAttachment): string {
  const label = item.isImage ? 'Attached image' : 'Attached file'
  return `[${label}: ${item.name} (${formatAttachmentBytes(item.size)}) at ${item.path}]`
}

export function formatFileReferenceLine(ref: CordisXFileReference): string {
  return ref.kind === 'directory'
    ? `[Referenced folder: ${ref.path}]`
    : `[Referenced file: ${ref.path}]`
}

/**
 * Format structured path reference lines for staged attachments and workspace `@file`/`@folder` mentions.
 * When `includeImages` is false (e.g. Codex where images are sent as native `{ type: 'localImage', path }`),
 * image attachments are omitted from the text block and only non-image files and workspace references are formatted.
 */
export function formatTurnAttachmentReferences(
  stagedAttachments: readonly CordisXStagedAttachment[] | undefined,
  fileReferences: readonly CordisXFileReference[] | undefined,
  options: { readonly includeImages?: boolean } = {},
): string {
  const lines: string[] = []
  const includeImages = options.includeImages ?? true
  for (const item of stagedAttachments ?? []) {
    if (!includeImages && item.isImage && isStagedImageMediaType(item.mediaType)) continue
    lines.push(formatStagedAttachmentLine(item))
  }
  for (const ref of fileReferences ?? []) {
    lines.push(formatFileReferenceLine(ref))
  }
  return lines.join('\n')
}
