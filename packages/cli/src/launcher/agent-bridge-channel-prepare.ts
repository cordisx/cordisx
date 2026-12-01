import { type ChatExecutionSettings, nativeExecutionStart } from '../chat-execution-settings.js'
import { type ContinuationConfiguration, continuationStartMatches } from './channel-continuation-config.js'
import type { AgentBridgeCodexAuthority } from './agent-bridge.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export interface ChannelPreparedCodexRequest {
  readonly operationId: string
  readonly providerId: string
  readonly model: string
  readonly projectId: string
  readonly execution: ChatExecutionSettings
  readonly serviceTier?: 'priority' | 'default' | null
  readonly source?: ContinuationConfiguration
}

export type ChannelPreparedCodexResult =
  | { readonly state: 'prepared'; readonly sessionId: string }
  | { readonly state: 'failed' | 'unknown'; readonly code: string; readonly sessionId?: string }

export type ChannelCodexPrepare = (
  request: ChannelPreparedCodexRequest,
  allowed: () => Promise<boolean>,
  current: () => boolean,
) => Promise<ChannelPreparedCodexResult>

/** Create only an idle target; the Channel owner commits its binding before any business turn. */
export async function prepareChannelCodexSession(input: {
  readonly authority: AgentBridgeCodexAuthority
  readonly request: ChannelPreparedCodexRequest
  readonly allowed: () => Promise<boolean>
  readonly current: () => boolean
  readonly keyAvailable: (providerId: string) => Promise<boolean>
}): Promise<ChannelPreparedCodexResult> {
  const { authority, request, allowed, current } = input
  let sessionId: string | undefined, started = false
  try {
    if (!request.operationId.startsWith('channel:') || !authority.prepareProject || !authority.bindCreatedProject) {
      return { state: 'failed', code: 'CHANNEL_PREPARATION_UNAVAILABLE' }
    }
    if (!await allowed()) return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
    const catalog = await authority.catalog()
    if (
      !catalog.some(provider =>
        provider.providerId === request.providerId
        && provider.models.some(model => model.id === request.model)
      )
    ) {
      return { state: 'failed', code: 'SELECTION_OUTSIDE_CATALOG' }
    }
    if (!await input.keyAvailable(request.providerId)) return { state: 'failed', code: 'MODEL_SERVICE_KEY_UNAVAILABLE' }
    const project = await authority.prepareProject(request.projectId, request.execution.execution === 'read-only')
    if (!await allowed()) return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
    const execution = nativeExecutionStart(request.execution)
    if (request.source?.permissions) delete execution.sandbox
    const tools = authority.preparationTools?.(request.operationId)
    started = true
    const result = object(
      await authority.nativeRequest('thread/start', {
        ...execution,
        ...project,
        ...(request.source?.permissions ? { permissions: request.source.permissions } : {}),
        ...(request.source?.approvalsReviewer ? { approvalsReviewer: request.source.approvalsReviewer } : {}),
        ...(request.serviceTier !== undefined
          ? { serviceTier: request.serviceTier }
          : request.source?.serviceTier === undefined
          ? {}
          : { serviceTier: request.source.serviceTier }),
        ...(tools ? { dynamicTools: tools } : {}),
        modelProvider: request.providerId,
        model: request.model,
      }, current),
    )
    sessionId = typeof object(result.thread).id === 'string' ? String(object(result.thread).id) : undefined
    if (!sessionId) return { state: 'unknown', code: 'NATIVE_CREATION_UNCONFIRMED' }
    if (!await allowed()) return { state: 'unknown', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED', sessionId }
    if (
      result.modelProvider !== request.providerId || result.model !== request.model
      || request.source && !continuationStartMatches(result, {
          ...request.source,
          providerId: request.providerId,
          model: request.model,
          execution: request.execution,
          serviceTier: request.serviceTier === undefined ? request.source.serviceTier : request.serviceTier,
        })
    ) return { state: 'unknown', code: 'NATIVE_CONFIGURATION_UNCONFIRMED', sessionId }
    if (!await authority.bindCreatedProject(sessionId, request.projectId, allowed) || !await allowed()) {
      return { state: 'unknown', code: 'PROJECT_ASSOCIATION_UNCONFIRMED', sessionId }
    }
    return { state: 'prepared', sessionId }
  } catch {
    return {
      state: started ? 'unknown' : 'failed',
      code: 'NATIVE_CREATION_UNCONFIRMED',
      ...(sessionId ? { sessionId } : {}),
    }
  }
}
