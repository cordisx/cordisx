import type {
  CordisXModelDescriptor,
  CordisXPlatformResult,
  CordisXSessionProjection,
  CordisXTaskControlOutcome,
} from '../contracts.js'
import type { ConfigureIdleModelV1 } from '../platform-creation-settings.js'
import { HeadlessSettingsObserver } from '../launcher/headless-settings-observer.js'
import type { CodexAppServerRpc } from './codex-app-server.js'

export async function configureIdleModel(request: ConfigureIdleModelV1, options: {
  rpc: CodexAppServerRpc
  sourceModel: string
  sourceProvider: string
  models(): Promise<CordisXPlatformResult<readonly CordisXModelDescriptor[]>>
  read(): Promise<CordisXPlatformResult<CordisXSessionProjection>>
  record(): Promise<void>
  beforeEffect?: () => boolean
}): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
  if (!options.rpc.subscribeNotifications) {
    return { ok: false, error: { code: 'adapter-read-only', message: 'Settings observation is unavailable' } }
  }
  const models = await options.models()
  if (!models.ok) return models
  const model = models.value.find(m =>
    m.ref.providerId === request.session.providerId && m.ref.modelId === request.modelId
  )
  if (!model || request.effort && !model.features?.includes('reasoning-effort/' + request.effort)) {
    return { ok: false, error: { code: 'invalid-model', message: 'The requested model or effort is unavailable' } }
  }
  const chat = await options.read()
  if (!chat.ok) return chat
  if (
    chat.value.state !== 'active' || chat.value.model.modelId !== request.expectedModelId
    || chat.value.turns.some(t => t.state === 'in-progress' || t.state === 'unknown')
  ) return { ok: false, error: { code: 'invalid-request', message: 'The session or model changed' } }
  const clearSpeed = request.modelId !== request.expectedModelId && !model.features?.includes('fast-mode/v1')
    && (chat.value.fastMode === true || models.value.some(m =>
      m.ref.providerId === request.session.providerId
      && m.ref.modelId === request.expectedModelId && m.features?.includes('fast-mode/v1')
    ))
  const observer = new HeadlessSettingsObserver(options.rpc), threadId = request.session.remoteSessionId
  try {
    const revision = observer.revision(threadId)
    await options.rpc.request(
      'thread/settings/update',
      {
        threadId,
        model: options.sourceModel,
        ...(request.effort ? { effort: request.effort } : {}),
        ...(clearSpeed ? { serviceTier: null } : {}),
      },
      undefined,
      options.beforeEffect,
    )
    const effective = await observer.wait(threadId, revision)
    if (
      effective?.model !== options.sourceModel || effective.modelProvider !== options.sourceProvider
      || request.effort && effective.effort !== request.effort
      || clearSpeed && effective.serviceTier !== null && effective.serviceTier !== 'default'
    ) {
      return {
        ok: false,
        error: { code: 'adapter-failure', message: 'The effective model settings could not be confirmed' },
      }
    }
    await options.record()
    const updated = await options.read()
    if (
      !updated.ok || updated.value.model.modelId !== request.modelId || clearSpeed && updated.value.fastMode !== false
    ) {
      return {
        ok: false,
        error: { code: 'adapter-failure', message: 'The updated session projection could not be confirmed' },
      }
    }
    const {
      turns: _turns,
      pendingQuestions: _questions,
      connectionState: _state,
      executionPolicy: _policy,
      ...session
    } = updated.value
    return {
      ok: true,
      value: { action: 'configure-model-v1', session, ...(request.effort ? { effort: request.effort } : {}) },
    }
  } finally {
    observer.close()
  }
}
