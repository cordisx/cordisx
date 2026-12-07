import { decodableCodexImages } from '../providers/codex-image-decode.js'
import { nativeFileInputs } from '../platform-turn-files.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import type { NativeSubmissionControlServer } from './native-submission-control-server.js'

type Row = Record<string, unknown>
const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
export const hasSessionImage = (v: unknown) =>
  Array.isArray(v) && v.some(i => row(i).type === 'image' || row(i).type === 'localImage')

/** A delegated attachment can authorize only bounded bytes actually present in the approved call. */
export function reviewedInlineImages(input: unknown): boolean {
  if (!Array.isArray(input) || !hasSessionImage(input)) return false
  const items = []
  for (const value of input) {
    const item = row(value)
    if (item.type === 'text' && typeof item.text === 'string') continue
    if (item.type !== 'image' || Object.keys(item).length !== 2 || typeof item.url !== 'string') return false
    const prefix = /^data:(image\/(?:png|jpeg));base64,/u.exec(item.url)
    if (!prefix) return false
    items.push({ name: 'image', mediaType: prefix[1], data: item.url.slice(prefix[0].length) })
  }
  return nativeFileInputs({
    contract: 'cordisx.platform-turn-files/v1',
    schemaVersion: 1,
    expectedModelId: 'selected',
    items,
  }) !== undefined
}

export async function imageAdmission(
  _native: Pick<NativeSubmissionControlServer, 'nativeRequest'>,
  _catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>,
  _sessionId: string,
  params: Row,
  _mode: unknown,
) {
  if (!hasSessionImage(params.input)) return undefined
  if (!reviewedInlineImages(params.input)) return 'session-image-input-unsupported'
  if (!await decodableCodexImages(params.input as readonly unknown[])) return 'session-image-invalid-data'
  // Model declarations are advisory; a valid user-provided image is forwarded
  // unchanged and the selected service decides whether it can process it.
  return undefined
}
