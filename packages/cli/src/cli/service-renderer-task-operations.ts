import { AttachmentStagingError, verifyStagedAttachments } from '../launcher/attachment-staging.js'
import {
  annotateSessionAttestation,
  getCachedMessageAttestationKeyRing,
  type MessageAttestationKeyRing,
  type MessageSpoofAuditEvent,
  verifyRuntimeInboundEnvelope,
} from '../launcher/message-attestation.js'
import { type CordisXStagedAttachment, validFileReferences, validStagedAttachments } from '../platform-attachments.js'
import { validTurnFiles } from '../platform-turn-files.js'
import { isRenameSession } from '../platform-session-actions.js'
import { validQuestionAnswer } from '../platform-question.js'
import { validRuntimeCatalog } from '../platform-runtime-catalog.js'
import {
  completedCreation,
  isConfigureIdleModel,
  isFastModeChange,
  supportsCreationSettings,
  validCreationSettings,
} from '../platform-creation-settings.js'
import type {
  CordisXModelsListInput,
  CordisXPlatformCapability,
  CordisXPlatformSessionRef,
  CordisXTaskControlInput,
  CordisXTaskCreateInput,
  CordisXTaskReadInput,
  CordisXTasksListInput,
  CordisXTurnControlInput,
  CordisXTurnSubmitInput,
} from '../contracts.js'
import {
  CORDISX_PERMISSION_POLICY_SCHEMA_V2,
  type CordisXPermissionPolicyRecordV2,
  type CordisXPermissionScopeV2,
} from '../permission-contracts.js'
import { CORDISX_CAPABILITY_CATALOG_VERSION } from '../capability-risk-catalog.js'
import { normalizePermissionPolicyRecordV2, permissionSecurityFingerprint } from '../permission-model-v2.js'
import { isPermissionPolicyRecordV2 } from '../permission-persistence.js'
import { exactPolicyDeclaration } from '../runtime-exact-policy.js'
import { isRuntimeExactRequestDeclaration } from '../runtime-exact-request-permissions.js'
import type { CordisXPlatformAdapter } from '../renderer/platform/platform-service.js'
import type { RequestedScope } from '../renderer/platform/platform-permission-store.js'
import {
  defaultNoWorkspaceCwd,
  materializeRuntimeExactScope,
  normalizeAbsoluteCwd,
} from '../renderer/platform/platform-runtime-exact-scope.js'
import {
  MAX_PLATFORM_NODE_IDS,
  MAX_PLATFORM_PROVIDER_IDS,
  normalizePluginManifest,
} from '../renderer/platform/platform-manifest.js'
import { scopeAllows } from '../renderer/platform/platform-permission-types.js'
import { withDeclaredRuntimeAskPolicies } from './permission-decision-history.js'

export type ServiceTaskRequest =
  | {
    readonly kind: 'runtime-targets'
    readonly capability: 'models.read'
    readonly input: Record<string, never>
    readonly requested: RequestedScope
  }
  | {
    readonly kind: 'models'
    readonly capability: 'models.read'
    readonly input: CordisXModelsListInput
    readonly requested: RequestedScope
  }
  | {
    readonly kind: 'list'
    readonly capability: 'tasks.catalog.read'
    readonly input: CordisXTasksListInput
    readonly requested: RequestedScope
  }
  | {
    readonly kind: 'read'
    readonly capability: 'tasks.content.read'
    readonly input: CordisXTaskReadInput
    readonly requested: RequestedScope
  }
  | {
    readonly kind: 'create'
    readonly capability: 'tasks.create'
    readonly input: CordisXTaskCreateInput & { readonly cwd: string }
    readonly requested: RequestedScope
  }
  | {
    readonly kind: 'control-task'
    readonly capability: 'tasks.control'
    readonly input: CordisXTaskControlInput
    readonly requested: RequestedScope
  }
  | {
    readonly kind: 'submit'
    readonly capability: 'turns.submit'
    readonly input: CordisXTurnSubmitInput
    readonly requested: RequestedScope
  }
  | {
    readonly kind: 'control-turn'
    readonly capability: 'turns.control'
    readonly input: CordisXTurnControlInput
    readonly requested: RequestedScope
  }

