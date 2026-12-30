import { isLegacyExcludeTurnsRejection } from '../providers/codex-rpc-error-classification.js'
import { imageAdmission } from './session-image-admission.js'
import { delegatedSendStage } from './delegated-send-diagnostics.js'
import { isReservedNativeConfigKey, validateCodexSessionSendParams } from './native-delegated-tool-call.js'
import type { NativeBridgeMethod, NativeSubmissionControlServer } from './native-submission-control-server.js'
import type { NativeSubmissionController } from './native-submission-controller.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import { delegatedTurnRefusal, SessionTurnControl } from './session-turn-control.js'
import { formatMessageEnvelopeHeader, sanitizeEnvelopeHeaderText } from './message-envelope.js'
import { SessionEventLog } from './session-event-log.js'
import { BRIDGE_FAILURE_REASONS } from './native-control-validation.js'
import { SessionOperationLedger } from './session-operation-ledger.js'
import { sessionOperationStorage } from './session-operation-store.js'

type Data = Record<string, unknown>
type Result = Readonly<Record<string, unknown>>
type Check = () => Promise<boolean>
type CreationConfiguration = { prepare(method: string, params: Data): Promise<Data> }
const object = (value: unknown): Data | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined
const id = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/u.test(value)
const operationId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/u.test(value)
const nativeMethods: Record<string, NativeBridgeMethod> = {
  resume: 'thread/resume',
  fork: 'thread/fork',
  rename: 'thread/name/set',
  archive: 'thread/archive',
  unarchive: 'thread/unarchive',
  compact: 'thread/compact/start',
  revert: 'thread/revert',
  delete: 'thread/delete',
  settings: 'thread/settings/update',
  'turn-settings': 'turn/settings/update',
  'goal-set': 'thread/goal/set',
  'goal-clear': 'thread/goal/clear',
}
const reads: Record<string, NativeBridgeMethod> = {
  thread: 'thread/read',
  turns: 'thread/turns/list',
  items: 'thread/items/list',
  goal: 'thread/goal/get',
}

function nativeEffectFailureReason(error: unknown): string {
  const reason = error && typeof error === 'object' ? (error as { reason?: unknown }).reason : undefined
  if (
    typeof reason === 'string'
    && (reason === 'provider-switch-unsupported' || reason === 'provider-switch-reconciliation-required'
      || BRIDGE_FAILURE_REASONS.has(reason))
  ) return reason
  const message = error instanceof Error ? error.message : ''
  if (message === 'Native switch timed out' || message === 'Native request timed out') return 'native-request-timeout'
  if (message === 'Native intermediary unavailable' || message === 'Native intermediary disconnected') {
    return 'native-intermediary-unavailable'
  }
  return 'native-session-operation-unavailable'
}

export function sessionNativeAuthority(
  native:
    & Pick<NativeSubmissionControlServer, 'nativeRequest'>
    & Partial<Pick<NativeSubmissionControlServer, 'inspectMessageRoute'>>,
  controller: Pick<NativeSubmissionController, 'prepareThreadResume' | 'completeThreadResume'>,
  catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>,
  events: SessionEventLog,
  configuration?: CreationConfiguration,
  allowObservedTurns = false,
  storage?: { root: string; namespace: string },
) {
  return {
    inspectMessageRoute: native.inspectMessageRoute,
    sessionTools: new SessionNativeOperations(
      native,
      controller,
      catalog,
      events,
      params => configuration?.prepare('thread/start', params) ?? Promise.resolve(params),
      allowObservedTurns,
      storage,
    ),
  }
}

/** Build the Desktop and Channel authorities with separate, profile-scoped operation journals. */
export function sessionNativeAuthorities(
  native: Parameters<typeof sessionNativeAuthority>[0],
  controller: Parameters<typeof sessionNativeAuthority>[1],
  catalog: Parameters<typeof sessionNativeAuthority>[2],
  events: SessionEventLog,
  configuration: CreationConfiguration | undefined,
  scope: { homeDir: string; profileId: string; appId?: string } | undefined,
) {
  return {
    desktop: sessionNativeAuthority(
      native,
      controller,
      catalog,
      events,
      configuration,
      false,
      sessionOperationStorage(scope, 'desktop'),
    ),
    channel: sessionNativeAuthority(
      native,
      controller,
      catalog,
      events,
      configuration,
      true,
      sessionOperationStorage(scope, 'channel-native'),
    ).sessionTools,
    external: new SessionOperationLedger(sessionOperationStorage(scope, 'external')),
  }
}

