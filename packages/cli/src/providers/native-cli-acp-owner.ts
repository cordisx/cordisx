import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { AcpTransport } from '../launcher/acp-transport.js'
import { ChannelAcpApprovals } from '../launcher/channel-acp-approvals.js'
import {
  type PlatformContinuationAcpMcpHandle,
  startPlatformContinuationAcpMcp,
} from '../launcher/platform-continuation-mcp.js'
import type { NativeCliRuntimeConfig } from './contracts.js'
import type { AcpContinuationHistoryBridge, AcpRealtimeEvent } from './local-acp-owner.js'

const execFileAsync = promisify(execFile)

export const NATIVE_CLI_ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function nativeClaudeCodeRuntime(ownerRoot: string): NativeCliRuntimeConfig {
  return {
    kind: 'native-cli-acp',
    id: 'claude-code-local',
    displayName: 'Claude Code',
    runtime: 'claude-code',
    serviceId: 'native:claude-code',
    serviceLabel: 'Claude Code',
    enabled: true,
    stateDirectory: path.join(ownerRoot, 'claude-code-local'),
  }
}

export function nativeAidenRuntime(ownerRoot: string): NativeCliRuntimeConfig {
  return {
    kind: 'native-cli-acp',
    id: 'acp-aiden',
    displayName: 'Aiden',
    runtime: 'aiden',
    serviceId: 'native:aiden',
    serviceLabel: 'Aiden',
    enabled: true,
    stateDirectory: path.join(ownerRoot, 'acp-aiden'),
  }
}

export interface StoredNativeCliTurn {
  readonly id: string
  readonly inputText: string
  state: 'in-progress' | 'completed' | 'interrupted' | 'failed'
  outputText: string
  errorMessage?: string
}

export interface StoredNativeCliSession {
  readonly id: string
  readonly runtime: 'claude-code' | 'aiden'
  readonly providerId: string
  readonly serviceId: string
  nativeId: string
  model: string
  effort?: string
  readonly cwd: string
  title?: string
  state: 'creating' | 'ready' | 'unknown'
  readonly creationOperationId?: string
  readonly createdAt: string
  updatedAt: string
  readonly turns: StoredNativeCliTurn[]
}

export interface ParsedNativeCliModelCatalog {
  readonly models: readonly {
    readonly id: string
    readonly label: string
    readonly isDefault: boolean
    readonly efforts: readonly string[]
  }[]
  readonly effortConfigId?: string
}

function parseConfigCatalog(configOptions: unknown, runtime: 'claude-code' | 'aiden'): ParsedNativeCliModelCatalog {
  const options = Array.isArray(configOptions) ? configOptions.map(asObject) : []
  const effortSelector = options.find(
    item =>
      (item.id === 'effort' || item.id === 'thought_level') && (item.type === 'select' || item.type === undefined),
  )
  const effortConfigId = typeof effortSelector?.id === 'string' ? effortSelector.id : undefined
  const advertisedEfforts = Array.isArray(effortSelector?.options)
    ? effortSelector.options
      .map(asObject)
      .map(item => (typeof item.value === 'string' ? item.value.trim() : ''))
      .filter(val => NATIVE_CLI_ALLOWED_EFFORTS.has(val))
    : runtime === 'aiden'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high', 'xhigh', 'max']

  const modelSelector = options.find(
    item => item.id === 'model' && (item.type === 'select' || item.type === undefined),
  )
  if (!modelSelector || !Array.isArray(modelSelector.options)) {
    if (runtime === 'aiden') {
      return {
        models: [{ id: 'default', label: 'Aiden Default', isDefault: true, efforts: advertisedEfforts }],
        ...(effortConfigId ? { effortConfigId } : {}),
      }
    }
    throw new Error('NATIVE_CLI_MODELS_UNAVAILABLE')
  }

  const currentVal = typeof modelSelector.currentValue === 'string' ? modelSelector.currentValue : undefined
  const seen = new Set<string>()
  const models: {
    readonly id: string
    readonly label: string
    readonly isDefault: boolean
    readonly efforts: readonly string[]
  }[] = []
  for (const raw of modelSelector.options.map(asObject)) {
    const id = typeof raw.value === 'string' ? raw.value.trim() : ''
    if (!id || id.length > 256 || /[\0\r\n]/u.test(id) || seen.has(id)) continue
    seen.add(id)
    const label = typeof raw.name === 'string' && raw.name.trim() && !/[\0\r\n]/u.test(raw.name)
      ? raw.name.trim()
      : id
    models.push({ id, label, isDefault: id === currentVal, efforts: advertisedEfforts })
  }
  if (models.length === 0) {
    if (runtime === 'aiden') {
      return {
        models: [{ id: 'default', label: 'Aiden Default', isDefault: true, efforts: advertisedEfforts }],
        ...(effortConfigId ? { effortConfigId } : {}),
      }
    }
    throw new Error('NATIVE_CLI_MODELS_UNAVAILABLE')
  }
  if (!models.some(m => m.isDefault)) {
    models[0] = { ...models[0]!, isDefault: true }
  }
  return { models, ...(effortConfigId ? { effortConfigId } : {}) }
}

