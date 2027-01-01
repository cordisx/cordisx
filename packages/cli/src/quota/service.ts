import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { type HomeConfig, loadHomeConfig } from '../config/home-config.js'
import { modelServicesOf } from '../launcher/model-service-projection.js'
import {
  extractCodexRateLimitHistory,
  mergeQuotaHistoryPoints,
  parseOpenCodeUsageCsvHistory,
  QUOTA_HISTORY_MAX_POINTS,
} from './codex-session-history.js'
import {
  findProviderQuotaAdapter,
  parseArkConnectorUsageHistory,
  probeAllModelServiceQuotas,
  probeProviderQuota,
  type ProviderQuotaAdapter,
  resolveArkConnectorSshHost,
  resolveProviderApiKey,
  runArkConnectorJson,
} from './provider-quota-probes.js'
import {
  probeAllRuntimeQuotas,
  probeRuntimeQuotaById,
  type QuotaExecCommandFn,
  type QuotaFetchFn,
  resolveCodexProfileHome,
} from './runtime-quota-probes.js'
import type { QuotaEntry, QuotaHistoryPoint, QuotaRuntimeId, QuotaSnapshot } from './types.js'

const DEFAULT_CACHE_TTL_MS = 60_000
const HISTORY_MAX_POINTS = QUOTA_HISTORY_MAX_POINTS
const HISTORY_MIN_INTERVAL_MS = 5 * 60_000
const BACKFILL_COOLDOWN_MS = 10 * 60_000
const BACKFILL_MIN_POINTS = 12
const BACKFILL_MIN_SPAN_MS = 14 * 86_400_000

export interface QuotaServiceOptions {
  readonly homeDir: string
  readonly userHomeDir?: string
  readonly configPath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetchFn?: QuotaFetchFn
  readonly execCommand?: QuotaExecCommandFn
  readonly cacheTtlMs?: number
  readonly now?: () => Date
  readonly adapters?: readonly ProviderQuotaAdapter[]
  readonly readKeychain?: (service: string) => Promise<string | undefined>
}

interface CacheSlot<T> {
  readonly value: T
  readonly expiresAt: number
}

interface QuotaHistoryFile {
  readonly version: 1
  readonly entries: Record<string, QuotaHistoryPoint[]>
}

interface QuotaSnapshotFile {
  readonly version: 1
  readonly snapshot: QuotaSnapshot
}

function toHistoryPoint(entry: QuotaEntry): QuotaHistoryPoint | undefined {
  const hasWindows = entry.windows.length > 0
  const hasBalance = entry.balance !== undefined && Number.isFinite(entry.balance.amount)
  if (!hasWindows && !hasBalance) return undefined
  return {
    fetchedAt: entry.fetchedAt,
    windows: entry.windows.map(w => ({
      id: w.id,
      label: w.label,
      usedPercent: w.usedPercent,
      ...(w.windowSeconds !== undefined ? { windowSeconds: w.windowSeconds } : {}),
      ...(w.resetAt ? { resetAt: w.resetAt } : {}),
    })),
    ...(hasBalance ? { balanceAmount: entry.balance!.amount } : {}),
  }
}

function historyPointValuesEqual(a: QuotaHistoryPoint, b: QuotaHistoryPoint): boolean {
  if (a.balanceAmount !== b.balanceAmount) return false
  if (a.windows.length !== b.windows.length) return false
  for (let i = 0; i < a.windows.length; i += 1) {
    const wa = a.windows[i]!
    const wb = b.windows[i]!
    if (wa.id !== wb.id || wa.usedPercent !== wb.usedPercent) return false
  }
  return true
}

