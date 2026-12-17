import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { AcpTransport } from '../launcher/acp-transport.js'
import {
  type ControlPlaneApprovalPolicyV1,
  controlPlaneError,
  type ControlPlaneExecutionTierV1,
  type ControlPlaneHostExecutionPolicyV1,
  type ControlPlaneModelCapabilityV1,
  type ControlPlaneReasoningEffortV1,
  type ControlPlaneResultV1,
  type ControlPlaneRuntimeTargetV1,
  type ControlPlaneTaskDetailV1,
  type ControlPlaneTaskSummaryV1,
  type ControlPlaneTurnProjectionV1,
  formatTaskId,
} from './contracts.js'

const execFileAsync = promisify(execFile)

const AIDEN_PROVIDER_ID = 'acp-aiden'
const AIDEN_EFFORTS: readonly ControlPlaneReasoningEffortV1[] = ['low', 'medium', 'high', 'xhigh']

interface StoredAidenTurn {
  readonly id: string
  readonly prompt: string
  state: 'in-progress' | 'completed' | 'interrupted' | 'failed'
  outputText: string
  errorMessage?: string
}

interface StoredAidenSession {
  readonly sessionId: string
  nativeSessionId: string
  modelId: string
  readonly cwd: string
  title?: string
  effort?: ControlPlaneReasoningEffortV1
  executionTier?: ControlPlaneExecutionTierV1
  approvalPolicy?: ControlPlaneApprovalPolicyV1
  developerInstructions?: string
  readonly createdAt: string
  updatedAt: string
  readonly turns: StoredAidenTurn[]
}

export interface AidenLifecycleNotice {
  readonly sessionId: string
  readonly turnId?: string
  readonly type: 'turn.started' | 'turn.updated' | 'turn.completed' | 'turn.interrupted' | 'turn.failed'
  readonly outputText?: string
  readonly errorMessage?: string
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function extractSessionUpdateChunk(notification: unknown): string | undefined {
  const params = asObject(notification)
  const update = asObject(params.update)
  const sessionUpdate = update.sessionUpdate
  if (sessionUpdate === 'agent_message_chunk') {
    const content = asObject(update.content)
    if (content.type === 'text' && typeof content.text === 'string') return content.text
  }
  return undefined
}

function parseAidenModels(configOptions: unknown): readonly ControlPlaneModelCapabilityV1[] {
  if (!Array.isArray(configOptions)) return []
  const modelSelector = configOptions
    .map(asObject)
    .find(item => item.id === 'model' && (item.type === 'select' || item.type === undefined))
  if (!modelSelector || !Array.isArray(modelSelector.options)) return []
  const defaultValue = typeof modelSelector.currentValue === 'string' ? modelSelector.currentValue : undefined
  const models: ControlPlaneModelCapabilityV1[] = []
  for (const raw of modelSelector.options.map(asObject)) {
    const modelId = typeof raw.value === 'string' ? raw.value.trim() : ''
    if (!modelId) continue
    const label = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : modelId
    models.push({
      modelId,
      label,
      ...(modelId === defaultValue ? { isDefault: true } : {}),
      supportsImageInput: true,
      reasoningEfforts: AIDEN_EFFORTS,
      defaultReasoningEffort: 'medium',
    })
  }
  return models
}

/**
 * Self-contained ACP adapter for `aiden acp` (`agentInfo.name = tmates` / Aiden CLI).
 * Allows `ControlPlaneService` to discover models and create, send, interrupt, resume,
 * and stream events for `aiden` sessions cleanly alongside `ProviderFleet`.
 */
export class ControlPlaneAidenRuntime {
  readonly providerId = AIDEN_PROVIDER_ID
  private readonly sessions = new Map<string, StoredAidenSession>()
  private readonly activeWorkers = new Map<string, {
    transport: AcpTransport
    activeTurnId?: string
    cancelled?: boolean
  }>()
  private readonly listeners = new Set<(event: AidenLifecycleNotice) => void>()
  private discoveryCache?: {
    expiresAt: number
    promise: Promise<{
      readonly available: boolean
      readonly diagnostic?: string
      readonly models: readonly ControlPlaneModelCapabilityV1[]
    }>
  }
  private loaded = false
  private closed = false
  private persistQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: {
      readonly stateDirectory: string
      readonly executable?: string
      readonly environment?: NodeJS.ProcessEnv
      readonly defaultCwd?: string
    },
  ) {}

  private get storeFile(): string {
    return path.join(this.options.stateDirectory, 'control-plane-aiden-sessions.json')
  }

