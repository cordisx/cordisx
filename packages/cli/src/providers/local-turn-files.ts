import { decodableCodexImages } from './codex-image-decode.js'
import type { CordisXPlatformResult, CordisXPlatformSessionRef } from '../contracts.js'
import { nativeFileInputs, type PlatformTurnFilesV1 } from '../platform-turn-files.js'
import type { LocalCodexProviderConfig, ProviderConnection } from './contracts.js'

interface PreparedTurn {
  readonly input: NonNullable<ReturnType<typeof nativeFileInputs>>
  readonly model: string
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