function deduplicateRuntimeEntries(
  entries: readonly QuotaEntry[],
  ctx: {
    readonly homeDir: string
    readonly userHomeDir: string
    readonly config: HomeConfig | undefined
    readonly env: Readonly<Record<string, string | undefined>>
  },
): { readonly entries: readonly QuotaEntry[]; readonly aliasToCanonical: ReadonlyMap<string, string> } {
  const aliasToCanonical = new Map<string, string>()
  const codexProfiles = ctx.config?.apps.codex?.profiles ?? {}
  const defaultCodexProfile = ctx.config?.apps.codex?.defaultProfile || 'default'

  const getDedupKey = (entry: QuotaEntry): string | undefined => {
    if (entry.kind !== 'runtime-subscription' || !entry.runtime) return undefined
    if (entry.runtime === 'codex') {
      const profileId = entry.profileId ?? 'default'
      const dataMode = codexProfiles[profileId]?.dataMode ?? 'shared'
      const resolvedHome = path.resolve(
        resolveCodexProfileHome(ctx.homeDir, profileId, dataMode, ctx.env, ctx.userHomeDir),
      )
      if (entry.accountLabel?.trim()) {
        return `codex:acct:${entry.accountLabel.trim().toLowerCase()}`
      }
      return `codex:home:${resolvedHome}`
    }
    return undefined
  }

  const buckets = new Map<string, QuotaEntry[]>()
  const order: Array<
    { readonly kind: 'passthrough'; readonly entry: QuotaEntry } | {
      readonly kind: 'bucket'
      readonly key: string
    }
  > = []

  for (const entry of entries) {
    const key = getDedupKey(entry)
    if (!key) {
      order.push({ kind: 'passthrough', entry })
      continue
    }
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = []
      buckets.set(key, bucket)
      order.push({ kind: 'bucket', key })
    }
    bucket.push(entry)
  }

  const result: QuotaEntry[] = []
  for (const item of order) {
    if (item.kind === 'passthrough') {
      result.push(item.entry)
      continue
    }
    const bucket = buckets.get(item.key)!
    if (bucket.length === 1) {
      result.push(bucket[0]!)
      continue
    }
    const preferred = bucket.find(e => e.profileId === 'default')
      ?? bucket.find(e => e.profileId === defaultCodexProfile)
      ?? bucket[0]!
    const aliasProfileIds = bucket
      .filter(e => e.id !== preferred.id && e.profileId)
      .map(e => e.profileId!)
    for (const e of bucket) {
      if (e.id !== preferred.id) {
        aliasToCanonical.set(e.id, preferred.id)
      }
    }
    result.push({
      ...preferred,
      ...(aliasProfileIds.length > 0 ? { aliasProfileIds } : {}),
    })
  }
  return { entries: result, aliasToCanonical }
}

export class QuotaService {
  readonly #homeDir: string
  readonly #userHomeDir: string | undefined
  readonly #configPath: string
  readonly #historyPath: string
  readonly #snapshotPath: string
  readonly #env: Readonly<Record<string, string | undefined>>
  readonly #fetchFn: QuotaFetchFn
  readonly #execCommand: QuotaExecCommandFn | undefined
  readonly #cacheTtlMs: number
  readonly #now: () => Date
  readonly #adapters: readonly ProviderQuotaAdapter[] | undefined
  readonly #readKeychain: ((service: string) => Promise<string | undefined>) | undefined

  #snapshotCache: CacheSlot<QuotaSnapshot> | undefined
  #snapshotLoadedFromDisk = false
  #snapshotWriteChain: Promise<void> = Promise.resolve()
  #snapshotInflight: Promise<QuotaSnapshot> | undefined
  #runtimeInflight = new Map<QuotaRuntimeId, Promise<QuotaSnapshot>>()
  #providerCaches = new Map<string, CacheSlot<QuotaEntry>>()
  #providerInflight = new Map<string, Promise<QuotaEntry>>()
  #aliasToCanonical = new Map<string, string>()
  #historyCache: Record<string, QuotaHistoryPoint[]> | undefined
  #historyWriteChain: Promise<void> = Promise.resolve()
  #backfillTimestamps = new Map<string, number>()

  constructor(options: QuotaServiceOptions) {
    this.#homeDir = path.resolve(options.homeDir)
    this.#userHomeDir = options.userHomeDir
    this.#configPath = path.resolve(options.configPath ?? path.join(this.#homeDir, 'config.json'))
    this.#historyPath = path.join(this.#homeDir, 'cache', 'quota-history.json')
    this.#snapshotPath = path.join(this.#homeDir, 'cache', 'quota-snapshot.json')
    this.#env = options.env ?? process.env
    this.#fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
    this.#execCommand = options.execCommand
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
    this.#snapshotLoadedFromDisk = true
    this.#providerCaches.clear()
  }