/** Native session requests use this Desktop's authenticated app-server connection. */
export class SessionNativeOperations {
  private readonly operations: SessionOperationLedger
  private readonly turns: SessionTurnControl
  constructor(
    private readonly native: Pick<NativeSubmissionControlServer, 'nativeRequest'>,
    private readonly controller: Pick<NativeSubmissionController, 'prepareThreadResume' | 'completeThreadResume'>,
    private readonly catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>,
    readonly events: SessionEventLog,
    private readonly prepareCreation: (params: Data) => Promise<Data> = async params => params,
    allowObservedTurns = false,
    storage?: { root: string; namespace: string },
  ) {
    this.operations = new SessionOperationLedger(storage)
    this.turns = new SessionTurnControl(
      native,
      undefined,
      undefined,
      allowObservedTurns ? (thread, turn) => events.turnStatus(thread, turn) : undefined,
      storage ? { root: storage.root, namespace: `${storage.namespace}-turns` } : undefined,
    )
  }

  private async modelAllowed(threadId: string, model: unknown) {
    if (model === undefined || model === null) return true
    if (!id(model)) return false
    const read = object(await this.native.nativeRequest('thread/read', { threadId, includeTurns: false }))
    const thread = object(read?.thread)
    if (!thread || thread.id !== threadId || !id(thread.modelProvider, 128)) return false
    return thread.modelProvider === 'openai'
      || (await this.catalog()).some(entry =>
        entry.providerId === thread.modelProvider && entry.models.some(candidate => candidate.id === model)
      )
  }

  /** Keep the exact request and outcome for the launch, including uncertain effects. */
  async once(
    kind: string,
    args: Data,
    source: string,
    effect: (markDispatch: () => Promise<void>) => Promise<Result>,
    deferDispatch = false,
  ): Promise<Result> {
    return await this.operations.once(kind, args, source, effect, deferDispatch)
  }

  async list(args: Data, allowed: (target: string) => Promise<boolean>) {
    const params = object(args.params) ?? {}
    if (args.params !== undefined && !object(args.params)) return { status: 'rejected', reason: 'invalid-parameters' }
    const method = args.view === undefined || args.view === 'all'
      ? 'thread/list'
      : args.view === 'loaded'
      ? 'thread/loaded/list'
      : undefined
    if (!method) return { status: 'rejected', reason: 'invalid-session-view' }
    try {
      const response = object(await this.native.nativeRequest(method, params))
      if (!response || !Array.isArray(response.data)) {
        return { status: 'unavailable', reason: 'invalid-native-response' }
      }
      const entries: unknown[] = []
      for (const entry of response.data) {
        const target = typeof entry === 'string' ? entry : object(entry)?.id
        if (id(target) && await allowed(target)) entries.push(entry)
      }
      const visible = new Set(entries.map(entry => typeof entry === 'string' ? entry : object(entry)?.id))
      const readStates = object(response.readStates)
      return {
        status: 'observed',
        ...response,
        data: entries,
        ...(readStates === undefined
          ? {}
          : { readStates: Object.fromEntries(Object.entries(readStates).filter(([key]) => visible.has(key))) }),
      }
    } catch {
      return { status: 'unavailable', reason: 'native-session-list-unavailable' }
    }
  }

