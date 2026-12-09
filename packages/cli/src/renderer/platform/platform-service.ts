import { validateTurnAttachmentFields } from '../../platform-attachments.js'
import { turnFilesFitBinding, validTurnFiles } from '../../platform-turn-files.js'
import { isRenameSession } from '../../platform-session-actions.js'
import { validQuestionAnswer } from '../../platform-question.js'
import { validRuntimeCatalog } from '../../platform-runtime-catalog.js'
import {
  completedCreation,
  isConfigureIdleModel,
  isFastModeChange,
  supportsCreationSettings,
  validCreationSettings,
} from '../../platform-creation-settings.js'
import { Context, Service } from '@deepseek-ai/cordis'
import type {
  CordisXModelPage,
  CordisXModelsListInput,
  CordisXPlatform,
  CordisXPlatformAdapterStatus,
  CordisXPlatformCapability,
  CordisXPlatformModelRef,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXPluginIdentity,
  CordisXRuntimeModelCatalog,
  CordisXSessionCreateOutcome,
  CordisXSessionPage,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskControlInput,
  CordisXTaskControlOutcome,
  CordisXTaskCreateInput,
  CordisXTaskReadInput,
  CordisXTasksListInput,
  CordisXTurnControlInput,
  CordisXTurnControlOutcome,
  CordisXTurnStart,
  CordisXTurnSubmitInput,
} from '../../contracts.js'
import { generationVisibilityFromContext } from '../generation-visibility.js'
import { CORDISX_PLUGIN_ID, CORDISX_PLUGIN_SOURCE } from '../service.js'
import type { PluginConsoleAspect, PluginConsoleInvocation, PluginPrincipalToken } from '../plugin-console.js'
import type { PermissionBroker } from './platform-permission-broker.js'
import {
  type AttachmentsFactory,
  pluginAttachments,
  pluginWorkspace,
  type WorkspaceFactory,
} from './plugin-attachments.js'
import { type ContinuationFactory, pluginContinuation } from './plugin-continuation.js'
import { type DraftFilesFactory, pluginDraftFiles } from './plugin-draft-files.js'
import { type McpAppsFactory, pluginMcpApps } from './plugin-mcp-apps.js'

import { copy, failure, object, safeAdapterFailure } from './platform-manifest.js'
import { RequestedScope } from './platform-permission-store.js'
import { AuthorizationGrant, scopeAllows } from './platform-permission-types.js'
import {
  defaultNoWorkspaceCwd,
  normalizeAbsoluteCwd,
  type PlatformExecutionPlatform,
} from './platform-runtime-exact-scope.js'

/** Host-private evidence for a write that may await runtime readiness before dispatch. */
export interface CordisXPlatformMutationFence {
  readonly isCurrent: () => boolean
  readonly source: 'web' | 'codex'
}

