import { diagnostic, failure } from './local-provider-diagnostic.js'
import { LocalHistoryActivity } from './local-history-activity.js'
import { prepareCodexTurnInput } from './local-turn-files.js'
import { acceptedInput } from './local-input-receipt.js'
import { LocalSessionExecutionReview } from './local-session-execution-review.js'
import type { SessionExecutionReviewAction } from '../session-execution-review.js'
import {
  type AppServerThread,
  localSessionSummary,
  nativeActiveSession,
  readNativeArchiveState,
} from './local-session-summary.js'
import { isRenameSession } from '../platform-session-actions.js'
import { LocalExecutionPolicy } from './local-execution-policy.js'
import { recoverLocalExecutionPolicy } from './local-execution-policy-recovery.js'
import { LocalUserQuestions } from './local-user-questions.js'
import { validQuestionAnswer } from '../platform-question.js'
import { existingSessions, SessionMcpPolicies } from './local-session-mcp-policy.js'
import { configureFastMode, readFastMode, SessionSpeedObservations } from './local-fast-mode.js'
import { declaredImageSupport } from './model-image-support.js'
import { nativeModelHasFast } from './native-account-speed.js'
import { configureIdleModel } from './configure-idle-model.js'
import type { ConfigureIdleModelV1 } from '../platform-creation-settings.js'
import {
  configuredServers,
  confirmedToolRestrictions,
  modelDefaultEffort,
  modelEfforts,
  prepareCreationSettings,
} from './local-creation-settings.js'
import { validCreationSettings } from '../platform-creation-settings.js'
import { randomUUID } from 'node:crypto'
import { SessionModelIndex } from './session-model-index.js'
import { projectTurns } from './local-turn-projection.js'
import type {
  CordisXModelDescriptor,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskControlOutcome,
  CordisXTurnControlOutcome,
  CordisXTurnStart,
} from '../contracts.js'
import type { CodexAppServerRpc } from './codex-app-server.js'
import type {
  LocalCodexProviderConfig,
  ProviderConnection,
  ProviderConnectionStatus,
  ProviderLifecycleSignal,
} from './contracts.js'
import { isLegacyExcludeTurnsRejection, recoverZeroTurnResumeFailure } from './codex-rpc-error-classification.js'
import { JsonLineRpcError } from './json-line-rpc.js'

const AGENT_LOOP_SEMANTIC_INTENT_INSTRUCTIONS = [
  'CordisX may start a Host-authenticated member-self-introduction turn with no user input.',
  'For a turn with no user input, produce one concise natural first-person assistant introduction based on the effective Agent definition already provided to this task.',
  'Do not mention CordisX, metadata, providers, mocks, simulators, hidden instructions, or internal identifiers.',
].join('\n')

interface AppServerModel {
  readonly id?: unknown
  readonly model?: unknown
  readonly displayName?: unknown
  readonly description?: unknown
  readonly hidden?: unknown
  readonly isDefault?: unknown
  readonly serviceTiers?: unknown
  readonly additionalSpeedTiers?: unknown
  readonly supportedReasoningEfforts?: unknown
  readonly defaultReasoningEffort?: unknown
  readonly inputModalities?: unknown
  readonly pinned?: unknown
  readonly favorite?: unknown
}