  async read(args: Data) {
    if (args.view === 'turn-status') {
      const params = object(args.params) ?? {}
      if (args.params !== undefined && !object(args.params) || Object.keys(params).some(key => key !== 'turnId')) {
        return { status: 'rejected', reason: 'invalid-session-read' }
      }
      return await this.turns.status({ runtime: 'codex', sessionId: args.sessionId, ...params })
    }
    if (!id(args.sessionId) || typeof args.view !== 'string' || !reads[args.view]) {
      return { status: 'rejected', reason: 'invalid-session-read' }
    }
    const params = object(args.params) ?? {}
    if (
      (args.params !== undefined && !object(args.params))
      || (params.threadId !== undefined && params.threadId !== args.sessionId)
    ) {
      return { status: 'rejected', reason: 'session-target-mismatch' }
    }
    try {
      const value = await this.native.nativeRequest(reads[args.view]!, { ...params, threadId: args.sessionId })
      if (object(value)?.cordisxMethodUnavailable === true) {
        return { status: 'unavailable', reason: 'native-method-unsupported' }
      }
      return { status: 'observed', runtime: 'codex', sessionId: args.sessionId, value }
    } catch {
      return { status: 'unavailable', reason: 'native-session-read-unavailable' }
    }
  }

  async watch(args: Data) {
    if (
      !id(args.sessionId)
      || (args.timeoutMs !== undefined
        && (!Number.isInteger(args.timeoutMs) || (args.timeoutMs as number) < 0 || (args.timeoutMs as number) > 25000))
      || (args.limit !== undefined
        && (!Number.isInteger(args.limit) || (args.limit as number) < 1 || (args.limit as number) > 100))
    ) {
      return { status: 'rejected', reason: 'invalid-session-watch' }
    }
    return await this.events.watch(
      args.sessionId,
      args.cursor,
      args.limit as number ?? 50,
      args.timeoutMs as number ?? 0,
    )
  }

  async requests(args: Data, beforeEffect: Check) {
    if (!id(args.sessionId)) return { status: 'rejected', reason: 'invalid-session-request' }
    if (args.action === 'list') {
      return {
        status: 'observed',
        requests: this.events.listRequests(args.sessionId),
        complete: this.events.requestsComplete(args.sessionId),
      }
    }
    if (args.action !== 'respond' || !id(args.reference, 128) || !object(args.result)) {
      return { status: 'rejected', reason: 'invalid-session-request' }
    }
    const request = this.events.getRequest(args.sessionId, args.reference)
    if (!request) return { status: 'expired' }
    if (!await beforeEffect()) return { status: 'rejected', reason: 'session-authority-changed' }
    try {
      return await this.events.respond(request, object(args.result)!)
    } catch {
      return { status: 'reconciliation-required', reason: 'request-response-unconfirmed' }
    }
  }

  async interrupt(args: Data, source: string, beforeEffect: Check) {
    return await this.turns.control({ ...args, action: 'interrupt' }, source, beforeEffect)
  }

