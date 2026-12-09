import type {
  PluginManagementCatalogDetail,
  PluginManagementCatalogLookup,
  PluginManagementConfigRequest,
  PluginManagementLegacySourceMigration,
  PluginManagementMigrationResult,
  PluginManagementOperation,
  PluginManagementRequest,
  PluginManagementResult,
  PluginManagementSnapshot,
} from '../management/contracts.js'
import { parsePermissionHistory, parsePluginAuthorizationHistory } from './permission-history-binding.js'
import type { DeferredPermissionDecision } from '../permission-deferral.js'

const BINDING = '__cordisxPluginManagementRequestV1'
const RECEIVER = '__cordisxPluginManagementReceiveV1'

export type PluginManagementLifecycleRequest = Extract<
  PluginManagementRequest,
  { readonly kind: 'plugin-enable' | 'plugin-disable' | 'plugin-uninstall' | 'plugin-plan-marketplace' }
>

declare global {
  interface Window {
    __cordisxPluginManagementRequestV1?: (payload: string) => void
    __cordisxPluginManagementReceiveV1?: (payload: string) => void
  }
}

export interface PluginManagementBinding {
  query(): Promise<PluginManagementSnapshot>
  subscribe(listener: (snapshot: PluginManagementSnapshot) => void): () => void
  mutate(request: PluginManagementConfigRequest, expectedRevision: number): Promise<PluginManagementResult>
  planLifecycle?(request: PluginManagementLifecycleRequest): Promise<PluginManagementResult>
  executeLifecycle?(request: PluginManagementRequest, expectedRevision: number): Promise<PluginManagementResult>
  submitPluginOperation?(input: {
    readonly operationId: string
    readonly executionToken: string
    readonly expectedRevision: number
  }): Promise<PluginManagementOperation>
  queryPluginOperation?(operationId: string): Promise<PluginManagementOperation | undefined>
  queryPluginOperationReview?(operationId: string): Promise<
    Extract<PluginManagementResult, { readonly status: 'permission-review-required' }> | undefined
  >
  applyDetachedLifecycleReview?(
    reviewToken: string,
    decision: DeferredPermissionDecision,
    proof: unknown,
    requestId: string,
  ): Promise<PluginManagementOperation | PluginManagementResult>
  applyLifecycleReview?(
    reviewToken: string,
    decision: DeferredPermissionDecision,
    proof: unknown,
    requestId: string,
  ): Promise<PluginManagementResult>
  pluginInfo?(query: PluginManagementCatalogLookup): Promise<PluginManagementCatalogDetail | undefined>
  migrateLegacySources(input: PluginManagementLegacySourceMigration): Promise<PluginManagementMigrationResult>
}

export class BrowserPluginManagementBinding implements PluginManagementBinding {
  private readonly pending = new Map<string, {
    readonly resolve: (value: unknown) => void
    readonly reject: (error: Error) => void
    readonly timer: ReturnType<typeof setTimeout>
  }>()
  private readonly listeners = new Set<(snapshot: PluginManagementSnapshot) => void>()
  private queryInFlight: Promise<PluginManagementSnapshot> | undefined
  private disposed = false

  constructor(private readonly token: string, private readonly profileId: string) {
    window[RECEIVER] = payload => this.receive(payload)
  }

  query(): Promise<PluginManagementSnapshot> {
    if (this.queryInFlight !== undefined) return this.queryInFlight
    const task = this.send<PluginManagementSnapshot>({ kind: 'query' }).finally(() => {
      if (this.queryInFlight === task) this.queryInFlight = undefined
    })
    this.queryInFlight = task
    return task
  }