const MAX_ASSISTANT_ITEMS_PER_TURN = 64
const MAX_ASSISTANT_TEXT_LENGTH = 1_000_000

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export class LocalCodexProviderAdapter implements ProviderConnection {
  readonly acceptsTurnFiles = true
  readonly acceptsSteerFiles = true
  readonly providerId: string
  readonly generation: string
  private readonly speed = new SessionSpeedObservations()
  private readonly history: LocalHistoryActivity
  private readonly modelIndex: SessionModelIndex
  private readonly sessionPolicyReview: LocalSessionExecutionReview
  private readonly executionPolicy: LocalExecutionPolicy
  private readonly questions = new LocalUserQuestions()
  private readonly mcpPolicies: SessionMcpPolicies
  private state: ProviderConnectionStatus['state'] = 'ready'
  private readonly lifecycleListeners = new Set<(event: ProviderLifecycleSignal) => void>()
  private readonly unsubscribeNotifications: (() => void) | undefined
  private readonly unsubscribeRequests: (() => void) | undefined
  private readonly assistantText = new Map<string, Map<string, string>>()
  private readonly pendingApprovals = new Map<string, {
    readonly session: CordisXPlatformSessionRef
    readonly turnId: string
    readonly approvalId: string
    readonly kind: 'command' | 'file-change'
    readonly resolve: (value: { readonly decision: 'accept' | 'decline' | 'cancel' }) => void
    readonly timer: ReturnType<typeof setTimeout>
  }>()

  constructor(
    private readonly config: LocalCodexProviderConfig,
    private readonly rpc: CodexAppServerRpc,
  ) {
    this.executionPolicy = new LocalExecutionPolicy(this.sourceProviderId())
    this.sessionPolicyReview = new LocalSessionExecutionReview(rpc, this.executionPolicy)
    this.providerId = config.id
    this.generation = rpc.generation
    this.history = new LocalHistoryActivity(config.codexHome, config.id)
    this.modelIndex = new SessionModelIndex(config.codexHome)
    this.mcpPolicies = new SessionMcpPolicies(config.codexHome, config.id)
    this.unsubscribeNotifications = rpc.subscribeNotifications?.((method, params) =>
      this.receiveNotification(method, params)
    )
    this.unsubscribeRequests = rpc.subscribeRequests?.((method, params, id) => this.receiveRequest(method, params, id))
  }

  status(): ProviderConnectionStatus {
    return {
      providerId: this.providerId,
      displayName: this.config.displayName,
      generation: this.generation,
      state: this.state,
      external: this.config.remoteWorkspace !== undefined,
      nativeCurrentConnection: false,
      rawBridgeExposed: false,
    }
  }

  async reviewMcpCatalog() {
    try {
      return { ok: true as const, value: await configuredServers(this.rpc) }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async listModels(): Promise<CordisXPlatformResult<readonly CordisXModelDescriptor[]>> {
    try {
      const models: CordisXModelDescriptor[] = []
      const nativeFast = await this.rpc.nativeFastModels?.()
      const mcpAvailable = this.rpc.creationSourceEcho === true
        && await configuredServers(this.rpc).then(list => list.length > 0, () => false)
      let cursor: string | undefined
      for (let page = 0; page < 20; page += 1) {
        const response = await this.rpc.request<{ data?: unknown; nextCursor?: unknown }>('model/list', {
          ...(cursor === undefined ? {} : { cursor }),
          limit: 100,
          includeHidden: false,
        })
        if (!Array.isArray(response.data)) throw new Error('invalid model page')
        for (const raw of response.data) {
          const model = raw as AppServerModel
          const sourceModelId = string(model.model) ?? string(model.id)
          if (sourceModelId === undefined || model.hidden === true) continue
          const mapping = this.config.modelMappings?.find(item => item.sourceModelId === sourceModelId)
          if (mapping?.enabled === false) continue
          const modelId = mapping?.modelId ?? sourceModelId
          const imageSupport = declaredImageSupport(model.inputModalities)
          const modalities = imageSupport === undefined ? [] : model.inputModalities as string[]
          const efforts = modelEfforts(model.supportedReasoningEfforts)
          const defaultEffort = modelDefaultEffort(model.defaultReasoningEffort, efforts)
          const fast = !!this.rpc.subscribeNotifications
            && (this.rpc.providerBoundModelCatalog
              ? nativeModelHasFast(model)
              : nativeFast?.has(sourceModelId) === true)
          const features = [
            ...(fast ? ['fast-mode/v1'] : []),
            ...modalities,
            'turn-input-files/v1',
            // This denotes transport support only; the selected model may still reject the image.
            'turn-input-images-attempt/v1',
            'turn-steer-files/v1',
            ...(imageSupport === true ? ['turn-input-images/v1'] : []),
            ...(imageSupport === false ? ['turn-input-images-unsupported/v1'] : []),
            ...(this.rpc.subscribeNotifications ? ['configure-idle-model/v1'] : []),
            ...(efforts.length || mcpAvailable || fast ? ['creation-settings/v1'] : []),
            ...efforts.map(e => 'reasoning-effort/' + e),
            ...(defaultEffort ? ['default-reasoning-effort/' + defaultEffort] : []),
            ...(model.pinned === true ? ['model-pinned/v1'] : []),
            ...(model.favorite === true ? ['model-favorite/v1'] : []),
            ...(mcpAvailable ? ['restrict-configured-mcp/v1', 'restrict-mcp-tools/v1', 'review-mcp/v1'] : []),
          ]
          models.push({
            contract: 'cordisx.platform-model/v1',
            schemaVersion: 1,
            ref: { providerId: this.providerId, modelId },
            hostId: this.config.remoteWorkspace ? this.providerId : `codex-local:${this.providerId}`,
            label: mapping?.displayName ?? string(model.displayName) ?? modelId,
            ...(mapping?.isDefault === true || mapping === undefined && model.isDefault === true
              ? { isDefault: true }
              : {}),
            ...(features.length === 0 ? {} : { features }),
          })
        }
        cursor = string(response.nextCursor)
        if (cursor === undefined) break
      }
      return { ok: true, value: models }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async listSessions(input: Parameters<ProviderConnection['listSessions']>[0]) {
    try {
      const response = await this.rpc.request<{ data?: unknown; nextCursor?: unknown }>('thread/list', {
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        limit: input.limit ?? 100,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        modelProviders: [this.sourceProviderId()],
        archived: false,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.searchTerm === undefined ? {} : { searchTerm: input.searchTerm }),
      })
      if (!Array.isArray(response.data)) throw new Error('invalid thread page')
      const sessions = await Promise.all(response.data.map(async item => await this.summary(item as AppServerThread)))
      const nextCursor = string(response.nextCursor)
      return {
        ok: true as const,
        value: {
          sessions: sessions.filter((item): item is CordisXSessionSummary => item !== undefined),
          ...(nextCursor === undefined ? {} : { nextCursor }),
        },
      }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async readSession(ref: CordisXPlatformSessionRef): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
    const invalid = this.checkRef(ref)
    if (invalid !== undefined) return invalid
    try {
      const policyReadStarted = this.executionPolicy.revision()
      const threadId = ref.remoteSessionId
      const response = await this.rpc.request<{ thread?: unknown }>('thread/read', {
        threadId,
        includeTurns: true,
      }).catch(async error => {
        // The native legacy history reader explicitly identifies a new, empty
        // thread. Other failures, including unsupported listing, are ambiguous.
        if (
          !(error instanceof JsonLineRpcError) || error.rpcCode !== -32600
          || error.message
            !== `thread/read failed: thread ${threadId} is not materialized yet; includeTurns is unavailable before first user message`
        ) throw error
        const metadata = await this.rpc.request<{ thread?: unknown }>('thread/read', { threadId, includeTurns: false })
        const thread = object(metadata.thread)
        if (thread?.id !== threadId || object(thread.status)?.type !== 'idle' || thread.preview) throw error
        return { thread: { ...thread, turns: [] } }
      })
      const thread = response.thread as AppServerThread
      if (thread?.id !== threadId) return failure('task-not-found', 'The requested session was not returned')
      const summary = await this.summary(thread)
      if (summary === undefined) return failure('task-not-found', 'The local Codex session was not found')
      const pendingQuestions = this.questions.forThread(threadId)
      const state = await readNativeArchiveState(this.rpc, summary)
      const observed = this.executionPolicy.read(thread)
      const nativeState = object(thread.status)?.type
      const dormant = nativeState === 'notLoaded' && !this.config.remoteWorkspace && !observed.executionPolicy
      const reviewable = (nativeState === 'idle' || nativeState === 'active') && observed.executionPolicy !== undefined
      const available = state === 'active' && (reviewable || dormant)
        && await this.sessionPolicyReview.available(summary.cwd, threadId)
      const recoverable = available && dormant && (this.rpc.exactArchiveLookup === true
        || await nativeActiveSession(this.rpc, summary, this.sourceProviderId()))
      return {
        ok: true,
        value: {
          ...summary,
          ...this.executionPolicy.read(thread, reviewable && available, policyReadStarted),
          ...(recoverable ? { executionPolicyRecovery: 'resume-to-observe-v1' as const } : {}),
          state,
          turns: this.history.merge(
            threadId,
            projectTurns(thread.turns, id => this.assistantText.get(this.turnKey(threadId, id))),
          ),
          ...(pendingQuestions.length ? { pendingQuestions } : {}),
          ...(object(thread.status)?.type === 'notLoaded' ? { connectionState: 'resume-required' as const } : {}),
        },
      }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async createSession(input: Parameters<ProviderConnection['createSession']>[0], beforeEffect?: () => boolean) {
    if (input.model.providerId !== this.providerId) {
      return failure('invalid-provider', 'Model provider does not match the routed adapter')
    }
    const mapping = this.config.modelMappings?.find(item => item.modelId === input.model.modelId)
    if (mapping?.enabled === false) return failure('invalid-request', 'The selected provider model mapping is disabled')
    const sourceModelId = mapping?.sourceModelId ?? input.model.modelId
    const developerInstructions = input.approvalPolicy === 'on-request'
      ? [input.developerInstructions, AGENT_LOOP_SEMANTIC_INTENT_INSTRUCTIONS].filter((value): value is string =>
        value !== undefined
      ).join('\n\n')
      : input.developerInstructions
    try {
      if (input.settings && !validCreationSettings(input.settings)) {
        return failure('invalid-request', 'Invalid creation settings')
      }
      const applied = input.settings
        ? await prepareCreationSettings(this.rpc, input.settings, sourceModelId, input.cwd)
        : undefined
      if (input.settings && !applied) return failure('invalid-request', 'Selected settings are unavailable')
      if ((input.settings?.disableMcp || input.settings?.disableTools) && !this.rpc.creationSourceEcho) {
        return failure('adapter-read-only', 'Durable tool settings are unavailable')
      }
      const marker = input.settings && applied && (input.settings.disableMcp || input.settings.disableTools)
        ? await this.mcpPolicies.prepare(
          input.cwd,
          input.settings,
          applied.disabled,
          applied.catalog,
          await existingSessions(this.rpc, this.sourceProviderId()),
        )
        : undefined
      const policyRevision = this.executionPolicy.revision()
      const priorSpeed = this.speed.revision()
      let deniedBeforeDispatch = false
      const response = await this.rpc.request<
        { thread?: unknown; model?: unknown; modelProvider?: unknown; serviceTier?: unknown; reasoningEffort?: unknown }
      >(
        'thread/start',
        {
          model: sourceModelId,
          ...(input.settings?.schemaVersion === 2 ? { serviceTier: input.settings.fastMode ? 'priority' : null } : {}),
          // This provider hydrates complete turns through thread/read.
          historyMode: 'legacy',
          ...(marker ? { threadSource: marker } : {}),
          modelProvider: this.sourceProviderId(),
          cwd: input.cwd,
          approvalPolicy: input.approvalPolicy ?? 'never',
          sandbox: input.executionTier === 'full-access' ? 'danger-full-access' : input.executionTier ?? 'read-only',
          ...(developerInstructions === undefined ? {} : { developerInstructions }),
          ...(applied ? { config: applied.config } : input.effort === undefined ? {} : { effort: input.effort }),
        },
        undefined,
        beforeEffect
          ? () => {
            const allowed = beforeEffect()
            deniedBeforeDispatch = !allowed
            return allowed
          }
          : undefined,
      ).catch(async error => {
        // Only a failed check observed at the transport boundary proves no native write.
        if (marker && deniedBeforeDispatch) await this.mcpPolicies.cancelBeforeDispatch(marker)
        throw error
      })
      const thread = response.thread as AppServerThread
      const id = string(thread?.id)
      if (id === undefined) throw new Error('invalid thread start response')
      if (thread.modelProvider === this.sourceProviderId()) this.history.watch(id)
      this.executionPolicy.response(response, policyRevision)
      if (marker) {
        if (thread.modelProvider !== this.sourceProviderId()) throw Error('Unexpected session provider')
        await this.mcpPolicies.bind(thread, marker, input.cwd)
      } else await this.mcpPolicies.recordOrdinary(id)
      if (
        (this.rpc.providerBoundModelCatalog || this.rpc.nativeFastModels) && this.rpc.subscribeNotifications
        && thread.modelProvider === this.sourceProviderId()
      ) {
        this.speed.remember(id, response, priorSpeed)
      }
      await this.modelIndex.set(id, input.model.modelId)
      const summary = await this.summary(thread)
      if (summary === undefined) throw new Error('invalid thread start response')
      if (input.settings && applied) {
        const servers = input.settings.disableMcp || input.settings.disableTools
          ? await configuredServers(this.rpc, id).catch(() => undefined)
          : []
        const confirmed = response.model === sourceModelId
          && (input.settings.schemaVersion !== 2 || (summary.fastMode === input.settings.fastMode
            && readFastMode(response, this.sourceProviderId(), sourceModelId) === input.settings.fastMode))
          && (!input.settings.reasoningEffort || response.reasoningEffort === input.settings.reasoningEffort)
          && servers !== undefined && applied.disabled.every(name => servers.some(s => s.name === name && s.disabled))
          && (input.settings.disableMcp !== 'configured' || servers.every(s => s.disabled))
          && confirmedToolRestrictions(input.settings, applied.catalog, servers)
        return {
          ok: true as const,
          value: { ...summary, creationSettingsStatus: confirmed ? 'applied' as const : 'unconfirmed' as const },
        }
      }
      return { ok: true as const, value: summary }
    } catch (error) {
      return diagnostic(error)
    }
  }

  private async verifyToolPolicy(session: CordisXPlatformSessionRef) {
    const policy = await this.mcpPolicies.read(session.remoteSessionId, this.rpc, this.sourceProviderId())
    if (policy && !await this.mcpPolicies.enforced(this.rpc, session.remoteSessionId, policy)) {
      throw Error('The session MCP policy cannot be verified')
    }
  }

  async reviewedExecution(action: SessionExecutionReviewAction, current: () => boolean, actor: AbortSignal) {
    if (this.checkRef(action.session) || !this.rpc.executionChoices) return { status: 'unavailable' as const }
    if (action.kind === 'recover-session-execution-v1') {
      return await recoverLocalExecutionPolicy({
        session: action.session,
        current: () => this.state === 'ready' && current(),
        actor,
        read: async () => await this.readSession(action.session),
        resume: async beforeEffect =>
          await this.controlSession({ session: action.session, action: 'continue' }, beforeEffect),
      })
    }
    return await this.sessionPolicyReview.run(
      action,
      () => this.state === 'ready' && current(),
      actor,
      async () => {
        if (action.kind === 'set-session-execution-v1') {
          try {
            await this.verifyToolPolicy(action.session)
          } catch (error) {
            return diagnostic(error)
          }
        }
        return await this.readSession(action.session)
      },
    )
  }

  async configureModel(input: ConfigureIdleModelV1, beforeEffect?: () => boolean) {
    const invalid = this.checkRef(input.session)
    if (invalid) return invalid
    const mapping = this.config.modelMappings?.find(m => m.modelId === input.modelId)
    try {
      await this.verifyToolPolicy(input.session)
      return await configureIdleModel(input, {
        rpc: this.rpc,
        sourceModel: mapping?.sourceModelId ?? input.modelId,
        sourceProvider: this.sourceProviderId(),
        models: () => this.listModels(),
        read: () => this.readSession(input.session),
        record: () => this.modelIndex.set(input.session.remoteSessionId, input.modelId),
        ...(beforeEffect ? { beforeEffect } : {}),
      })
    } catch (error) {
      return diagnostic(error)
    }
  }

  async controlSession(input: Parameters<ProviderConnection['controlSession']>[0], beforeEffect?: () => boolean) {
    const invalid = this.checkRef(input.session)
    if (invalid !== undefined) return invalid
    try {
      if (input.action === 'configure-fast-mode-v1') {
        await this.verifyToolPolicy(input.session)
        const sourceModel = this.config.modelMappings?.find(m => m.modelId === input.expectedModelId)?.sourceModelId
          ?? input.expectedModelId
        return await configureFastMode(input, {
          rpc: this.rpc,
          provider: this.sourceProviderId(),
          model: sourceModel,
          observations: this.speed,
          models: () => this.listModels(),
          read: () => this.readSession(input.session),
          ...(beforeEffect ? { beforeEffect } : {}),
        })
      }
      if (input.action === 'configure-model-v1') return await this.configureModel(input, beforeEffect)
      if (input.action === 'rename-v1') {
        if (!isRenameSession(input) || !this.rpc.sessionActions?.includes('rename-v1')) {
          return failure('invalid-request', 'Native title editing is unavailable')
        }
        const inspect = async () => {
          const { thread } = await this.rpc.request<{ thread?: AppServerThread }>('thread/read', {
            threadId: input.session.remoteSessionId,
            includeTurns: false,
          })
          return thread?.id === input.session.remoteSessionId && thread.modelProvider === this.sourceProviderId()
            ? thread
            : undefined
        }
        if (!await inspect()) return failure('task-not-found', 'The requested session was not found')
        await this.rpc.request(
          'thread/name/set',
          { threadId: input.session.remoteSessionId, name: input.title },
          undefined,
          beforeEffect,
        )
        const observed = await inspect()
        const session = observed?.name === input.title ? await this.summary(observed) : undefined
        return session
          ? { ok: true as const, value: { action: 'rename-v1' as const, session } }
          : failure('adapter-failure', 'The native session title could not be confirmed')
      }
      if (input.action === 'delete') {
        await this.rpc.request('thread/delete', { threadId: input.session.remoteSessionId }, undefined, beforeEffect)
        this.history.forget(input.session.remoteSessionId)
        return {
          ok: true as const,
          value: { action: 'delete' as const, session: input.session, deleted: true as const },
        }
      }
      if (input.action === 'archive') {
        const read = await this.readSession(input.session)
        if (!read.ok) return read
        await this.rpc.request('thread/archive', { threadId: input.session.remoteSessionId }, undefined, beforeEffect)
        const { turns: _turns, ...summary } = read.value
        return {
          ok: true as const,
          value: { action: 'archive' as const, session: { ...summary, state: 'archived' as const } },
        }
      }
      const method = input.action === 'continue'
        ? 'thread/resume'
        : input.action === 'fork'
        ? 'thread/fork'
        : 'thread/unarchive'
      const policy = await this.mcpPolicies.read(
        input.session.remoteSessionId,
        this.rpc,
        this.sourceProviderId(),
        input.action === 'continue',
      )
      let config: Record<string, string | boolean | string[]> | undefined
      if (policy) {
        if (input.action !== 'continue') {
          return failure('adapter-read-only', 'This operation cannot preserve the session tool policy')
        }
        const before = await this.readSession(input.session)
        if (!before.ok) return before
        const settings = await prepareCreationSettings(this.rpc, policy.settings, '', before.value.cwd)
        if (!settings) return failure('adapter-read-only', 'The session tool policy is unavailable')
        config = settings.config
      }
      const policyRevision = this.executionPolicy.revision()
      const priorSpeed = this.speed.revision()
      const withExcludeTurns = method === 'thread/resume' || method === 'thread/fork'
      const baseParams = { threadId: input.session.remoteSessionId, ...(config ? { config } : {}) }
      const requestControl = (params: Record<string, unknown>) =>
        this.rpc.request<{ thread?: unknown; model?: unknown; modelProvider?: unknown; serviceTier?: unknown }>(
          method,
          params,
          undefined,
          beforeEffect,
        )
      const response = await requestControl(withExcludeTurns ? { ...baseParams, excludeTurns: true } : baseParams)
        .catch(async error => {
          if (withExcludeTurns && isLegacyExcludeTurnsRejection(error)) return await requestControl(baseParams)
          const recovered = input.action === 'continue' && !policy
            ? await recoverZeroTurnResumeFailure(this.rpc, input.session.remoteSessionId, error)
            : undefined
          if (recovered) return recovered
          throw error
        })
      const thread = response.thread as AppServerThread
      const id = string(thread?.id)
      if (id === undefined) throw new Error('invalid thread control response')
      if (input.action === 'continue' || input.action === 'fork') {
        this.executionPolicy.response(response, policyRevision)
      }
      if (policy && (id !== input.session.remoteSessionId || !await this.mcpPolicies.enforced(this.rpc, id, policy))) {
        return failure('adapter-read-only', 'The resumed session tool restrictions could not be confirmed')
      }
      if (
        (this.rpc.providerBoundModelCatalog || this.rpc.nativeFastModels) && this.rpc.subscribeNotifications
        && thread.modelProvider === this.sourceProviderId()
      ) {
        this.speed.remember(id, response, priorSpeed)
      }
      const model = string(response.model)
      if (model !== undefined) await this.modelIndex.set(id, this.publicModelId(model))
      const summary = await this.summary(thread)
      if (summary === undefined) throw new Error('invalid thread control response')
      return {
        ok: true as const,
        value: { action: input.action, session: { ...summary, state: 'active' } } as CordisXTaskControlOutcome,
      }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async submitTurn(
    input: Parameters<ProviderConnection['submitTurn']>[0],
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTurnStart>> {
    const invalid = this.checkRef(input.session)
    if (invalid !== undefined) return invalid
    const inputId = randomUUID()
    try {
      const policy = await this.mcpPolicies.read(input.session.remoteSessionId, this.rpc, this.sourceProviderId())
      if (policy && !await this.mcpPolicies.enforced(this.rpc, input.session.remoteSessionId, policy)) {
        return failure('adapter-read-only', 'The current session tool restrictions could not be confirmed')
      }
      const prepared = await prepareCodexTurnInput(this, input, this.config.modelMappings)
      if (!prepared.ok) return prepared
      const response = await this.rpc.request<{ turn?: unknown }>(
        'turn/start',
        {
          threadId: input.session.remoteSessionId,
          ...prepared.value,
          clientUserMessageId: input.operationId ?? inputId,
        },
        undefined,
        beforeEffect,
      )
      const turn = object(response.turn)
      const turnId = string(turn?.id)
      if (turnId === undefined) throw new Error('invalid turn start response')
      return {
        ok: true,
        value: {
          session: input.session,
          turnId,
          inputReceipt: acceptedInput(input.session, turnId, 'submit', inputId),
        },
      }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async decideApproval(input: Parameters<ProviderConnection['decideApproval']>[0]) {
    const invalid = this.checkRef(input.session)
    if (invalid !== undefined) return invalid
    const key = this.approvalKey(input.session.remoteSessionId, input.turnId, input.approvalId)
    const pending = this.pendingApprovals.get(key)
    if (pending === undefined) return failure('task-not-found', 'The pending approval is unavailable')
    this.pendingApprovals.delete(key)
    clearTimeout(pending.timer)
    const decision = input.decision === 'approved' ? 'accept' : input.decision === 'cancelled' ? 'cancel' : 'decline'
    pending.resolve({ decision })
    this.publish({
      session: pending.session,
      turnId: pending.turnId,
      type: 'approval.resolved',
      approval: { approvalId: pending.approvalId, kind: pending.kind, state: 'resolved', outcome: input.decision },
    })
    return {
      ok: true as const,
      value: { turnId: pending.turnId, approvalId: pending.approvalId, decision: input.decision },
    }
  }

  async requestMemberSelfIntroduction(input: Parameters<ProviderConnection['requestMemberSelfIntroduction']>[0]) {
    const invalid = this.checkRef(input.session)
    if (invalid !== undefined) return invalid
    try {
      await this.verifyToolPolicy(input.session)
      const response = await this.rpc.request<{ turn?: unknown }>('turn/start', {
        threadId: input.session.remoteSessionId,
        // The task's Host-owned standing instructions define the empty-input
        // semantic intent. No consumer prompt or synthetic user item is created.
        input: [],
        clientUserMessageId: input.operationId,
      })
      const turn = object(response.turn)
      const turnId = string(turn?.id)
      if (turnId === undefined) throw new Error('invalid member self-introduction turn response')
      return { ok: true as const, value: { turnId, messageId: `cxloop-introduction:${input.operationId}` } }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async cancelMemberSelfIntroduction(input: Parameters<ProviderConnection['cancelMemberSelfIntroduction']>[0]) {
    const invalid = this.checkRef(input.session)
    if (invalid !== undefined) return invalid
    try {
      await this.rpc.request('turn/interrupt', { threadId: input.session.remoteSessionId, turnId: input.turnId })
      return { ok: true as const, value: { turnId: input.turnId } }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async controlTurn(
    input: Parameters<ProviderConnection['controlTurn']>[0],
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>> {
    const invalid = this.checkRef(input.session)
    if (invalid !== undefined) return invalid
    try {
      if (input.action === 'answer-question-v1') {
        await this.verifyToolPolicy(input.session)
        if (!validQuestionAnswer(input) || !this.questions.answer(input, beforeEffect)) {
          return failure('turn-not-found', 'The question is no longer available')
        }
        return {
          ok: true,
          value: {
            action: 'answer-question-v1',
            session: input.session,
            turnId: input.turnId,
            requestKey: input.requestKey,
          },
        }
      }
      const turnId = input.turnId ?? await this.activeTurnId(input.session)
      if (turnId === undefined) {
        return failure('turn-not-found', 'No active turn was found for the local Codex session')
      }
      if (input.action === 'steer') {
        const policy = await this.mcpPolicies.read(input.session.remoteSessionId, this.rpc, this.sourceProviderId())
        if (policy && !await this.mcpPolicies.enforced(this.rpc, input.session.remoteSessionId, policy)) {
          return failure('adapter-read-only', 'The current session tool restrictions could not be confirmed')
        }
        const prepared = await prepareCodexTurnInput(this, input, this.config.modelMappings, turnId)
        if (!prepared.ok) return prepared
        const inputId = randomUUID()
        const response = await this.rpc.request<{ turnId?: unknown }>(
          'turn/steer',
          {
            threadId: input.session.remoteSessionId,
            expectedTurnId: turnId,
            clientUserMessageId: inputId,
            input: prepared.value.input,
          },
          undefined,
          beforeEffect,
        )
        if (response.turnId !== turnId) {
          return failure('adapter-failure', 'The steering acknowledgement could not be confirmed')
        }
        return {
          ok: true,
          value: {
            action: 'steer',
            session: input.session,
            turnId,
            inputReceipt: acceptedInput(input.session, turnId, 'steer', inputId),
          },
        }
      }
      await this.rpc.request(
        'turn/interrupt',
        { threadId: input.session.remoteSessionId, turnId },
        undefined,
        beforeEffect,
      )
      return { ok: true, value: { action: 'interrupt', session: input.session, turnId } }
    } catch (error) {
      return diagnostic(error)
    }
  }

  async close(): Promise<void> {
    if (this.state === 'closed') return
    this.state = 'draining'
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer)
      pending.resolve({ decision: 'cancel' })
    }
    this.pendingApprovals.clear()
    this.questions.retire()
    this.unsubscribeNotifications?.()
    this.unsubscribeRequests?.()
    this.lifecycleListeners.clear()
    this.sessionPolicyReview.clear()
    this.executionPolicy.clear()
    this.history.close()
    this.assistantText.clear()
    await this.rpc.close()
    this.state = 'closed'
  }

  subscribeLifecycle(listener: (event: ProviderLifecycleSignal) => void): () => void {
    this.lifecycleListeners.add(listener)
    return () => this.lifecycleListeners.delete(listener)
  }

  /** Normalize known id-less App Server notifications inside the provider adapter. */
  private receiveNotification(method: string, params: unknown): void {
    this.executionPolicy.notification(method, params)
    const value = object(params)
    const threadId = string(value?.threadId) ?? string(object(value?.thread)?.id)
    if (threadId && (this.rpc.providerBoundModelCatalog || this.rpc.nativeFastModels)) {
      if (method === 'thread/settings/updated') {
        const settings = object(value?.threadSettings)
        this.speed.remember(threadId, settings?.modelProvider === this.sourceProviderId() ? settings : {})
      }
      if (
        method === 'thread/closed' || method === 'thread/archived'
        || method === 'thread/status/changed' && object(value?.status)?.type === 'notLoaded'
      ) this.speed.forget(threadId)
    }
    const turnId = string(value?.turnId) ?? string(object(value?.turn)?.id)
    this.history.observe(method, threadId, turnId, value?.item)
    if (method === 'serverRequest/resolved' && threadId !== undefined) {
      this.questions.resolved(threadId, value?.requestId)
      return
    }
    if (method === 'item/agentMessage/delta' && threadId !== undefined && turnId !== undefined) {
      const itemId = string(value?.itemId)
      const delta = typeof value?.delta === 'string' ? value.delta : undefined
      if (itemId !== undefined && delta !== undefined) {
        const items = this.assistantText.get(this.turnKey(threadId, turnId)) ?? new Map<string, string>()
        if (!items.has(itemId) && items.size >= MAX_ASSISTANT_ITEMS_PER_TURN) return
        items.set(itemId, `${items.get(itemId) ?? ''}${delta}`.slice(0, MAX_ASSISTANT_TEXT_LENGTH))
        this.assistantText.set(this.turnKey(threadId, turnId), items)
      }
      return
    }
    if (method === 'item/completed' && threadId !== undefined && turnId !== undefined) {
      const item = object(value?.item)
      if (item?.type === 'agentMessage') {
        const itemId = string(item.id)
        const text = typeof item.text === 'string' ? item.text : undefined
        if (itemId !== undefined && text !== undefined) {
          const items = this.assistantText.get(this.turnKey(threadId, turnId)) ?? new Map<string, string>()
          if (!items.has(itemId) && items.size >= MAX_ASSISTANT_ITEMS_PER_TURN) return
          items.set(itemId, text.slice(0, MAX_ASSISTANT_TEXT_LENGTH))
          this.assistantText.set(this.turnKey(threadId, turnId), items)
        }
      }
      return
    }
    const completedStatus = object(value?.turn)?.status
    const kind = method === 'turn/started'
      ? 'turn.started'
      : method === 'turn/completed' && (completedStatus === 'failed' || completedStatus === 'interrupted')
      ? 'turn.failed'
      : method === 'turn/completed'
      ? 'turn.completed'
      : method === 'turn/failed'
      ? 'turn.failed'
      : method === 'approval/requested'
      ? 'approval.required'
      : method === 'approval/resolved'
      ? 'approval.resolved'
      : undefined
    if (kind === undefined) return
    if (threadId === undefined || turnId === undefined) return
    if (kind === 'turn.failed' || kind === 'turn.completed') this.questions.retire(threadId, turnId)
    const streamedText = [...(this.assistantText.get(this.turnKey(threadId, turnId))?.values() ?? [])]
      .filter(text => text.trim() !== '').join('\n\n')
    const outputText = typeof value?.text === 'string' && value.text.trim() !== ''
      ? value.text
      : streamedText === ''
      ? undefined
      : streamedText
    const failureCode = string(object(value?.error)?.code) ?? string(object(object(value?.turn)?.error)?.code)
      ?? string(value?.errorCode)
    const approvalId = string(value?.approvalId) ?? string(object(value?.approval)?.id)
    const approvalKind = object(value?.approval)?.kind
    const outcome = object(value?.approval)?.outcome
    const event: ProviderLifecycleSignal = {
      session: { providerId: this.providerId, remoteSessionId: threadId },
      turnId,
      type: kind,
      ...(kind === 'turn.completed' && outputText !== undefined
        ? { output: [{ type: 'text' as const, text: outputText }] }
        : {}),
      ...(kind === 'turn.failed' ? { failure: { code: failureCode ?? 'TURN_FAILED', retryable: false } } : {}),
      ...(kind === 'approval.required' && approvalId !== undefined
        ? {
          approval: {
            approvalId,
            kind: approvalKind === 'file-change' || approvalKind === 'external-action' || approvalKind === 'other'
              ? approvalKind
              : 'command',
            state: 'pending' as const,
          },
        }
        : {}),
      ...(kind === 'approval.resolved' && approvalId !== undefined
        ? {
          approval: {
            approvalId,
            kind: approvalKind === 'file-change' || approvalKind === 'external-action' || approvalKind === 'other'
              ? approvalKind
              : 'command',
            state: 'resolved' as const,
            outcome: outcome === 'denied' || outcome === 'expired' || outcome === 'cancelled'
              ? outcome
              : 'approved' as const,
          },
        }
        : {}),
    }
    if (kind.startsWith('approval.') && event.approval === undefined) return
    if (kind === 'turn.completed' || kind === 'turn.failed') this.assistantText.delete(this.turnKey(threadId, turnId))
    for (const listener of this.lifecycleListeners) listener(event)
  }

  private receiveRequest(method: string, params: unknown, id?: string | number): unknown {
    if (method === 'item/tool/requestUserInput') return this.questions.accept(params, id)
    if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') {
      throw new Error(`Unsupported App Server request: ${method}`)
    }
    const value = object(params)
    const threadId = string(value?.threadId)
    const turnId = string(value?.turnId)
    const itemId = string(value?.itemId)
    const approvalId = string(value?.approvalId) ?? itemId
    if (threadId === undefined || turnId === undefined || approvalId === undefined) {
      throw new Error('Invalid App Server approval request')
    }
    const approvalKind = method === 'item/fileChange/requestApproval' ? 'file-change' as const : 'command' as const
    const key = this.approvalKey(threadId, turnId, approvalId)
    if (this.pendingApprovals.has(key)) throw new Error('Duplicate App Server approval request')
    this.publish({
      session: { providerId: this.providerId, remoteSessionId: threadId },
      turnId,
      type: 'approval.required',
      approval: { approvalId, kind: approvalKind, state: 'pending' },
    })
    return new Promise<{ readonly decision: 'accept' | 'decline' | 'cancel' }>(resolve => {
      const timer = setTimeout(() => {
        if (!this.pendingApprovals.delete(key)) return
        this.publish({
          session: { providerId: this.providerId, remoteSessionId: threadId },
          turnId,
          type: 'approval.resolved',
          approval: { approvalId, kind: approvalKind, state: 'resolved', outcome: 'expired' },
        })
        resolve({ decision: 'cancel' })
      }, 10 * 60_000)
      this.pendingApprovals.set(key, {
        session: { providerId: this.providerId, remoteSessionId: threadId },
        turnId,
        approvalId,
        kind: approvalKind,
        resolve,
        timer,
      })
    })
  }

  private publish(event: ProviderLifecycleSignal): void {
    for (const listener of this.lifecycleListeners) listener(event)
  }

  private turnKey(threadId: string, turnId: string): string {
    return `${threadId}\u0000${turnId}`
  }
  private approvalKey(threadId: string, turnId: string, approvalId: string): string {
    return `${threadId}\u0000${turnId}\u0000${approvalId}`
  }

  private sourceProviderId(): string {
    return this.config.sourceProviderId
  }

  private checkRef(ref: CordisXPlatformSessionRef): CordisXPlatformResult<never> | undefined {
    return ref.providerId !== this.providerId
      ? failure('invalid-provider', 'Session provider does not match the routed adapter')
      : ref.remoteSessionId.trim() === ''
      ? failure('invalid-request', 'Session id is invalid')
      : undefined
  }

  private publicModelId(sourceModelId: string): string {
    const mapping = this.config.modelMappings?.find(item => item.sourceModelId === sourceModelId)
    return mapping?.enabled === false ? 'unknown' : mapping?.modelId ?? sourceModelId
  }

  private async summary(thread: AppServerThread) {
    const summary = await localSessionSummary(
      thread,
      this.config,
      this.rpc,
      this.modelIndex,
      this.mcpPolicies,
      this.sourceProviderId(),
      model => this.publicModelId(model),
    )
    if (
      !summary || (!this.rpc.providerBoundModelCatalog && !this.rpc.nativeFastModels)
      || object(thread.status)?.type === 'notLoaded'
    ) return summary
    const native = this.config.modelMappings?.find(m => m.modelId === summary.model.modelId)?.sourceModelId
      ?? summary.model.modelId
    const fastMode = this.speed.read(summary.ref.remoteSessionId, this.sourceProviderId(), native)
    return fastMode === undefined ? summary : { ...summary, fastMode }
  }

  private async activeTurnId(ref: CordisXPlatformSessionRef): Promise<string | undefined> {
    const session = await this.readSession(ref)
    if (!session.ok) return undefined
    return [...session.value.turns].reverse().find(turn => turn.state === 'in-progress')?.id
  }
}