  async send(args: Data, source: string, beforeEffect: Check): Promise<Result> {
    if (
      !id(args.sessionId) || source === args.sessionId || !operationId(args.operationId)
      || !['start', 'steer'].includes(String(args.mode))
      || args.mode === 'steer' && !id(args.turnId)
    ) return { status: 'rejected', reason: 'invalid-session-send' }
    const validation = validateCodexSessionSendParams(args)
    if (!validation.ok) {
      return {
        status: 'rejected',
        reason: 'invalid-session-send',
        ...(validation.field ? { disallowedField: validation.field } : {}),
        ...(validation.message ? { message: validation.message } : {}),
      }
    }
    const params = validation.params
    return await this.once('send', args, source, async markDispatch => {
      try {
        let state = await this.turns.status({ runtime: 'codex', sessionId: args.sessionId })
        if (args.mode === 'start' && state.status === 'unavailable' && state.reason === 'session-not-loaded') {
          const resumed = await this.nativeEffect('thread/resume', { sessionId: args.sessionId }, source, beforeEffect)
          if (resumed.status !== 'accepted') {
            return resumed.status === 'reconciliation-required'
              ? resumed
              : { ...resumed, dispatch: 'not-dispatched' }
          }
          state = await this.turns.status({ runtime: 'codex', sessionId: args.sessionId })
        }
        if (
          args.mode === 'start'
            ? state.status !== 'idle'
            : state.status !== 'active' || state.turnId !== args.turnId
        ) {
          return {
            status: state.status === 'unavailable' ? 'unavailable' : 'rejected',
            reason: 'session-state-changed',
            dispatch: 'not-dispatched',
          }
        }
        const imageRefusal = await imageAdmission(
          this.native,
          this.catalog,
          args.sessionId as string,
          params,
          args.mode,
        )
        if (imageRefusal) return { status: 'rejected', reason: imageRefusal, dispatch: 'not-dispatched' }
        if (
          args.mode === 'start'
          && !await this.modelAllowed(args.sessionId as string, params.model)
        ) return { status: 'rejected', reason: 'selection-outside-catalog', dispatch: 'not-dispatched' }
        if (!await beforeEffect()) {
          return { status: 'rejected', reason: 'session-authority-changed', dispatch: 'not-dispatched' }
        }
      } catch {
        return { status: 'unavailable', reason: 'session-preparation-unavailable', dispatch: 'not-dispatched' }
      }
      const marker = formatMessageEnvelopeHeader({
        kind: 'agent-delegated',
        operationId: sanitizeEnvelopeHeaderText(args.operationId, 256) ?? String(args.operationId),
        source: { originSession: { sessionId: sanitizeEnvelopeHeaderText(source, 256) ?? source } },
      })
      const request = {
        ...params,
        threadId: args.sessionId,
        ...(args.mode === 'steer' ? { expectedTurnId: args.turnId } : {}),
        clientUserMessageId: params.clientUserMessageId ?? args.operationId,
        input: [
          { type: 'text', text: marker, text_elements: [] },
          ...params.input as unknown[],
        ],
      }
      await markDispatch()
      try {
        delegatedSendStage('native-request')
        const response = object(
          await this.native.nativeRequest(args.mode === 'steer' ? 'turn/steer' : 'turn/start', request),
        )
        const refused = delegatedTurnRefusal(response)
        if (refused) return refused
        if (response?.cordisxSteerRejected === true) return { status: 'rejected', reason: 'turn-changed' }
        const turnId = args.mode === 'steer' ? response?.turnId : object(response?.turn)?.id
        if (!id(turnId) || args.mode === 'steer' && turnId !== args.turnId) {
          return { status: 'reconciliation-required', reason: 'send-unconfirmed' }
        }
        return { status: 'accepted', runtime: 'codex', sessionId: args.sessionId, turnId, origin: 'agent-delegated' }
      } catch {
        return { status: 'reconciliation-required', reason: 'send-unconfirmed' }
      }
    }, true)
  }

  /** Start the first turn of a just-created thread, whose rollout may not exist yet. */
  async sendFresh(args: Data, source: string, beforeEffect: Check): Promise<Result> {
    const params = object(args.params)
    if (
      !id(args.sessionId) || source === args.sessionId || !operationId(args.operationId)
      || !params || !Array.isArray(params.input) || !params.input.length
      || Object.keys(params).some(key => key !== 'input')
    ) return { status: 'rejected', reason: 'invalid-session-send' }
    return await this.once('fresh-send', args, source, async markDispatch => {
      try {
        const imageRefusal = await imageAdmission(this.native, this.catalog, args.sessionId as string, params, 'start')
        if (imageRefusal) return { status: 'rejected', reason: imageRefusal, dispatch: 'not-dispatched' }
        const read = object(
          await this.native.nativeRequest('thread/read', { threadId: args.sessionId, includeTurns: false }),
        )
        const thread = object(read?.thread)
        if (
          thread?.id !== args.sessionId || object(thread?.status)?.type !== 'idle'
        ) return { status: 'rejected', reason: 'session-state-changed', dispatch: 'not-dispatched' }
        if (!await beforeEffect()) {
          return { status: 'rejected', reason: 'session-authority-changed', dispatch: 'not-dispatched' }
        }
      } catch {
        return { status: 'unavailable', reason: 'session-preparation-unavailable', dispatch: 'not-dispatched' }
      }
      const marker = formatMessageEnvelopeHeader({
        kind: 'agent-delegated',
        operationId: sanitizeEnvelopeHeaderText(args.operationId, 256) ?? String(args.operationId),
        source: { originSession: { sessionId: sanitizeEnvelopeHeaderText(source, 256) ?? source } },
      })
      await markDispatch()
      try {
        const response = object(
          await this.native.nativeRequest('turn/start', {
            threadId: args.sessionId,
            clientUserMessageId: args.operationId,
            input: [
              { type: 'text', text: marker, text_elements: [] },
              ...params.input as unknown[],
            ],
          }),
        )
        const refused = delegatedTurnRefusal(response)
        if (refused) return refused
        const turnId = object(response?.turn)?.id
        return id(turnId)
          ? { status: 'accepted', runtime: 'codex', sessionId: args.sessionId, turnId, origin: 'agent-delegated' }
          : { status: 'reconciliation-required', reason: 'send-unconfirmed' }
      } catch {
        return { status: 'reconciliation-required', reason: 'send-unconfirmed' }
      }
    }, true)
  }

