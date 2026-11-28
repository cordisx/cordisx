import { createHash, randomUUID } from 'node:crypto'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import { prepareSharedTerminalService } from '../cli/terminal-shared-service.js'
import type { HomeConfig } from '../config/home-config.js'
import { ChannelAcpApprovals } from './channel-acp-approvals.js'
import { ChannelAcpWorker } from './channel-acp-worker.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'
import type { ChannelExternalRuntime, ChannelExternalSession } from './channel-external-records.js'
import type { ChannelNativeTurnResult } from './channel-native-result.js'

interface ActiveTurn {
  readonly id: string
  readonly tools: Map<string, Record<string, unknown>>
  text: string
  overflow: boolean
}
interface ActiveSession {
  readonly worker: ChannelAcpWorker
  readonly nativeId: string
  readonly fingerprint: string
  current?: ActiveTurn
}

/** Channel-owned ACP sessions with a durable pre-dispatch fence and no automatic replay. */
export class ChannelAcpSessions {
  readonly approvals = new ChannelAcpApprovals()
  private readonly active = new Map<string, ActiveSession>()
  private readonly claims = new Set<string>()
  private readonly preEffect = new Set<string>()
  private readonly pending = new Set<Promise<void>>()
  private closing = false
  constructor(
    private readonly input: {
      readonly store: ChannelConversationStore
      readonly config: () => Promise<HomeConfig>
      readonly env: NodeJS.ProcessEnv
      readonly onDispatch: (operationId: string, sessionId: string, turnId: string) => void
      readonly report?: (code: string) => void
    },
  ) {}

  record(id: string): ChannelExternalSession | undefined {
    return this.input.store.snapshot().externalSessions?.[id]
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