  async loadConfigSafe(): Promise<HomeConfig | undefined> {
    try {
      return await loadHomeConfig(this.#configPath)
    } catch {
      return undefined
    }
  }

  #startSnapshotRefresh(): Promise<QuotaSnapshot> {
    if (this.#snapshotInflight) return this.#snapshotInflight
    const task = this.#computeSnapshot().finally(() => {
      if (this.#snapshotInflight === task) this.#snapshotInflight = undefined
    })
    this.#snapshotInflight = task
    return task
  }

  async #loadPersistedSnapshot(): Promise<QuotaSnapshot | undefined> {
    try {
      const raw = await readFile(this.#snapshotPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<QuotaSnapshotFile>
      if (
        parsed
        && typeof parsed === 'object'
        && parsed.version === 1
        && parsed.snapshot
        && typeof parsed.snapshot === 'object'
        && Array.isArray(parsed.snapshot.entries)
        && typeof parsed.snapshot.fetchedAt === 'string'
      ) {
        return parsed.snapshot
      }
    } catch {
      // Missing or corrupted snapshot cache starts empty.
    }
    return undefined
  }

  async #persistSnapshot(snapshot: QuotaSnapshot): Promise<void> {
    this.#snapshotWriteChain = this.#snapshotWriteChain.then(async () => {
      try {
        await mkdir(path.dirname(this.#snapshotPath), { recursive: true })
        const tmpPath = `${this.#snapshotPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
        const payload: QuotaSnapshotFile = { version: 1, snapshot }
        await writeFile(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
        await rename(tmpPath, this.#snapshotPath)
      } catch {
        // Snapshot persistence is best-effort and must not break quota reads.
      }
    })
    await this.#snapshotWriteChain
  }

  async getSnapshot(
    options: { readonly forceRefresh?: boolean; readonly allowStale?: boolean } = {},
  ): Promise<QuotaSnapshot> {
    const force = options.forceRefresh === true
    const nowMs = this.#now().getTime()
    if (!force && this.#snapshotCache && this.#snapshotCache.expiresAt > nowMs) {
      return { ...this.#snapshotCache.value, cached: true }
    }
    if (!force && options.allowStale === true) {
      if (!this.#snapshotCache && !this.#snapshotLoadedFromDisk) {
        this.#snapshotLoadedFromDisk = true
        const disk = await this.#loadPersistedSnapshot()
        if (disk && !this.#snapshotCache) {
          this.#snapshotCache = { value: disk, expiresAt: 0 }
        }
      }
      if (this.#snapshotCache) {
        void this.#startSnapshotRefresh().catch(() => undefined)
        return { ...this.#snapshotCache.value, cached: true, stale: true }
      }
    }
    if (this.#snapshotInflight) {
      return await this.#snapshotInflight
    }
    const task = this.#computeSnapshot().finally(() => {
      if (this.#snapshotInflight === task) this.#snapshotInflight = undefined
    })
    this.#snapshotInflight = task
    return await task
  }

  async refreshRuntimeQuota(runtime: QuotaRuntimeId): Promise<QuotaSnapshot> {
    const existing = this.#runtimeInflight.get(runtime)
    if (existing) return await existing
    const task = this.#computeRuntimeRefresh(runtime).finally(() => {
      if (this.#runtimeInflight.get(runtime) === task) {
        this.#runtimeInflight.delete(runtime)
      }
    })
    this.#runtimeInflight.set(runtime, task)
    return await task
  }

  async #computeRuntimeRefresh(runtime: QuotaRuntimeId): Promise<QuotaSnapshot> {
    const config = await this.loadConfigSafe()
    const rawEntries = await probeRuntimeQuotaById({
      homeDir: this.#homeDir,
      ...(this.#userHomeDir ? { userHomeDir: this.#userHomeDir } : {}),
      config,
      env: this.#env,
      fetchFn: this.#fetchFn,
      now: this.#now,
      ...(this.#readKeychain ? { readKeychain: this.#readKeychain } : {}),
      ...(this.#execCommand ? { execCommand: this.#execCommand } : {}),
    }, runtime)
    const { entries: refreshedEntries, aliasToCanonical } = deduplicateRuntimeEntries(rawEntries, {
      homeDir: this.#homeDir,
      userHomeDir: this.#userHomeDir ?? os.homedir(),
      config,
      env: this.#env,
    })

    const prefix = `runtime:${runtime}:`
    for (const key of [...this.#aliasToCanonical.keys()]) {
      if (key.startsWith(prefix)) this.#aliasToCanonical.delete(key)
    }
    for (const [alias, canonical] of aliasToCanonical.entries()) {
      this.#aliasToCanonical.set(alias, canonical)
    }

    if (!this.#snapshotCache && !this.#snapshotLoadedFromDisk) {
      this.#snapshotLoadedFromDisk = true
      const disk = await this.#loadPersistedSnapshot()
      if (disk && !this.#snapshotCache) {
        this.#snapshotCache = { value: disk, expiresAt: 0 }
      }
    }

    const baseEntries = this.#snapshotCache?.value.entries ?? []
    const nextEntries: QuotaEntry[] = []
    let inserted = false
    for (const entry of baseEntries) {
      if (entry.kind === 'runtime-subscription' && entry.runtime === runtime) {
        if (!inserted) {
          nextEntries.push(...refreshedEntries)
          inserted = true
        }
        continue
      }
      nextEntries.push(entry)
    }
    if (!inserted) {
      nextEntries.unshift(...refreshedEntries)
    }

    const nowMs = this.#now().getTime()
    const fetchedAt = this.#now().toISOString()
    const mergedSnapshot: QuotaSnapshot = {
      entries: nextEntries,
      fetchedAt,
      cached: false,
    }
    const existingExpiresAt = this.#snapshotCache?.expiresAt ?? 0
    this.#snapshotLoadedFromDisk = true
    this.#snapshotCache = {
      value: mergedSnapshot,
      expiresAt: existingExpiresAt > nowMs ? existingExpiresAt : 0,
    }
    await Promise.all([
      this.#recordHistory(refreshedEntries),
      this.#persistSnapshot(mergedSnapshot),
    ])
    return mergedSnapshot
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

  async getHistory(entryId: string): Promise<readonly QuotaHistoryPoint[]> {
    const data = await this.#loadHistory()
    const canonicalId = this.#aliasToCanonical.get(entryId) ?? entryId
    const existing = data[canonicalId] ?? data[entryId] ?? []
    const nowMs = this.#now().getTime()
    const lastBackfill = this.#backfillTimestamps.get(canonicalId) ?? 0
    const firstMs = existing.length > 0 ? Date.parse(existing[0]!.fetchedAt) : NaN
    const lastMs = existing.length > 0 ? Date.parse(existing.at(-1)!.fetchedAt) : NaN
    const spanMs = Number.isFinite(firstMs) && Number.isFinite(lastMs) ? lastMs - firstMs : 0
    const missingCycleMeta = canonicalId.startsWith('runtime:codex:')
      && existing.length > 0
      && existing.every(p => p.windows.every(w => !w.resetAt))
    const needsBackfill = existing.length < BACKFILL_MIN_POINTS
      || (canonicalId.startsWith('runtime:codex:') && spanMs < BACKFILL_MIN_SPAN_MS)
      || missingCycleMeta
      || nowMs - lastBackfill >= BACKFILL_COOLDOWN_MS

    if (needsBackfill) {
      if (canonicalId.startsWith('runtime:codex:')) {
        this.#backfillTimestamps.set(canonicalId, nowMs)
        const profileId = canonicalId.slice('runtime:codex:'.length) || 'default'
        const config = await this.loadConfigSafe()
        const dataMode = config?.apps.codex?.profiles[profileId]?.dataMode ?? 'shared'
        const codexHome = resolveCodexProfileHome(
          this.#homeDir,
          profileId,
          dataMode,
          this.#env,
          this.#userHomeDir ?? os.homedir(),
        )
        const backfilled = await extractCodexRateLimitHistory(codexHome).catch(() => [])
        if (backfilled.length > 0) {
          const merged = mergeQuotaHistoryPoints(existing, backfilled)
          await this.#replaceHistoryEntry(canonicalId, merged)
          return merged
        }
      } else if (canonicalId === 'provider:opencode-go') {
        this.#backfillTimestamps.set(canonicalId, nowMs)
        const config = await this.loadConfigSafe()
        const provider = config
          ? modelServicesOf(config.providers).find(item => item.id === 'opencode-go')
          : undefined
        const key = provider ? resolveProviderApiKey(config, provider.apiKeyEnv, this.#env) : undefined
        if (key && key.startsWith('oc_sk_')) {
          const backfilled = await this.#fetchOpenCodeHistory(key)
          if (backfilled.length > 0) {
            const merged = mergeQuotaHistoryPoints(existing, backfilled)
            await this.#replaceHistoryEntry(canonicalId, merged)
            return merged
          }
        }
      } else if (canonicalId.startsWith('provider:')) {
        const providerId = canonicalId.slice('provider:'.length)
        const config = await this.loadConfigSafe()
        const provider = config
          ? modelServicesOf(config.providers).find(item => item.id === providerId)
          : undefined
        const adapter = provider ? findProviderQuotaAdapter(provider, this.#adapters) : undefined
        if (adapter?.key === 'ark-connector') {
          this.#backfillTimestamps.set(canonicalId, nowMs)
          const sshHost = resolveArkConnectorSshHost(config, this.#env)
          const backfilled = await this.#fetchArkConnectorHistory(sshHost)
          if (backfilled.length > 0) {
            const merged = mergeQuotaHistoryPoints(existing, backfilled)
            await this.#replaceHistoryEntry(canonicalId, merged)
            return merged
          }
        }
      }
    }
    return existing
  }

  async #fetchArkConnectorHistory(sshHost: string | undefined): Promise<readonly QuotaHistoryPoint[]> {
    const end = this.#now()
    const start = new Date(end.getTime() - 29 * 86_400_000)
    const fmt = (date: Date) => date.toISOString().slice(0, 10)
    const ranged = await runArkConnectorJson(
      ['usage', 'history', '--start', fmt(start), '--end', fmt(end), '--json'],
      { sshHost, execCommand: this.#execCommand },
    )
    if (ranged.ok) {
      const parsed = parseArkConnectorUsageHistory(ranged.data)
      if (parsed.length > 0) return parsed
    }
    const fallback = await runArkConnectorJson(
      ['usage', 'history', '--json'],
      { sshHost, execCommand: this.#execCommand },
    )
    return fallback.ok ? parseArkConnectorUsageHistory(fallback.data) : []
  }

  async #fetchOpenCodeHistory(apiKey: string): Promise<readonly QuotaHistoryPoint[]> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    timer.unref?.()
    try {
      const res = await this.#fetchFn('https://opencode.ai/console/api/v2/usage/export?range=7d', {
        method: 'GET',
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: 'text/csv,text/plain,*/*',
        },
        signal: controller.signal,
      })
      if (!res.ok) return []
      const text = await res.text()
      return parseOpenCodeUsageCsvHistory(text)
    } catch {
      return []
    } finally {
      clearTimeout(timer)
    }
  }

  async #replaceHistoryEntry(entryId: string, points: QuotaHistoryPoint[]): Promise<void> {
    this.#historyWriteChain = this.#historyWriteChain.then(async () => {
      const history = await this.#loadHistory()
      history[entryId] = points.slice(-HISTORY_MAX_POINTS)
      await this.#persistHistory(history)
    })
    await this.#historyWriteChain
  }

  async #persistHistory(history: Record<string, QuotaHistoryPoint[]>): Promise<void> {
    try {
      await mkdir(path.dirname(this.#historyPath), { recursive: true })
      const tmpPath = `${this.#historyPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
      const payload: QuotaHistoryFile = { version: 1, entries: history }
      await writeFile(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
      await rename(tmpPath, this.#historyPath)
    } catch {
      // History persistence is best-effort and must not break quota reads.
    }
  }

  async #loadHistory(): Promise<Record<string, QuotaHistoryPoint[]>> {
    if (this.#historyCache) return this.#historyCache
    try {
      const raw = await readFile(this.#historyPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<QuotaHistoryFile>
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        const sanitized: Record<string, QuotaHistoryPoint[]> = {}
        for (const [id, list] of Object.entries(parsed.entries)) {
          if (Array.isArray(list)) {
            sanitized[id] = list.slice(-HISTORY_MAX_POINTS)
          }
        }
        this.#historyCache = sanitized
        return sanitized
      }
    } catch {
      // Missing or corrupted history file starts empty.
    }
    this.#historyCache = {}
    return this.#historyCache
  }

  async #recordHistory(entries: readonly QuotaEntry[]): Promise<void> {
    this.#historyWriteChain = this.#historyWriteChain.then(async () => {
      const history = await this.#loadHistory()
      let dirty = false
      for (const entry of entries) {
        const point = toHistoryPoint(entry)
        if (!point) continue
        const pointMs = Date.parse(point.fetchedAt)
        if (!Number.isFinite(pointMs)) continue
        const existing = history[entry.id] ?? []
        const last = existing.at(-1)
        if (last) {
          const lastMs = Date.parse(last.fetchedAt)
          if (
            Number.isFinite(lastMs)
            && pointMs - lastMs < HISTORY_MIN_INTERVAL_MS
            && historyPointValuesEqual(last, point)
          ) {
            continue
          }
        }
        const next = [...existing, point].slice(-HISTORY_MAX_POINTS)
        history[entry.id] = next
        dirty = true
      }
      if (!dirty) return
      await this.#persistHistory(history)
    })
    await this.#historyWriteChain
  }

  async #computeSnapshot(): Promise<QuotaSnapshot> {
    const config = await this.loadConfigSafe()
    const [runtimeEntriesRaw, providerEntries] = await Promise.all([
      probeAllRuntimeQuotas({
        homeDir: this.#homeDir,
        ...(this.#userHomeDir ? { userHomeDir: this.#userHomeDir } : {}),
        config,
        env: this.#env,
        fetchFn: this.#fetchFn,
        now: this.#now,
        ...(this.#readKeychain ? { readKeychain: this.#readKeychain } : {}),
        ...(this.#execCommand ? { execCommand: this.#execCommand } : {}),
      }),
      probeAllModelServiceQuotas({
        config,
        env: this.#env,
        fetchFn: this.#fetchFn,
        ...(this.#execCommand ? { execCommand: this.#execCommand } : {}),
        now: this.#now,
        ...(this.#adapters ? { adapters: this.#adapters } : {}),
      }),
    ])
    const { entries: runtimeEntries, aliasToCanonical } = deduplicateRuntimeEntries(runtimeEntriesRaw, {
      homeDir: this.#homeDir,
      userHomeDir: this.#userHomeDir ?? os.homedir(),
      config,
      env: this.#env,
    })
    this.#aliasToCanonical = new Map(aliasToCanonical)
    const fetchedAt = this.#now().toISOString()
    const snapshot: QuotaSnapshot = {
      entries: [...runtimeEntries, ...providerEntries],
      fetchedAt,
      cached: false,
    }
    const expiresAt = this.#now().getTime() + this.#cacheTtlMs
    this.#snapshotLoadedFromDisk = true
    this.#snapshotCache = { value: snapshot, expiresAt }
    for (const entry of providerEntries) {
      if (entry.providerId) {
        this.#providerCaches.set(entry.providerId, { value: entry, expiresAt })
      }
    }
    await Promise.all([
      this.#recordHistory(snapshot.entries),
      this.#persistSnapshot(snapshot),
    ])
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
      ...(this.#execCommand ? { execCommand: this.#execCommand } : {}),
      now: this.#now,
      ...(this.#adapters ? { adapters: this.#adapters } : {}),
    })
    this.#providerCaches.set(providerId, {
      value: entry,
      expiresAt: this.#now().getTime() + this.#cacheTtlMs,
    })
    await this.#recordHistory([entry])
    return entry
  }
}
