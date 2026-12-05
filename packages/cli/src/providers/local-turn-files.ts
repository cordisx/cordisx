import type { CordisXPlatformResult, CordisXPlatformSessionRef } from '../contracts.js'
import { nativeFileInputs, type PlatformTurnFilesV1 } from '../platform-turn-files.js'
import type { LocalCodexProviderConfig, ProviderConnection } from './contracts.js'

interface PreparedTurn {
  readonly input: NonNullable<ReturnType<typeof nativeFileInputs>>
  readonly model: string
}

export async function prepareFileTurn(
  connection: Pick<ProviderConnection, 'listModels' | 'readSession'>,
  session: CordisXPlatformSessionRef,
  message: string,
  files: PlatformTurnFilesV1,
  mappings: LocalCodexProviderConfig['modelMappings'],
): Promise<CordisXPlatformResult<PreparedTurn>> {
  const items = nativeFileInputs(files)
  if (!items) return { ok: false, error: { code: 'invalid-request', message: 'Invalid turn files' } }
  const [models, current] = await Promise.all([connection.listModels(), connection.readSession(session)])
  if (!models.ok) return models
  if (!current.ok) return current
  const model = models.value.find(item =>
    item.ref.providerId === session.providerId && item.ref.modelId === files.expectedModelId
  )
  if (
    current.value.ref.providerId !== session.providerId || current.value.ref.remoteSessionId !== session.remoteSessionId
    || current.value.state !== 'active' || current.value.connectionState === 'resume-required'
    || current.value.model.modelId !== files.expectedModelId
    || current.value.turns.some(turn => turn.state === 'in-progress')
    || !model?.features?.includes('turn-input-files/v1')
    || items.some(item => item.type === 'image') && !model.features.includes('turn-input-images/v1')
  ) {
    return {
      ok: false,
      error: { code: 'invalid-request', message: 'The session or selected model cannot accept these files' },
    }
  }
  const mapping = mappings?.find(row => row.modelId === files.expectedModelId)
  return {
    ok: true,
    value: {
      model: mapping?.sourceModelId ?? files.expectedModelId,
      input: message ? [{ type: 'text', text: message, text_elements: [] }, ...items] : items,
    },
  }
}