  private get executable(): string {
    return this.options.executable?.trim() || this.options.environment?.CORDISX_AIDEN_EXECUTABLE?.trim() || 'aiden'
  }

  private get env(): NodeJS.ProcessEnv {
    return this.options.environment ?? process.env
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = JSON.parse(await readFile(this.storeFile, 'utf8')) as { readonly sessions?: unknown }
      if (!Array.isArray(raw.sessions)) return
      for (const item of raw.sessions) {
        const record = item as StoredAidenSession
        if (record && typeof record.sessionId === 'string' && typeof record.nativeSessionId === 'string') {
          for (const turn of record.turns ?? []) {
            if (turn.state === 'in-progress') turn.state = 'interrupted'
          }
          this.sessions.set(record.sessionId, record)
        }
      }
    } catch {
      // Fresh Aiden session store.
    }
  }

  private persist(): void {
    const file = this.storeFile
    const snapshot = [...this.sessions.values()]
    this.persistQueue = this.persistQueue.then(async () => {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(temp, `${JSON.stringify({ version: 1, sessions: snapshot }, null, 2)}\n`, { mode: 0o600 })
      await rename(temp, file)
    }).catch(() => undefined)
  }

  private emit(notice: AidenLifecycleNotice): void {
    for (const listener of this.listeners) listener(notice)
  }

  subscribe(listener: (event: AidenLifecycleNotice) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async discover(): Promise<{
    readonly available: boolean
    readonly diagnostic?: string
    readonly models: readonly ControlPlaneModelCapabilityV1[]
  }> {
    if (this.closed) return { available: false, diagnostic: 'Control plane is closed', models: [] }
    if (this.discoveryCache && this.discoveryCache.expiresAt > Date.now()) {
      return await this.discoveryCache.promise
    }
    const probe = (async (): Promise<{
      readonly available: boolean
      readonly diagnostic?: string
      readonly models: readonly ControlPlaneModelCapabilityV1[]
    }> => {
      try {
        await execFileAsync(this.executable, ['--version'], { env: this.env, timeout: 8_000 })
      } catch {
        return { available: false, diagnostic: 'Aiden CLI executable is not installed on PATH', models: [] }
      }
      const cwd = this.options.defaultCwd ?? process.cwd()
      let transport: AcpTransport | undefined
      try {
        const started = await AcpTransport.start({
          executable: this.executable,
          args: ['acp'],
          cwd,
          env: this.env,
          handlers: { update: () => {} },
          initializationTimeoutMs: 15_000,
        })
        transport = started.transport
        const session = await transport.request<{ configOptions?: unknown }>(
          'session/new',
          { cwd, mcpServers: [] },
          15_000,
        )
        const models = parseAidenModels(session.configOptions)
        return models.length > 0
          ? { available: true, models }
          : {
            available: true,
            models: [{
              modelId: 'default',
              label: 'Aiden Default',
              isDefault: true,
              supportsImageInput: true,
              reasoningEfforts: AIDEN_EFFORTS,
              defaultReasoningEffort: 'medium' as const,
            }],
          }
      } catch (error) {
        return {
          available: false,
          diagnostic: error instanceof Error ? error.message : 'Aiden ACP initialization failed',
          models: [],
        }
      } finally {
        await transport?.close().catch(() => undefined)
      }
    })()
    this.discoveryCache = { expiresAt: Date.now() + 60_000, promise: probe }
    return await probe
  }

  async listTargets(): Promise<{
    readonly available: boolean
    readonly diagnostic?: string
    readonly targets: readonly ControlPlaneRuntimeTargetV1[]
  }> {
    const discovered = await this.discover()
    if (!discovered.available) {
      return {
        available: false,
        ...(discovered.diagnostic ? { diagnostic: discovered.diagnostic } : {}),
        targets: [],
      }
    }
    return {
      available: true,
      targets: discovered.models.map(model => ({
        runtimeId: 'aiden',
        runtimeLabel: 'Aiden',
        providerId: this.providerId,
        serviceId: 'native:aiden',
        serviceLabel: 'Aiden',
        model,
      })),
    }
  }

  private toSummary(record: StoredAidenSession): ControlPlaneTaskSummaryV1 {
    const activeTurn = [...record.turns].reverse().find(turn => turn.state === 'in-progress')
    return {
      taskId: formatTaskId(this.providerId, record.sessionId),
      runtimeId: 'aiden',
      providerId: this.providerId,
      sessionId: record.sessionId,
      modelId: record.modelId,
      cwd: record.cwd,
      workspace: { kind: 'local', cwd: record.cwd },
      ...(record.title ? { title: record.title } : {}),
      state: 'active',
      turnState: activeTurn ? 'in-progress' : 'idle',
      ...(activeTurn ? { activeTurnId: activeTurn.id } : {}),
      ...(record.effort ? { reasoningEffort: record.effort } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }

  private toDetail(record: StoredAidenSession): ControlPlaneTaskDetailV1 {
    const worker = this.activeWorkers.get(record.sessionId)
    const turns: ControlPlaneTurnProjectionV1[] = record.turns.map(turn => ({
      id: turn.id,
      state: turn.state,
      items: [
        { id: `${turn.id}-user`, kind: 'user-message', text: turn.prompt },
        ...(turn.outputText
          ? [{ id: `${turn.id}-assistant`, kind: 'assistant-message' as const, text: turn.outputText }]
          : []),
      ],
    }))
    return {
      ...this.toSummary(record),
      connectionState: worker ? 'ready' : 'resume-required',
      turns,
    }
  }

  async hasSession(sessionId: string): Promise<boolean> {
    await this.ensureLoaded()
    return this.sessions.has(sessionId)
  }

  async listTasks(filter: {
    readonly cwd?: string
    readonly searchTerm?: string
  } = {}): Promise<readonly ControlPlaneTaskSummaryV1[]> {
    await this.ensureLoaded()
    const needle = filter.searchTerm?.toLowerCase()
    return [...this.sessions.values()]
      .filter(record =>
        (filter.cwd === undefined || record.cwd === filter.cwd)
        && (needle === undefined
          || (record.title ?? '').toLowerCase().includes(needle)
          || record.cwd.toLowerCase().includes(needle)
          || record.modelId.toLowerCase().includes(needle))
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(record => this.toSummary(record))
  }

  async readTask(sessionId: string): Promise<ControlPlaneTaskDetailV1 | undefined> {
    await this.ensureLoaded()
    const record = this.sessions.get(sessionId)
    return record ? this.toDetail(record) : undefined
  }

  private async openWorker(record: StoredAidenSession, mode: 'new' | 'load'): Promise<{
    transport: AcpTransport
    nativeSessionId: string
  }> {
    const existing = this.activeWorkers.get(record.sessionId)
    if (existing && mode === 'load') {
      return { transport: existing.transport, nativeSessionId: record.nativeSessionId }
    }
    const args = ['acp']
    if (record.modelId && record.modelId !== 'default') args.push('-m', record.modelId)
    if (record.effort && (AIDEN_EFFORTS as readonly string[]).includes(record.effort)) {
      args.push('--model-reasoning-effort', record.effort)
    }
    const started = await AcpTransport.start({
      executable: this.executable,
      args,
      cwd: record.cwd,
      env: this.env,
      handlers: {
        update: notification => {
          const chunk = extractSessionUpdateChunk(notification)
          if (!chunk) return
          const active = this.activeWorkers.get(record.sessionId)
          const turn = record.turns.find(item => item.id === active?.activeTurnId)
          if (!turn) return
          turn.outputText = `${turn.outputText}${chunk}`.slice(0, 1_000_000)
          record.updatedAt = new Date().toISOString()
          this.emit({
            sessionId: record.sessionId,
            turnId: turn.id,
            type: 'turn.updated',
            outputText: turn.outputText,
          })
        },
        ...(record.executionTier === 'read-only'
          ? {
            permission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
          }
          : {}),
      },
      initializationTimeoutMs: 12_000,
    })
    const workerEntry = { transport: started.transport }
    this.activeWorkers.set(record.sessionId, workerEntry)
    void started.transport.closed.then(() => {
      if (this.activeWorkers.get(record.sessionId) === workerEntry) {
        this.activeWorkers.delete(record.sessionId)
      }
    })
    try {
      if (mode === 'new') {
        const created = await started.transport.request<{ sessionId?: unknown }>(
          'session/new',
          { cwd: record.cwd, mcpServers: [] },
          15_000,
        )
        if (typeof created.sessionId !== 'string' || !created.sessionId) {
          throw new Error('Aiden ACP did not return a sessionId')
        }
        return { transport: started.transport, nativeSessionId: created.sessionId }
      }
      const canLoad = asObject(started.initialization.agentCapabilities).loadSession === true
      if (canLoad) {
        await started.transport.request(
          'session/load',
          { sessionId: record.nativeSessionId, cwd: record.cwd, mcpServers: [] },
          15_000,
        )
        return { transport: started.transport, nativeSessionId: record.nativeSessionId }
      }
      const fallback = await started.transport.request<{ sessionId?: unknown }>(
        'session/new',
        { cwd: record.cwd, mcpServers: [] },
        15_000,
      )
      const nextId = typeof fallback.sessionId === 'string' && fallback.sessionId
        ? fallback.sessionId
        : record.nativeSessionId
      return { transport: started.transport, nativeSessionId: nextId }
    } catch (error) {
      this.activeWorkers.delete(record.sessionId)
      await started.transport.close().catch(() => undefined)
      throw error
    }
  }

  async createTask(input: {
    readonly modelId?: string
    readonly cwd: string
    readonly effort?: ControlPlaneReasoningEffortV1
    readonly title?: string
    readonly executionPolicy?: ControlPlaneHostExecutionPolicyV1
    readonly developerInstructions?: string
  }): Promise<ControlPlaneResultV1<{ readonly ok: true; readonly summary: ControlPlaneTaskSummaryV1 }>> {
    await this.ensureLoaded()
    if (!path.isAbsolute(input.cwd)) {
      return controlPlaneError('invalid-request', 'Aiden task creation requires an absolute local cwd')
    }
    const discovered = await this.discover()
    if (!discovered.available) {
      return controlPlaneError('runtime-unavailable', discovered.diagnostic ?? 'Aiden runtime is unavailable')
    }
    const selectedModel = input.modelId
      ? discovered.models.find(model => model.modelId === input.modelId)?.modelId
      : (discovered.models.find(model => model.isDefault) ?? discovered.models[0])?.modelId
    if (!selectedModel) {
      return controlPlaneError('model-unavailable', `Model "${input.modelId ?? ''}" is not advertised by Aiden ACP`)
    }
    if (input.effort && !(AIDEN_EFFORTS as readonly string[]).includes(input.effort)) {
      return controlPlaneError('invalid-request', `Aiden supports reasoning efforts: ${AIDEN_EFFORTS.join(', ')}`)
    }
    const now = new Date().toISOString()
    const record: StoredAidenSession = {
      sessionId: `cx-aiden-${randomUUID()}`,
      nativeSessionId: '',
      modelId: selectedModel,
      cwd: input.cwd,
      ...(input.title ? { title: input.title } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.executionPolicy?.executionTier ? { executionTier: input.executionPolicy.executionTier } : {}),
      ...(input.executionPolicy?.approvalPolicy ? { approvalPolicy: input.executionPolicy.approvalPolicy } : {}),
      ...(input.developerInstructions?.trim() ? { developerInstructions: input.developerInstructions.trim() } : {}),
      createdAt: now,
      updatedAt: now,
      turns: [],
    }
    try {
      const opened = await this.openWorker(record, 'new')
      record.nativeSessionId = opened.nativeSessionId
      this.sessions.set(record.sessionId, record)
      this.persist()
      return { ok: true, summary: this.toSummary(record) }
    } catch (error) {
      return controlPlaneError(
        'runtime-unavailable',
        error instanceof Error ? error.message : 'Failed to create Aiden ACP session',
      )
    }
  }

  async sendTurn(input: {
    readonly sessionId: string
    readonly message: string
  }): Promise<
    ControlPlaneResultV1<{ readonly ok: true; readonly turnId: string; readonly summary: ControlPlaneTaskSummaryV1 }>
  > {
    await this.ensureLoaded()
    const record = this.sessions.get(input.sessionId)
    if (!record) return controlPlaneError('task-not-found', `Aiden session not found: ${input.sessionId}`)
    if (record.turns.some(turn => turn.state === 'in-progress')) {
      return controlPlaneError('task-busy', 'Aiden session already has an active turn in progress')
    }
    try {
      const opened = await this.openWorker(record, 'load')
      record.nativeSessionId = opened.nativeSessionId
      const worker = this.activeWorkers.get(record.sessionId)!
      const turn: StoredAidenTurn = {
        id: `cx-aiden-turn-${randomUUID()}`,
        prompt: input.message,
        state: 'in-progress',
        outputText: '',
      }
      record.turns.push(turn)
      if (!record.title) record.title = input.message.slice(0, 120)
      record.updatedAt = new Date().toISOString()
      worker.activeTurnId = turn.id
      worker.cancelled = false
      this.persist()
      this.emit({ sessionId: record.sessionId, turnId: turn.id, type: 'turn.started' })

      const isFirstTurn = record.turns.length === 1
      const effectivePrompt = isFirstTurn && record.developerInstructions
        ? `${record.developerInstructions}\n\n${input.message}`
        : input.message
      void opened.transport.request<{ stopReason?: unknown }>('session/prompt', {
        sessionId: record.nativeSessionId,
        prompt: [{ type: 'text', text: effectivePrompt }],
      }).then(response => {
        if (worker.activeTurnId === turn.id) delete worker.activeTurnId
        const cancelled = worker.cancelled === true || asObject(response).stopReason === 'cancelled'
        turn.state = cancelled ? 'interrupted' : 'completed'
        record.updatedAt = new Date().toISOString()
        this.persist()
        this.emit({
          sessionId: record.sessionId,
          turnId: turn.id,
          type: cancelled ? 'turn.interrupted' : 'turn.completed',
          outputText: turn.outputText,
        })
      }).catch(error => {
        if (worker.activeTurnId === turn.id) delete worker.activeTurnId
        if (worker.cancelled) {
          turn.state = 'interrupted'
          record.updatedAt = new Date().toISOString()
          this.persist()
          this.emit({
            sessionId: record.sessionId,
            turnId: turn.id,
            type: 'turn.interrupted',
            outputText: turn.outputText,
          })
          return
        }
        turn.state = 'failed'
        turn.errorMessage = error instanceof Error ? error.message : String(error)
        record.updatedAt = new Date().toISOString()
        this.persist()
        this.emit({
          sessionId: record.sessionId,
          turnId: turn.id,
          type: 'turn.failed',
          errorMessage: turn.errorMessage,
        })
      })

      return { ok: true, turnId: turn.id, summary: this.toSummary(record) }
    } catch (error) {
      return controlPlaneError(
        'runtime-unavailable',
        error instanceof Error ? error.message : 'Failed to submit prompt to Aiden ACP session',
      )
    }
  }

  async interruptTurn(input: {
    readonly sessionId: string
    readonly turnId?: string
  }): Promise<ControlPlaneResultV1<{ readonly ok: true; readonly turnId: string }>> {
    await this.ensureLoaded()
    const record = this.sessions.get(input.sessionId)
    if (!record) return controlPlaneError('task-not-found', `Aiden session not found: ${input.sessionId}`)
    const activeTurn = [...record.turns].reverse().find(turn => turn.state === 'in-progress')
    if (!activeTurn) {
      if (input.turnId && record.turns.some(turn => turn.id === input.turnId)) {
        return controlPlaneError('turn-changed', `Turn ${input.turnId} is no longer active`)
      }
      return controlPlaneError('turn-not-active', 'Aiden session has no active turn to interrupt')
    }
    if (input.turnId && activeTurn.id !== input.turnId) {
      return controlPlaneError('turn-changed', `Active turn changed from ${input.turnId} to ${activeTurn.id}`)
    }
    const worker = this.activeWorkers.get(record.sessionId)
    if (worker) {
      worker.cancelled = true
      await worker.transport.notify('session/cancel', { sessionId: record.nativeSessionId }).catch(() => undefined)
      if (worker.activeTurnId === activeTurn.id) delete worker.activeTurnId
    }
    activeTurn.state = 'interrupted'
    record.updatedAt = new Date().toISOString()
    this.persist()
    this.emit({
      sessionId: record.sessionId,
      turnId: activeTurn.id,
      type: 'turn.interrupted',
      outputText: activeTurn.outputText,
    })
    return { ok: true, turnId: activeTurn.id }
  }

  async resumeTask(
    sessionId: string,
  ): Promise<ControlPlaneResultV1<{ readonly ok: true; readonly summary: ControlPlaneTaskSummaryV1 }>> {
    await this.ensureLoaded()
    const record = this.sessions.get(sessionId)
    if (!record) return controlPlaneError('task-not-found', `Aiden session not found: ${sessionId}`)
    try {
      const opened = await this.openWorker(record, 'load')
      record.nativeSessionId = opened.nativeSessionId
      record.updatedAt = new Date().toISOString()
      this.persist()
      return { ok: true, summary: this.toSummary(record) }
    } catch (error) {
      return controlPlaneError(
        'runtime-unavailable',
        error instanceof Error ? error.message : 'Failed to resume Aiden ACP session',
      )
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.listeners.clear()
    const closing = [...this.activeWorkers.values()].map(entry => entry.transport.close().catch(() => undefined))
    this.activeWorkers.clear()
    await Promise.all(closing)
    await this.persistQueue
  }
}