  subscribe(listener: (snapshot: PluginManagementSnapshot) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  mutate(request: PluginManagementConfigRequest, expectedRevision: number): Promise<PluginManagementResult> {
    return this.send({ kind: 'execute', request, expectedRevision })
  }

  async planLifecycle(request: PluginManagementLifecycleRequest): Promise<PluginManagementResult> {
    const result = await this.send<PluginManagementResult>({ kind: 'plan', request })
    this.publish(result.snapshot)
    return result
  }

  async executeLifecycle(request: PluginManagementRequest, expectedRevision: number): Promise<PluginManagementResult> {
    const result = await this.send<PluginManagementResult>({ kind: 'execute', request, expectedRevision })
    this.publish(result.snapshot)
    return result
  }

  async submitPluginOperation(input: {
    readonly operationId: string
    readonly executionToken: string
    readonly expectedRevision: number
  }): Promise<PluginManagementOperation> {
    return await this.send({ kind: 'plugin-operation-submit', ...input })
  }

  async queryPluginOperation(operationId: string): Promise<PluginManagementOperation | undefined> {
    return await this.send({ kind: 'plugin-operation-status', operationId })
  }

  async queryPluginOperationReview(operationId: string): Promise<
    Extract<PluginManagementResult, { readonly status: 'permission-review-required' }> | undefined
  > {
    return await this.send({ kind: 'plugin-operation-review', operationId })
  }

  async applyDetachedLifecycleReview(
    reviewToken: string,
    decision: DeferredPermissionDecision,
    proof: unknown,
    requestId: string,
  ): Promise<PluginManagementOperation | PluginManagementResult> {
    return await this.send({ kind: 'plugin-review-apply', reviewToken, decision, proof }, requestId)
  }

  async applyLifecycleReview(
    reviewToken: string,
    decision: DeferredPermissionDecision,
    proof: unknown,
    requestId: string,
  ): Promise<PluginManagementResult> {
    const result = await this.send<PluginManagementResult>({
      kind: 'plugin-review-apply',
      reviewToken,
      decision,
      proof,
    }, requestId)
    if ('snapshot' in result) this.publish(result.snapshot)
    return result
  }

  pluginInfo(query: PluginManagementCatalogLookup): Promise<PluginManagementCatalogDetail | undefined> {
    return this.send({ kind: 'plugin-info', query })
  }

  async permissionHistory(pluginId: string) {
    return parsePermissionHistory(await this.send({ kind: 'permission-history', pluginId }), pluginId)
  }

  async pluginAuthorizationHistory(pluginId: string) {
    return parsePluginAuthorizationHistory(await this.send({ kind: 'plugin-authorization-history', pluginId }))
  }

  migrateLegacySources(input: PluginManagementLegacySourceMigration): Promise<PluginManagementMigrationResult> {
    return this.send({ kind: 'migrate-legacy-sources', input })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (window[RECEIVER] !== undefined) delete window[RECEIVER]
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('plugin management bridge is disposed'))
    }
    this.pending.clear()
    this.listeners.clear()
  }

  private publish(snapshot: PluginManagementSnapshot): void {
    for (const listener of this.listeners) listener(snapshot)
  }

  private send<Value>(operation: object, suppliedRequestId?: string): Promise<Value> {
    if (this.disposed) return Promise.reject(new Error('plugin management bridge is disposed'))
    const binding = window[BINDING]
    if (typeof binding !== 'function') return Promise.reject(new Error('plugin management is unavailable'))
    const requestId = suppliedRequestId ?? (typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `management-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(requestId) || this.pending.has(requestId)) {
      return Promise.reject(new Error('plugin management request is invalid'))
    }
    const value = operation as { readonly kind?: string; readonly request?: { readonly kind?: string } }
    const timeout = value.kind === 'plugin-review-apply'
        || value.kind === 'execute' && value.request?.kind === 'plugin-execute-plan'
      ? 230_000
      : 60_000
    return new Promise<Value>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error('plugin management request timed out'))
      }, timeout)
      this.pending.set(requestId, { resolve: value => resolve(value as Value), reject, timer })
      try {
        binding(JSON.stringify({ version: 1, requestId, token: this.token, profileId: this.profileId, operation }))
      } catch (error) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private receive(payload: string): void {
    let response: Record<string, unknown>
    try {
      response = JSON.parse(payload) as Record<string, unknown>
    } catch {
      return
    }
    if (response.kind === 'snapshot' && response.profileId === this.profileId) {
      const snapshot = response.snapshot as PluginManagementSnapshot
      this.publish(snapshot)
      return
    }
    if (typeof response.requestId !== 'string') return
    const pending = this.pending.get(response.requestId)
    if (pending === undefined) return
    this.pending.delete(response.requestId)
    clearTimeout(pending.timer)
    if (response.ok === true) pending.resolve(response.value)
    else {pending.reject(
        new Error(typeof response.error === 'string' ? response.error : 'plugin management request failed'),
      )}
  }
}