export interface CordisXPlatformAdapter {
  readonly acceptsTurnFiles?: true
  readonly acceptsSteerFiles?: true
  /** Service-side only. Plugin calls remain bound to their staged principal. */
  readonly webContinuation?: import('../../cli/service-reviewed-continuation.js').ServiceWebContinuation
  status(): CordisXPlatformAdapterStatus
  /** Host review only; the plugin facade never returns this catalog. */
  reviewMcpCatalog?(
    input: { readonly providerId: string },
  ): Promise<CordisXPlatformResult<readonly import('../../platform-creation-settings.js').HostMcpReviewEntry[]>>
  listModels(input: CordisXModelsListInput): Promise<CordisXPlatformResult<CordisXModelPage>>
  listRuntimeTargets?(): Promise<CordisXPlatformResult<CordisXRuntimeModelCatalog>>
  listTasks(input: CordisXTasksListInput): Promise<CordisXPlatformResult<CordisXSessionPage>>
  readTask(input: CordisXTaskReadInput): Promise<CordisXPlatformResult<CordisXSessionProjection>>
  createTask(
    input: Omit<CordisXTaskCreateInput, 'initialMessage' | 'cwd'> & { readonly cwd: string },
    fence?: CordisXPlatformMutationFence,
  ): Promise<CordisXPlatformResult<CordisXSessionSummary>>
  controlTask(
    input: CordisXTaskControlInput,
    fence?: CordisXPlatformMutationFence,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>>
  submitTurn(
    input: CordisXTurnSubmitInput,
    fence?: CordisXPlatformMutationFence,
  ): Promise<CordisXPlatformResult<CordisXTurnStart>>
  controlTurn(
    input: CordisXTurnControlInput,
    fence?: CordisXPlatformMutationFence,
  ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>>
  /** Host-only generation lease; the callback receives no transport or authority object. */
  withExactProviderGeneration?<Value>(
    providerId: string,
    operation: (adapter: CordisXExactProviderAdapter) => Promise<Value>,
  ): Promise<Value>
}

export type CordisXExactProviderAdapter =
  & Pick<
    CordisXPlatformAdapter,
    | 'acceptsTurnFiles'
    | 'acceptsSteerFiles'
    | 'listModels'
    | 'readTask'
    | 'createTask'
    | 'controlTask'
    | 'submitTurn'
    | 'controlTurn'
    | 'reviewMcpCatalog'
  >
  & { readonly reviewedExecution?: import('../../session-execution-review.js').SessionExecutionReviewer }

export {
  type CordisXPlatformProjection,
  type CordisXPlatformProjectionSource,
  ProjectionPlatformAdapter,
  UnavailablePlatformAdapter,
} from './platform-projection-adapter.js'
export interface CordisXPlatformServiceOptions {
  readonly draftFiles?: DraftFilesFactory
  readonly attachments?: AttachmentsFactory
  readonly workspace?: WorkspaceFactory
  readonly mcpApps?: McpAppsFactory
  readonly continuation?: ContinuationFactory
  readonly mutationSource?: CordisXPlatformMutationFence['source']
  readonly adapter: CordisXPlatformAdapter
  readonly broker: PermissionBroker
  readonly console?: PluginConsoleAspect
  readonly executionPlatform?: PlatformExecutionPlatform
  readonly listOwnerModels?: (
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    requestId: string,
    input: CordisXModelsListInput,
  ) => Promise<CordisXPlatformResult<CordisXModelPage>>
  readonly listOwnerRuntimeTargets?: (
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    requestId: string,
  ) => Promise<CordisXPlatformResult<CordisXRuntimeModelCatalog>>
  readonly listOwnerTasks?: (
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    requestId: string,
    input: CordisXTasksListInput,
  ) => Promise<CordisXPlatformResult<CordisXSessionPage>>
  readonly readOwnerTask?: (
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    requestId: string,
    input: CordisXTaskReadInput,
  ) => Promise<CordisXPlatformResult<CordisXSessionProjection>>
  readonly createOwnerTask?: (
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    requestId: string,
    input: CordisXTaskCreateInput,
  ) => Promise<CordisXPlatformResult<CordisXSessionCreateOutcome>>
  readonly controlOwnerTask?: (
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    requestId: string,
    input: CordisXTaskControlInput,
  ) => Promise<CordisXPlatformResult<CordisXTaskControlOutcome>>
  readonly submitOwnerTurn?: (
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    requestId: string,
    input: CordisXTurnSubmitInput,
  ) => Promise<CordisXPlatformResult<CordisXTurnStart>>
  readonly controlOwnerTurn?: (
    identity: CordisXPluginIdentity,
    moduleGeneration: string,
    requestId: string,
    input: CordisXTurnControlInput,
  ) => Promise<CordisXPlatformResult<CordisXTurnControlOutcome>>
}

const platformServiceOptions = new WeakMap<object, CordisXPlatformServiceOptions>()

const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function optionsFor(service: object): CordisXPlatformServiceOptions {
  const original = (service as { [CORDIS_ORIGINAL]?: unknown })[CORDIS_ORIGINAL]
  if (typeof original === 'object' && original !== null) {
    const options = platformServiceOptions.get(original)
    if (options !== undefined) return options
  }
  let candidate: object | null = service
  while (candidate !== null) {
    const options = platformServiceOptions.get(candidate)
    if (options !== undefined) return options
    candidate = Object.getPrototypeOf(candidate) as object | null
  }
  throw new Error('CordisX Platform service is detached from its host binding')
}

function pluginIdentity(ctx: Context): CordisXPluginIdentity | undefined {
  const identity = ctx as Context & { [CORDISX_PLUGIN_ID]?: string; [CORDISX_PLUGIN_SOURCE]?: string }
  return identity[CORDISX_PLUGIN_ID] === undefined || identity[CORDISX_PLUGIN_SOURCE] === undefined
    ? undefined
    : { id: identity[CORDISX_PLUGIN_ID], source: identity[CORDISX_PLUGIN_SOURCE] }
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function validProviderIds(value: unknown): value is readonly string[] {
  return Array.isArray(value)
    && value.length <= 32
    && value.every(validText)
    && new Set(value).size === value.length
}

function validModelRef(value: unknown): value is CordisXPlatformModelRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const ref = value as Partial<CordisXPlatformModelRef>
  return Object.keys(value).every(key => key === 'providerId' || key === 'modelId')
    && validText(ref.providerId)
    && validText(ref.modelId)
}

function validSessionRef(value: unknown): value is CordisXPlatformSessionRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const ref = value as Partial<CordisXPlatformSessionRef>
  return Object.keys(value).every(key => key === 'providerId' || key === 'remoteSessionId')
    && validText(ref.providerId)
    && validText(ref.remoteSessionId)
}

function sameSession(left: CordisXPlatformSessionRef, right: CordisXPlatformSessionRef): boolean {
  return left.providerId === right.providerId && left.remoteSessionId === right.remoteSessionId
}

function absolutePath(value: string): boolean {
  return value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/** Permission-brokered Platform service. The adapter and broker never cross this API. */
export class CordisXPlatformService extends Service implements CordisXPlatform {
  constructor(ctx: Context, options: CordisXPlatformServiceOptions) {
    super(ctx, 'platform')
    platformServiceOptions.set(this, options)
  }

  private ownerIdentity(options: CordisXPlatformServiceOptions): CordisXPluginIdentity | undefined {
    const token = options.console?.tokenFromContext(this.ctx)
    return token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
  }

  get draftFiles(): CordisXPlatform['draftFiles'] {
    const options = optionsFor(this)
    return pluginDraftFiles(this.ctx, this.ownerIdentity(options), options.draftFiles)
  }

  get attachments(): CordisXPlatform['attachments'] {
    const options = optionsFor(this)
    return pluginAttachments(this.ctx, this.ownerIdentity(options), options.attachments)
  }

  get workspace(): CordisXPlatform['workspace'] {
    const options = optionsFor(this)
    return pluginWorkspace(this.ctx, this.ownerIdentity(options), options.workspace)
  }

  get mcpApps(): CordisXPlatform['mcpApps'] {
    const options = optionsFor(this)
    return pluginMcpApps(this.ctx, this.ownerIdentity(options), options.mcpApps)
  }

  get models(): CordisXPlatform['models'] {
    const options = optionsFor(this)
    const token = options.console?.tokenFromContext(this.ctx)
    return Object.freeze({
      list: async (input = {}) =>
        token === undefined || options.console === undefined
          ? await this.listModels(input)
          : await options.console.run(token, 'platform.models.list', input, invocation =>
            this.listModels(input, token, invocation)),
      ...(options.listOwnerRuntimeTargets || options.adapter.listRuntimeTargets
        ? {
          listRuntimeTargets: async () =>
            token === undefined || options.console === undefined
              ? await this.listRuntimeTargets(token)
              : await options.console.run(token, 'platform.models.listRuntimeTargets', {}, invocation =>
                this.listRuntimeTargets(token, invocation)),
        }
        : {}),
    })
  }

  get tasks(): CordisXPlatform['tasks'] {
    const options = optionsFor(this)
    const token = options.console?.tokenFromContext(this.ctx)
    const instrument = <Value>(
      source: string,
      input: unknown,
      operation: (invocation?: PluginConsoleInvocation) => Promise<Value>,
    ): Promise<Value> => (
      token === undefined || options.console === undefined
        ? operation()
        : options.console.run(token, source, input, operation)
    )
    const identity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    const continuation = pluginContinuation(this.ctx, identity, options.continuation, async source => {
      const grant = await this.authorize(
        'tasks.content.read',
        { providerId: source.providerId, session: source },
        token,
      )
      return grant.ok ? grant.value.ownerRequestId : undefined
    })
    return Object.freeze({
      ...(continuation ? { continuation } : {}),
      list: async (input = {}) =>
        await instrument('platform.tasks.list', input, invocation => this.listTasks(input, token, invocation)),
      read: async input =>
        await instrument('platform.tasks.read', input, invocation => this.readTask(input, token, invocation)),
      readIfAuthorized: async input =>
        await instrument(
          'platform.tasks.readIfAuthorized',
          input,
          invocation => this.readTask(input, token, invocation, options.adapter, false, true),
        ),
      create: async input =>
        await instrument('platform.tasks.create', input, invocation => this.createTask(input, token, invocation)),
      control: async input =>
        await instrument('platform.tasks.control', input, invocation => this.controlTask(input, token, invocation)),
    })
  }

  get turns(): CordisXPlatform['turns'] {
    const options = optionsFor(this)
    const token = options.console?.tokenFromContext(this.ctx)
    const instrument = <Value>(
      source: string,
      input: unknown,
      operation: (invocation?: PluginConsoleInvocation) => Promise<Value>,
    ): Promise<Value> => (
      token === undefined || options.console === undefined
        ? operation()
        : options.console.run(token, source, input, operation)
    )
    return Object.freeze({
      submit: async input =>
        'files' in input
          ? failure('invalid-request', 'Use the file submission method for attachments')
          : await instrument('platform.turns.submit', { session: input.session }, invocation =>
            this.submitTurn(input, token, invocation)),
      submitWithFiles: async input => {
        if (!validTurnFiles(input.files)) return failure('invalid-request', 'Invalid turn files')
        const request = structuredClone({ session: input.session, message: input.message, files: input.files })
        if (!turnFilesFitBinding(request)) {
          return failure('invalid-request', 'The combined message and files are too large')
        }
        return await instrument(
          'platform.turns.submit',
          { session: request.session },
          invocation => this.submitTurn(request, token, invocation),
        )
      },
      control: async input =>
        'files' in input
          ? failure('invalid-request', 'Use the file steering method for attachments')
          : await instrument('platform.turns.control', input, invocation => this.controlTurn(input, token, invocation)),
      steerWithFiles: async input => {
        if (!validTurnFiles(input.files) || !validText(input.turnId)) {
          return failure('invalid-request', 'Invalid file steering request')
        }
        const request = structuredClone({ ...input, action: 'steer' as const })
        if (!turnFilesFitBinding(request)) {
          return failure('invalid-request', 'The combined message and files are too large')
        }
        return await instrument(
          'platform.turns.control',
          { session: request.session },
          invocation => this.controlTurn(request, token, invocation),
        )
      },
    })
  }

  status(): CordisXPlatformAdapterStatus {
    return copy(optionsFor(this).adapter.status())
  }

  private async authorize(
    capability: CordisXPlatformCapability,
    requested: RequestedScope,
    token?: PluginPrincipalToken,
    silent = false,
  ): Promise<CordisXPlatformResult<AuthorizationGrant>> {
    const identity = token === undefined ? pluginIdentity(this.ctx) : optionsFor(this).console?.owner(token)
    if (identity === undefined) {
      return failure('permission-undeclared', 'Platform calls require a runtime-bound plugin identity')
    }
    return await optionsFor(this).broker.authorize(
      identity,
      capability,
      requested,
      generationVisibilityFromContext(this.ctx)?.view(this.ctx),
      silent ? 'silent' : 'interactive',
    )
  }

  private runtimeExact(capability: CordisXPlatformCapability, token?: PluginPrincipalToken): boolean {
    const identity = token === undefined ? pluginIdentity(this.ctx) : optionsFor(this).console?.owner(token)
    return identity !== undefined && optionsFor(this).broker.runtimeExactRequest(
      identity,
      capability,
      generationVisibilityFromContext(this.ctx)?.view(this.ctx),
    )
  }

  private exactGeneration<Value>(
    providerId: string,
    operation: (adapter: CordisXExactProviderAdapter) => Promise<Value>,
  ): Promise<Value> | undefined {
    return optionsFor(this).adapter.withExactProviderGeneration?.(providerId, operation)
  }

  private mutationFence(grant: AuthorizationGrant): CordisXPlatformMutationFence | undefined {
    return grant.isCurrent
      ? { isCurrent: grant.isCurrent, source: optionsFor(this).mutationSource ?? 'codex' }
      : undefined
  }

  private async guarded<Value>(
    operation: () => Promise<CordisXPlatformResult<Value>>,
  ): Promise<CordisXPlatformResult<Value>> {
    try {
      return await operation()
    } catch {
      return safeAdapterFailure()
    }
  }

  private async ensureSessionScope(
    grant: AuthorizationGrant,
    session: CordisXPlatformSessionRef,
  ): Promise<CordisXPlatformResult<true>> {
    const scope = grant.declaration.scope
    if (scope.cwdRoots === undefined) return { ok: true, value: true }
    const projection = await this.guarded(async () => await optionsFor(this).adapter.readTask({ session }))
    if (!projection.ok) return projection
    const requested = { session, providerId: session.providerId, cwd: projection.value.cwd }
    if (scopeAllows(scope, requested)) return { ok: true, value: true }
    const identity = pluginIdentity(this.ctx)
    if (identity !== undefined) optionsFor(this).broker.recordScopeDenial(identity, grant.declaration.name, requested)
    return failure(
      'permission-scope-denied',
      `Session ${session.remoteSessionId} is outside the declared ${grant.declaration.name} scope`,
    )
  }

  private async listModels(
    input: CordisXModelsListInput,
    token?: PluginPrincipalToken,
    invocation?: PluginConsoleInvocation,
  ): Promise<CordisXPlatformResult<CordisXModelPage>> {
    if (input.providerIds !== undefined && !validProviderIds(input.providerIds)) {
      return failure('invalid-request', 'providerIds must be a unique string array')
    }
    const grant = await this.authorize('models.read', {
      ...(input.providerIds === undefined ? {} : { providerIds: input.providerIds }),
    }, token)
    if (!grant.ok) return grant
    invocation?.dispatch()
    const options = optionsFor(this)
    const identity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    const result = await this.guarded(async () =>
      options.listOwnerModels && identity && grant.value.moduleGeneration && grant.value.ownerRequestId
        ? await options.listOwnerModels(identity, grant.value.moduleGeneration, grant.value.ownerRequestId, input)
        : await options.adapter.listModels(input)
    )
    if (!result.ok) return result
    return {
      ok: true,
      value: {
        ...result.value,
        models: result.value.models.filter(item => scopeAllows(grant.value.declaration.scope, { model: item.ref })).map(
          item =>
            options.createOwnerTask && item.features?.includes('review-mcp/v1')
              ? { ...item, features: item.features.filter(f => f !== 'review-mcp/v1') }
              : item,
        ),
      },
    }
  }

  private async listRuntimeTargets(
    token?: PluginPrincipalToken,
    invocation?: PluginConsoleInvocation,
  ): Promise<CordisXPlatformResult<CordisXRuntimeModelCatalog>> {
    const grant = await this.authorize('models.read', {}, token)
    if (!grant.ok) return grant
    invocation?.dispatch()
    const options = optionsFor(this)
    const identity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    const result = await this.guarded(async () =>
      options.listOwnerRuntimeTargets && identity && grant.value.moduleGeneration && grant.value.ownerRequestId
        ? await options.listOwnerRuntimeTargets(identity, grant.value.moduleGeneration, grant.value.ownerRequestId)
        : options.adapter.listRuntimeTargets
        ? await options.adapter.listRuntimeTargets()
        : failure('adapter-unavailable', 'Runtime catalog is unavailable')
    )
    if (!result.ok) return result
    if (!validRuntimeCatalog(result.value)) return failure('adapter-failure', 'Invalid runtime catalog')
    return {
      ok: true,
      value: {
        ...result.value,
        targets: result.value.targets.filter(target =>
          scopeAllows(grant.value.declaration.scope, {
            model: target.model.ref,
          })
        ),
      },
    }
  }

  private async listTasks(
    input: CordisXTasksListInput,
    token?: PluginPrincipalToken,
    invocation?: PluginConsoleInvocation,
  ): Promise<CordisXPlatformResult<CordisXSessionPage>> {
    if (input.providerIds !== undefined && !validProviderIds(input.providerIds)) {
      return failure('invalid-request', 'providerIds must be a unique string array')
    }
    if (input.cwd !== undefined && (!validText(input.cwd) || !absolutePath(input.cwd))) {
      return failure('invalid-request', 'cwd must be an absolute path')
    }
    if (input.searchTerm !== undefined && !validText(input.searchTerm)) {
      return failure('invalid-request', 'searchTerm must be a non-empty string')
    }
    if (input.cursor !== undefined && !validText(input.cursor)) {
      return failure('invalid-request', 'cursor must be a non-empty string')
    }
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500)) {
      return failure('invalid-request', 'limit must be an integer between 1 and 500')
    }
    if (input.includeArchived !== undefined && typeof input.includeArchived !== 'boolean') {
      return failure('invalid-request', 'includeArchived must be a boolean')
    }
    if (input.includePinned !== undefined && typeof input.includePinned !== 'boolean') {
      return failure('invalid-request', 'includePinned must be a boolean')
    }
    if (input.groupName !== undefined && (!validText(input.groupName) || input.groupName.length > 256)) {
      return failure('invalid-request', 'groupName must be a non-empty string')
    }
    if (input.projectName !== undefined && (!validText(input.projectName) || input.projectName.length > 256)) {
      return failure('invalid-request', 'projectName must be a non-empty string')
    }
    if (input.ungroupedOnly !== undefined && typeof input.ungroupedOnly !== 'boolean') {
      return failure('invalid-request', 'ungroupedOnly must be a boolean')
    }
    const grant = await this.authorize('tasks.catalog.read', {
      ...(input.providerIds === undefined ? {} : { providerIds: input.providerIds }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    }, token)
    if (!grant.ok) return grant
    invocation?.dispatch()
    const options = optionsFor(this)
    const identity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    const result = await this.guarded(async () =>
      options.listOwnerTasks && identity && grant.value.moduleGeneration && grant.value.ownerRequestId
        ? await options.listOwnerTasks(identity, grant.value.moduleGeneration, grant.value.ownerRequestId, input)
        : await options.adapter.listTasks(input)
    )
    if (!result.ok) return result
    return {
      ok: true,
      value: {
        ...result.value,
        sessions: result.value.sessions.filter(item =>
          scopeAllows(grant.value.declaration.scope, {
            providerId: item.ref.providerId,
            cwd: item.cwd,
            session: item.ref,
          })
        ),
      },
    }
  }

  private async readTask(
    input: CordisXTaskReadInput,
    token?: PluginPrincipalToken,
    invocation?: PluginConsoleInvocation,
    adapter: CordisXExactProviderAdapter | CordisXPlatformAdapter = optionsFor(this).adapter,
    exactBound = false,
    silent = false,
  ): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
    if (!validSessionRef(input.session)) {
      return failure('invalid-request', 'session must be a complete Platform session reference')
    }
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200)) {
      return failure('invalid-request', 'limit must be an integer between 1 and 200')
    }
    if (input.beforeCursor !== undefined && (!validText(input.beforeCursor) || input.beforeCursor.length > 512)) {
      return failure('invalid-request', 'beforeCursor must be a non-empty string')
    }
    const owner = optionsFor(this).readOwnerTask
    const exact = this.runtimeExact('tasks.content.read', token)
    if (exact && !exactBound && !owner) {
      const bound = this.exactGeneration(
        input.session.providerId,
        async current => await this.readTask(input, token, invocation, current, true, silent),
      )
      return bound === undefined ? safeAdapterFailure() : await this.guarded(async () => await bound)
    }
    const requested = { providerId: input.session.providerId, session: input.session }
    const silentGrant = silent ? await this.authorize('tasks.content.read', requested, token, true) : undefined
    if (silentGrant && !silentGrant.ok) return silentGrant
    const preflight = exact && !owner
      ? await this.guarded(async () => await adapter.readTask(input))
      : undefined
    if (preflight !== undefined && !preflight.ok) return preflight
    if (
      preflight?.ok === true
      && (!sameSession(preflight.value.ref, input.session)
        || preflight.value.model.providerId !== input.session.providerId)
    ) return safeAdapterFailure()
    const grant = silentGrant ?? await this.authorize('tasks.content.read', requested, token)
    if (!grant.ok) return grant
    invocation?.dispatch()
    const options = optionsFor(this)
    const ownerIdentity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    const result = owner && ownerIdentity && grant.value.moduleGeneration && grant.value.ownerRequestId
      ? await this.guarded(async () =>
        await owner(ownerIdentity, grant.value.moduleGeneration!, grant.value.ownerRequestId!, input)
      )
      : preflight ?? await this.guarded(async () => await adapter.readTask(input))
    if (!result.ok) return result
    if (!sameSession(result.value.ref, input.session) || result.value.model.providerId !== input.session.providerId) {
      return safeAdapterFailure()
    }
    if (scopeAllows(grant.value.declaration.scope, { ...requested, cwd: result.value.cwd })) return result
    const identity = pluginIdentity(this.ctx)
    if (identity !== undefined) {
      optionsFor(this).broker.recordScopeDenial(identity, grant.value.declaration.name, {
        ...requested,
        cwd: result.value.cwd,
      })
    }
    return failure('permission-scope-denied', 'Session content is outside the declared scope')
  }

  private async createTask(
    input: CordisXTaskCreateInput,
    token?: PluginPrincipalToken,
    invocation?: PluginConsoleInvocation,
    adapter: CordisXExactProviderAdapter | CordisXPlatformAdapter = optionsFor(this).adapter,
    exactBound = false,
  ): Promise<CordisXPlatformResult<CordisXSessionCreateOutcome>> {
    if (!validModelRef(input.model)) {
      return failure('invalid-request', 'model must be a complete Platform model reference')
    }
    const executionPlatform = optionsFor(this).executionPlatform ?? 'posix'
    const noWorkspace = input.cwd === undefined || input.cwd === ''
    const requestedCwd = noWorkspace ? defaultNoWorkspaceCwd(executionPlatform) : input.cwd
    if (!noWorkspace && (!validText(requestedCwd) || !absolutePath(requestedCwd))) {
      return failure('invalid-request', 'cwd must be an absolute path')
    }
    const attachmentError = validateTurnAttachmentFields(input)
    if (attachmentError) return failure('invalid-request', attachmentError)
    const hasCreateAttachments = input.stagedAttachments !== undefined || input.fileReferences !== undefined
    if (
      input.initialMessage !== undefined && !validText(input.initialMessage)
      && !(hasCreateAttachments && input.initialMessage === '')
    ) {
      return failure('invalid-request', 'initialMessage must be a non-empty string')
    }
    if (
      input.settings !== undefined
      && (!validCreationSettings(input.settings) || input.initialMessage !== undefined || hasCreateAttachments)
    ) {
      return failure('invalid-request', 'Creation settings require a valid empty-session request')
    }
    const owner = optionsFor(this).createOwnerTask
    const exact = this.runtimeExact('tasks.create', token)
    if (exact && !exactBound && !owner) {
      const bound = this.exactGeneration(
        input.model.providerId,
        async current => await this.createTask(input, token, invocation, current, true),
      )
      return bound === undefined ? safeAdapterFailure() : await this.guarded(async () => await bound)
    }
    if (input.settings?.schemaVersion === 2 && !exact) {
      return failure('permission-undeclared', 'Speed selection requires exact task creation')
    }
    if (input.settings?.reviewMcp && (owner || !exact || !adapter.reviewMcpCatalog)) {
      return failure('invalid-request', 'Tool review is unavailable on this connection')
    }
    const normalizedCwd = exact
      ? normalizeAbsoluteCwd(requestedCwd, executionPlatform)
      : requestedCwd
    if (normalizedCwd === undefined) return failure('invalid-request', 'cwd is invalid for the Host execution platform')
    const preflightModels = exact && !owner
      ? await this.guarded(async () => await adapter.listModels({ providerIds: [input.model.providerId] }))
      : undefined
    if (preflightModels !== undefined && !preflightModels.ok) return preflightModels
    const exactProviderModels = preflightModels?.ok === true
      ? preflightModels.value.models.filter(model => model.ref.providerId === input.model.providerId)
      : undefined
    if (exactProviderModels !== undefined && exactProviderModels.length === 0) {
      return failure('invalid-provider', `Provider ${input.model.providerId} is not currently available`)
    }
    if (
      exactProviderModels !== undefined && !exactProviderModels.some(model => model.ref.modelId === input.model.modelId)
    ) {
      return failure(
        'invalid-model',
        `Model ${input.model.modelId} is not currently available from provider ${input.model.providerId}`,
      )
    }
    const grant = await this.authorize('tasks.create', {
      providerId: input.model.providerId,
      model: input.model,
      cwd: normalizedCwd,
    }, token)
    if (!grant.ok) return grant
    invocation?.dispatch()
    const options = optionsFor(this)
    const ownerIdentity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    if (owner && ownerIdentity && grant.value.moduleGeneration && grant.value.ownerRequestId) {
      return await this.guarded(async () =>
        await owner(ownerIdentity, grant.value.moduleGeneration!, grant.value.ownerRequestId!, {
          ...input,
          cwd: normalizedCwd,
        })
      )
    }
    const models = preflightModels
      ?? await this.guarded(async () => await adapter.listModels({ providerIds: [input.model.providerId] }))
    if (!models.ok) return models
    const providerModels = models.value.models.filter(model => model.ref.providerId === input.model.providerId)
    if (providerModels.length === 0) {
      return failure('invalid-provider', `Provider ${input.model.providerId} is not currently available`)
    }
    if (!providerModels.some(model => model.ref.modelId === input.model.modelId)) {
      return failure(
        'invalid-model',
        `Model ${input.model.modelId} is not currently available from provider ${input.model.providerId}`,
      )
    }
    if (
      input.settings && !supportsCreationSettings(
        providerModels.find(m => m.ref.modelId === input.model.modelId)?.features,
        input.settings,
      )
    ) {
      return failure('invalid-request', 'The provider does not support the selected settings')
    }
    if (input.settings?.reviewMcp) {
      if (!ownerIdentity || !adapter.reviewMcpCatalog) return safeAdapterFailure()
      const lifetime = new AbortController()
      const dispose = this.ctx.effect(() => () => lifetime.abort(), 'platform task creation tool review')
      try {
        const catalog = await adapter.reviewMcpCatalog({ providerId: input.model.providerId })
        if (!catalog.ok) return catalog
        const { reviewCreationMcp } = await import('./mcp-creation-review.js')
        const choice = await reviewCreationMcp({
          plugin: ownerIdentity.id,
          source: ownerIdentity.source,
          target: input.model.providerId + ' / ' + input.model.modelId + ' · ' + normalizedCwd,
          servers: catalog.value,
        }, lifetime.signal)
        if (!choice || lifetime.signal.aborted) return failure('permission-denied', 'Tool review cancelled')
        const { reviewMcp: _review, ...other } = input.settings
        const settings = { ...other, ...choice }
        if (!validCreationSettings(settings)) return failure('invalid-request', 'Invalid tool selection')
        // Re-enter through target validation and the broker. The second request carries only narrowing policy.
        return await this.createTask({ ...input, settings }, token, undefined, adapter, true)
      } finally {
        dispose()
      }
    }
    const created = await this.guarded(async () =>
      await adapter.createTask({
        model: input.model,
        cwd: normalizedCwd,
        ...(input.settings ? { settings: input.settings } : {}),
      }, this.mutationFence(grant.value))
    )
    if (!created.ok) return created
    if (
      created.value.ref.providerId !== input.model.providerId
      || created.value.model.providerId !== input.model.providerId
    ) return safeAdapterFailure()
    const hasInitialTurn = input.initialMessage !== undefined || hasCreateAttachments
    if (!hasInitialTurn) return { ok: true, value: completedCreation(created.value, input.settings) }
    const turn = await this.guarded(async () =>
      await adapter.submitTurn(
        {
          session: created.value.ref,
          message: input.initialMessage ?? '',
          ...(input.stagedAttachments ? { stagedAttachments: input.stagedAttachments } : {}),
          ...(input.fileReferences ? { fileReferences: input.fileReferences } : {}),
        },
        this.mutationFence(grant.value),
      )
    )
    if (turn.ok) return { ok: true, value: { status: 'created', session: created.value, initialTurn: turn.value } }
    return {
      ok: true,
      value: {
        status: 'created-initial-turn-failed',
        session: created.value,
        error: {
          code: 'initial-turn-failed',
          message:
            `Session ${created.value.ref.remoteSessionId} was created, but its initial turn did not start: ${turn.error.message}`,
          ...(turn.error.retryable === undefined ? {} : { retryable: turn.error.retryable }),
        },
      },
    }
  }

  private async controlTask(
    input: CordisXTaskControlInput,
    token?: PluginPrincipalToken,
    invocation?: PluginConsoleInvocation,
    adapter: CordisXExactProviderAdapter | CordisXPlatformAdapter = optionsFor(this).adapter,
    exactBound = false,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
    if (
      !validSessionRef(input.session)
      || !['continue', 'fork', 'archive', 'restore', 'delete'].includes(input.action) && !isConfigureIdleModel(input)
        && !isFastModeChange(input) && !isRenameSession(input)
    ) {
      return failure('invalid-request', 'task control input is invalid')
    }
    const owner = optionsFor(this).controlOwnerTask
    const exact = this.runtimeExact('tasks.control', token)
    if (
      (input.action === 'configure-model-v1' || input.action === 'configure-fast-mode-v1'
        || input.action === 'rename-v1') && !exact
    ) {
      return failure('permission-undeclared', 'This action requires exact-session task control')
    }
    if (exact && !exactBound && !owner) {
      const bound = this.exactGeneration(
        input.session.providerId,
        async current => await this.controlTask(input, token, invocation, current, true),
      )
      return bound === undefined ? safeAdapterFailure() : await this.guarded(async () => await bound)
    }
    if (exact && !owner) {
      const target = await this.guarded(async () => await adapter.readTask({ session: input.session }))
      if (!target.ok) return target
      if (!sameSession(target.value.ref, input.session)) return safeAdapterFailure()
    }
    const grant = await this.authorize('tasks.control', {
      providerId: input.session.providerId,
      session: input.session,
      ...(input.action === 'configure-model-v1'
        ? { model: { providerId: input.session.providerId, modelId: input.modelId } }
        : input.action === 'configure-fast-mode-v1'
        ? { model: { providerId: input.session.providerId, modelId: input.expectedModelId } }
        : {}),
    }, token)
    if (!grant.ok) return grant
    invocation?.dispatch()
    const options = optionsFor(this)
    const ownerIdentity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    if (owner && ownerIdentity && grant.value.moduleGeneration && grant.value.ownerRequestId) {
      return await this.guarded(async () =>
        await owner(ownerIdentity, grant.value.moduleGeneration!, grant.value.ownerRequestId!, input)
      )
    }
    const scope = await this.ensureSessionScope(grant.value, input.session)
    if (!scope.ok) return scope
    return await this.guarded(async () => await adapter.controlTask(input, this.mutationFence(grant.value)))
  }

  private async submitTurn(
    input: CordisXTurnSubmitInput,
    token?: PluginPrincipalToken,
    invocation?: PluginConsoleInvocation,
    adapter: CordisXExactProviderAdapter | CordisXPlatformAdapter = optionsFor(this).adapter,
    exactBound = false,
  ): Promise<CordisXPlatformResult<CordisXTurnStart>> {
    const attachmentError = validateTurnAttachmentFields(input)
    if (attachmentError) return failure('invalid-request', attachmentError)
    const hasSubmitAttachments = Boolean(input.files || input.stagedAttachments?.length || input.fileReferences?.length)
    if (
      !validSessionRef(input.session) || !(validText(input.message) || (hasSubmitAttachments && input.message === ''))
    ) {
      return failure('invalid-request', 'session and message must be valid')
    }
    const owner = optionsFor(this).submitOwnerTurn
    const exact = this.runtimeExact('turns.submit', token)
    if (exact && !exactBound && !owner) {
      const bound = this.exactGeneration(
        input.session.providerId,
        async current => await this.submitTurn(input, token, invocation, current, true),
      )
      return bound === undefined ? safeAdapterFailure() : await this.guarded(async () => await bound)
    }
    if (exact && !owner) {
      const target = await this.guarded(async () => await adapter.readTask({ session: input.session }))
      if (!target.ok) return target
      if (!sameSession(target.value.ref, input.session)) return safeAdapterFailure()
    }
    const grant = await this.authorize(
      'turns.submit',
      { providerId: input.session.providerId, session: input.session },
      token,
    )
    if (!grant.ok) return grant
    invocation?.dispatch()
    const options = optionsFor(this)
    const ownerIdentity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    if (owner && ownerIdentity && grant.value.moduleGeneration && grant.value.ownerRequestId) {
      return await this.guarded(async () =>
        await owner(ownerIdentity, grant.value.moduleGeneration!, grant.value.ownerRequestId!, input)
      )
    }
    if (input.files && !adapter.acceptsTurnFiles) {
      return failure('adapter-read-only', 'This provider cannot submit files')
    }
    const scope = await this.ensureSessionScope(grant.value, input.session)
    if (!scope.ok) return scope
    return await this.guarded(async () => await adapter.submitTurn(input, this.mutationFence(grant.value)))
  }

  private async controlTurn(
    input: CordisXTurnControlInput,
    token?: PluginPrincipalToken,
    invocation?: PluginConsoleInvocation,
    adapter: CordisXExactProviderAdapter | CordisXPlatformAdapter = optionsFor(this).adapter,
    exactBound = false,
  ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>> {
    if (
      !validSessionRef(input.session) || !['steer', 'interrupt'].includes(input.action) && !validQuestionAnswer(input)
    ) {
      return failure('invalid-request', 'turn control input is invalid')
    }
    if (input.action === 'steer') {
      const attachmentError = validateTurnAttachmentFields(input)
      if (attachmentError) return failure('invalid-request', attachmentError)
      const hasSteerAttachments = Boolean(
        input.files || input.stagedAttachments?.length || input.fileReferences?.length,
      )
      if (!validText(input.message) && !(hasSteerAttachments && input.message === '')) {
        return failure('invalid-request', 'steer message must be a non-empty string')
      }
    }
    const owner = optionsFor(this).controlOwnerTurn
    const exact = this.runtimeExact('turns.control', token)
    if (input.action === 'answer-question-v1' && !exact) {
      return failure('permission-undeclared', 'Question replies require exact-request turn control')
    }
    if (exact && !exactBound && !owner) {
      const bound = this.exactGeneration(
        input.session.providerId,
        async current => await this.controlTurn(input, token, invocation, current, true),
      )
      return bound === undefined ? safeAdapterFailure() : await this.guarded(async () => await bound)
    }
    if (exact && !owner) {
      const target = await this.guarded(async () => await adapter.readTask({ session: input.session }))
      if (!target.ok) return target
      if (!sameSession(target.value.ref, input.session)) return safeAdapterFailure()
    }
    const grant = await this.authorize('turns.control', {
      providerId: input.session.providerId,
      session: input.session,
    }, token)
    if (!grant.ok) return grant
    invocation?.dispatch()
    const options = optionsFor(this)
    const ownerIdentity = token === undefined ? pluginIdentity(this.ctx) : options.console?.owner(token)
    if (owner && ownerIdentity && grant.value.moduleGeneration && grant.value.ownerRequestId) {
      return await this.guarded(async () =>
        await owner(ownerIdentity, grant.value.moduleGeneration!, grant.value.ownerRequestId!, input)
      )
    }
    if (input.action === 'steer' && input.files && !adapter.acceptsSteerFiles) {
      return failure('adapter-read-only', 'This provider cannot steer with files')
    }
    const scope = await this.ensureSessionScope(grant.value, input.session)
    if (!scope.ok) return scope
    return await this.guarded(async () => await adapter.controlTurn(input, this.mutationFence(grant.value)))
  }
}