const invalid = (): never => {
  throw new Error('renderer-tasks-unavailable')
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
const only = (value: Record<string, unknown>, keys: readonly string[]) => {
  if (Object.keys(value).some(key => !keys.includes(key))) invalid()
}
const text = (value: unknown, max = 4096): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
const provider = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
const session = (value: unknown): CordisXPlatformSessionRef => {
  const ref = object(value)
  only(ref, ['providerId', 'remoteSessionId'])
  if (!provider(ref.providerId) || !text(ref.remoteSessionId, 256)) return invalid()
  return { providerId: ref.providerId, remoteSessionId: ref.remoteSessionId }
}

/** Validate request shape before touching the owner or native runtime. */
export function parseServiceTaskRequest(kind: unknown, value: unknown): ServiceTaskRequest {
  const input = object(value)
  if (kind === 'runtime-targets') {
    only(input, [])
    return { kind, capability: 'models.read', input: {}, requested: {} }
  }
  if (kind === 'models') {
    only(input, ['providerIds'])
    if (
      input.providerIds !== undefined
      && (!Array.isArray(input.providerIds) || input.providerIds.length > MAX_PLATFORM_PROVIDER_IDS
        || input.providerIds.some(id => !provider(id)) || new Set(input.providerIds).size !== input.providerIds.length)
    ) invalid()
    const list = input as CordisXModelsListInput
    return {
      kind,
      capability: 'models.read',
      input: list,
      requested: list.providerIds === undefined ? {} : { providerIds: list.providerIds },
    }
  }
  if (kind === undefined || kind === 'list') {
    only(input, [
      'providerIds',
      'nodeIds',
      'cwd',
      'searchTerm',
      'cursor',
      'limit',
      'includeArchived',
      'includePinned',
      'groupName',
      'projectName',
      'ungroupedOnly',
    ])
    if (
      input.providerIds !== undefined
      && (!Array.isArray(input.providerIds) || input.providerIds.length > MAX_PLATFORM_PROVIDER_IDS
        || input.providerIds.some(id => !provider(id)) || new Set(input.providerIds).size !== input.providerIds.length)
    ) invalid()
    if (
      input.nodeIds !== undefined
      && (!Array.isArray(input.nodeIds) || input.nodeIds.length > MAX_PLATFORM_NODE_IDS
        || input.nodeIds.some(id => !provider(id)) || new Set(input.nodeIds).size !== input.nodeIds.length)
    ) invalid()
    if (
      input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.length > 4096
        || normalizeAbsoluteCwd(input.cwd, process.platform === 'win32' ? 'win32' : 'posix') === undefined)
    ) invalid()
    if (
      input.searchTerm !== undefined && !text(input.searchTerm) || input.cursor !== undefined && !text(input.cursor)
    ) invalid()
    if (
      input.limit !== undefined
      && (!Number.isInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > 500)
    ) invalid()
    if (
      input.includeArchived !== undefined && typeof input.includeArchived !== 'boolean'
      || input.includePinned !== undefined && typeof input.includePinned !== 'boolean'
      || input.groupName !== undefined && !text(input.groupName, 256)
      || input.projectName !== undefined && !text(input.projectName, 256)
      || input.ungroupedOnly !== undefined && typeof input.ungroupedOnly !== 'boolean'
    ) invalid()
    const list = input as CordisXTasksListInput
    return {
      kind: 'list',
      capability: 'tasks.catalog.read',
      input: list,
      requested: {
        ...(list.providerIds === undefined ? {} : { providerIds: list.providerIds }),
        ...(list.cwd === undefined ? {} : { cwd: list.cwd }),
      },
    }
  }
  if (kind === 'create') {
    only(input, ['model', 'cwd', 'initialMessage', 'stagedAttachments', 'fileReferences', 'settings'])
    const stagedAttachments = input.stagedAttachments
    if (stagedAttachments !== undefined && !validStagedAttachments(stagedAttachments)) return invalid()
    const fileReferences = input.fileReferences
    if (fileReferences !== undefined && !validFileReferences(fileReferences)) return invalid()
    const hasAttachments = stagedAttachments !== undefined || fileReferences !== undefined
    if (
      input.settings !== undefined
      && (!validCreationSettings(input.settings) || input.initialMessage !== undefined || hasAttachments)
    ) return invalid()
    const model = object(input.model)
    only(model, ['providerId', 'modelId'])
    const platform = process.platform === 'win32' ? 'win32' : 'posix'
    const cwd = input.cwd === undefined || input.cwd === ''
      ? defaultNoWorkspaceCwd(platform)
      : normalizeAbsoluteCwd(input.cwd, platform)
    if (
      !provider(model.providerId) || !text(model.modelId, 256) || cwd === undefined || cwd.length > 4096
      || input.initialMessage !== undefined && !text(input.initialMessage, 192 * 1024)
        && !(hasAttachments && input.initialMessage === '')
    ) return invalid()
    const modelRef = { providerId: model.providerId, modelId: model.modelId }
    return {
      kind,
      capability: 'tasks.create',
      input: {
        model: modelRef,
        cwd,
        ...(input.settings ? { settings: input.settings } : {}),
        ...(input.initialMessage === undefined ? {} : { initialMessage: input.initialMessage as string }),
        ...(stagedAttachments ? { stagedAttachments } : {}),
        ...(fileReferences ? { fileReferences } : {}),
      },
      requested: { providerId: modelRef.providerId, model: modelRef, cwd },
    }
  }
  if (kind === 'read' || kind === 'submit' || kind === 'control-turn' || kind === 'control-task') {
    only(
      input,
      kind === 'read'
        ? ['session', 'limit', 'beforeCursor']
        : kind === 'submit'
        ? ['session', 'message', 'files', 'stagedAttachments', 'fileReferences']
        : kind === 'control-task'
        ? input.action === 'configure-model-v1'
          ? ['session', 'action', 'expectedModelId', 'modelId', 'effort']
          : input.action === 'configure-fast-mode-v1'
          ? ['session', 'action', 'expectedModelId', 'fastMode']
          : input.action === 'rename-v1'
          ? ['session', 'action', 'title']
          : ['session', 'action']
        : input.action === 'answer-question-v1'
        ? ['session', 'action', 'turnId', 'requestKey', 'answers']
        : ['session', 'action', 'turnId', 'message', 'files', 'stagedAttachments', 'fileReferences'],
    )
    const ref = session(input.session)
    const requested = { providerId: ref.providerId, session: ref }
    if (kind === 'read') {
      if (
        input.limit !== undefined
        && (!Number.isInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > 200)
      ) return invalid()
      if (input.beforeCursor !== undefined && !text(input.beforeCursor, 512)) return invalid()
      return {
        kind,
        capability: 'tasks.content.read',
        input: {
          session: ref,
          ...(input.limit === undefined ? {} : { limit: Number(input.limit) }),
          ...(input.beforeCursor === undefined ? {} : { beforeCursor: input.beforeCursor as string }),
        },
        requested,
      }
    }
    if (kind === 'control-task') {
      if (input.action === 'rename-v1') {
        if (!isRenameSession(input)) return invalid()
        return { kind, capability: 'tasks.control', input: { ...input, session: ref }, requested }
      }
      if (input.action === 'configure-fast-mode-v1') {
        if (!isFastModeChange(input)) return invalid()
        return {
          kind,
          capability: 'tasks.control',
          input: { ...input, session: ref },
          requested: { ...requested, model: { providerId: ref.providerId, modelId: input.expectedModelId } },
        }
      }
      if (input.action === 'configure-model-v1') {
        if (!isConfigureIdleModel(input)) return invalid()
        return {
          kind,
          capability: 'tasks.control',
          input: { ...input, session: ref },
          requested: { ...requested, model: { providerId: ref.providerId, modelId: input.modelId } },
        }
      }
      if (!['continue', 'fork', 'archive', 'restore', 'delete'].includes(String(input.action))) return invalid()
      return {
        kind,
        capability: 'tasks.control',
        input: { session: ref, action: input.action as 'continue' | 'archive' | 'fork' | 'restore' | 'delete' },
        requested,
      }
    }
    if (kind === 'control-turn') {
      if (input.action === 'answer-question-v1') {
        if (!validQuestionAnswer(input)) return invalid()
        return { kind, capability: 'turns.control', input: { ...input, session: ref }, requested }
      }
      const stagedAttachments = input.stagedAttachments
      if (stagedAttachments !== undefined && !validStagedAttachments(stagedAttachments)) return invalid()
      const fileReferences = input.fileReferences
      if (fileReferences !== undefined && !validFileReferences(fileReferences)) return invalid()
      if (input.files !== undefined && stagedAttachments !== undefined) return invalid()
      const hasAttachments = input.files !== undefined || stagedAttachments !== undefined
        || fileReferences !== undefined
      if (
        !['steer', 'interrupt'].includes(String(input.action))
        || input.turnId !== undefined && !text(input.turnId, 256)
        || input.action === 'steer' && input.files !== undefined
          && (!validTurnFiles(input.files) || !text(input.turnId, 256))
        || input.action === 'steer' && !text(input.message, 192 * 1024) && !(hasAttachments && input.message === '')
        || input.action === 'interrupt'
          && (input.message !== undefined || input.files !== undefined || stagedAttachments !== undefined
            || fileReferences !== undefined)
      ) return invalid()
      const files = validTurnFiles(input.files) ? input.files : undefined
      const turn = { session: ref, ...(input.turnId === undefined ? {} : { turnId: input.turnId as string }) }
      return {
        kind,
        capability: 'turns.control',
        requested,
        input: input.action === 'steer'
          ? {
            ...turn,
            action: 'steer',
            message: input.message as string,
            ...(files ? { files } : {}),
            ...(stagedAttachments ? { stagedAttachments } : {}),
            ...(fileReferences ? { fileReferences } : {}),
          }
          : { ...turn, action: 'interrupt' },
      }
    }
    const files = input.files
    if (files !== undefined && !validTurnFiles(files)) return invalid()
    const stagedAttachments = input.stagedAttachments
    if (stagedAttachments !== undefined && !validStagedAttachments(stagedAttachments)) return invalid()
    const fileReferences = input.fileReferences
    if (fileReferences !== undefined && !validFileReferences(fileReferences)) return invalid()
    if (files !== undefined && stagedAttachments !== undefined) return invalid()
    const hasAttachments = files !== undefined || stagedAttachments !== undefined || fileReferences !== undefined
    if (!text(input.message, 192 * 1024) && !(hasAttachments && input.message === '')) return invalid()
    return {
      kind,
      capability: 'turns.submit',
      input: {
        session: ref,
        message: input.message as string,
        ...(files ? { files } : {}),
        ...(stagedAttachments ? { stagedAttachments } : {}),
        ...(fileReferences ? { fileReferences } : {}),
      },
      requested,
    }
  }
  return invalid()
}

