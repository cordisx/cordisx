import type { CordisXPlatformAttachments, CordisXPlatformWorkspace, CordisXPluginIdentity } from '../../contracts.js'
import {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_TURN_FILES,
  ATTACHMENT_MAX_TURN_TOTAL_BYTES,
  CORDISX_PLATFORM_ATTACHMENTS_CONTRACT,
  CORDISX_PLATFORM_WORKSPACE_CONTRACT,
} from '../../platform-attachments.js'
import type { RuntimeClosureScope } from '../runtime-closure-scope.js'
import type { DraftFilesFactory } from './plugin-draft-files.js'
import type { McpAppsFactory } from './plugin-mcp-apps.js'
import type { AttachmentsFactory, WorkspaceFactory } from './plugin-attachments.js'
import type { TaskStreamAuthorize, TaskStreamSubscribeFactory, TaskStreamSubscribeFn } from './plugin-task-stream.js'
import { runtimeOwnerDraftFiles } from './runtime-owner-draft-files.js'
import { runtimeOwnerMcpApps } from './runtime-owner-mcp-apps.js'

function isActivePlugin(
  scope: RuntimeClosureScope,
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
): (() => boolean) | undefined {
  const controller = scope.activeController()!(identity.id, identity.source)
  if (scope.metadata()!.hostKind !== 'standalone' || !controller?.principalLive) {
    return undefined
  }
  const generation = scope.moduleGenerationOf()!(controller)
  if (!generation) return undefined
  return () =>
    !scope.disposed && !signal.aborted && controller.principalLive
    && scope.activeController()!(identity.id, identity.source) === controller
    && scope.moduleGenerationOf()!(controller) === generation
}

/** Plugin-bound client for `ctx.platform.attachments` backed by Host binary upload HTTP transport. */
export function runtimeOwnerAttachments(
  scope: RuntimeClosureScope,
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
): CordisXPlatformAttachments | undefined {
  const broker = scope.ownerDocumentBroker()!
  if (!broker.attachmentsAvailable()) return undefined
  const current = isActivePlugin(scope, identity, signal)
  if (!current) return undefined

  const api: CordisXPlatformAttachments = {
    contract: CORDISX_PLATFORM_ATTACHMENTS_CONTRACT,
    schemaVersion: 1,
    limits: Object.freeze({
      maxFileBytes: ATTACHMENT_MAX_FILE_BYTES,
      maxFilesPerTurn: ATTACHMENT_MAX_TURN_FILES,
      maxTotalBytesPerTurn: ATTACHMENT_MAX_TURN_TOTAL_BYTES,
    }),
    upload: async input => {
      if (!current()) return { ok: false, error: 'Plugin session is no longer active', code: 'unavailable' }
      const result = await broker.uploadAttachment(input)
      if (!current()) return { ok: false, error: 'Plugin session is no longer active', code: 'unavailable' }
      return result
    },
    remove: async input => {
      if (!current()) return { ok: false, error: 'Plugin session is no longer active', code: 'unavailable' }
      const result = await broker.removeAttachment(input)
      if (!current()) return { ok: false, error: 'Plugin session is no longer active', code: 'unavailable' }
      return result
    },
  }
  return Object.freeze(api)
}

/** Plugin-bound client for `ctx.platform.workspace` backed by Host fast directory search. */
export function runtimeOwnerWorkspace(
  scope: RuntimeClosureScope,
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
): CordisXPlatformWorkspace | undefined {
  const broker = scope.ownerDocumentBroker()!
  if (!broker.workspaceAvailable()) return undefined
  const current = isActivePlugin(scope, identity, signal)
  if (!current) return undefined

  const api: CordisXPlatformWorkspace = {
    contract: CORDISX_PLATFORM_WORKSPACE_CONTRACT,
    schemaVersion: 1,
    searchEntries: async input => {
      if (!current()) return { ok: false, error: 'Plugin session is no longer active', code: 'unavailable' }
      const result = await broker.searchWorkspaceEntries(input)
      if (!current()) return { ok: false, error: 'Plugin session is no longer active', code: 'unavailable' }
      return result
    },
  }
  return Object.freeze(api)
}

/** Plugin-bound client for `ctx.platform.tasks.subscribe` backed by Host WebSocket transport. */
export function runtimeOwnerTaskStream(
  scope: RuntimeClosureScope,
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
  authorize: TaskStreamAuthorize,
): TaskStreamSubscribeFn | undefined {
  const broker = scope.ownerDocumentBroker()!
  if (!broker.taskStreamAvailable()) return undefined
  const controller = scope.activeController()!(identity.id, identity.source)
  if (scope.metadata()!.hostKind !== 'standalone' || !controller?.principalLive) return undefined
  const generation = scope.moduleGenerationOf()!(controller)
  if (!generation) return undefined
  const current = () =>
    !scope.disposed && !signal.aborted && controller.principalLive
    && scope.activeController()!(identity.id, identity.source) === controller
    && scope.moduleGenerationOf()!(controller) === generation

  return async (request, listener) => {
    if (!current()) return { ok: false, error: { code: 'unavailable', message: 'Plugin session is no longer active' } }
    const grant = await authorize(request, false)
    if (!grant.ok) return { ok: false, error: grant.error }
    if (!grant.authorizationRequestId) {
      return { ok: false, error: { code: 'permission-denied', message: 'Task stream authorization is unavailable' } }
    }
    if (!current()) return { ok: false, error: { code: 'unavailable', message: 'Plugin session is no longer active' } }
    return await broker.subscribeTaskStream(
      identity,
      generation,
      grant.authorizationRequestId,
      request,
      event => {
        if (current()) listener(event)
      },
      async () => {
        if (!current()) return undefined
        const refreshed = await authorize(request, true)
        return refreshed.ok ? refreshed.authorizationRequestId : undefined
      },
    )
  }
}

export function runtimeOwnerPlatformExtensions(scope: RuntimeClosureScope): {
  readonly draftFiles: DraftFilesFactory
  readonly attachments: AttachmentsFactory
  readonly workspace: WorkspaceFactory
  readonly mcpApps: McpAppsFactory
  readonly taskStream: TaskStreamSubscribeFactory
} {
  return {
    draftFiles: (identity, signal) => runtimeOwnerDraftFiles(scope, identity, signal),
    attachments: (identity, signal) => runtimeOwnerAttachments(scope, identity, signal),
    workspace: (identity, signal) => runtimeOwnerWorkspace(scope, identity, signal),
    mcpApps: (identity, signal) => runtimeOwnerMcpApps(scope, identity, signal),
    taskStream: (identity, signal, authorize) => runtimeOwnerTaskStream(scope, identity, signal, authorize),
  }
}