function extractTextChunk(notification: unknown): string | undefined {
  const params = asObject(notification)
  const update = asObject(params.update)
  if (update.sessionUpdate === 'agent_message_chunk') {
    const content = asObject(update.content)
    if (content.type === 'text' && typeof content.text === 'string') return content.text
  }
  return undefined
}

interface ActiveWorker {
  readonly transport: AcpTransport
  readonly canLoad: boolean
  readonly tools: Map<string, Record<string, unknown>>
  readonly effortConfigId?: string
  readonly continuationMcp?: PlatformContinuationAcpMcpHandle
  activeTurnId?: string
  cancelled?: boolean
}

export class NativeCliAcpSharedOwner {
  readonly approvals = new ChannelAcpApprovals()
  readonly sessions = new Map<string, StoredNativeCliSession>()
  private readonly workers = new Map<string, ActiveWorker>()
  private discoveryCache?: { expiresAt: number; promise: Promise<ParsedNativeCliModelCatalog> }
  private continuationBridge: AcpContinuationHistoryBridge | undefined
  private approvalBridge: ((event: Record<string, unknown>) => void) | undefined
  private readonly realtimeListeners = new Set<(event: AcpRealtimeEvent) => void>()
  private readonly unsubscribeApprovals = this.approvals.subscribe(event => this.approvalBridge?.(event))
  private persistQueue: Promise<void> = Promise.resolve()
  private loaded = false
  private closed = false

  constructor(
    readonly config: NativeCliRuntimeConfig,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  get runtime(): 'claude-code' | 'aiden' {
    return this.config.runtime
  }

  get serviceId(): string {
    return this.config.serviceId
  }

  private get storeFile(): string {
    return path.join(this.config.stateDirectory, 'native-acp-sessions.json')
  }

  private get executable(): string {
    if (this.runtime === 'aiden') {
      return this.env.CORDISX_AIDEN_EXECUTABLE?.trim() || 'aiden'
    }
    return this.env.CORDISX_CLAUDE_ACP_EXECUTABLE?.trim() || 'claude-agent-acp'
  }

  private baseArgs(model?: string, effort?: string): readonly string[] {
    if (this.runtime === 'aiden') {
      const args = ['acp']
      if (model && model !== 'default') args.push('-m', model)
      if (effort && NATIVE_CLI_ALLOWED_EFFORTS.has(effort)) args.push('--model-reasoning-effort', effort)
      return args
    }
    return []
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed = JSON.parse(await readFile(this.storeFile, 'utf8')) as { readonly sessions?: unknown }
      if (!Array.isArray(parsed.sessions)) return
      for (const item of parsed.sessions) {
        const record = item as StoredNativeCliSession
        if (record && typeof record.id === 'string') {
          for (const turn of record.turns ?? []) {
            if (turn.state === 'in-progress') turn.state = 'interrupted'
          }
          if (record.state === 'creating') record.state = 'unknown'
          this.sessions.set(record.id, record)
        }
      }
    } catch {
      // Fresh session store.
    }
  }

