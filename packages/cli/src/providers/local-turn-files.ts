import { decodableCodexImages } from './codex-image-decode.js'
import type { CordisXPlatformResult, CordisXPlatformSessionRef } from '../contracts.js'
import { nativeFileInputs, type PlatformTurnFilesV1 } from '../platform-turn-files.js'
import type { LocalCodexProviderConfig, ProviderConnection } from './contracts.js'

interface PreparedTurn {
  readonly input: NonNullable<ReturnType<typeof nativeFileInputs>>
  readonly model: string
}

function imageRefusal(reason: 'unsupported' | 'capability-unconfirmed'): CordisXPlatformResult<PreparedTurn> {
  return {
    ok: false,
    error: {
      code: 'invalid-request',
      message: reason === 'unsupported'
        ? 'This model does not accept image inputs'
        : 'Image input capability is unconfirmed',
      fileInput: { kind: 'image', reason, dispatch: 'not-dispatched' },
    },
  }
}

export async function prepareFileTurn(
  connection: Pick<ProviderConnection, 'listModels' | 'readSession'>,
  session: CordisXPlatformSessionRef,
  message: string,
  files: PlatformTurnFilesV1,
  mappings: LocalCodexProviderConfig['modelMappings'],
  runtimeImageSupport?: (model: string) => Promise<boolean | undefined>,
): Promise<CordisXPlatformResult<PreparedTurn>> {
  const items = nativeFileInputs(files)
  if (!items) return { ok: false, error: { code: 'invalid-request', message: 'Invalid turn files' } }
  const [models, current] = await Promise.all([connection.listModels(), connection.readSession(session)])
  if (!current.ok) return current
  if (
    current.value.ref.providerId !== session.providerId || current.value.ref.remoteSessionId !== session.remoteSessionId
    || current.value.state !== 'active' || current.value.connectionState === 'resume-required'
    || current.value.model.modelId !== files.expectedModelId
    || current.value.turns.some(turn => turn.state === 'in-progress')
  ) {
    return {
      ok: false,
      error: { code: 'invalid-request', message: 'The session or selected model cannot accept these files' },
    }
  }
  const hasImage = items.some(item => item.type === 'image')
  if (!models.ok) {
    return hasImage && ['adapter-unavailable', 'adapter-failure', 'timeout'].includes(models.error.code)
      ? imageRefusal('capability-unconfirmed')
      : models
  }
  const matching = models.value.filter(item =>
    item.ref.providerId === session.providerId && item.ref.modelId === files.expectedModelId
  )
  const features = matching.length === 1 ? matching[0]?.features : undefined
  if (hasImage) {
    const supported = features?.includes('turn-input-images/v1')
    const unsupported = features?.includes('turn-input-images-unsupported/v1')
    if (!supported || unsupported || !features?.includes('turn-input-files/v1')) {
      return imageRefusal(unsupported && !supported ? 'unsupported' : 'capability-unconfirmed')
    }
  }
  if (!features?.includes('turn-input-files/v1')) {
    return { ok: false, error: { code: 'invalid-request', message: 'The selected model cannot accept these files' } }
  }
  const mapping = mappings?.find(row => row.modelId === files.expectedModelId)
  const nativeModel = mapping?.sourceModelId ?? files.expectedModelId
  if (hasImage && runtimeImageSupport) {
    const observed = await runtimeImageSupport(nativeModel)
    if (observed !== true) return imageRefusal(observed === false ? 'unsupported' : 'capability-unconfirmed')
  }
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
