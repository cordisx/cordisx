import { decodableCodexImages } from '../providers/codex-image-decode.js'
import { nativeImageSupport } from '../providers/model-image-support.js'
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
  native: Pick<NativeSubmissionControlServer, 'nativeRequest'>,
  catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>,
  sessionId: string,
  params: Row,
  mode: unknown,
) {
  if (!hasSessionImage(params.input)) return undefined
  if (!reviewedInlineImages(params.input)) return 'session-image-input-unsupported'
  if (!await decodableCodexImages(params.input as readonly unknown[])) return 'session-image-invalid-data'
  if (
    Object.keys(params).some(key =>
      !['input', 'model', 'threadId', 'clientUserMessageId', 'effort', 'serviceTier'].includes(key)
    )
  ) {
    return 'session-image-capability-unconfirmed'
  }
  if (mode !== 'start' || typeof params.model !== 'string' || !params.model) {
    return 'session-image-capability-unconfirmed'
  }
  try {
    const read = row(await native.nativeRequest('thread/read', { threadId: sessionId, includeTurns: false }))
    const thread = row(read.thread)
    if (thread.id !== sessionId || typeof thread.modelProvider !== 'string') {
      return 'session-image-capability-unconfirmed'
    }
    const providers = (await catalog()).filter(item => item.providerId === thread.modelProvider)
    const matches = providers.length === 1 ? providers[0]!.models.filter(item => item.id === params.model) : []
    if (matches.length !== 1) return 'session-image-capability-unconfirmed'
    const provider = providers[0]!
    const nativeAccount = provider.providerId === 'openai' && ['codex', 'codex-config'].includes(provider.pluginId)
    const declared = matches[0]!.supportsImageInput
    if (declared === false) return 'session-image-unsupported'
    if (!nativeAccount && declared !== true) return 'session-image-capability-unconfirmed'
    const runtime = await nativeImageSupport(
      p => native.nativeRequest('model/list', p),
      provider.providerId,
      params.model,
    )
    return runtime === true
      ? undefined
      : runtime === false
      ? 'session-image-unsupported'
      : 'session-image-capability-unconfirmed'
  } catch {
    return 'session-image-capability-unconfirmed'
  }
}