const unavailable = {
  ok: false as const,
  error: { code: 'adapter-unavailable' as const, message: 'Service task unavailable' },
}
const uncertain = {
  ok: false as const,
  error: {
    code: 'adapter-failure' as const,
    message: 'The service could not confirm whether the task operation completed.',
    retryable: false,
  },
}

async function verifyRequestStaged(
  staged: readonly CordisXStagedAttachment[] | undefined,
  scope: { readonly homeDir: string; readonly profileId: string } | undefined,
): Promise<
  | { readonly ok: true; readonly value: readonly CordisXStagedAttachment[] | undefined }
  | { readonly ok: false; readonly error: { readonly code: 'invalid-request'; readonly message: string } }
> {
  if (!staged?.length) return { ok: true, value: undefined }
  try {
    return {
      ok: true,
      value: await verifyStagedAttachments({ attachments: staged, ...(scope ?? {}) }),
    }
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'invalid-request',
        message: error instanceof AttachmentStagingError ? error.message : 'Invalid staged attachments',
      },
    }
  }
}

/** The owner rechecks target, policy scope and generation before returning data or dispatching effects. */
export async function executeServiceTaskRequest(input: {
  readonly request: ServiceTaskRequest
  readonly scope: CordisXPermissionScopeV2
  readonly platform: Pick<
    CordisXPlatformAdapter,
    | 'acceptsTurnFiles'
    | 'acceptsSteerFiles'
    | 'listTasks'
    | 'listModels'
    | 'listRuntimeTargets'
    | 'readTask'
    | 'createTask'
    | 'controlTask'
    | 'submitTurn'
    | 'controlTurn'
  >
  readonly current: () => boolean
  readonly markEffect: () => void
  readonly source?: 'web' | 'codex'
  readonly attachmentScope?: { readonly homeDir: string; readonly profileId: string }
  readonly attestationKeyRing?: MessageAttestationKeyRing
  readonly onSpoofDetected?: (event: MessageSpoofAuditEvent) => void
}): Promise<unknown> {
  const { request, scope, platform, current } = input
  const resolveKeyRing = async (): Promise<MessageAttestationKeyRing | undefined> => {
    if (input.attestationKeyRing) return input.attestationKeyRing
    const homeDir = input.attachmentScope?.homeDir
    if (!homeDir) return undefined
    return await getCachedMessageAttestationKeyRing(homeDir, { create: false }).catch(() => undefined)
  }
  const verifyInboundText = async (raw: string): Promise<string> => {
    const keyRing = await resolveKeyRing()
    return verifyRuntimeInboundEnvelope(raw, keyRing, {
      ...(input.onSpoofDetected ? { onSpoofDetected: input.onSpoofDetected } : {}),
    }).text
  }
  const supportedScope = request.kind === 'models' || request.kind === 'runtime-targets'
    ? ['providers']
    : request.kind === 'create'
    ? ['providers', 'cwdRoots']
    : ['providers', 'cwdRoots', 'sessions']
  if (Object.keys(scope).some(key => !supportedScope.includes(key))) return unavailable
  if (!scopeAllows(scope, request.requested) || !current()) return unavailable
  if (request.kind === 'runtime-targets') {
    const result = await platform.listRuntimeTargets?.()
    if (!result || !current()) return unavailable
    if (!result.ok) return result
    if (!validRuntimeCatalog(result.value)) return unavailable
    return {
      ...result,
      value: {
        ...result.value,
        targets: result.value.targets.filter(target =>
          scopeAllows(scope, {
            model: target.model.ref,
          })
        ),
      },
    }
  }
  if (request.kind === 'models') {
    const result = await platform.listModels(request.input)
    if (!current()) return unavailable
    return result.ok
      ? {
        ...result,
        value: { ...result.value, models: result.value.models.filter(item => scopeAllows(scope, { model: item.ref })) },
      }
      : result
  }
  if (request.kind === 'list') {
    const result = await platform.listTasks(request.input)
    if (!current()) return unavailable
    return result.ok
      ? {
        ...result,
        value: {
          ...result.value,
          query: {
            ...result.value.query,
            ...(result.value.query.providerIds === undefined ? {} : {
              providerIds: result.value.query.providerIds.filter(providerId =>
                scopeAllows(scope, { providerId })
                && (scope.sessions === undefined || scope.sessions.some(session => session.providerId === providerId))
              ),
            }),
          },
          sessions: result.value.sessions.filter(item =>
            typeof item.ref?.providerId === 'string' && typeof item.ref.remoteSessionId === 'string'
            && typeof item.cwd === 'string'
            && scopeAllows(scope, { providerId: item.ref.providerId, cwd: item.cwd, session: item.ref })
          ),
        },
      }
      : result
  }
  if (request.kind === 'create') {
    const models = await platform.listModels({ providerIds: [request.input.model.providerId] })
    if (
      !models.ok || !current()
      || !models.value.models.some(item =>
        item.ref.providerId === request.input.model.providerId
        && item.ref.modelId === request.input.model.modelId
      )
    ) return unavailable
    if (
      request.input.settings && !supportsCreationSettings(
        models.value.models.find(m =>
          m.ref.providerId === request.input.model.providerId && m.ref.modelId === request.input.model.modelId
        )?.features,
        request.input.settings,
      )
    ) return unavailable
    const verifiedCreateStaged = await verifyRequestStaged(request.input.stagedAttachments, input.attachmentScope)
    if (!verifiedCreateStaged.ok) return verifiedCreateStaged
    input.markEffect()
    const fence = input.source === undefined ? undefined : { isCurrent: current, source: input.source }
    const created = await platform.createTask({
      model: request.input.model,
      cwd: request.input.cwd,
      ...(request.input.settings ? { settings: request.input.settings } : {}),
    }, fence)
    if (!created.ok) return uncertain
    if (
      created.value.ref.providerId !== request.input.model.providerId
      || created.value.model.providerId !== request.input.model.providerId
      || !scopeAllows(scope, { ...request.requested, cwd: created.value.cwd })
    ) return uncertain
    const hasInitialTurn = Boolean(
      request.input.initialMessage || verifiedCreateStaged.value?.length || request.input.fileReferences?.length,
    )
    if (!hasInitialTurn) {
      return { ok: true, value: completedCreation(created.value, request.input.settings) }
    }
    if (!current()) {
      return {
        ok: true,
        value: {
          status: 'created-initial-turn-failed',
          session: created.value,
          error: { code: 'initial-turn-failed', message: 'The service authorization changed before the initial turn.' },
        },
      }
    }
    const verifiedInitialMessage = request.input.initialMessage !== undefined
      ? await verifyInboundText(request.input.initialMessage)
      : ''
    const turn = await platform.submitTurn({
      session: created.value.ref,
      message: verifiedInitialMessage,
      ...(verifiedCreateStaged.value ? { stagedAttachments: verifiedCreateStaged.value } : {}),
      ...(request.input.fileReferences ? { fileReferences: request.input.fileReferences } : {}),
    }, fence)
    return turn.ok
      ? { ok: true, value: { status: 'created', session: created.value, initialTurn: turn.value } }
      : {
        ok: true,
        value: {
          status: 'created-initial-turn-failed',
          session: created.value,
          error: { code: 'initial-turn-failed', message: 'The initial turn could not be confirmed.' },
        },
      }
  }
  const target = await platform.readTask(request.kind === 'read' ? request.input : { session: request.input.session })
  if (
    !target.ok || !current() || target.value.ref.providerId !== request.input.session.providerId
    || target.value.ref.remoteSessionId !== request.input.session.remoteSessionId
    || target.value.model.providerId !== request.input.session.providerId
    || !scopeAllows(scope, { ...request.requested, cwd: target.value.cwd })
  ) return unavailable
  if (request.kind === 'read') {
    const keyRing = await resolveKeyRing()
    return { ...target, value: annotateSessionAttestation(target.value, keyRing) }
  }
  if (request.kind === 'submit' && request.input.files) {
    if (
      !platform.acceptsTurnFiles || target.value.model.modelId !== request.input.files.expectedModelId
      || target.value.state !== 'active' || target.value.connectionState === 'resume-required'
      || target.value.turns.some(turn => turn.state === 'in-progress')
    ) {
      return {
        ok: false,
        error: { code: 'invalid-request', message: 'The current session cannot start this file turn' },
      }
    }
  }
  if (request.kind === 'control-turn' && request.input.action === 'steer' && request.input.files) {
    if (
      !platform.acceptsSteerFiles || target.value.model.modelId !== request.input.files.expectedModelId
      || target.value.state !== 'active' || target.value.connectionState === 'resume-required'
      || !target.value.turns.some(turn => turn.id === request.input.turnId && turn.state === 'in-progress')
    ) {
      return { ok: false, error: { code: 'invalid-request', message: 'The current turn cannot accept these files' } }
    }
  }
  if (
    request.kind === 'control-task' && request.input.action === 'configure-fast-mode-v1'
    && target.value.model.modelId !== request.input.expectedModelId
  ) return unavailable
  const stagedToVerify = request.kind === 'submit'
    ? request.input.stagedAttachments
    : request.kind === 'control-turn' && request.input.action === 'steer'
    ? request.input.stagedAttachments
    : undefined
  const verifiedTurnStaged = await verifyRequestStaged(stagedToVerify, input.attachmentScope)
  if (!verifiedTurnStaged.ok) return verifiedTurnStaged
  input.markEffect()
  if (request.kind === 'control-task') {
    const result = await platform.controlTask(
      request.input,
      input.source === undefined ? undefined : { isCurrent: current, source: input.source },
    )
    if (!result.ok) {
      return result.error.code === 'adapter-failure' ? uncertain : result
    }
    if (result.value.action !== request.input.action) return uncertain
    if (result.value.action === 'delete') {
      return result.value.deleted === true && result.value.session.providerId === request.input.session.providerId
          && result.value.session.remoteSessionId === request.input.session.remoteSessionId
        ? result
        : uncertain
    }
    const updated = result.value.session
    if (
      updated.ref.providerId !== request.input.session.providerId
      || updated.model.providerId !== request.input.session.providerId
      || request.input.action !== 'fork' && updated.ref.remoteSessionId !== request.input.session.remoteSessionId
      || request.input.action === 'rename-v1' && updated.title !== request.input.title
      || request.input.action === 'configure-fast-mode-v1'
        && (updated.fastMode !== request.input.fastMode || updated.model.modelId !== request.input.expectedModelId)
      || !scopeAllows(scope, { ...request.requested, cwd: updated.cwd })
    ) return uncertain
    return result
  }
  const verifiedSubmitInput = request.kind === 'submit'
    ? {
      ...(verifiedTurnStaged.value ? { ...request.input, stagedAttachments: verifiedTurnStaged.value } : request.input),
      message: await verifyInboundText(request.input.message),
    }
    : undefined
  const verifiedControlInput = request.kind === 'control-turn'
    ? request.input.action === 'steer'
      ? {
        ...(verifiedTurnStaged.value
          ? { ...request.input, stagedAttachments: verifiedTurnStaged.value }
          : request.input),
        message: await verifyInboundText(request.input.message),
      }
      : request.input
    : undefined
  const result = verifiedSubmitInput
    ? await platform.submitTurn(
      verifiedSubmitInput,
      input.source === undefined ? undefined : { isCurrent: current, source: input.source },
    )
    : await platform.controlTurn(
      verifiedControlInput!,
      input.source === undefined ? undefined : { isCurrent: current, source: input.source },
    )
  return result.ok ? result : uncertain
}

