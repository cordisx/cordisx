import type { Disposable } from '@deepseek-ai/cordis'

import {
  CORDISX_OWNER_DOCUMENT_SERVICE_V1,
  type CordisXOwnerDocumentLoadResultV1,
  type CordisXOwnerDocumentReplaceCommandV1,
  type CordisXOwnerDocumentReplaceResultV1,
  type CordisXOwnerDocumentsV1,
  ownerDocumentWriteResultUnknown,
} from '../durable-document-contracts.js'
import type { CordisXJsonValue, CordisXPluginIdentity } from '../contracts.js'

const OWNER_DOCUMENT_BINDING = '__cordisxOwnerDocumentRequestV1'
const OWNER_DOCUMENT_RECEIVER = '__cordisxOwnerDocumentReceiveV1'
const POLL_INTERVAL_MS = 250
const MAX_WATCHES = 64
const MAX_LISTENERS = 256
const MAX_PENDING_REQUESTS = 64
const REQUEST_TIMEOUT_MS = 5_000
// A generation handoff can briefly reject otherwise valid observations. Keep
// the last known snapshot during that window, but report a sustained outage.
const WATCH_HANDOFF_GRACE_MS = 10_000

declare global {
  var __cordisxOwnerDocumentRequestV1: ((payload: string) => void) | undefined
  var __cordisxOwnerDocumentReceiveV1: ((payload: string) => void) | undefined
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}
interface DocumentWatch {
  readonly watchOwnerKey: string
  readonly getToken: () => string | undefined
  readonly documentId: string
  readonly listeners: Set<
    { readonly listener: (result: CordisXOwnerDocumentLoadResultV1) => void; readonly active: () => boolean }
  >
  timer: ReturnType<typeof setInterval>
  polling: boolean
  lastKey?: string
  unavailableSince?: number
}

export interface OwnerDocumentPrincipalBinding {
  readonly source: string
  readonly pluginId: string
  readonly moduleGeneration: string
  readonly installationId?: string
  readonly pluginGeneration?: number
  readonly token: string
}

function clone<Value>(value: Value): Value {
  return typeof globalThis.structuredClone === 'function'
    ? globalThis.structuredClone(value)
    : JSON.parse(JSON.stringify(value)) as Value
}
function deepFreeze<Value>(value: Value, seen = new Set<object>()): Value {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child, seen)
  return Object.freeze(value)
}
function immutable<Value>(value: Value): Value {
  return deepFreeze(clone(value))
}
function unavailable(
  code: Extract<CordisXOwnerDocumentLoadResultV1, { status: 'unavailable' }>['code'],
  diagnostic: string,
  recoverable = true,
): Extract<CordisXOwnerDocumentLoadResultV1, { status: 'unavailable' }> {
  return Object.freeze({ status: 'unavailable', code, diagnostic: diagnostic.slice(0, 512), recoverable })
}
function assertDocumentId(documentId: string): void {
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(documentId)) throw new Error('documentId is invalid')
}
function jsonValue(value: unknown, label: string, seen = new Set<object>()): CordisXJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object') throw new Error(`${label} must be JSON-compatible`)
  if (seen.has(value)) throw new Error(`${label} must not be circular`)
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map((entry, index) => jsonValue(entry, `${label}[${index}]`, seen))
    const output: Record<string, CordisXJsonValue> = Object.create(null) as Record<string, CordisXJsonValue>
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`${label} contains a reserved key`)
      output[key] = jsonValue(entry, `${label}.${key}`, seen)
    }
    return output
  } finally {
    seen.delete(value)
  }
}
function resultKey(result: CordisXOwnerDocumentLoadResultV1): string {
  if (result.status === 'loaded') return `loaded:${result.snapshot.revision}`
  if (result.status === 'missing') return 'missing:0'
  return `unavailable:${result.code}:${result.diagnostic}`
}
function identityKey(
  identity: { readonly source: string; readonly id?: string; readonly pluginId?: string },
  moduleGeneration: string,
): string {
  return JSON.stringify([identity.source, identity.id ?? identity.pluginId, moduleGeneration])
}
function pluginGenerationKey(pluginId: string, moduleGeneration: string): string {
  return JSON.stringify([pluginId, moduleGeneration])
}

