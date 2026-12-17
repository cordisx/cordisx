import { createHash, randomUUID } from 'node:crypto'
import {
  connectExistingTerminalProvider,
  type ExistingTerminalProviderSource,
} from './existing-terminal-provider-rpc.js'
import type { TerminalProviderRequest, TerminalProviderResult } from './terminal-provider.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import { modelProviderDisplays, modelProviderPresentationPluginId } from '../model-provider-display.js'
import { parseModelReasoningCapabilities } from '../model-reasoning-capabilities.js'
import { nativeManagedModelList, type NativeManagedModelListRequest } from './native-managed-model-list.js'

export interface RemotePreparedProvider {
  readonly provider: Readonly<Record<string, unknown>>
  readonly serviceGeneration: string
  /** Absent for older owners; delayed queue dispatch cannot rely on it. */
  readonly serviceFingerprint?: string
  /** Synchronous validity of the same owner epoch and unexpired lease, without catalog refresh. */
  current?(): boolean
  validate(): Promise<boolean>
  dispose(): Promise<void>
}

const TRANSIENT_RPC_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAGAIN', 'ENOBUFS'])

function isTransientTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return (typeof code === 'string' && TRANSIENT_RPC_ERROR_CODES.has(code))
    || error.message === 'plugin management request timed out'
}

/** Host-private broker-command config only; never accepts raw credentials or renderer tables. */
function verifiedProvider(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const allowed = ['name', 'base_url', 'wire_api', 'requires_openai_auth', 'auth']
  if (
    Object.keys(value).some(key => !allowed.includes(key)) || value.wire_api !== 'responses'
    || value.requires_openai_auth !== false || typeof value.base_url !== 'string'
  ) {
    throw new Error('Invalid remote provider configuration')
  }
  const url = new URL(value.base_url)
  if (
    !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash
    || (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  ) {
    throw new Error('Invalid remote provider endpoint')
  }
  const provider = structuredClone(value)
  if (provider.auth !== undefined) {
    const auth = provider.auth as Record<string, unknown>
    if (
      !auth || typeof auth !== 'object' || Array.isArray(auth)
      || Object.keys(auth).some(key => !['command', 'args', 'cwd', 'timeout_ms', 'refresh_interval_ms'].includes(key))
      || ![auth.command, auth.cwd].every(text => typeof text === 'string' && text.length > 0 && !/[\0\r\n]/u.test(text))
      || !Array.isArray(auth.args) || !auth.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))
      || ![auth.timeout_ms, auth.refresh_interval_ms].every(n =>
        Number.isSafeInteger(n) && Number(n) > 0 && Number(n) <= 60_000
      )
    ) {
      throw new Error('Invalid remote provider broker command')
    }
    Object.freeze(auth.args)
    Object.freeze(auth)
  }
  return Object.freeze(provider)
}

/** A consumer of an existing authority, never a service activation or a startup reporter. */
export class RemoteTerminalProviderClient {
  readonly #listeners = new Set<() => void>()
  readonly #leases = new Set<RemotePreparedProvider>()
  readonly #retirements = new Set<Promise<void>>()
  readonly #waiters = new Set<AbortController>()
  readonly #known = new Set<string>()
  #providers: readonly NativeModelProviderCatalogEntry[] = []
  #poll: ReturnType<typeof setInterval>
  #closed = false
  #read: { epoch: number; promise: Promise<void> } | undefined
  #request: Promise<(input: TerminalProviderRequest) => Promise<TerminalProviderResult>>
  #startup: Extract<TerminalProviderResult, { kind: 'list' }>['startup']
  #state: 'pending' | 'available' | 'unavailable' = 'pending'
  #epoch = 0
  #revision = 0
  #suspended = false
  #verifiedOwner: ExistingTerminalProviderSource['expectedOwner']

