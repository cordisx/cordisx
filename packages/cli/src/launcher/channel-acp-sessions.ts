import { observedAcpSourceRoute } from './platform-acp-source-fence.js'
import { createHash, randomUUID } from 'node:crypto'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import { DEFAULT_RUNTIME_VARIABLE } from '../config/default-runtime.js'
import { diagnostic, diagnosticError, diagnosticRef } from '../diagnostics/context.js'
import { prepareSharedTerminalService } from '../cli/terminal-shared-service.js'
import type { HomeConfig } from '../config/home-config.js'
import { ChannelAcpApprovals } from './channel-acp-approvals.js'
import { ChannelAcpWorker } from './channel-acp-worker.js'
import { type ChannelExternalAuthority, channelExternalAuthorityCurrent } from './channel-external-authority.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'
import type { ChannelExternalRuntime, ChannelExternalSession } from './channel-external-records.js'
import { type ChannelAcpEffort, channelAcpEffort, channelClaudeEffort } from './channel-acp-effort.js'
import type { ChannelNativeTurnResult } from './channel-native-result.js'
import { channelManagedExternalServices } from './channel-managed-external-service.js'
import type { ChannelMemoryModelConnection } from './channel-user-memory-model.js'
import { startChannelAcpScopedMcp } from './channel-acp-scoped-mcp.js'
import { AGY_NATIVE_PROVIDER, agyNativeEnvironment } from './channel-agy-native.js'
export { channelAcpScopedToolAuthority } from './channel-acp-scoped-mcp.js'

type PreparationPhase = 'reservation' | 'route' | 'initialize' | 'session-new' | 'save'
const PREPARATION_ERRORS = new Set([
  'EXTERNAL_AUTHORITY_CHANGED',
  'EXTERNAL_OPERATION_ALREADY_RESERVED',
  'EXTERNAL_EFFECT_UNCERTAIN',
  'CONTINUATION_HISTORY_UNAVAILABLE',
  'CONTINUATION_RECEIVER_CHANGED',
  'MODEL_SERVICE_UNAVAILABLE',
  'CLAUDE_ACP_ADAPTER_UNAVAILABLE',
  'CLAUDE_ACP_ADAPTER_UNSUPPORTED',
  'CLAUDE_ACP_MANAGED_POLICY_UNAVAILABLE',
  'CLAUDE_ACP_MANAGED_POLICY_CONFLICT',
  'CLAUDE_ACP_ROUTE_READBACK_MISMATCH',
  'CONTINUATION_POLICY_UNVERIFIED',
  'ACP_MODEL_NOT_ADVERTISED',
  'ACP_MODEL_READBACK_UNAVAILABLE',
  'ACP_MCP_RESERVED_NAME',
  'ACP_FRAME_TOO_LARGE',
  'ACP_RUNTIME_START_FAILED',
  'ACP_RUNTIME_FAILED',
  'ACP_RUNTIME_EXITED',
  'ACP_VERSION_UNSUPPORTED',
  'ACP_REQUEST_TIMEOUT',
  'AGY_ACP_UNAVAILABLE',
  'DSH_ACP_UNAVAILABLE',
])

function preparationError(error: unknown): string {
  try {
    if (error instanceof Error && PREPARATION_ERRORS.has(error.message)) return error.message
  } catch { /* Unknown thrown values must not affect preparation. */ }
  return diagnosticError(error).errorCode
}

interface ActiveTurn {
  readonly id: string
  readonly tools: Map<string, Record<string, unknown>>
  text: string
  overflow: boolean
  completion?: Promise<'cancelled' | 'other' | 'unknown'>
  cancelRequested?: boolean
}
interface ActiveSession {
  readonly worker: ChannelAcpWorker
  readonly nativeId: string
  readonly fingerprint: string
  readonly sourceRoute?: string
  readonly sourceObservationId?: string
  readonly close: () => Promise<void>
  current?: ActiveTurn
}

/** Channel-owned ACP sessions with a durable pre-dispatch fence and no automatic replay. */
export class ChannelAcpSessions {
  readonly approvals = new ChannelAcpApprovals()
  private readonly active = new Map<string, ActiveSession>()
  private readonly claims = new Set<string>()
  private readonly dispatchingTurns = new Map<string, string>()
  private readonly preEffect = new Set<string>()
  private readonly pending = new Set<Promise<void>>()
  private closing = false
  constructor(
    private readonly input: {
      readonly store: ChannelConversationStore
      readonly config: () => Promise<HomeConfig>
      readonly env: NodeJS.ProcessEnv
      readonly platformToolPolicy?: 'deny-requests' | 'owner-approvals'
      readonly platformApprovalReady?: () => boolean
      readonly platformTarget?: { readonly runtime: ChannelExternalRuntime; readonly providerId: string }
      readonly agyAppDataDir?: string
      readonly agySkipPermissions?: () => Promise<boolean> | boolean
      readonly managed?: (id: string) => boolean
      readonly connect?: ChannelMemoryModelConnection
      readonly tools?: {
        readonly call: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>
        readonly sessionCall?: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>
        readonly context: (sessionId: string, turnId: string) => string | undefined
      }
      readonly continuationRoute?: (
        id: string,
        session: ChannelExternalSession,
        route: { serviceId: string; modelId: string; baseUrl: string; key: string },
      ) => Promise<boolean>
      readonly continuationCurrent?: (sessionId: string, session: ChannelExternalSession) => Promise<boolean>
      readonly scopedMcp?: (
        sessionId: string,
        activeTurn: () => string | undefined,
        session: ChannelExternalSession,
      ) => Promise<Awaited<ReturnType<typeof startChannelAcpScopedMcp>> | undefined>
      readonly onDispatch: (operationId: string, sessionId: string, turnId: string) => void
      readonly onUpdate?: (sessionId: string, turnId: string, update: unknown) => void
      readonly onComplete?: (sessionId: string, turnId: string, state: 'completed' | 'failed' | 'unknown') => void
      readonly report?: (code: string) => void
    },
  ) {}