  private persist(): void {
    if (this.closed) return
    const file = this.storeFile
    const snapshot = [...this.sessions.values()]
    this.persistQueue = this.persistQueue.then(async () => {
      if (this.closed) return
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, `${JSON.stringify({ version: 1, sessions: snapshot }, null, 2)}\n`, { mode: 0o600 })
      if (this.closed) return
      await rename(tmp, file)
    }).catch(() => undefined)
  }

  record(sessionId: string): StoredNativeCliSession | undefined {
    return this.sessions.get(sessionId)
  }

  running(sessionId: string, turnId: string): boolean {
    return !this.closed && this.workers.get(sessionId)?.activeTurnId === turnId
  }

  setContinuationBridge(bridge: AcpContinuationHistoryBridge): () => void {
    this.continuationBridge = bridge
    return () => {
      if (this.continuationBridge === bridge) this.continuationBridge = undefined
    }
  }

  private emitRealtime(event: AcpRealtimeEvent): void {
    for (const listener of [...this.realtimeListeners]) {
      try {
        listener(event)
      } catch { /* isolate observer failures */ }
    }
  }

  subscribeRealtime(listener: (event: AcpRealtimeEvent) => void): () => void {
    this.realtimeListeners.add(listener)
    return () => {
      this.realtimeListeners.delete(listener)
    }
  }

  setApprovalBridge(bridge: (event: Record<string, unknown>) => void): () => void {
    if (this.approvalBridge) throw new Error('PLATFORM_APPROVAL_OWNER_ALREADY_ATTACHED')
    this.approvalBridge = bridge
    return () => {
      if (this.approvalBridge !== bridge) return
      this.approvals.cancelOutstanding()
      this.approvalBridge = undefined
    }
  }

  async discover(): Promise<ParsedNativeCliModelCatalog> {
    if (this.closed) throw new Error('NATIVE_CLI_ACP_CLOSED')
    if (this.discoveryCache && this.discoveryCache.expiresAt > Date.now()) {
      return await this.discoveryCache.promise
    }
    const probe = (async () => {
      await execFileAsync(this.executable, ['--version'], { env: this.env, timeout: 8_000 })
      const cwd = await mkdtemp(path.join(os.tmpdir(), `cx-${this.runtime}-probe-`))
      let transport: AcpTransport | undefined
      try {
        const started = await AcpTransport.start({
          executable: this.executable,
          args: this.baseArgs(),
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
        return parseConfigCatalog(session.configOptions, this.runtime)
      } finally {
        await transport?.close().catch(() => undefined)
        await rm(cwd, { recursive: true, force: true }).catch(() => undefined)
      }
    })()
    this.discoveryCache = { expiresAt: Date.now() + 60_000, promise: probe }
    try {
      return await probe
    } catch (error) {
      if (this.discoveryCache?.promise === probe) delete this.discoveryCache
      throw error
    }
  }

  private async openOrReuseWorker(record: StoredNativeCliSession, mode: 'new' | 'load'): Promise<ActiveWorker> {
    const existing = this.workers.get(record.id)
    if (existing && mode === 'load') return existing

    let continuationMcp: PlatformContinuationAcpMcpHandle | undefined
    const bridge = this.continuationBridge
    if (bridge && await bridge.isContinuationSession(record.id, record.creationOperationId)) {
      continuationMcp = await startPlatformContinuationAcpMcp({
        sessionId: record.id,
        activeTurn: () => this.workers.get(record.id)?.activeTurnId,
        readHistory: async readInput => {
          const currentBridge = this.continuationBridge
          if (!currentBridge || currentBridge !== bridge) return { status: 'unavailable' }
          return await currentBridge.readHistory(readInput)
        },
      })
    }

    let transport: AcpTransport | undefined
    try {
      const started = await AcpTransport.start({
        executable: this.executable,
        args: this.baseArgs(record.model, record.effort),
        cwd: record.cwd,
        env: this.env,
        handlers: {
          update: notification => {
            const params = asObject(notification)
            const live = this.workers.get(record.id)
            if (!live?.activeTurnId || params.sessionId !== record.nativeId) return
            const update = asObject(params.update)
            this.emitRealtime({ kind: 'update', sessionId: record.id, turnId: live.activeTurnId, update })
            if (
              (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
              && typeof update.toolCallId === 'string'
            ) {
              const previous = live.tools.get(update.toolCallId)
              if (previous || live.tools.size < 256) {
                live.tools.set(update.toolCallId, { ...previous, ...update })
              }
            }
            if (
              update.sessionUpdate === 'tool_call_update'
              && typeof update.toolCallId === 'string'
              && update.status
              && update.status !== 'pending'
            ) {
              this.approvals.observed(record.id, live.activeTurnId, update.toolCallId)
            }
            const chunk = extractTextChunk(notification)
            if (!chunk) return
            const turn = record.turns.find(item => item.id === live.activeTurnId)
            if (!turn) return
            turn.outputText = `${turn.outputText}${chunk}`.slice(0, 1_000_000)
            record.updatedAt = new Date().toISOString()
          },
          permission: async (request, signal) => {
            if (!this.approvalBridge) return { outcome: { outcome: 'cancelled' } }
            const live = this.workers.get(record.id)
            if (!live?.activeTurnId || request.sessionId !== record.nativeId) {
              return { outcome: { outcome: 'cancelled' } }
            }
            const observed = live.tools.get(request.toolCall.toolCallId)
            return await this.approvals.request(record.id, live.activeTurnId, {
              ...request,
              toolCall: { ...observed, ...request.toolCall },
            }, signal)
          },
        },
        initializationTimeoutMs: 12_000,
      })
      transport = started.transport
      const canLoad = asObject(started.initialization.agentCapabilities).loadSession === true
      const mcpServers = continuationMcp ? [continuationMcp.descriptor] : []
      let configOptions: unknown
      if (mode === 'load' && record.nativeId && canLoad) {
        const loaded = await transport.request<{ configOptions?: unknown }>(
          'session/load',
          { sessionId: record.nativeId, cwd: record.cwd, mcpServers },
          15_000,
        )
        configOptions = loaded.configOptions
      } else {
        const created = await transport.request<{ sessionId?: unknown; configOptions?: unknown }>(
          'session/new',
          { cwd: record.cwd, mcpServers },
          15_000,
        )
        if (typeof created.sessionId !== 'string' || !created.sessionId) {
          throw new Error('NATIVE_CLI_SESSION_ID_MISSING')
        }
        record.nativeId = created.sessionId
        configOptions = created.configOptions
      }

      const parsed = (() => {
        try {
          return parseConfigCatalog(configOptions, this.runtime)
        } catch {
          return undefined
        }
      })()

      if (this.runtime === 'claude-code' && record.model) {
        await transport.request(
          'session/set_config_option',
          { sessionId: record.nativeId, configId: 'model', value: record.model },
          10_000,
        ).catch(() => undefined)
      }
      if (record.effort && parsed?.effortConfigId) {
        await transport.request(
          'session/set_config_option',
          { sessionId: record.nativeId, configId: parsed.effortConfigId, value: record.effort },
          10_000,
        ).catch(() => undefined)
      }

      const worker: ActiveWorker = {
        transport,
        canLoad,
        tools: new Map(),
        ...(parsed?.effortConfigId ? { effortConfigId: parsed.effortConfigId } : {}),
        ...(continuationMcp ? { continuationMcp } : {}),
      }
      this.workers.set(record.id, worker)
      void transport.closed.then(() => {
        if (this.workers.get(record.id) === worker) this.workers.delete(record.id)
        void continuationMcp?.close().catch(() => undefined)
      })
      return worker
    } catch (error) {
      await transport?.close().catch(() => undefined)
      await continuationMcp?.close().catch(() => undefined)
      throw error
    }
  }

  async prepareSession(input: {
    readonly operationId: string
    readonly modelId: string
    readonly effort?: string
    readonly cwd: string
    readonly allowed: () => Promise<boolean>
  }): Promise<{ readonly state: 'prepared'; readonly sessionId: string } | { readonly state: 'failed' | 'unknown' }> {
    await this.ensureLoaded()
    if (this.closed || !await input.allowed()) return { state: 'failed' }
    const prefix = this.runtime === 'aiden' ? 'cx-aiden-' : 'cx-claude-'
    const id = `${prefix}${randomUUID()}`
    const now = new Date().toISOString()
    const record: StoredNativeCliSession = {
      id,
      runtime: this.runtime,
      providerId: this.config.id,
      serviceId: this.serviceId,
      nativeId: '',
      model: input.modelId,
      ...(input.effort ? { effort: input.effort } : {}),
      cwd: input.cwd,
      state: 'creating',
      creationOperationId: input.operationId,
      createdAt: now,
      updatedAt: now,
      turns: [],
    }
    this.sessions.set(id, record)
    this.persist()
    try {
      await this.openOrReuseWorker(record, 'new')
      if (!await input.allowed()) {
        record.state = 'unknown'
        this.persist()
        return { state: 'unknown' }
      }
      record.state = 'ready'
      record.updatedAt = new Date().toISOString()
      this.persist()
      return { state: 'prepared', sessionId: id }
    } catch {
      this.sessions.delete(id)
      this.persist()
      return { state: 'failed' }
    }
  }

  async configureSessionModel(sessionId: string, modelId: string, effort: string | undefined): Promise<boolean> {
    await this.ensureLoaded()
    const record = this.sessions.get(sessionId)
    if (!record || record.state !== 'ready') return false
    const worker = this.workers.get(sessionId)
    if (worker?.activeTurnId) return false
    if (worker) {
      if (this.runtime === 'aiden') {
        this.workers.delete(sessionId)
        await worker.transport.close().catch(() => undefined)
        await worker.continuationMcp?.close().catch(() => undefined)
      } else {
        await worker.transport.request(
          'session/set_config_option',
          { sessionId: record.nativeId, configId: 'model', value: modelId },
          10_000,
        ).catch(() => undefined)
        if (effort && worker.effortConfigId) {
          await worker.transport.request(
            'session/set_config_option',
            { sessionId: record.nativeId, configId: worker.effortConfigId, value: effort },
            10_000,
          ).catch(() => undefined)
        }
      }
    }
    record.model = modelId
    if (effort) record.effort = effort
    else delete record.effort
    record.updatedAt = new Date().toISOString()
    this.persist()
    return true
  }

  async startTurn(input: {
    readonly operationId: string
    readonly sessionId: string
    readonly prompt: string
    readonly recordInput: string
    readonly images?: readonly { readonly type: 'image'; readonly data: string; readonly mimeType: string }[]
    readonly beforeDispatch?: () => boolean
  }): Promise<{ readonly ok: true; readonly turnId: string } | { readonly ok: false; readonly message: string }> {
    await this.ensureLoaded()
    const record = this.sessions.get(input.sessionId)
    if (!record || record.state !== 'ready') {
      return { ok: false, message: 'The runtime session is unavailable' }
    }
    if (record.turns.some(t => t.state === 'in-progress')) {
      return { ok: false, message: 'The runtime session already has an active turn' }
    }
    const worker = await this.openOrReuseWorker(record, 'load')
    if (input.beforeDispatch && !input.beforeDispatch()) {
      return { ok: false, message: 'Turn authorization changed before dispatch' }
    }
    const turn: StoredNativeCliTurn = {
      id: `${this.runtime}-turn-${randomUUID()}`,
      inputText: input.recordInput,
      state: 'in-progress',
      outputText: '',
    }
    record.turns.push(turn)
    if (!record.title) record.title = input.recordInput.slice(0, 160)
    record.updatedAt = new Date().toISOString()
    worker.activeTurnId = turn.id
    worker.cancelled = false
    this.persist()
    this.emitRealtime({ kind: 'dispatch', sessionId: record.id, turnId: turn.id })

    const promptBlocks: Record<string, unknown>[] = [
      { type: 'text', text: input.prompt },
      ...(input.images ?? []).map(img => ({ type: 'image', data: img.data, mimeType: img.mimeType })),
    ]
    void worker.transport.request<{ stopReason?: unknown }>('session/prompt', {
      sessionId: record.nativeId,
      prompt: promptBlocks,
    }).then(res => {
      if (worker.activeTurnId === turn.id) delete worker.activeTurnId
      worker.tools.clear()
      const cancelled = worker.cancelled === true || asObject(res).stopReason === 'cancelled'
      turn.state = cancelled ? 'interrupted' : 'completed'
      this.approvals.finishTurn(record.id, turn.id, false)
      record.updatedAt = new Date().toISOString()
      this.persist()
      this.emitRealtime({ kind: 'complete', sessionId: record.id, turnId: turn.id, state: 'completed' })
    }).catch(error => {
      if (worker.activeTurnId === turn.id) delete worker.activeTurnId
      worker.tools.clear()
      if (worker.cancelled) {
        turn.state = 'interrupted'
        this.approvals.finishTurn(record.id, turn.id, false)
      } else {
        turn.state = 'failed'
        turn.errorMessage = error instanceof Error ? error.message : String(error)
        this.approvals.finishTurn(record.id, turn.id, true)
      }
      record.updatedAt = new Date().toISOString()
      this.persist()
      this.emitRealtime({
        kind: 'complete',
        sessionId: record.id,
        turnId: turn.id,
        state: worker.cancelled ? 'unknown' : 'failed',
      })
    })

    return { ok: true, turnId: turn.id }
  }

  async interruptTurn(sessionId: string, turnId: string): Promise<boolean> {
    await this.ensureLoaded()
    const record = this.sessions.get(sessionId)
    const activeTurn = record?.turns.find(t => t.id === turnId && t.state === 'in-progress')
    if (!record || !activeTurn) return false
    const worker = this.workers.get(sessionId)
    if (worker) {
      worker.cancelled = true
      await worker.transport.notify('session/cancel', { sessionId: record.nativeId }).catch(() => undefined)
      if (worker.activeTurnId === turnId) delete worker.activeTurnId
    }
    activeTurn.state = 'interrupted'
    this.approvals.finishTurn(record.id, turnId, false)
    record.updatedAt = new Date().toISOString()
    this.persist()
    return true
  }

  async close(): Promise<void> {
    this.closed = true
    this.approvalBridge = undefined
    this.realtimeListeners.clear()
    this.unsubscribeApprovals()
    this.approvals.dispose()
    const active = [...this.workers.values()]
    this.workers.clear()
    await Promise.all(active.map(async w => {
      await w.transport.close().catch(() => undefined)
      await w.continuationMcp?.close().catch(() => undefined)
    }))
    await this.persistQueue
  }
}

interface OwnerLeaseEntry {
  readonly owner: NativeCliAcpSharedOwner
  references: number
}

const sharedOwners = new Map<string, OwnerLeaseEntry>()

export async function acquireNativeCliAcpOwner(
  config: NativeCliRuntimeConfig,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly owner: NativeCliAcpSharedOwner; readonly release: () => Promise<void> }> {
  await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 })
  const key = `${path.resolve(config.stateDirectory)}\0${config.id}`
  let entry = sharedOwners.get(key)
  if (!entry) {
    const owner = new NativeCliAcpSharedOwner(config, env)
    await owner.ensureLoaded()
    entry = { owner, references: 0 }
    sharedOwners.set(key, entry)
  }
  entry.references += 1
  let released = false
  return {
    owner: entry.owner,
    release: async () => {
      if (released) return
      released = true
      const current = sharedOwners.get(key)
      if (!current) return
      current.references -= 1
      if (current.references <= 0) {
        sharedOwners.delete(key)
        await current.owner.close()
      }
    },
  }
}
