import path from 'node:path'
import { type HomeConfig, loadHomeConfig } from '../config/home-config.js'
import { modelServicesOf } from '../launcher/model-service-projection.js'
import { probeAllModelServiceQuotas, probeProviderQuota, type ProviderQuotaAdapter } from './provider-quota-probes.js'
import { probeAllRuntimeQuotas, type QuotaFetchFn } from './runtime-quota-probes.js'
import type { QuotaEntry, QuotaSnapshot } from './types.js'

const DEFAULT_CACHE_TTL_MS = 60_000

export interface QuotaServiceOptions {
  readonly homeDir: string
  readonly userHomeDir?: string
  readonly configPath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetchFn?: QuotaFetchFn
  readonly cacheTtlMs?: number
  readonly now?: () => Date
  readonly adapters?: readonly ProviderQuotaAdapter[]
  readonly readKeychain?: (service: string) => Promise<string | undefined>
}

interface CacheSlot<T> {
  readonly value: T
  readonly expiresAt: number
}

export class QuotaService {
  readonly #homeDir: string
  readonly #userHomeDir: string | undefined
  readonly #configPath: string
  readonly #env: Readonly<Record<string, string | undefined>>
  readonly #fetchFn: QuotaFetchFn
  readonly #cacheTtlMs: number
  readonly #now: () => Date
  readonly #adapters: readonly ProviderQuotaAdapter[] | undefined
  readonly #readKeychain: ((service: string) => Promise<string | undefined>) | undefined

  #snapshotCache: CacheSlot<QuotaSnapshot> | undefined
  #snapshotInflight: Promise<QuotaSnapshot> | undefined
  #providerCaches = new Map<string, CacheSlot<QuotaEntry>>()
  #providerInflight = new Map<string, Promise<QuotaEntry>>()

  constructor(options: QuotaServiceOptions) {
    this.#homeDir = path.resolve(options.homeDir)
    this.#userHomeDir = options.userHomeDir
    this.#configPath = path.resolve(options.configPath ?? path.join(this.#homeDir, 'config.json'))
    this.#env = options.env ?? process.env
    this.#fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.#now = options.now ?? (() => new Date())
    this.#adapters = options.adapters
    this.#readKeychain = options.readKeychain
  }

  get configPath(): string {
    return this.#configPath
  }

  get homeDir(): string {
    return this.#homeDir
  }

  invalidate(): void {
    this.#snapshotCache = undefined
    this.#providerCaches.clear()
  }

  async loadConfigSafe(): Promise<HomeConfig | undefined> {
    try {
      return await loadHomeConfig(this.#configPath)
    } catch {
      return undefined
    }
  }

  async getSnapshot(options: { readonly forceRefresh?: boolean } = {}): Promise<QuotaSnapshot> {
    const force = options.forceRefresh === true
    const nowMs = this.#now().getTime()
    if (!force && this.#snapshotCache && this.#snapshotCache.expiresAt > nowMs) {
      return { ...this.#snapshotCache.value, cached: true }
    }
    if (!force && this.#snapshotInflight) {
      return await this.#snapshotInflight
    }
    const task = this.#computeSnapshot().finally(() => {
      if (this.#snapshotInflight === task) this.#snapshotInflight = undefined
    })
    this.#snapshotInflight = task
    return await task
  }

  async getProviderQuota(
    providerId: string,
    options: { readonly forceRefresh?: boolean } = {},
  ): Promise<QuotaEntry> {
    const force = options.forceRefresh === true
    const nowMs = this.#now().getTime()
    if (!force) {
      const cached = this.#providerCaches.get(providerId)
      if (cached && cached.expiresAt > nowMs) return cached.value
      const inflight = this.#providerInflight.get(providerId)
      if (inflight) return await inflight
    }
    const task = this.#computeProviderQuota(providerId).finally(() => {
      if (this.#providerInflight.get(providerId) === task) {
        this.#providerInflight.delete(providerId)
      }
    })
    this.#providerInflight.set(providerId, task)
    return await task
  }

  async #computeSnapshot(): Promise<QuotaSnapshot> {
    const config = await this.loadConfigSafe()
    const [runtimeEntries, providerEntries] = await Promise.all([
      probeAllRuntimeQuotas({
        homeDir: this.#homeDir,
        ...(this.#userHomeDir ? { userHomeDir: this.#userHomeDir } : {}),
        config,
        env: this.#env,
        fetchFn: this.#fetchFn,
        now: this.#now,
        ...(this.#readKeychain ? { readKeychain: this.#readKeychain } : {}),
      }),
      probeAllModelServiceQuotas({
        config,
        env: this.#env,
        fetchFn: this.#fetchFn,
        now: this.#now,
        ...(this.#adapters ? { adapters: this.#adapters } : {}),
      }),
    ])
    const fetchedAt = this.#now().toISOString()
    const snapshot: QuotaSnapshot = {
      entries: [...runtimeEntries, ...providerEntries],
      fetchedAt,
      cached: false,
    }
    const expiresAt = this.#now().getTime() + this.#cacheTtlMs
    this.#snapshotCache = { value: snapshot, expiresAt }
    for (const entry of providerEntries) {
      if (entry.providerId) {
        this.#providerCaches.set(entry.providerId, { value: entry, expiresAt })
      }
    }
    return snapshot
  }

  async #computeProviderQuota(providerId: string): Promise<QuotaEntry> {
    const config = await this.loadConfigSafe()
    const services = config ? modelServicesOf(config.providers) : []
    const matched = services.find(item => item.id === providerId)
    if (!matched) {
      return {
        id: `provider:${providerId}`,
        kind: 'model-service',
        providerId,
        displayName: providerId,
        status: 'unsupported',
        windows: [],
        fetchedAt: this.#now().toISOString(),
        source: 'config',
        errorMessage: 'Provider not found in model-service config',
      }
    }
    const entry = await probeProviderQuota({
      provider: matched,
      config,
      env: this.#env,
      fetchFn: this.#fetchFn,
      now: this.#now,
      ...(this.#adapters ? { adapters: this.#adapters } : {}),
    })
    this.#providerCaches.set(providerId, {
      value: entry,
      expiresAt: this.#now().getTime() + this.#cacheTtlMs,
    })
    return entry
  }
}