  record(id: string): ChannelExternalSession | undefined {
    return this.input.store.snapshot().externalSessions?.[id]
  }

  platformSourceClaimed(id: string) {
    return this.claims.has(id)
  }

  /** The parent service separately proves Web issuance and the model service routing revision. */
  platformSourceObservation(id: string, held: boolean) {
    const session = this.record(id), active = this.active.get(id)
    if (
      this.input.platformToolPolicy !== 'owner-approvals' || this.input.platformTarget?.runtime !== 'claude-code'
      || !session?.nativeId || !active?.sourceRoute || !active.sourceObservationId
      || session.nativeId !== active.nativeId || session.runtime !== 'claude-code'
      || session.providerId !== this.input.platformTarget.providerId || session.agentOwner || session.projectId
      || !session.creationOperationId || session.continuationPolicy || session.pendingSelection
      || session.state !== 'ready' && !(held && session.state === 'unknown')
    ) return
    const busy = () => !!active.current || this.dispatchingTurns.has(id) || !held && this.claims.has(id)
    const current = () => !this.closing && this.active.get(id) === active && (!held || this.claims.has(id))
    return current()
      ? {
        session,
        fingerprint: active.fingerprint,
        sourceRoute: active.sourceRoute,
        observationId: active.sourceObservationId,
        current,
        busy,
      }
      : undefined
  }

  claimPlatformSource(id: string) {
    const observation = this.platformSourceObservation(id, false)
    if (!observation || observation.busy() || !this.idle(id)) return
    const active = this.active.get(id)
    this.claims.add(id)
    return {
      session: observation.session,
      sourceRoute: observation.sourceRoute,
      current: () => !this.closing && this.active.get(id) === active && this.claims.has(id),
      release: () => this.claims.delete(id),
    }
  }