  async select(
    id: string,
    target: { readonly providerId: string; readonly model: string },
    beforeEffect?: () => Promise<boolean>,
  ) {
    const session = this.record(id)
    if (!session || session.state !== 'ready' || !this.idle(id)) {
      return { status: 'rejected' as const, reason: 'thread-not-idle' }
    }
    if (session.providerId === target.providerId && session.model === target.model) {
      return { status: 'selected' as const, application: 'applied' as const }
    }
    if (this.claims.has(id)) return { status: 'rejected' as const, reason: 'selection-busy' }
    this.claims.add(id)
    let changing = false
    try {
      const config = await this.input.config()
      if (
        !prepareSharedTerminalService(config, session.runtime, target.providerId, target.model, this.input.env, 'acp')
      ) {
        return { status: 'rejected' as const, reason: 'external-model-service-unavailable' }
      }
      if (beforeEffect && !await beforeEffect()) return { status: 'rejected' as const, reason: 'selection-busy' }
      await this.input.store.mutate(state => {
        const current = state.externalSessions?.[id]
        if (
          !current || current.state !== 'ready' || current.providerId !== session.providerId
          || current.model !== session.model
        ) {
          throw new Error('EXTERNAL_SELECTION_FENCE_CHANGED')
        }
        current.state = 'changing'
        current.pendingSelection = target
      })
      changing = true
      await this.worker(
        id,
        { ...session, ...target },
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
        const current = state.externalSessions?.[id]
        if (
          !current || current.state !== 'changing' || current.pendingSelection?.providerId !== target.providerId
          || current.pendingSelection.model !== target.model
        ) throw new Error('EXTERNAL_SELECTION_FENCE_CHANGED')
        current.providerId = target.providerId
        current.model = target.model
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
  ): Promise<ActiveSession> {
    const config = await this.input.config()
    const service = config.providers.find(provider =>
      provider.kind === 'model-service' && provider.id === session.providerId
    )
    if (!service || service.kind !== 'model-service' || service.enabled === false) {
      throw new Error('MODEL_SERVICE_UNAVAILABLE')
    }
    const environment = mergeHomeEnvironment(this.input.env, config.environmentVariables)
    const fingerprint = createHash('sha256').update(JSON.stringify({
      service,
      model: session.model,
      key: environment[service.apiKeyEnv],
      mcp: config.mcp,
      environmentVariables: config.environmentVariables,
    })).digest('hex')
    const existing = this.active.get(id)
    if (existing && existing.fingerprint === fingerprint) {
      this.active.delete(id)
      this.active.set(id, existing)
      return existing
    }
    if (existing) {
      if (existing.current) throw new Error('EXTERNAL_SESSION_BUSY')
      this.active.delete(id)
      await existing.worker.close()
    }
    while (this.active.size >= 8) {
      const candidate = [...this.active.entries()].find(([key, value]) => !value.current && !this.claims.has(key))
      if (!candidate) throw new Error('EXTERNAL_RUNTIME_CAPACITY')
      this.active.delete(candidate[0])
      await candidate[1].worker.close()
    }
    const instance = await ChannelAcpWorker.start({
      runtime: session.runtime,
      config,
      providerId: session.providerId,
      model: session.model,
      ...(previousSelection ? { previousSelection } : {}),
      cwd: session.cwd,
      env: this.input.env,
      handlers: {
        update: event => {
          const live = this.active.get(id)
          if (!live?.current || event.sessionId !== live.nativeId) return
          const update = event.update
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
    try {
      if (beforeResume && !await beforeResume()) throw new Error('EXTERNAL_SELECTION_REJECTED')
      if (session.nativeId) await instance.resume(session.cwd, session.nativeId)
      const nativeId = session.nativeId ?? await instance.create(session.cwd)
      const entry: ActiveSession = { worker: instance, nativeId, fingerprint }
      this.active.set(id, entry)
      void instance.transport.closed.then(() => {
        if (this.active.get(id) === entry) this.active.delete(id)
        void instance.close().catch(() => this.input.report?.('CHANNEL_ACP_CLEANUP_FAILED'))
      })
      return entry
    } catch (error) {
      await instance.close()
      throw error
    }
  }

  async start(input: {
    readonly operationId: string
    readonly sessionId?: string
    readonly runtime?: ChannelExternalRuntime
    readonly providerId?: string
    readonly model?: string
    readonly cwd: string
    readonly prompt: string
    readonly images?: readonly { readonly type: 'image'; readonly data: string; readonly mimeType: string }[]
    readonly signal?: AbortSignal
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
        session = {
          id,
          runtime: input.runtime,
          providerId: input.providerId,
          model: input.model,
          cwd: input.cwd,
          state: 'creating',
        }
        await this.input.store.mutate(state => {
          state.externalSessions ??= {}
          state.externalTurns ??= {}
          if (state.externalSessions[id]) throw new Error('EXTERNAL_SESSION_COLLISION')
          state.externalSessions[id] = session!
        })
        creationStarted = true
      }
      entry = await this.worker(id, session)
      if (input.images?.length && !entry.worker.supportsImageInput()) {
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
      const turnId = `cx-turn-${randomUUID()}`
      await this.input.store.mutate(state => {
        state.externalTurns ??= {}
        if (Object.values(state.externalTurns).some(turn => turn.operationId === input.operationId)) {
          throw new Error('EXTERNAL_OPERATION_ALREADY_RESERVED')
        }
        state.externalTurns[turnId] = {
          id: turnId,
          sessionId: id,
          operationId: input.operationId,
          state: 'dispatching',
        }
      })
      entry.current = { id: turnId, tools: new Map(), text: '', overflow: false }
      this.input.onDispatch(input.operationId, id, turnId)
      const owner = entry
      const task = this.prompt(owner, id, turnId, input.prompt, input.images ?? [], input.signal)
      this.pending.add(task)
      void task.finally(() => this.pending.delete(task)).catch(() => undefined)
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
        await entry.worker.close().catch(() => undefined)
      }
      // Session setup may leave an orphan, but no prompt has been dispatched yet.
      const detail = error instanceof Error && [
          'ACP_MCP_HTTP_UNSUPPORTED',
          'ACP_MCP_URL_INVALID',
          'ACP_MCP_EXECUTABLE_UNAVAILABLE',
          'ACP_MCP_ENVIRONMENT_UNAVAILABLE',
          'EXTERNAL_IMAGE_INPUT_UNAVAILABLE',
          'ACP_PERMISSION_MODE_UNAVAILABLE',
          'ACP_PERMISSION_MODE_MISMATCH',
          'CLAUDE_ACP_ADAPTER_UNAVAILABLE',
          'CLAUDE_ACP_MANAGED_POLICY_CONFLICT',
          'CLAUDE_ACP_MANAGED_POLICY_UNAVAILABLE',
          'AGY_ACP_UNAVAILABLE',
          'DSH_ACP_UNAVAILABLE',
        ].includes(error.message)
        ? error.message
        : 'EXTERNAL_RUNTIME_UNAVAILABLE'
      return { state: 'failed', code: detail }
    } finally {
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
  ) {
    let state: 'completed' | 'failed' | 'unknown' = 'unknown', code: string | undefined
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
          prompt: [{ type: 'text', text }, ...images],
        })
        signal?.addEventListener('abort', cancel, { once: true })
        if (signal?.aborted) cancel()
        const result = await request
        if (result.stopReason === 'end_turn' && !entry.current?.overflow) state = 'completed'
        else {
          state = 'failed'
          code = entry.current?.overflow ? 'EXTERNAL_OUTPUT_TOO_LARGE' : 'EXTERNAL_TURN_STOPPED'
        }
      }
    } catch {
      code = 'NATIVE_EFFECT_UNCERTAIN'
    } finally {
      signal?.removeEventListener('abort', cancel)
      const finalText = entry.current?.id === turnId ? entry.current.text : ''
      this.approvals.finishTurn(sessionId, turnId, state === 'unknown')
      delete entry.current
      await this.input.store.mutate(store => {
        const turn = store.externalTurns?.[turnId]
        if (!turn || turn.sessionId !== sessionId || turn.state !== 'dispatching') return
        turn.state = state
        if (state === 'completed') turn.text = finalText
        if (code) turn.code = code
      }).catch(() => this.input.report?.('CHANNEL_ACP_RESULT_PERSISTENCE_FAILED'))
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

  reconcile(operationId: string) {
    const matches = Object.values(this.input.store.snapshot().externalTurns ?? {}).filter(turn =>
      turn.operationId === operationId
    )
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
    await Promise.allSettled(entries.map(entry => entry.worker.close()))
    await Promise.allSettled([...this.pending])
  }
}