  constructor(
    private readonly source: ExistingTerminalProviderSource,
    private readonly options: {
      readonly connect?: typeof connectExistingTerminalProvider
      readonly now?: () => number
    } = {},
  ) {
    this.#verifiedOwner = source.expectedOwner
    this.#request = (options.connect ?? connectExistingTerminalProvider)(source)
    void this.refresh().catch(() => undefined)
    this.#poll = setInterval(() => {
      void this.refresh().catch(() => undefined)
    }, 10_000)
    this.#poll.unref()
  }

  get state() {
    return this.#state
  }
  /** Missing legacy startup stays unknown; a list is not an activation readiness acknowledgement. */
  get startup() {
    return this.#startup
  }
  catalog = async () => this.#providers
  owns = (providerId: string) => this.#known.has(providerId)
  matchesOwner = (owner: NonNullable<ExistingTerminalProviderSource['expectedOwner']>) => {
    const pinned = this.#verifiedOwner
    return !this.#closed && !this.#suspended && this.#state === 'available' && !!pinned
      && pinned.pid === owner.pid && pinned.processStartedAt === owner.processStartedAt
      && pinned.generation === owner.generation
  }
  /** A queue must be pinned to an attested owner and current catalog, not a lease ID. */
  queueOwner = (selection: { providerId: string; model: string }) => {
    const pinned = this.#verifiedOwner
    const provider = this.#providers.find(entry => entry.providerId === selection.providerId)
    if (
      this.#closed || this.#suspended || this.#state !== 'available' || !pinned || !provider
      || !provider.models.some(model => model.id === selection.model)
    ) return undefined
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    return {
      id: hash(['cordisx-queue-owner-id-v1', pinned.pid, pinned.processStartedAt]),
      generation: hash(['cordisx-queue-owner-generation-v1', pinned.generation, provider]),
    }
  }
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  refresh(): Promise<void> {
    const epoch = this.#epoch
    if (this.#read?.epoch === epoch) return this.#read.promise
    const previous = JSON.stringify([this.#state, this.#providers, this.#startup])
    const promise = (async () => {
      try {
        if (this.#closed || this.#suspended) throw new Error('Remote provider consumer unavailable')
        const result = await (await this.#request)({ kind: 'list' })
        if (this.#closed || this.#suspended || this.#epoch !== epoch || result.kind !== 'list') {
          throw new Error('Remote catalog unavailable')
        }
        const providers = result.providers.filter(provider => provider.managed)
        const ids = new Set<string>()
        const projection = providers.map(provider => {
          if (
            !provider.providerId || ids.has(provider.providerId) || provider.providerId === 'openai'
            || !Array.isArray(provider.models)
          ) throw new Error('Invalid remote catalog')
          ids.add(provider.providerId)
          const models = new Set<string>()
          const display = modelProviderDisplays([provider.display]).find(display =>
            display.providerId === provider.providerId
          )
          return Object.freeze({
            providerId: provider.providerId,
            // Explicit catalog provenance; this is not a local plugin/service identity.
            pluginId: 'remote-terminal-provider',
            managementOwner: 'remote' as const,
            ...(() => {
              const pluginId = modelProviderPresentationPluginId(provider.presentationPluginId)
              return pluginId === undefined ? {} : { presentationPluginId: pluginId }
            })(),
            title: provider.title,
            ...(display === undefined ? {} : { display }),
            ...(provider.defaultModelId !== undefined
                && provider.models.some(model => model.id === provider.defaultModelId)
              ? { defaultModelId: provider.defaultModelId }
              : {}),
            models: Object.freeze(provider.models.map(model => {
              if (!model.id || models.has(model.id)) throw new Error('Invalid remote model')
              if (model.supportsImageInput !== undefined && typeof model.supportsImageInput !== 'boolean') {
                throw new Error('Invalid remote image capability')
              }
              models.add(model.id)
              const reasoningCapabilities = parseModelReasoningCapabilities(model.reasoningCapabilities)
              return Object.freeze({
                id: model.id,
                label: model.label,
                aliases: Object.freeze([]),
                ...(reasoningCapabilities === undefined ? {} : { reasoningCapabilities }),
                ...(typeof model.supportsFastMode === 'boolean' ? { supportsFastMode: model.supportsFastMode } : {}),
                ...(typeof model.supportsImageInput === 'boolean'
                  ? { supportsImageInput: model.supportsImageInput }
                  : {}),
              })
            })),
          })
        })
        for (const id of ids) this.#known.add(id)
        this.#providers = Object.freeze(projection)
        this.#startup = result.startup
        this.#state = 'available'
      } catch (error) {
        if (this.#epoch === epoch && !this.#suspended) {
          this.#providers = []
          this.#startup = undefined
          this.#state = 'unavailable'
        }
        throw error
      } finally {
        if (this.#epoch === epoch && JSON.stringify([this.#state, this.#providers, this.#startup]) !== previous) {
          this.#revision++
          for (const listener of this.#listeners) {
            try {
              listener()
            } catch {
              /* Subscriber isolation. */
            }
          }
        }
      }
    })().finally(() => {
      if (this.#read?.epoch === epoch) this.#read = undefined
    })
    this.#read = { epoch, promise }
    return promise
  }

  /** Use only a fresh catalog from the pinned owner and reject changes during projection. */
  async recoverModelList(request: NativeManagedModelListRequest): Promise<unknown | undefined> {
    const epoch = this.#epoch
    try {
      await this.refresh()
      if (this.#closed || this.#suspended || this.#epoch !== epoch || this.#state !== 'available') return undefined
      const provider = this.#providers.find(item => item.providerId === request.providerId)
      if (!provider) return undefined
      const revision = this.#revision
      const list = nativeManagedModelList({ owns: id => id === provider.providerId, catalog: async () => [provider] })
      const result = await list(request)
      if (result === undefined) return undefined
      // Each refresh performs the pinned endpoint/scope/generation checks before
      // and after its RPC. Never answer from the sticky known-provider set alone.
      await this.refresh()
      if (
        this.#closed || this.#suspended || this.#epoch !== epoch || this.#state !== 'available'
        || this.#revision !== revision || !this.#providers.some(item => item.providerId === request.providerId)
      ) return undefined
      return result
    } catch {
      return undefined
    }
  }

  /** Retire old leases and in-flight results; no request is replayed to a replacement owner. */
  suspend(): void {
    if (this.#closed) return
    this.#epoch++
    this.#suspended = true
    this.#verifiedOwner = undefined
    this.#providers = []
    this.#startup = undefined
    this.#state = 'unavailable'
    for (const waiter of this.#waiters) waiter.abort()
    for (const lease of this.#leases) {
      const retirement = lease.dispose().finally(() => this.#retirements.delete(retirement))
      this.#retirements.add(retirement)
    }
    for (const listener of this.#listeners) {
      try {
        listener()
      } catch { /* Subscriber isolation. */ }
    }
  }

  async reconnect(expectedOwner: NonNullable<ExistingTerminalProviderSource['expectedOwner']>): Promise<void> {
    if (this.#closed || !this.#suspended) throw new Error('Remote provider consumer is not suspended')
    const epoch = ++this.#epoch
    const request = await (this.options.connect ?? connectExistingTerminalProvider)({ ...this.source, expectedOwner })
    if (this.#closed || this.#epoch !== epoch) throw new Error('Remote provider reconnect superseded')
    this.#request = Promise.resolve(request)
    this.#suspended = false
    try {
      await this.refresh()
      if (this.#closed || this.#epoch !== epoch) throw new Error('Remote provider reconnect superseded')
      this.#verifiedOwner = expectedOwner
    } catch (error) {
      if (this.#epoch === epoch) this.suspend()
      throw error
    }
  }

  async validateSelection(selection: { providerId: string; model: string }): Promise<boolean> {
    try {
      await this.refresh()
      return !this.#closed && this.#providers.some(provider =>
        provider.providerId === selection.providerId
        && provider.models.some(model => model.id === selection.model)
      )
    } catch {
      return false
    }
  }

  async resolveFallbackModel(providerId: string): Promise<string | undefined> {
    try {
      await this.refresh()
      if (this.#closed || this.#suspended || this.#state !== 'available') return undefined
      const provider = this.#providers.find(entry => entry.providerId === providerId)
      if (!provider || provider.models.length === 0) return undefined
      return provider.defaultModelId !== undefined
          && provider.models.some(model => model.id === provider.defaultModelId)
        ? provider.defaultModelId
        : provider.models[0]?.id
    } catch {
      return undefined
    }
  }

  async prepare(
    selection: { providerId: string; model: string },
    signal?: AbortSignal,
  ): Promise<RemotePreparedProvider> {
    const epoch = this.#epoch
    const waiter = new AbortController()
    const waiterId = randomUUID()
    const now = this.options.now ?? Date.now
    let lease: RemotePreparedProvider | undefined
    let prepared: Extract<TerminalProviderResult, { kind: 'prepared' }> | undefined
    const request = await this.#request
    if (this.#closed || this.#suspended || this.#epoch !== epoch) throw new Error('Remote provider unavailable')
    const cancel = () => {
      waiter.abort()
    }
    this.#waiters.add(waiter)
    waiter.signal.addEventListener('abort', () => {
      void request({ kind: 'cancel-wait', waiterId }).catch(() => undefined)
    }, { once: true })
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      if (signal?.aborted || this.#closed || this.#suspended || this.#epoch !== epoch) {
        throw new Error('Remote provider preparation cancelled')
      }
      if (!await this.validateSelection(selection)) throw new Error('Remote selection unavailable')
      waiter.signal.throwIfAborted()
      const result = await request({
        kind: 'prepare',
        providerId: selection.providerId,
        model: selection.model,
        waiterId,
      })
      if (result.kind !== 'prepared') throw new Error('Remote provider preparation unavailable')
      prepared = result
      if (
        result.providerId !== selection.providerId || result.model !== selection.model || !result.leaseId
        || this.#closed || this.#suspended || this.#epoch !== epoch || waiter.signal.aborted || signal?.aborted
      ) throw new Error('Remote provider acknowledgement stale')
      const provider = verifiedProvider(result.provider)
      let expires = now() + 60_000
      let retired = false
      const current = () => !retired && !this.#closed && !this.#suspended && this.#epoch === epoch && expires > now()
      let renewing: Promise<'ok' | 'transient' | 'retired'> | undefined
      const attemptRenew = async (background: boolean): Promise<'ok' | 'transient' | 'retired'> => {
        for (let attempt = 0; attempt < (background ? 1 : 2); attempt++) {
          if (retired || this.#closed || this.#suspended || this.#epoch !== epoch || expires <= now()) {
            return 'retired'
          }
          try {
            // The pinned owner's renew operation checks the current model and
            // service generation itself. A separate catalog RPC here repeats
            // that check and adds an extra round trip on every validation.
            const ack = await request({ kind: 'renew', leaseId: result.leaseId })
            if (
              retired || this.#closed || this.#suspended || this.#epoch !== epoch
              || expires <= now() || ack.kind !== 'renewed'
            ) return 'retired'
            expires = now() + 60_000
            return 'ok'
          } catch (error) {
            if (
              isTransientTransportError(error) && !retired && !this.#closed && !this.#suspended
              && this.#epoch === epoch && expires > now()
            ) {
              if (!background && attempt === 0) continue
              return 'transient'
            }
            return 'retired'
          }
        }
        return 'transient'
      }
      const renew = async (background = false): Promise<boolean> => {
        if (renewing) {
          const outcome = await renewing
          if (outcome === 'ok') return true
          if (outcome === 'retired' || background) return false
          if (renewing) return await renewing === 'ok'
        }
        const pending = attemptRenew(background).then(async outcome => {
          if (outcome === 'retired') await lease!.dispose()
          return outcome
        }).finally(() => {
          if (renewing === pending) renewing = undefined
        })
        renewing = pending
        return await pending === 'ok'
      }
      const timer = setInterval(() => {
        void renew(true)
      }, 10_000)
      timer.unref()
      lease = {
        provider,
        current,
        // The original authority checks its actual service generation on every renew.
        serviceGeneration: `remote-${result.leaseId}`,
        ...(/^[0-9a-f]{64}$/u.test(result.serviceFingerprint ?? '')
          ? { serviceFingerprint: result.serviceFingerprint }
          : {}),
        validate: () => renew(false),
        dispose: async () => {
          if (retired) return
          retired = true
          clearInterval(timer)
          this.#leases.delete(lease!)
          await request({ kind: 'release', leaseId: result.leaseId }).catch(() => undefined)
        },
      }
      this.#leases.add(lease)
      if (!await lease.validate() || waiter.signal.aborted || signal?.aborted) {
        throw new Error('Remote lease unavailable')
      }
      return lease
    } catch (error) {
      if (lease) await lease.dispose()
      else if (prepared) await request({ kind: 'release', leaseId: prepared.leaseId }).catch(() => undefined)
      // Also retires a lease whose prepare response was lost after acquisition.
      await request({ kind: 'cancel-wait', waiterId }).catch(() => undefined)
      throw error
    } finally {
      signal?.removeEventListener('abort', cancel)
      this.#waiters.delete(waiter)
    }
  }

  async close(): Promise<void> {
    this.suspend()
    this.#closed = true
    clearInterval(this.#poll)
    this.#providers = []
    this.#listeners.clear()
    for (const waiter of this.#waiters) waiter.abort()
    await Promise.allSettled([...this.#retirements, ...[...this.#leases].map(lease => lease.dispose())])
  }
}