export function ownerTaskPolicy(input: {
  readonly request: ServiceTaskRequest
  readonly manifest: unknown
  readonly identity: { readonly id: string; readonly source: string }
  readonly profileId: string
}): CordisXPermissionPolicyRecordV2 {
  const capability: CordisXPlatformCapability = input.request.capability
  const staticRecords = withDeclaredRuntimeAskPolicies([], input.profileId, input.identity, input.manifest)
    .filter(record => isPermissionPolicyRecordV2(record) && record.key.capability === capability)
  if (
    input.request.kind === 'control-turn' && input.request.input.action === 'answer-question-v1' && staticRecords.length
  ) return invalid()
  if (
    input.request.kind === 'control-task'
    && ['configure-model-v1', 'configure-fast-mode-v1', 'rename-v1'].includes(input.request.input.action)
    && staticRecords.length
  ) return invalid()
  if (input.request.kind === 'create' && input.request.input.settings?.schemaVersion === 2 && staticRecords.length) {
    return invalid()
  }
  if (staticRecords.length === 1 && isPermissionPolicyRecordV2(staticRecords[0]!)) return staticRecords[0]!
  if (staticRecords.length !== 0) return invalid()
  const manifest = normalizePluginManifest(input.manifest, input.identity.id)
  if (
    manifest.schemaVersion === 1
    || !manifest.capabilities.some(item => item.name === capability && isRuntimeExactRequestDeclaration(item))
  ) return invalid()
  const scope = materializeRuntimeExactScope(
    capability,
    input.request.requested,
    process.platform === 'win32' ? 'win32' : 'posix',
  )
  if (!scope) return invalid()
  const declaration = exactPolicyDeclaration(capability, scope, new Set([capability]))
  if (!declaration) return invalid()
  return normalizePermissionPolicyRecordV2({
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
    schemaVersion: 2,
    key: {
      profileId: input.profileId,
      identity: { pluginId: input.identity.id, source: input.identity.source },
      capability,
      scope: declaration.scope,
      securityFingerprint: permissionSecurityFingerprint(CORDISX_CAPABILITY_CATALOG_VERSION, declaration),
    },
    policy: 'ask',
  })
}