/** One renderer transport. Principal tokens are supplied only by bound clients. */
export class BrowserOwnerDocumentBridge {
  #pending = new Map<string, PendingRequest>()
  #requestSequence = 0
  #disposed = false
  #watches = new Map<string, DocumentWatch>()
  #listenerCount = 0
  #receive = (payload: string): void => {
    let response: Record<string, unknown>
    try {
      const parsed = JSON.parse(payload) as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      response = parsed as Record<string, unknown>
    } catch {
      return
    }
    if (typeof response.requestId !== 'string') return
    const pending = this.#pending.get(response.requestId)
    if (pending === undefined) return
    this.#pending.delete(response.requestId)
    clearTimeout(pending.timer)
    if (response.ok === true) pending.resolve(response.value)
    else {pending.reject(
        new Error(typeof response.error === 'string' ? response.error : 'owner document bridge rejected request'),
      )}
  }

  constructor(private readonly pollIntervalMs = POLL_INTERVAL_MS) {
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < POLL_INTERVAL_MS || pollIntervalMs > 5_000) {
      throw new Error('owner document polling interval is invalid')
    }
    globalThis[OWNER_DOCUMENT_RECEIVER] = this.#receive
  }

  async request(
    token: string,
    value: Omit<Record<string, unknown>, 'version' | 'requestId' | 'token'>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.#disposed) throw new Error('owner document bridge is disposed')
    if (this.#pending.size >= MAX_PENDING_REQUESTS) throw new Error('owner document bridge request limit reached')
    const binding = globalThis[OWNER_DOCUMENT_BINDING]
    if (typeof binding !== 'function') throw new Error('owner document bridge is unavailable')
    const requestId = `documents-${Date.now().toString(36)}-${(++this.#requestSequence).toString(36)}`
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.#pending.get(requestId)
        if (pending === undefined) return
        this.#pending.delete(requestId)
        pending.reject(new Error('owner document bridge request timed out'))
      }, timeoutMs)
      this.#pending.set(requestId, { resolve, reject, timer })
      try {
        binding(JSON.stringify({ version: 1, requestId, token, ...value }))
      } catch (error) {
        clearTimeout(timer)
        this.#pending.delete(requestId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  #watchKey(watchOwnerKey: string, documentId: string): string {
    return `${watchOwnerKey}\0${documentId}`
  }

  #publish(watch: DocumentWatch, result: CordisXOwnerDocumentLoadResultV1): void {
    if (this.#disposed || this.#watches.get(this.#watchKey(watch.watchOwnerKey, watch.documentId)) !== watch) return
    const key = resultKey(result)
    if (key === watch.lastKey) return
    watch.lastKey = key
    for (const entry of watch.listeners) {
      if (!entry.active()) continue
      try {
        entry.listener(immutable(result))
      } catch { /* isolate consumers */ }
    }
  }

  async #poll(watch: DocumentWatch): Promise<void> {
    if (
      watch.polling || this.#disposed
      || this.#watches.get(this.#watchKey(watch.watchOwnerKey, watch.documentId)) !== watch
    ) {
      return
    }
    const token = watch.getToken()
    if (token === undefined) return
    watch.polling = true
    try {
      const result = immutable(
        await this.request(token, {
          operation: 'load',
          documentId: watch.documentId,
        }) as CordisXOwnerDocumentLoadResultV1,
      )
      if (
        result.status === 'unavailable' && result.code === 'host-unavailable' && result.recoverable
        && result.diagnostic === 'owner document request was rejected'
      ) {
        watch.unavailableSince ??= Date.now()
        if (Date.now() - watch.unavailableSince < WATCH_HANDOFF_GRACE_MS) return
      } else {
        delete watch.unavailableSince
      }
      this.#publish(watch, result)
    } catch {
      /* next bounded poll retries launcher availability */
    } finally {
      watch.polling = false
    }
  }

  watch(
    tokenOrOwner: string | { readonly watchOwnerKey: string; readonly getToken: () => string | undefined },
    documentId: string,
    listener: (result: CordisXOwnerDocumentLoadResultV1) => void,
    active: () => boolean,
  ): Disposable<void> {
    if (this.#disposed) throw new Error('owner document bridge is disposed')
    if (this.#listenerCount >= MAX_LISTENERS) throw new Error('owner document listener limit reached')
    const watchOwnerKey = typeof tokenOrOwner === 'string' ? tokenOrOwner : tokenOrOwner.watchOwnerKey
    const getToken = typeof tokenOrOwner === 'string' ? () => tokenOrOwner : tokenOrOwner.getToken
    const key = this.#watchKey(watchOwnerKey, documentId)
    let watch = this.#watches.get(key)
    if (watch === undefined) {
      if (this.#watches.size >= MAX_WATCHES) throw new Error('owner document watch limit reached')
      watch = {
        watchOwnerKey,
        getToken,
        documentId,
        listeners: new Set(),
        polling: false,
        timer: undefined as unknown as ReturnType<typeof setInterval>,
      }
      watch.timer = setInterval(() => {
        void this.#poll(watch!)
      }, this.pollIntervalMs)
      this.#watches.set(key, watch)
      void this.#poll(watch)
    }
    const entry = { listener, active }
    watch.listeners.add(entry)
    this.#listenerCount += 1
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      const current = this.#watches.get(key)
      if (current === undefined) return
      if (current.listeners.delete(entry)) this.#listenerCount -= 1
      if (current.listeners.size === 0) {
        clearInterval(current.timer)
        this.#watches.delete(key)
      }
    }
  }

  publish(watchOwnerKey: string, documentId: string, result: CordisXOwnerDocumentLoadResultV1): void {
    const watch = this.#watches.get(this.#watchKey(watchOwnerKey, documentId))
    if (watch !== undefined) this.#publish(watch, result)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const watch of this.#watches.values()) clearInterval(watch.timer)
    this.#watches.clear()
    this.#listenerCount = 0
    if (globalThis[OWNER_DOCUMENT_RECEIVER] === this.#receive) globalThis[OWNER_DOCUMENT_RECEIVER] = undefined
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('owner document bridge is disposed'))
    }
    this.#pending.clear()
  }
}