  /** Prepare a Channel handoff destination without delivering a prompt. */
  async prepareSwitch(
    input:
      & {
        readonly operationId: string
        readonly runtime: ChannelExternalRuntime
        readonly providerId: string
        readonly model: string
        readonly effort?: ChannelAcpEffort
        readonly cwd: string
        readonly allowed: () => Promise<boolean>
        readonly current: (state: import('./channel-conversation-store.js').ChannelConversationState) => boolean
        readonly signal: AbortSignal
      }
      & ({ readonly projectId: string; readonly platformOwned?: never } | {
        readonly platformOwned: true
        readonly continuationPolicy?: 'claude-history-only/v1'
        readonly projectId?: never
      }),
  ): Promise<import('./agent-bridge-channel-prepare.js').ChannelPreparedCodexResult> {
    const platform = this.input.platformToolPolicy !== undefined
    const continuationPolicy = input.platformOwned ? input.continuationPolicy : undefined
    if (continuationPolicy && (input.runtime !== 'claude-code' || !platform || !this.input.scopedMcp)) {
      return { state: 'failed', code: 'CONTINUATION_POLICY_UNAVAILABLE' }
    }
    if (
      platform !== (input.platformOwned === true)
      || (platform
        ? input.runtime !== (this.input.platformTarget?.runtime ?? 'agy')
          || input.providerId !== (this.input.platformTarget?.providerId ?? AGY_NATIVE_PROVIDER)
        : !input.projectId)
    ) {
      return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
    }
    if (this.closing || input.signal.aborted || !await input.allowed()) {
      return { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
    }
    const id = `cx-acp-${randomUUID()}`
    const session: ChannelExternalSession = {
      id,
      runtime: input.runtime,
      providerId: input.providerId,
      model: input.model,
      ...(input.effort ? { effort: input.effort } : {}),
      cwd: input.cwd,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      creationOperationId: input.operationId,
      ...(continuationPolicy ? { continuationPolicy } : {}),
      ...(input.runtime === 'agy' && this.input.agyAppDataDir ? { agyAppDataDir: this.input.agyAppDataDir } : {}),
      state: 'creating',
    }
    this.claims.add(id)
    let reserved = false, entry: ActiveSession | undefined
    let phase: PreparationPhase = 'reservation'
    const operationRef = diagnosticRef(input.operationId)
    const progress = (next: PreparationPhase) => {
      phase = next
      diagnostic({ event: 'acp-continuation-preparation', operationRef, phase, outcome: 'started' })
    }
    progress(phase)
    try {
      await this.input.store.mutate(state => {
        if (!input.current(state) || input.signal.aborted) throw new Error('EXTERNAL_AUTHORITY_CHANGED')
        state.externalSessions ??= {}
        state.externalTurns ??= {}
        if (Object.values(state.externalSessions).some(item => item.creationOperationId === input.operationId)) {
          throw new Error('EXTERNAL_OPERATION_ALREADY_RESERVED')
        }
        state.externalSessions[id] = session
      })
      reserved = true
      progress('route')
      entry = await this.worker(id, session, undefined, input.allowed, 'EXTERNAL_AUTHORITY_CHANGED', progress)
      if (input.signal.aborted || !await input.allowed()) throw new Error('EXTERNAL_EFFECT_UNCERTAIN')
      progress('save')
      await this.input.store.mutate(state => {
        const current = state.externalSessions?.[id]
        if (!input.current(state) || !current || current.state !== 'creating') {
          throw new Error('EXTERNAL_EFFECT_UNCERTAIN')
        }
        current.nativeId = entry!.nativeId
        current.state = 'ready'
      })
      diagnostic({ event: 'acp-continuation-preparation', operationRef, phase, outcome: 'prepared' })
      return { state: 'prepared', sessionId: id }
    } catch (error) {
      diagnostic({
        event: 'acp-continuation-preparation',
        operationRef,
        phase,
        outcome: reserved ? 'unknown' : 'failed',
        errorCode: preparationError(error),
      })
      if (reserved) {
        await this.input.store.mutate(state => {
          const current = state.externalSessions?.[id]
          if (current?.state === 'creating') current.state = 'unknown'
        }).catch(() => undefined)
      }
      if (entry && this.active.get(id) === entry && !entry.current) {
        this.active.delete(id)
        await entry.close().catch(() => undefined)
      }
      return reserved
        ? { state: 'unknown', code: 'EXTERNAL_PREPARATION_UNCONFIRMED', sessionId: id }
        : { state: 'failed', code: 'RUNTIME_SWITCH_AUTHORITY_CHANGED' }
    } finally {
      this.claims.delete(id)
    }
  }

  running(sessionId: string, turnId: string) {
    return !this.closing && (this.active.get(sessionId)?.current?.id === turnId
      || this.dispatchingTurns.get(sessionId) === turnId)
  }

  /** The owner can project only the currently observed text for the exact turn. */
  liveOutput(sessionId: string, turnId: string): string | undefined {
    const turn = this.active.get(sessionId)?.current
    return !this.closing && turn?.id === turnId && turn.text ? turn.text : undefined
  }

  selection(id: string): ChannelExternalSession | undefined {
    const session = this.record(id)
    return session?.state === 'ready' || session?.state === 'changing' && this.preEffect.has(id) ? session : undefined
  }

  idle(id: string) {
    const snapshot = this.input.store.snapshot()
    return snapshot.externalSessions?.[id]?.state === 'ready'
      && !Object.values(snapshot.externalTurns ?? {}).some(turn =>
        turn.sessionId === id && ['dispatching', 'running', 'unknown'].includes(turn.state)
      )
  }

  /** Reattach an idle task to its existing runtime session, without submitting a turn. */
  async resume(id: string, beforeResume: () => Promise<boolean>) {
    const session = this.record(id)
    if (this.closing || !session || session.state !== 'ready' || !this.idle(id) || this.claims.has(id)) {
      return { status: 'unavailable' as const }
    }
    this.claims.add(id)
    try {
      await this.worker(id, session, undefined, beforeResume, 'EXTERNAL_AUTHORITY_CHANGED')
      if (!await beforeResume()) return { status: 'unknown' as const }
      return { status: 'ready' as const }
    } catch (error) {
      return {
        status: error instanceof Error && error.message === 'EXTERNAL_EFFECT_UNCERTAIN'
          ? 'unknown' as const
          : 'unavailable' as const,
      }
    } finally {
      this.claims.delete(id)
    }
  }

  async select(
    id: string,
    target: { readonly providerId: string; readonly model: string; readonly effort?: ChannelAcpEffort },
    beforeEffect?: () => Promise<boolean>,
    beforeCommit?: (state: import('./channel-conversation-store.js').ChannelConversationState) => boolean,
  ) {
    const session = this.record(id)
    if (!session || session.state !== 'ready' || !this.idle(id)) {
      return { status: 'rejected' as const, reason: 'thread-not-idle' }
    }
    const effort = target.effort ?? session.effort
    if (
      session.continuationPolicy && (target.providerId !== session.providerId
        || target.model !== session.model || effort !== session.effort)
    ) {
      return { status: 'rejected' as const, reason: 'continuation-target-bound' }
    }
    if (
      effort !== undefined
      && (session.runtime === 'claude-code'
        ? !channelClaudeEffort(effort)
        : !((session.runtime === 'agy' || session.runtime === 'dsh') && this.input.platformToolPolicy
          && channelAcpEffort(effort)))
    ) {
      return { status: 'rejected' as const, reason: 'external-settings-unavailable' }
    }
    const selection = { providerId: target.providerId, model: target.model, ...(effort ? { effort } : {}) }
    if (
      session.runtime === 'agy'
      && (session.providerId === AGY_NATIVE_PROVIDER) !== (target.providerId === AGY_NATIVE_PROVIDER)
    ) return { status: 'rejected' as const, reason: 'external-provider-change-requires-new-session' }
    if (session.providerId === target.providerId && session.model === target.model && session.effort === effort) {
      return { status: 'selected' as const, application: 'applied' as const }
    }
    if (this.claims.has(id)) return { status: 'rejected' as const, reason: 'selection-busy' }
    this.claims.add(id)
    let changing = false
    try {
      const config = await this.input.config()
      const declared = config.providers.some(provider => provider.id === target.providerId)
      if (session.runtime === 'agy' && target.providerId === AGY_NATIVE_PROVIDER) {
        // The worker validates the model against the restored ACP session.
      } else if (declared) {
        if (
          !prepareSharedTerminalService(config, session.runtime, target.providerId, target.model, this.input.env, 'acp')
        ) {
          return { status: 'rejected' as const, reason: 'external-model-service-unavailable' }
        }
      } else if (
        (session.runtime !== 'dsh' && session.runtime !== 'agy')
        || !this.input.managed?.(target.providerId) || !this.input.connect
      ) {
        return { status: 'rejected' as const, reason: 'external-model-service-unavailable' }
      }
      if (beforeEffect && !await beforeEffect()) return { status: 'rejected' as const, reason: 'selection-busy' }
      await this.input.store.mutate(state => {
        const current = state.externalSessions?.[id]
        if (
          !current || current.state !== 'ready' || current.providerId !== session.providerId
          || current.model !== session.model || current.effort !== session.effort
        ) {
          throw new Error('EXTERNAL_SELECTION_FENCE_CHANGED')
        }
        current.state = 'changing'
        current.pendingSelection = selection
      })
      changing = true
      await this.worker(
        id,
        { ...session, ...selection },
        { providerId: session.providerId, model: session.model },
        async () => {
          this.preEffect.add(id)
          try {
            return !beforeEffect || await beforeEffect()
          } finally {
            this.preEffect.delete(id)
          }
        },
      )
      await this.input.store.mutate(state => {
        if (beforeCommit && !beforeCommit(state)) throw new Error('EXTERNAL_EFFECT_UNCERTAIN')
        const current = state.externalSessions?.[id]
        if (
          !current || current.state !== 'changing' || current.pendingSelection?.providerId !== target.providerId
          || current.pendingSelection.model !== target.model || current.pendingSelection.effort !== effort
        ) throw new Error('EXTERNAL_SELECTION_FENCE_CHANGED')
        current.providerId = target.providerId
        current.model = target.model
        if (effort === undefined) delete current.effort
        else current.effort = effort
        current.state = 'ready'
        delete current.pendingSelection
      })
      return { status: 'selected' as const, application: 'applied' as const }
    } catch (error) {
      if (changing && error instanceof Error && error.message === 'EXTERNAL_SELECTION_REJECTED') {
        await this.input.store.mutate(state => {
          const current = state.externalSessions?.[id]
          if (current?.state !== 'changing') throw new Error('EXTERNAL_SELECTION_FENCE_CHANGED')
          current.state = 'ready'
          delete current.pendingSelection
        })
        return { status: 'rejected' as const, reason: 'selection-busy' }
      }
      if (changing) {
        await this.input.store.mutate(state => {
          const current = state.externalSessions?.[id]
          if (current?.state === 'changing') current.state = 'unknown'
        }).catch(() => undefined)
        return { status: 'reconciliation-required' as const }
      }
      return { status: 'rejected' as const, reason: 'external-model-service-unavailable' }
    } finally {
      this.claims.delete(id)
    }
  }

  private async worker(
    id: string,
    session: ChannelExternalSession,
    previousSelection?: { readonly providerId: string; readonly model: string },
    beforeResume?: () => Promise<boolean>,
    rejectionCode = 'EXTERNAL_SELECTION_REJECTED',
    preparationProgress?: (phase: PreparationPhase) => void,
  ): Promise<ActiveSession> {
    const guard = async (code = rejectionCode) => {
      if (beforeResume && !await beforeResume()) throw new Error(code)
      if (session.continuationPolicy && !await this.input.continuationCurrent?.(id, session)) {
        throw new Error('CONTINUATION_HISTORY_UNAVAILABLE')
      }
    }
    await guard()
    const original = await this.input.config()
    await guard()
    const projection = await channelManagedExternalServices({
      config: original,
      runtime: session.runtime,
      selections: [
        { providerId: session.providerId, model: session.model },
        ...(previousSelection ? [previousSelection] : []),
      ],
      ...(this.input.managed ? { managed: this.input.managed } : {}),
      ...(this.input.connect ? { connect: this.input.connect } : {}),
      beforeConnect: async () => {
        await guard()
        return true
      },
    })
    let transferred = false
    let instance: ChannelAcpWorker | undefined
    let scoped: Awaited<ReturnType<typeof startChannelAcpScopedMcp>> | undefined
    try {
      const config = projection.config
      const nativeAgy = session.runtime === 'agy' && session.providerId === AGY_NATIVE_PROVIDER
      const service = config.providers.find(provider =>
        provider.kind === 'model-service' && provider.id === session.providerId
      )
      if (!nativeAgy && (!service || service.kind !== 'model-service' || service.enabled === false)) {
        throw new Error('MODEL_SERVICE_UNAVAILABLE')
      }
      const environment = mergeHomeEnvironment(this.input.env, config.environmentVariables)
      // A change to the default affects new bindings, not an existing worker.
      // Keep it in the fingerprint if the selected service or MCP explicitly uses it.
      const runtimeVariableUsed = JSON.stringify([service, config.mcp]).includes(
        JSON.stringify(DEFAULT_RUNTIME_VARIABLE),
      )
      // Each lease gets a fresh private environment name. Its random spelling is
      // not a service change; the selected credential value still fences reuse.
      const apiKeyEnv = service?.kind === 'model-service' ? service.apiKeyEnv : undefined
      const sourceKey = apiKeyEnv ? environment[apiKeyEnv] : undefined
      const sourceRoute = this.input.platformToolPolicy === 'owner-approvals' && session.runtime === 'claude-code'
          && !session.continuationPolicy && service?.kind === 'model-service' && sourceKey
        ? observedAcpSourceRoute(service.id, session.model, service.baseUrl, sourceKey)
        : undefined
      if (session.continuationPolicy) {
        const key = apiKeyEnv ? environment[apiKeyEnv] : undefined
        if (
          !key || !service || service.kind !== 'model-service' || !await this.input.continuationRoute?.(id, session, {
            serviceId: service.id,
            modelId: session.model,
            baseUrl: service.baseUrl,
            key,
          })
        ) throw Error('CONTINUATION_RECEIVER_CHANGED')
      }
      const ephemeralKey = apiKeyEnv !== undefined && projection.ephemeralKeyEnvs.has(apiKeyEnv)
      const agySkipPermissions = session.runtime === 'agy' && !this.input.platformToolPolicy
        && Boolean(await this.input.agySkipPermissions?.())
      const fingerprintService = ephemeralKey ? { ...service, apiKeyEnv: '<managed-selected-key>' } : service
      const fingerprint = createHash('sha256').update(JSON.stringify({
        service: fingerprintService,
        ...(nativeAgy ? { nativeAgy: agyNativeEnvironment(environment) } : {}),
        ...(agySkipPermissions ? { agySkipPermissions: true } : {}),
        ephemeralKey,
        continuationPolicy: session.continuationPolicy,
        model: session.model,
        effort: session.effort,
        key: apiKeyEnv ? environment[apiKeyEnv] : undefined,
        mcp: config.mcp,
        environmentVariables: config.environmentVariables.filter(entry =>
          entry.name !== DEFAULT_RUNTIME_VARIABLE || runtimeVariableUsed
        ).map(entry =>
          ephemeralKey && entry.name === apiKeyEnv
            ? { ...entry, name: '<managed-selected-key>' }
            : entry
        ),
      })).digest('hex')
      const existing = this.active.get(id)
      if (existing && existing.fingerprint === fingerprint) {
        await guard()
        this.active.delete(id)
        this.active.set(id, existing)
        return existing
      }
      if (existing) {
        if (existing.current) throw new Error('EXTERNAL_SESSION_BUSY')
        this.active.delete(id)
        await existing.close()
      }
      while (this.active.size >= 8) {
        const candidate = [...this.active.entries()].find(([key, value]) => !value.current && !this.claims.has(key))
        if (!candidate) throw new Error('EXTERNAL_RUNTIME_CAPACITY')
        this.active.delete(candidate[0])
        await candidate[1].close()
      }
      await guard()
      if (this.input.scopedMcp) {
        scoped = await this.input.scopedMcp(id, () => this.active.get(id)?.current?.id, session)
      } else if (this.input.tools) {
        const tools = this.input.tools
        scoped = await startChannelAcpScopedMcp({
          context: () => {
            const turn = this.active.get(id)?.current?.id
            return turn ? tools.context(id, turn) : undefined
          },
          call: tools.call,
          ...(tools.sessionCall ? { sessionCall: tools.sessionCall } : {}),
        })
      }
      await guard()
      if (session.continuationPolicy && !scoped) throw new Error('CONTINUATION_HISTORY_UNAVAILABLE')
      instance = await ChannelAcpWorker.start({
        runtime: session.runtime,
        config,
        providerId: session.providerId,
        model: session.model,
        ...(session.effort === undefined ? {} : { effort: session.effort }),
        ...(previousSelection ? { previousSelection } : {}),
        ...(scoped ? { additionalMcp: scoped.descriptor } : {}),
        ...(session.continuationPolicy
          ? {
            continuationPolicy: session.continuationPolicy,
            continuationEgressCurrent: async () =>
              !this.closing && !!await this.input.continuationCurrent?.(id, session),
          }
          : {}),
        cwd: session.cwd,
        ...(preparationProgress ? { preparationProgress } : {}),
        env: this.input.env,
        ...(session.runtime === 'agy' && (session.agyAppDataDir ?? this.input.agyAppDataDir)
          ? { agyAppDataDir: session.agyAppDataDir ?? this.input.agyAppDataDir }
          : {}),
        ...(this.input.platformToolPolicy ? { isolatedPlatform: true } : {}),
        ...(agySkipPermissions ? { agySkipPermissions: true } : {}),
        handlers: {
          update: event => {
            const live = this.active.get(id)
            if (!live?.current || event.sessionId !== live.nativeId) return
            const update = event.update
            this.input.onUpdate?.(id, live.current.id, update)
            if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
              const previous = live.current.tools.get(update.toolCallId)
              if (previous || live.current.tools.size < 256) {
                live.current.tools.set(update.toolCallId, { ...previous, ...update })
              }
            }
            if (update.sessionUpdate === 'tool_call') live.current.text = ''
            if (update.sessionUpdate === 'tool_call_update' && update.status && update.status !== 'pending') {
              this.approvals.observed(id, live.current.id, update.toolCallId)
            }
            if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
              if (live.current.text.length + update.content.text.length > 1_000_000) live.current.overflow = true
              else if (!live.current.overflow) live.current.text += update.content.text
            }
          },
          permission: async (request, signal) => {
            if (
              this.input.platformToolPolicy === 'deny-requests'
              || this.input.platformToolPolicy === 'owner-approvals' && !this.input.platformApprovalReady?.()
            ) return { outcome: { outcome: 'cancelled' } }
            const live = this.active.get(id)
            if (!live?.current || request.sessionId !== live.nativeId) return { outcome: { outcome: 'cancelled' } }
            const observed = live.current.tools.get(request.toolCall.toolCallId)
            return await this.approvals.request(id, live.current.id, {
              ...request,
              toolCall: { ...observed, ...request.toolCall },
            }, signal)
          },
        },
      })
      await guard()
      preparationProgress?.('session-new')
      if (session.nativeId) await instance.resume(session.cwd, session.nativeId)
      const nativeId = session.nativeId ?? await instance.create(session.cwd)
      await guard('EXTERNAL_EFFECT_UNCERTAIN')
      const worker = instance
      const entry: ActiveSession = {
        worker,
        nativeId,
        fingerprint,
        ...(sourceRoute ? { sourceRoute, sourceObservationId: randomUUID() } : {}),
        close: async () => {
          try {
            await worker.close()
          } finally {
            try {
              await scoped?.close()
            } finally {
              projection.dispose()
            }
          }
        },
      }
      this.active.set(id, entry)
      transferred = true
      void worker.transport.closed.then(() => {
        if (this.active.get(id) === entry) this.active.delete(id)
        void entry.close().catch(() => this.input.report?.('CHANNEL_ACP_CLEANUP_FAILED'))
      })
      return entry
    } catch (error) {
      try {
        await instance?.close()
      } finally {
        await scoped?.close()
      }
      throw error
    } finally {
      if (!transferred) projection.dispose()
    }
  }

  async start(input: {
    readonly operationId: string
    readonly sessionId?: string
    readonly runtime?: ChannelExternalRuntime
    readonly providerId?: string
    readonly model?: string
    readonly effort?: ChannelAcpEffort
    readonly cwd: string
    readonly projectId?: string
    readonly prompt: string
    readonly agentOwner?: string
    readonly agentChannel?: true
    readonly recordInput?: string
    readonly beforeEffect?: () => Promise<boolean>
    readonly images?: readonly { readonly type: 'image'; readonly data: string; readonly mimeType: string }[]
    /** A user explicitly submitted images; let the ACP runtime report unsupported inputs. */
    readonly attemptImages?: true
    readonly signal?: AbortSignal
    readonly beforePrompt?: () => Promise<ChannelExternalAuthority | undefined>
    /** Check the caller's live authorization immediately before invoking the native runtime. */
    readonly beforeDispatch?: () => boolean
  }): Promise<ChannelNativeTurnResult> {
    if (this.closing || input.signal?.aborted) return { state: 'failed', code: 'CANCELLED' }
    const id = input.sessionId ?? `cx-acp-${randomUUID()}`
    if (this.claims.has(id)) return { state: 'busy' }
    this.claims.add(id)
    let entry: ActiveSession | undefined
    let creationStarted = false
    try {
      let session = input.sessionId ? this.record(id) : undefined
      if (input.sessionId && (!session || session.state !== 'ready' || !this.idle(id))) {
        return { state: 'failed', code: 'EXTERNAL_SESSION_UNAVAILABLE' }
      }
      if (!session) {
        if (!input.runtime || !input.providerId || !input.model) return { state: 'failed', code: 'SELECTION_REQUIRED' }
        if (
          input.effort !== undefined && input.effort !== 'inherit'
          && (input.runtime !== 'claude-code' || !channelClaudeEffort(input.effort))
        ) {
          return { state: 'failed', code: 'EXTERNAL_SETTINGS_UNAVAILABLE' }
        }
        session = {
          id,
          runtime: input.runtime,
          providerId: input.providerId,
          model: input.model,
          ...(input.runtime === 'claude-code' && input.effort ? { effort: input.effort } : {}),
          cwd: input.cwd,
          creationOperationId: input.operationId,
          ...(input.agentOwner ? { agentOwner: input.agentOwner } : {}),
          ...(input.agentChannel ? { agentChannel: true as const } : {}),
          ...(input.runtime === 'agy' && this.input.agyAppDataDir ? { agyAppDataDir: this.input.agyAppDataDir } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          state: 'creating',
        }
        await this.input.store.mutate(state => {
          state.externalSessions ??= {}
          state.externalTurns ??= {}
          if (state.externalSessions[id]) throw new Error('EXTERNAL_SESSION_COLLISION')
          if (Object.values(state.externalSessions).some(item => item.creationOperationId === input.operationId)) {
            throw new Error('EXTERNAL_OPERATION_ALREADY_RESERVED')
          }
          state.externalSessions[id] = session!
        })
        creationStarted = true
      }
      entry = await this.worker(
        id,
        session,
        undefined,
        input.beforePrompt || input.beforeEffect
          ? async () =>
            (!input.beforePrompt || !!await input.beforePrompt())
            && (!input.beforeEffect || await input.beforeEffect())
          : undefined,
        'EXTERNAL_AUTHORITY_CHANGED',
      )
      if (input.images?.length && !input.attemptImages && !entry.worker.supportsImageInput()) {
        throw new Error('EXTERNAL_IMAGE_INPUT_UNAVAILABLE')
      }
      if (creationStarted) {
        await this.input.store.mutate(state => {
          const stored = state.externalSessions?.[id]
          if (!stored || stored.state !== 'creating') throw new Error('EXTERNAL_SESSION_FENCE_CHANGED')
          stored.nativeId = entry!.nativeId
          stored.state = 'ready'
        })
      }
      if (input.signal?.aborted || this.closing) return { state: 'failed', code: 'CANCELLED' }
      const authority = await input.beforePrompt?.()
      if (input.beforePrompt && !authority) throw new Error('EXTERNAL_AUTHORITY_CHANGED')
      if (input.beforeEffect && !await input.beforeEffect()) throw new Error('EXTERNAL_AUTHORITY_CHANGED')
      const turnId = `cx-turn-${randomUUID()}`
      // Keep a live owner for the reserved turn while its dispatch record and
      // final authorization check are in flight. A crash still loses this
      // in-memory claim, so an unresolved durable record remains unknown.
      this.dispatchingTurns.set(id, turnId)
      await this.input.store.mutate(state => {
        if (input.signal?.aborted || this.closing) throw new Error('CANCELLED')
        const stored = state.externalSessions?.[id]
        if (
          !stored || stored.state !== 'ready' || stored.nativeId !== entry!.nativeId
          || stored.runtime !== session!.runtime || stored.providerId !== session!.providerId
          || stored.model !== session!.model || stored.effort !== session!.effort
          || stored.cwd !== session!.cwd || stored.projectId !== session!.projectId
        ) throw new Error('EXTERNAL_AUTHORITY_CHANGED')
        if (authority && !channelExternalAuthorityCurrent(state, authority)) {
          throw new Error('EXTERNAL_AUTHORITY_CHANGED')
        }
        state.externalTurns ??= {}
        if (Object.values(state.externalTurns).some(turn => turn.operationId === input.operationId)) {
          throw new Error('EXTERNAL_OPERATION_ALREADY_RESERVED')
        }
        state.externalTurns[turnId] = {
          id: turnId,
          sessionId: id,
          operationId: input.operationId,
          ...(input.recordInput === undefined ? {} : { inputText: input.recordInput }),
          state: 'dispatching',
        }
      })
      let effectAllowed = true
      try {
        if (input.beforeEffect) effectAllowed = await input.beforeEffect() === true
        if (effectAllowed && input.beforeDispatch) effectAllowed = input.beforeDispatch() === true
      } catch {
        effectAllowed = false
      }
      if (!effectAllowed) {
        await this.input.store.mutate(state => {
          const turn = state.externalTurns?.[turnId]
          if (turn?.state === 'dispatching') {
            turn.state = 'failed'
            turn.code = 'EXTERNAL_AUTHORITY_CHANGED'
          }
        })
        return { state: 'failed', code: 'EXTERNAL_AUTHORITY_CHANGED' }
      }
      const current: ActiveTurn = { id: turnId, tools: new Map(), text: '', overflow: false }
      entry.current = current
      this.input.onDispatch(input.operationId, id, turnId)
      const owner = entry
      const task = this.prompt(owner, id, turnId, input.prompt, input.images ?? [], input.signal)
      current.completion = task
      const pending = task.then(() => undefined)
      this.pending.add(pending)
      void pending.finally(() => this.pending.delete(pending)).catch(() => undefined)
      return { state: 'running', sessionId: id, turnId }
    } catch (error) {
      if (creationStarted) {
        await this.input.store.mutate(state => {
          const session = state.externalSessions?.[id]
          if (session?.state === 'creating') session.state = 'unknown'
        }).catch(() => undefined)
      }
      if (entry && this.active.get(id) === entry && !entry.current) {
        this.active.delete(id)
        await entry.close().catch(() => undefined)
      }
      // Session setup may leave an orphan, but no prompt has been dispatched yet.
      const detail = error instanceof Error && [
          'ACP_MCP_HTTP_UNSUPPORTED',
          'ACP_MCP_URL_INVALID',
          'ACP_MCP_EXECUTABLE_UNAVAILABLE',
          'ACP_MCP_ENVIRONMENT_UNAVAILABLE',
          'ACP_MCP_RESERVED_NAME',
          'EXTERNAL_IMAGE_INPUT_UNAVAILABLE',
          'EXTERNAL_AUTHORITY_CHANGED',
          'EXTERNAL_EFFECT_UNCERTAIN',
          'EXTERNAL_OPERATION_ALREADY_RESERVED',
          'CANCELLED',
          'ACP_PERMISSION_MODE_UNAVAILABLE',
          'ACP_PERMISSION_MODE_MISMATCH',
          'ACP_EFFORT_UNAVAILABLE',
          'ACP_EFFORT_NOT_ADVERTISED',
          'ACP_EFFORT_READBACK_MISMATCH',
          'CLAUDE_ACP_ADAPTER_UNAVAILABLE',
          'CLAUDE_ACP_MANAGED_POLICY_CONFLICT',
          'CLAUDE_ACP_MANAGED_POLICY_UNAVAILABLE',
          'AGY_ACP_UNAVAILABLE',
          'DSH_ACP_UNAVAILABLE',
        ].includes(error.message)
        ? error.message
        : 'EXTERNAL_RUNTIME_UNAVAILABLE'
      return { state: detail === 'EXTERNAL_EFFECT_UNCERTAIN' ? 'reconciliation-required' : 'failed', code: detail }
    } finally {
      this.dispatchingTurns.delete(id)
      this.claims.delete(id)
    }
  }

  private async prompt(
    entry: ActiveSession,
    sessionId: string,
    turnId: string,
    text: string,
    images: readonly { readonly type: 'image'; readonly data: string; readonly mimeType: string }[],
    signal?: AbortSignal,
  ): Promise<'cancelled' | 'other' | 'unknown'> {
    let state: 'completed' | 'failed' | 'unknown' = 'unknown', code: string | undefined
    let cancelled = false, persisted = false
    const cancel = () => {
      void entry.worker.transport.notify('session/cancel', { sessionId: entry.nativeId }).catch(() => undefined)
    }
    try {
      if (signal?.aborted) {
        state = 'failed'
        code = 'CANCELLED'
      } else {
        const request = entry.worker.transport.request<{ stopReason?: string }>('session/prompt', {
          sessionId: entry.nativeId,
          prompt: text || images.length === 0 ? [{ type: 'text', text }, ...images] : [...images],
        })
        signal?.addEventListener('abort', cancel, { once: true })
        if (signal?.aborted) cancel()
        const result = await request
        cancelled = result.stopReason === 'cancelled'
        if (result.stopReason === 'end_turn' && !entry.current?.overflow) state = 'completed'
        else {
          state = 'failed'
          code = entry.current?.overflow
            ? 'EXTERNAL_OUTPUT_TOO_LARGE'
            : cancelled
            ? 'CANCELLED'
            : 'EXTERNAL_TURN_STOPPED'
        }
      }
    } catch {
      code = 'NATIVE_EFFECT_UNCERTAIN'
    } finally {
      signal?.removeEventListener('abort', cancel)
      const finalText = entry.current?.id === turnId ? entry.current.text : ''
      this.approvals.finishTurn(sessionId, turnId, state === 'unknown')
      await this.input.store.mutate(store => {
        const turn = store.externalTurns?.[turnId]
        if (!turn || turn.sessionId !== sessionId || turn.state !== 'dispatching') throw new Error('TURN_STALE')
        turn.state = state
        // Keep output already observed before an interruption or transport
        // failure. Its state still reports whether the result was confirmed.
        if (finalText) turn.text = finalText
        if (code) turn.code = code
      }).then(() => persisted = true).catch(() => this.input.report?.('CHANNEL_ACP_RESULT_PERSISTENCE_FAILED'))
      // Keep the in-memory turn live until its terminal result is durable.
      // Otherwise a concurrent Platform read can observe a dispatching record
      // without an active turn and incorrectly report an uncertain outcome.
      if (entry.current?.id === turnId) delete entry.current
      this.input.onComplete?.(sessionId, turnId, persisted ? state : 'unknown')
    }
    return !persisted || state === 'unknown' ? 'unknown' : cancelled ? 'cancelled' : 'other'
  }

  /** ACP cancellation is a notification; report success only after the runtime confirms its stop reason. */
  async interrupt(sessionId: string, turnId: string | undefined, beforeEffect: () => boolean) {
    const entry = this.active.get(sessionId)
    const active = entry?.current
    if (!entry || !active || !active.completion || turnId !== undefined && turnId !== active.id) {
      return { status: 'unavailable' as const }
    }
    let allowed = false
    try {
      allowed = beforeEffect() === true
    } catch { /* A lost authorization never starts a cancellation. */ }
    if (!allowed || active.cancelRequested) return { status: 'unavailable' as const }
    active.cancelRequested = true
    try {
      await entry.worker.transport.notify('session/cancel', { sessionId: entry.nativeId })
    } catch {
      return { status: 'unknown' as const }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        active.completion,
        new Promise<'unknown'>(resolve => timer = setTimeout(() => resolve('unknown'), 5_000)),
      ])
      return result === 'cancelled'
        ? { status: 'interrupted' as const, turnId: active.id }
        : { status: 'unknown' as const }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  completion(sessionId: string, turnId: string, includeFinal: boolean) {
    const turn = this.input.store.snapshot().externalTurns?.[turnId]
    if (!turn || turn.sessionId !== sessionId || turn.state === 'unknown') {
      return { state: 'uncertain' as const, code: 'NATIVE_EFFECT_UNCERTAIN' }
    }
    if (turn.state === 'dispatching' || turn.state === 'running') return { state: 'running' as const }
    if (turn.state === 'failed') return { state: 'failed' as const, code: turn.code ?? 'EXTERNAL_TURN_FAILED' }
    return { state: 'completed' as const, ...(includeFinal && turn.text ? { text: turn.text } : {}) }
  }

  /** ACP cancellation is a request, not proof that the turn has stopped. */
  async cancel(sessionId: string, turnId: string) {
    if (this.claims.has(sessionId)) return { status: 'rejected' as const, reason: 'session-busy' }
    this.claims.add(sessionId)
    try {
      const entry = this.active.get(sessionId)
      const turn = this.input.store.snapshot().externalTurns?.[turnId]
      if (
        !entry || entry.current?.id !== turnId || !turn || turn.sessionId !== sessionId
        || !['dispatching', 'running'].includes(turn.state)
      ) return { status: 'rejected' as const, reason: 'turn-not-active' }
      await entry.worker.transport.notify('session/cancel', { sessionId: entry.nativeId })
      return { status: 'submitted' as const }
    } catch {
      return { status: 'reconciliation-required' as const, reason: 'cancel-unconfirmed' }
    } finally {
      this.claims.delete(sessionId)
    }
  }

  reconcile(operationId: string) {
    const snapshot = this.input.store.snapshot()
    const matches = Object.values(snapshot.externalTurns ?? {}).filter(turn => turn.operationId === operationId)
    if (
      !matches.length
      && Object.values(snapshot.externalSessions ?? {}).some(session => session.creationOperationId === operationId)
    ) {
      return { state: 'reconciliation-required' as const, code: 'EXTERNAL_EFFECT_UNCERTAIN' }
    }
    if (matches.length !== 1 || matches[0]!.state === 'unknown') {
      return { state: 'reconciliation-required' as const, code: 'NATIVE_EFFECT_UNCERTAIN' }
    }
    const turn = matches[0]!
    return { state: 'running' as const, sessionId: turn.sessionId, turnId: turn.id }
  }

  async close() {
    this.closing = true
    this.approvals.dispose()
    const entries = [...this.active.values()]
    this.active.clear()
    await Promise.allSettled(entries.map(entry => entry.close()))
    await Promise.allSettled([...this.pending])
  }
}
