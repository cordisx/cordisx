import { type ChatExecutionSettings, executionSettingsMatch, nativeExecutionStart } from '../chat-execution-settings.js'
import { type ContinuationConfiguration, continuationStartMatches } from './channel-continuation-config.js'
import type { AgentBridgeCodexAuthority } from './agent-bridge.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Preserve explicit full-access or networkAccess only for opted-in Channel project creation. */
export function channelAutoCreateProjectExecution(
  executionStart: Readonly<Record<string, unknown>>,
  projectStart: Readonly<Record<string, unknown>>,
  projectId: string | undefined,
  execution: ChatExecutionSettings,
  permissions: unknown,
  requestedFullAccessProject: boolean,
  operationId: string,
): { readonly fullAccessProject: boolean; readonly startOverride: Record<string, unknown> } {
  const isChannel = operationId.startsWith('channel:')
  const fullAccessProject = Boolean(
    isChannel && requestedFullAccessProject && projectId && permissions === undefined
      && execution.execution === 'full-access',
  )
  if (fullAccessProject) {
    return {
      fullAccessProject: true,
      startOverride: { sandbox: executionStart.sandbox, config: object(executionStart.config) },
    }
  }
  if (isChannel && projectId && execution.networkAccess === true) {
    return {
      fullAccessProject: false,
      startOverride: {
        config: { ...object(projectStart.config), 'sandbox_workspace_write.network_access': true },
      },
    }
  }
  return { fullAccessProject: false, startOverride: {} }
}

export interface ChannelPreparedCodexRequest {
  readonly operationId: string
  readonly providerId: string
  readonly model: string
  readonly projectId: string
  readonly execution: ChatExecutionSettings
  readonly fullAccessProject?: true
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

export type ChannelProjectBind = (
  threadId: string,
  projectId: string,
  beforeEffect?: () => Promise<boolean>,
  fullAccess?: true,
) => Promise<boolean>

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
    if (request.fullAccessProject && (request.source || request.execution.execution !== 'full-access')) {
      return { state: 'failed', code: 'EXECUTION_AUTHORITY_UNAVAILABLE' }
    }
    if (request.source?.permissions) delete execution.sandbox
    const tools = authority.preparationTools?.(request.operationId)
    started = true
    const result = object(
      await authority.nativeRequest('thread/start', {
        ...execution,
        ...project,
        ...(request.fullAccessProject
          ? { sandbox: execution.sandbox, config: object(execution.config) }
          : {}),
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
      || request.fullAccessProject && (
          result.cwd !== project.cwd || result.activePermissionProfile !== null
          || !executionSettingsMatch({
            execution: 'full-access',
            ...(request.execution.approval === undefined ? {} : { approval: request.execution.approval }),
            ...(request.execution.networkAccess === undefined
              ? {}
              : { networkAccess: request.execution.networkAccess }),
          }, result)
        )
      || request.source && !continuationStartMatches(result, {
          ...request.source,
          providerId: request.providerId,
          model: request.model,
          execution: request.execution,
          serviceTier: request.serviceTier === undefined ? request.source.serviceTier : request.serviceTier,
        })
    ) return { state: 'unknown', code: 'NATIVE_CONFIGURATION_UNCONFIRMED', sessionId }
    const bound = request.fullAccessProject
      ? await authority.bindCreatedProject(sessionId, request.projectId, allowed, true)
      : await authority.bindCreatedProject(sessionId, request.projectId, allowed)
    if (!bound || !await allowed()) {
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
