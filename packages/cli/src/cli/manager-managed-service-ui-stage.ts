import { isDeepStrictEqual } from 'node:util'
import type { PluginRuntimeMutation } from '../launcher/plugin-lifecycle-model.js'
import { MAX_MANAGED_SERVICE_UI_REQUEST_BYTES } from '../launcher/managed-service-ui-rpc.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ManagerManagedServiceUICapability } from './manager-managed-service-ui.js'
import { sameCapabilities } from './manager-managed-service-ui-selection.js'

type Capability = ManagerManagedServiceUICapability
export interface ManagedServiceUIAlias {
  readonly public: Capability
  readonly ownerToken: string
}
export interface ManagedServiceUIStageSession {
  readonly context: ManagerRendererChannelContext
  readonly aliases: Map<string, ManagedServiceUIAlias>
  capabilities: readonly Capability[]
  readonly startup: { retireOwners(owners: ReadonlySet<string>): Promise<boolean> }
  readonly observation: { retireOwners(owners: ReadonlySet<string>): Promise<boolean> }
  readonly webEntry?: {
    retireOwners(owners: ReadonlySet<string>): Promise<boolean>
    discardAliases(tokens: ReadonlySet<string>): boolean
  }
}
type Lease = { isCurrent(): boolean; run<T>(action: () => Promise<T>): Promise<T> }
type Candidate = { readonly id: string; readonly enabled: boolean; readonly moduleGeneration: string }
const stagedOperations = new Set([
  'get',
  'snapshot',
  'readCatalog',
  'nativeProviders',
  'subscribe',
  'next',
  'pull',
  'closed',
  'unsubscribe',
  'startupRead',
  'startupSubscribe',
  'startupNext',
  'startupClose',
])

export function findManagedServiceUIStage<S extends ManagedServiceUIStageSession>(input: {
  readonly gateOpen: boolean
  readonly stage: ManagerManagedServiceUIStage<S> | undefined
  readonly context: ManagerRendererChannelContext
  readonly payload: unknown
  readonly validContext: boolean
}): ManagerManagedServiceUIStage<S> | undefined {
  const { stage, payload, context } = input
  if (
    input.gateOpen || !stage || !input.validContext || typeof payload !== 'string'
    || Buffer.byteLength(payload) > MAX_MANAGED_SERVICE_UI_REQUEST_BYTES
  ) return undefined
  try {
    const request: unknown = JSON.parse(payload)
    if (!request || typeof request !== 'object' || Array.isArray(request)) return undefined
    const { token, operation } = request as Record<string, unknown>
    return typeof token === 'string' && typeof operation === 'string' && stagedOperations.has(operation)
        && stage.alias(context, token)
      ? stage
      : undefined
  } catch {
    return undefined
  }
}

/** Owner-private aliases and short reads for one reserved plugin transaction. */
export class ManagerManagedServiceUIStage<S extends ManagedServiceUIStageSession> {
  private readonly affected: ReadonlySet<string>
  private readonly projections = new Map<string, Map<string, ManagedServiceUIAlias>>()
  private readonly projecting = new Set<string>()
  private candidates: readonly Capability[] | undefined
  private candidatePlugins: readonly Candidate[] | undefined
  private expected: readonly Capability[] | undefined
  private retirement: Promise<boolean> | undefined
  private queue: Promise<void> = Promise.resolve()
  private queued = 0
  private rollingBack = false
  private rollbackPrepared = false
  private closed = false

  constructor(
    private readonly input: {
      readonly transactionId: string
      readonly affectedPluginIds: readonly string[]
      readonly sessions: readonly S[]
      readonly initial: readonly Capability[]
      readonly lease: Lease
      readonly current: () => boolean
      readonly copyCapabilities: (items: readonly Capability[]) => readonly Capability[]
      readonly allocate: (owner: Capability) => ManagedServiceUIAlias
    },
  ) {
    this.affected = new Set(input.affectedPluginIds)
    if (!this.affected.size || this.affected.size !== input.affectedPluginIds.length) throw this.unavailable()
  }

  private unavailable() {
    return new Error('MANAGED_SERVICE_UI_UNAVAILABLE')
  }

  private current(): boolean {
    return !this.closed && this.input.current() && this.input.lease.isCurrent()
  }

  private async retireAffected(): Promise<void> {
    this.retirement ??= Promise.all(this.input.sessions.flatMap(session => [
      session.startup.retireOwners(this.affected),
      session.observation.retireOwners(this.affected),
      session.webEntry?.retireOwners(this.affected) ?? Promise.resolve(true),
    ])).then(results => results.every(Boolean)).catch(() => false)
    if (!await this.retirement || !this.current()) throw this.unavailable()
  }