interface BoundOwnerDocumentInput {
  readonly identity: CordisXPluginIdentity
  readonly moduleGeneration: string
  readonly active: () => boolean
}

class BoundOwnerDocuments implements CordisXOwnerDocumentsV1 {
  #disposed = false
  #subscriptions = new Set<Disposable<void>>()
  #bridge: BrowserOwnerDocumentBridge | undefined
  #watchOwnerKey: string
  #getToken: (() => string | undefined) | undefined
  #active: () => boolean
  #onDispose: (() => void) | undefined

  constructor(
    bridge: BrowserOwnerDocumentBridge | undefined,
    watchOwnerKey: string,
    getToken: () => string | undefined,
    active: () => boolean,
    onDispose: () => void,
  ) {
    this.#bridge = bridge
    this.#watchOwnerKey = watchOwnerKey
    this.#getToken = getToken
    this.#active = active
    this.#onDispose = onDispose
  }
  #live(): boolean {
    return !this.#disposed && this.#active()
  }

  async load(documentId: string): Promise<CordisXOwnerDocumentLoadResultV1> {
    try {
      assertDocumentId(documentId)
    } catch (error) {
      return unavailable('invalid-request', error instanceof Error ? error.message : 'documentId is invalid', false)
    }
    if (!this.#live()) return unavailable('stale-generation', 'plugin generation is stale')
    const token = this.#getToken?.()
    if (this.#bridge === undefined || token === undefined) {
      return unavailable('bridge-unavailable', 'owner document bridge is unavailable')
    }
    try {
      return immutable(
        await this.#bridge.request(token, { operation: 'load', documentId }) as CordisXOwnerDocumentLoadResultV1,
      )
    } catch {
      return unavailable('host-unavailable', 'owner document request failed')
    }
  }

  async replace(command: CordisXOwnerDocumentReplaceCommandV1): Promise<CordisXOwnerDocumentReplaceResultV1> {
    try {
      if (command.contract !== CORDISX_OWNER_DOCUMENT_SERVICE_V1) throw new Error('owner document contract is invalid')
      assertDocumentId(command.documentId)
      if (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0) {
        throw new Error('expectedRevision is invalid')
      }
      if (!Number.isSafeInteger(command.schemaVersion) || command.schemaVersion < 1) {
        throw new Error('schemaVersion is invalid')
      }
      const value = jsonValue(command.value, 'value')
      if (!this.#live()) return unavailable('stale-generation', 'plugin generation is stale')
      const token = this.#getToken?.()
      if (this.#bridge === undefined || token === undefined) {
        return unavailable('bridge-unavailable', 'owner document bridge is unavailable')
      }
      // The launcher is the commit authority. Once it returns accepted, a
      // concurrent renderer retirement must not rewrite durable success to stale.
      let result: CordisXOwnerDocumentReplaceResultV1
      try {
        result = immutable(
          await this.#bridge.request(token, {
            operation: 'replace',
            documentId: command.documentId,
            expectedRevision: command.expectedRevision,
            schemaVersion: command.schemaVersion,
            value,
          }) as CordisXOwnerDocumentReplaceResultV1,
        )
      } catch {
        return ownerDocumentWriteResultUnknown()
      }
      if (result.status === 'accepted') {
        this.#bridge.publish(this.#watchOwnerKey, command.documentId, { status: 'loaded', snapshot: result.snapshot })
      }
      return result
    } catch (error) {
      return unavailable('invalid-request', error instanceof Error ? error.message : 'request is invalid', false)
    }
  }

  async transaction(command: CordisXOwnerDocumentReplaceCommandV1): Promise<CordisXOwnerDocumentReplaceResultV1> {
    return await this.replace(command)
  }

  subscribe(documentId: string, listener: (result: CordisXOwnerDocumentLoadResultV1) => void): Disposable<void> {
    assertDocumentId(documentId)
    if (typeof listener !== 'function') throw new Error('owner document listener is invalid')
    if (!this.#live()) throw new Error('owner document client is stale')
    if (this.#bridge === undefined || this.#getToken?.() === undefined) {
      throw new Error('owner document bridge is unavailable')
    }
    let unsubscribe!: Disposable<void>
    const release = this.#bridge.watch(
      { watchOwnerKey: this.#watchOwnerKey, getToken: () => this.#getToken?.() },
      documentId,
      listener,
      () => this.#live(),
    )
    unsubscribe = () => {
      release()
      this.#subscriptions.delete(unsubscribe)
    }
    this.#subscriptions.add(unsubscribe)
    let active = true
    return () => {
      if (!active) return
      active = false
      unsubscribe()
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const unsubscribe of [...this.#subscriptions]) unsubscribe()
    this.#subscriptions.clear()
    this.#getToken = undefined
    this.#bridge = undefined
    this.#onDispose?.()
    this.#onDispose = undefined
  }
}

export class CordisXOwnerDocumentBroker {
  #clients = new Set<BoundOwnerDocuments>()
  #bridge: BrowserOwnerDocumentBridge | undefined
  #bindings = new Map<string, string>()
  #initialAliases = new Map<
    string,
    { readonly source: string; readonly pluginId: string; readonly moduleGeneration: string }
  >()
  #models: import('./platform-models-binding.js').BrowserPlatformModelsBridge | undefined
  #tasks: import('./platform-tasks-binding.js').BrowserPlatformTasksBridge | undefined
  #mcpApps: import('./platform-mcp-apps-binding.js').BrowserPlatformMcpAppsBridge | undefined
  #attachments: import('./platform-attachments-binding.js').BrowserPlatformAttachmentsBridge | undefined
  #workspace: import('./platform-attachments-binding.js').BrowserPlatformWorkspaceBridge | undefined
  #taskStream: import('./platform-task-stream-binding.js').BrowserPlatformTaskStreamBridge | undefined

  constructor(
    bridge?: BrowserOwnerDocumentBridge,
    bindings: readonly OwnerDocumentPrincipalBinding[] = [],
    models?:
      | import('./platform-models-binding.js').BrowserPlatformModelsBridge
      | {
        readonly models?: import('./platform-models-binding.js').BrowserPlatformModelsBridge | undefined
        readonly tasks?: import('./platform-tasks-binding.js').BrowserPlatformTasksBridge | undefined
        readonly mcpApps?: import('./platform-mcp-apps-binding.js').BrowserPlatformMcpAppsBridge | undefined
        readonly attachments?: import('./platform-attachments-binding.js').BrowserPlatformAttachmentsBridge | undefined
        readonly workspace?: import('./platform-attachments-binding.js').BrowserPlatformWorkspaceBridge | undefined
        readonly taskStream?: import('./platform-task-stream-binding.js').BrowserPlatformTaskStreamBridge | undefined
      },
    tasks?: import('./platform-tasks-binding.js').BrowserPlatformTasksBridge,
    mcpApps?: import('./platform-mcp-apps-binding.js').BrowserPlatformMcpAppsBridge,
  ) {
    this.#bridge = bridge
    if (models && typeof models === 'object' && !('list' in models)) {
      this.#models = models.models
      this.#tasks = models.tasks
      this.#mcpApps = models.mcpApps
      this.#attachments = models.attachments
      this.#workspace = models.workspace
      this.#taskStream = models.taskStream
    } else {
      this.#models = models
      this.#tasks = tasks
      this.#mcpApps = mcpApps
    }
    this.registerBindings(bindings)
  }

  async listModels(
    identity: { readonly id: string; readonly source: string },
    moduleGeneration: string,
    requestId: string,
    input: import('../contracts.js').CordisXModelsListInput,
  ): Promise<import('../contracts.js').CordisXPlatformResult<import('../contracts.js').CordisXModelPage>> {
    const token = this.#bindings.get(identityKey(identity, moduleGeneration))
    if (!token || !this.#models && !this.#tasks) {
      return { ok: false, error: { code: 'adapter-unavailable', message: 'Service model catalog unavailable' } }
    }
    // The task provider's catalog reflects the models it can actually create
    // and resume. The separate model API may expose gateway-only entries that
    // are not task providers (and omit native Codex models altogether).
    if (this.#tasks) {
      const result = await this.#tasks.run<import('../contracts.js').CordisXModelPage>(
        'models',
        token,
        requestId,
        input,
      )
      if (result.ok || !this.#models || result.error.code !== 'adapter-unavailable') return result
    }
    // Model-only and candidate renderers can still use the independently
    // authorized model catalog before a task bridge has been admitted.
    return await this.#models!.list(token, requestId, input)
  }

  registerBindings(bindings: readonly OwnerDocumentPrincipalBinding[]): void {
    for (const binding of bindings) {
      this.#bindings.set(identityKey(binding, binding.moduleGeneration), binding.token)
      const pgKey = pluginGenerationKey(binding.pluginId, binding.moduleGeneration)
      if (!this.#initialAliases.has(pgKey)) {
        this.#initialAliases.set(pgKey, {
          source: binding.source,
          pluginId: binding.pluginId,
          moduleGeneration: binding.moduleGeneration,
        })
      }
    }
  }

  /**
   * Atomically rebind per-renderer principal tokens after a seamless standalone
   * reconnect and return the `newAlias -> initialAlias` translation map.
   */
  rebindStandalonePrincipals(
    nextBindings: readonly OwnerDocumentPrincipalBinding[],
  ): ReadonlyMap<string, string> | undefined {
    const byPluginGen = new Map<string, OwnerDocumentPrincipalBinding>()
    for (const item of nextBindings) {
      if (
        !item || typeof item !== 'object'
        || typeof item.source !== 'string' || item.source.length === 0
        || typeof item.pluginId !== 'string' || item.pluginId.length === 0
        || typeof item.moduleGeneration !== 'string' || item.moduleGeneration.length === 0
        || typeof item.token !== 'string' || !/^[a-f0-9]{64}$/u.test(item.token)
      ) {
        return undefined
      }
      const pgKey = pluginGenerationKey(item.pluginId, item.moduleGeneration)
      if (byPluginGen.has(pgKey)) return undefined
      byPluginGen.set(pgKey, item)
    }
    const updates: Array<
      { readonly key: string; readonly token: string; readonly nextAlias: string; readonly initialAlias: string }
    > = []
    for (const [pgKey, initial] of this.#initialAliases) {
      const next = byPluginGen.get(pgKey)
      if (next === undefined) return undefined
      updates.push({
        key: identityKey({ source: initial.source, pluginId: initial.pluginId }, initial.moduleGeneration),
        token: next.token,
        nextAlias: next.source,
        initialAlias: initial.source,
      })
    }
    const aliasRemap = new Map<string, string>()
    for (const update of updates) {
      this.#bindings.set(update.key, update.token)
      aliasRemap.set(update.nextAlias, update.initialAlias)
    }
    return aliasRemap
  }

  modelsAvailable(): boolean {
    return this.#models !== undefined || this.#tasks !== undefined
  }

  async listRuntimeTargets(
    identity: { readonly id: string; readonly source: string },
    moduleGeneration: string,
    requestId: string,
  ): Promise<import('../contracts.js').CordisXPlatformResult<import('../contracts.js').CordisXRuntimeModelCatalog>> {
    const token = this.#bindings.get(identityKey(identity, moduleGeneration))
    if (!token || !this.#tasks) {
      return { ok: false, error: { code: 'adapter-unavailable', message: 'Runtime catalog unavailable' } }
    }
    return await this.#tasks.run('runtime-targets', token, requestId, {})
  }

  tasksAvailable(): boolean {
    return this.#tasks !== undefined
  }

  draftFilesAvailable(): boolean {
    return this.#bridge !== undefined
  }

  mcpAppsAvailable(): boolean {
    return this.#mcpApps !== undefined
  }

  attachmentsAvailable(): boolean {
    return this.#attachments !== undefined
  }

  workspaceAvailable(): boolean {
    return this.#workspace !== undefined
  }

  taskStreamAvailable(): boolean {
    return this.#taskStream !== undefined
  }

  async subscribeTaskStream(
    identity: { readonly id: string; readonly source: string },
    moduleGeneration: string,
    authorizationRequestId: string,
    request: import('../platform-task-stream.js').CordisXTaskStreamSubscribeRequest,
    listener: (event: import('../platform-task-stream.js').CordisXTaskStreamEvent) => void,
    refreshAuthorizationRequestId?: () => Promise<string | undefined>,
  ): Promise<import('../platform-task-stream.js').CordisXTaskStreamSubscribeResult> {
    const key = identityKey(identity, moduleGeneration)
    const token = this.#bindings.get(key)
    if (!token || !this.#taskStream) {
      return { ok: false, error: { code: 'unavailable', message: 'Task stream unavailable' } }
    }
    return await this.#taskStream.subscribe({
      request,
      listener,
      auth: { token, authorizationRequestId },
      ...(refreshAuthorizationRequestId
        ? {
          refreshAuth: async () => {
            const nextRequestId = await refreshAuthorizationRequestId()
            const currentToken = this.#bindings.get(key)
            return nextRequestId && currentToken
              ? { token: currentToken, authorizationRequestId: nextRequestId }
              : undefined
          },
        }
        : {}),
    })
  }

  async uploadAttachment(
    input: import('../platform-attachments.js').CordisXAttachmentUploadInput,
  ): Promise<import('../platform-attachments.js').CordisXAttachmentUploadResult> {
    if (!this.#attachments) {
      return { ok: false, error: 'Attachment staging unavailable', code: 'unavailable' }
    }
    return await this.#attachments.upload(input)
  }

  async removeAttachment(
    input: { readonly id: string },
  ): Promise<import('../platform-attachments.js').CordisXAttachmentRemoveResult> {
    if (!this.#attachments) {
      return { ok: false, error: 'Attachment staging unavailable', code: 'unavailable' }
    }
    return await this.#attachments.remove(input)
  }

  async searchWorkspaceEntries(
    input: import('../platform-attachments.js').CordisXWorkspaceSearchEntriesInput,
  ): Promise<import('../platform-attachments.js').CordisXWorkspaceSearchEntriesResult> {
    if (!this.#workspace) {
      return { ok: false, error: 'Workspace search unavailable', code: 'unavailable' }
    }
    return await this.#workspace.searchEntries(input)
  }

  async runMcpApps(
    identity: { readonly id: string; readonly source: string },
    moduleGeneration: string,
    operation: import('./platform-mcp-apps-binding.js').BrowserMcpAppsOperation,
    input: unknown,
  ): Promise<unknown> {
    const token = this.#bindings.get(identityKey(identity, moduleGeneration))
    if (!token || !this.#mcpApps) return undefined
    return await this.#mcpApps.run(operation, token, input)
  }

  async runDraftFiles(
    identity: { readonly id: string; readonly source: string },
    moduleGeneration: string,
    command: Record<string, unknown>,
  ): Promise<unknown> {
    const token = this.#bindings.get(identityKey(identity, moduleGeneration))
    if (!token || !this.#bridge) return { status: 'unavailable', code: 'owner-unavailable' }
    try {
      return await this.#bridge.request(token, { operation: 'draft-files', command })
    } catch {
      // The bridge cannot distinguish a lost write response from a committed write.
      return command.operation === 'list' || command.operation === 'read'
        ? { status: 'unavailable', code: 'owner-unavailable' }
        : { status: 'unknown' }
    }
  }

  async listTasks(
    identity: { readonly id: string; readonly source: string },
    moduleGeneration: string,
    requestId: string,
    input: import('../contracts.js').CordisXTasksListInput,
  ): Promise<import('../contracts.js').CordisXPlatformResult<import('../contracts.js').CordisXSessionPage>> {
    const token = this.#bindings.get(identityKey(identity, moduleGeneration))
    if (!token || !this.#tasks) {
      return { ok: false, error: { code: 'adapter-unavailable', message: 'Service task catalog unavailable' } }
    }
    return await this.#tasks.list(token, requestId, input)
  }

  async runTask<Value>(
    identity: { readonly id: string; readonly source: string },
    moduleGeneration: string,
    requestId: string,
    operation:
      | 'continuation-preview'
      | 'continuation-start'
      | 'continuation-reconcile'
      | 'read'
      | 'create'
      | 'control-task'
      | 'submit'
      | 'control-turn',
    input: unknown,
  ): Promise<import('../contracts.js').CordisXPlatformResult<Value>> {
    const token = this.#bindings.get(identityKey(identity, moduleGeneration))
    if (!token || !this.#tasks) {
      return { ok: false, error: { code: 'adapter-unavailable', message: 'Service task unavailable' } }
    }
    return await this.#tasks.run(operation, token, requestId, input)
  }

  bind(input: BoundOwnerDocumentInput): CordisXOwnerDocumentsV1 & { dispose(): void } {
    const key = identityKey(input.identity, input.moduleGeneration)
    let client!: BoundOwnerDocuments
    client = new BoundOwnerDocuments(
      this.#bridge,
      key,
      () => this.#bindings.get(key),
      input.active,
      () => this.#clients.delete(client),
    )
    this.#clients.add(client)
    return client
  }

  dispose(): void {
    for (const client of [...this.#clients]) client.dispose()
    this.#clients.clear()
    this.#bridge?.dispose()
    this.#models?.dispose()
    this.#tasks?.dispose()
    this.#mcpApps?.dispose()
    this.#attachments?.dispose()
    this.#workspace?.dispose()
    this.#taskStream?.dispose()
    this.#taskStream = undefined
    this.#workspace = undefined
    this.#attachments = undefined
    this.#mcpApps = undefined
    this.#tasks = undefined
    this.#models = undefined
    this.#bridge = undefined
  }
}