  async nativeEffect(method: NativeBridgeMethod, args: Data, source: string, beforeEffect: Check): Promise<Result> {
    const beforeDispatch = (result: Result): Result =>
      method === 'thread/start' ? { ...result, dispatch: 'not-dispatched' } : result
    let params = object(args.params) ?? {}
    if (args.params !== undefined && !object(args.params)) {
      return beforeDispatch({ status: 'rejected', reason: 'invalid-parameters' })
    }
    const target = method === 'thread/start' ? undefined : args.sessionId
    if (method !== 'thread/start' && (!id(target) || params.threadId !== undefined && params.threadId !== target)) {
      return { status: 'rejected', reason: 'session-target-mismatch' }
    }
    const config = object(params.config)
    if (config && Object.keys(config).some(isReservedNativeConfigKey)) {
      return beforeDispatch({ status: 'rejected', reason: 'reserved-native-config' })
    }
    let resumeToken: string | undefined
    let attempted = false
    let completed = false
    const leaseSource = method === 'thread/start' ? source : target as string
    try {
      if (method === 'thread/start') {
        params = await this.prepareCreation(params)
        if (params.modelProvider == null || params.model == null) {
          const read = object(await this.native.nativeRequest('thread/read', { threadId: source, includeTurns: false }))
          const sourceThread = object(read?.thread)
          if (!sourceThread || sourceThread.id !== source) {
            return beforeDispatch({ status: 'unavailable', reason: 'session-source-unavailable' })
          }
          const selectedProvider = params.modelProvider ?? sourceThread.modelProvider
          const selectedModel = params.model
            ?? (selectedProvider === sourceThread.modelProvider ? sourceThread.model : undefined)
            ?? (await this.catalog()).find(entry => entry.providerId === selectedProvider)?.defaultModelId
          if (!id(selectedProvider, 128) || !id(selectedModel)) {
            return beforeDispatch({ status: 'unavailable', reason: 'session-default-model-unavailable' })
          }
          params = {
            ...params,
            modelProvider: selectedProvider,
            model: selectedModel,
            serviceTier: params.serviceTier ?? null,
          }
        }
        if (params.serviceTier === undefined) params = { ...params, serviceTier: null }
      }
      let provider = params.modelProvider
      let model = params.model
      if (['thread/resume', 'thread/fork'].includes(method) && (provider === undefined || model === undefined)) {
        const read = object(await this.native.nativeRequest('thread/read', { threadId: target, includeTurns: false }))
        const thread = object(read?.thread)
        if (!thread || thread.id !== target) return { status: 'unavailable', reason: 'session-state-unavailable' }
        provider ??= thread.modelProvider
        model ??= thread.model
      }
      if (
        ['thread/settings/update', 'turn/settings/update'].includes(method)
        && !await this.modelAllowed(target as string, params.model)
      ) {
        return { status: 'rejected', reason: 'selection-outside-catalog' }
      }
      let overrides: Readonly<Record<string, unknown>> | undefined
      if (
        provider !== undefined && provider !== null && provider !== 'openai'
        && ['thread/start', 'thread/resume', 'thread/fork'].includes(method)
      ) {
        if (
          !id(provider, 128) || !id(model)
          || !(await this.catalog()).some(entry =>
            entry.providerId === provider && entry.models.some(candidate => candidate.id === model)
          )
        ) return beforeDispatch({ status: 'rejected', reason: 'selection-outside-catalog' })
        const prepared = await this.controller.prepareThreadResume({
          threadId: leaseSource,
          providerId: provider,
          model,
        })
        if (prepared.kind !== 'resume') {
          return beforeDispatch({ status: 'unavailable', reason: 'provider-preparation-failed' })
        }
        resumeToken = prepared.resumeToken
        overrides = prepared.configOverrides
      }
      if (!await beforeEffect()) return beforeDispatch({ status: 'rejected', reason: 'session-authority-changed' })
      attempted = true
      const baseParams: Data = {
        ...params,
        ...(target === undefined ? {} : { threadId: target }),
      }
      const withExcludeTurns = (method === 'thread/resume' || method === 'thread/fork')
        && params.excludeTurns === undefined
      const requestNative = (requestParams: Data) => this.native.nativeRequest(method, requestParams, overrides)
      const value = await (withExcludeTurns
        ? requestNative({ ...baseParams, excludeTurns: true }).catch(async error => {
          if (isLegacyExcludeTurnsRejection(error)) {
            const { excludeTurns: _omitted, ...fallbackParams } = baseParams
            return await requestNative(fallbackParams)
          }
          throw error
        })
        : requestNative(baseParams))
      if (object(value)?.cordisxMethodUnavailable === true) {
        return { status: 'unavailable', reason: 'native-method-unsupported' }
      }
      if (
        ['thread/start', 'thread/resume', 'thread/fork'].includes(method) && id(provider, 128) && id(model)
        && (object(value)?.modelProvider !== provider || object(value)?.model !== model)
      ) return { status: 'reconciliation-required', reason: 'native-selection-unconfirmed' }
      if (resumeToken) {
        const created = object(object(value)?.thread)?.id
        if ((method === 'thread/start' || method === 'thread/fork') && !id(created)) {
          return { status: 'reconciliation-required', reason: 'native-session-id-unconfirmed' }
        }
        completed = await this.controller.completeThreadResume({
          threadId: leaseSource,
          resumeToken,
          succeeded: true,
          ...((method === 'thread/start' || method === 'thread/fork') && id(created)
            ? { createdThreadId: created }
            : {}),
        })
        resumeToken = undefined
        if (!completed) return { status: 'reconciliation-required', reason: 'provider-binding-unconfirmed' }
      }
      return { status: 'accepted', value }
    } catch (error) {
      const failure = {
        status: attempted ? 'reconciliation-required' : 'unavailable',
        reason: nativeEffectFailureReason(error),
      }
      return attempted ? failure : beforeDispatch(failure)
    } finally {
      // A timed-out native request may have created a session. Keep its lease until this launch ends.
      if (resumeToken && !attempted) {
        await this.controller.completeThreadResume({ threadId: leaseSource, resumeToken, succeeded: false }).catch(() =>
          undefined
        )
      }
    }
  }

  async manage(args: Data, source: string, beforeEffect: Check) {
    if (
      typeof args.action !== 'string' || !nativeMethods[args.action]
      || !['resume', 'fork', 'rename', 'archive', 'unarchive', 'compact', 'revert', 'delete'].includes(args.action)
    ) {
      return { status: 'rejected', reason: 'invalid-session-action' }
    }
    if (args.sessionId === source && ['delete', 'archive', 'revert'].includes(args.action)) {
      return { status: 'rejected', reason: 'cannot-modify-calling-session' }
    }
    return await this.once(
      'manage',
      args,
      source,
      () => this.nativeEffect(nativeMethods[args.action as string]!, args, source, beforeEffect),
    )
  }

  async updateNative(args: Data, source: string, beforeEffect: Check) {
    if (
      typeof args.action !== 'string' || !['settings', 'turn-settings', 'goal-set', 'goal-clear'].includes(args.action)
    ) {
      return { status: 'rejected', reason: 'invalid-session-action' }
    }
    return await this.once(
      'update',
      args,
      source,
      () => this.nativeEffect(nativeMethods[args.action as string]!, args, source, beforeEffect),
    )
  }
}