  async project(
    mutation: PluginRuntimeMutation,
    rendererId: string,
    allowedOwners: ReadonlyMap<string, string>,
  ): Promise<readonly Capability[]> {
    if (!this.current() || mutation.transactionId !== this.input.transactionId) throw this.unavailable()
    const affected = new Set(mutation.affectedPluginIds)
    if (affected.size !== this.affected.size || [...affected].some(id => !this.affected.has(id))) {
      throw this.unavailable()
    }
    const session = this.input.sessions.find(item => item.context.rendererId === rendererId)
    if (!session || this.projections.has(rendererId) || this.projecting.has(rendererId)) throw this.unavailable()
    const candidates = this.input.copyCapabilities(mutation.managedServiceUICapabilities ?? [])
    const plugins = mutation.candidate.plugins.map(item => ({
      id: item.id,
      enabled: item.enabled,
      moduleGeneration: item.moduleGeneration,
    }))
    if (
      candidates.some(item =>
        !affected.has(item.pluginId)
        || !plugins.some(plugin =>
          plugin.id === item.pluginId && plugin.enabled
          && plugin.moduleGeneration === item.pluginGeneration
        )
        || this.input.initial.some(old => old.token === item.token)
      )
    ) throw this.unavailable()
    if (this.candidates) {
      if (!sameCapabilities(this.candidates, candidates) || !isDeepStrictEqual(this.candidatePlugins, plugins)) {
        throw this.unavailable()
      }
    } else {
      this.candidates = candidates
      this.candidatePlugins = plugins
      const retained = this.input.initial.filter(item =>
        !affected.has(item.pluginId)
        || plugins.some(plugin =>
          plugin.id === item.pluginId && plugin.enabled && plugin.moduleGeneration === item.pluginGeneration
        )
      )
      this.expected = this.input.copyCapabilities([...retained, ...candidates])
    }
    this.projecting.add(rendererId)
    try {
      await this.retireAffected()
      const projected = new Map<string, ManagedServiceUIAlias>()
      for (const owner of this.expected!) {
        if (!affected.has(owner.pluginId) || allowedOwners.get(owner.pluginId) !== owner.pluginGeneration) continue
        const existing = [...session.aliases.values()].find(alias => alias.ownerToken === owner.token)
        // A retained route that was not previously projected does not gain a new renderer grant.
        if (!existing && !candidates.some(candidate => candidate.token === owner.token)) continue
        const alias = existing ?? this.input.allocate(owner)
        projected.set(alias.public.token, alias)
      }
      if (!this.current()) throw this.unavailable()
      this.projections.set(rendererId, projected)
      return [...projected.values()].map(alias => alias.public)
    } finally {
      this.projecting.delete(rendererId)
    }
  }

  alias(context: ManagerRendererChannelContext, token: string): ManagedServiceUIAlias | undefined {
    if (!this.current() || this.rollingBack) return undefined
    const session = this.input.sessions.find(item => item.context.rendererId === context.rendererId)
    if (!session || session.context.signal !== context.signal || context.signal.aborted) return undefined
    return this.projections.get(context.rendererId)?.get(token)
  }

  privateTokens(): readonly string[] {
    return [...this.input.initial, ...(this.candidates ?? [])].map(item => item.token)
  }

  hasSession(context: ManagerRendererChannelContext): boolean {
    return this.current()
      && this.input.sessions.some(session =>
        session.context.rendererId === context.rendererId && session.context.signal === context.signal
      ) && this.projections.has(context.rendererId)
  }

  async run<T>(action: () => Promise<T>): Promise<T> {
    if (!this.current() || this.queued >= 32) throw this.unavailable()
    this.queued++
    const result = this.queue.then(async () => {
      if (!this.current()) throw this.unavailable()
      return await this.input.lease.run(action)
    })
    this.queue = result.then(() => undefined, () => undefined)
    try {
      return await result
    } finally {
      this.queued--
    }
  }

  /** Close candidate subscriptions while their service routes still exist. */
  async prepareRollback(): Promise<boolean> {
    if (!this.current() || this.queued !== 0 || this.projecting.size !== 0 || this.rollingBack) return false
    this.rollingBack = true
    const results = await Promise.all(this.input.sessions.flatMap(session => [
      session.startup.retireOwners(this.affected),
      session.observation.retireOwners(this.affected),
      session.webEntry?.retireOwners(this.affected) ?? Promise.resolve(true),
    ])).catch(() => [false])
    this.rollbackPrepared = results.every(Boolean) && this.current()
    return this.rollbackPrepared
  }

  /** Adopt only the owner-proved candidate or the exact pre-transaction fleet. */
  adopt(current: readonly Capability[], outcome: 'commit' | 'rollback'): boolean {
    if (!this.current() || this.queued !== 0 || this.projecting.size !== 0) return false
    if (this.input.sessions.length === 0) return true
    const rolledBack = outcome === 'rollback'
    if (rolledBack && (!this.rollbackPrepared || !sameCapabilities(this.input.initial, current))) return false
    if (!rolledBack && (!this.expected || !sameCapabilities(this.expected, current))) return false
    if (!rolledBack && this.projections.size !== this.input.sessions.length) return false
    for (const session of this.input.sessions) {
      const projected = this.projections.get(session.context.rendererId)
      const selected = rolledBack ? new Map<string, ManagedServiceUIAlias>() : projected!
      const discarded = new Set<string>()
      if (!rolledBack) {
        for (const [token, alias] of session.aliases) {
          if (this.affected.has(alias.public.pluginId) && !selected.has(token)) {
            session.aliases.delete(token)
            discarded.add(token)
          }
        }
        for (const [token, alias] of selected) session.aliases.set(token, alias)
      } else if (projected) {
        for (const token of projected.keys()) if (!session.aliases.has(token)) discarded.add(token)
      }
      if (session.webEntry && !session.webEntry.discardAliases(discarded)) return false
      session.capabilities = current
    }
    return true
  }

  close(): void {
    this.closed = true
  }
}
