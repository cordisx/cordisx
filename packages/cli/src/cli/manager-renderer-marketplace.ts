import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fetchMarketplaceFeed, normalizeMarketplaceRequestUrl } from '../launcher/marketplace.js'
import type { TrustedMarketplaceAuthority } from '../management/catalog.js'
import type { PluginManagementService } from '../management/service.js'
import type { ManagerRendererChannel, ManagerRendererChannelContext } from './manager-renderer-sessions.js'

const MAX_FEED_BYTES = 2 * 1024 * 1024
const DEFAULT_REVALIDATE_AFTER_MS = 15_000
const DEFAULT_FETCH_TIMEOUT_MS = 5_000
const SAFE_PROFILE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u

interface CachedMarketplaceFeedEntry {
  readonly text: string
  readonly updatedAt: number
}

async function readDiskFeedCache(
  homeDir: string,
  profileId: string,
): Promise<Map<string, CachedMarketplaceFeedEntry>> {
  const entries = new Map<string, CachedMarketplaceFeedEntry>()
  if (!SAFE_PROFILE_ID.test(profileId)) return entries
  const cachePath = path.join(homeDir, 'state', 'marketplace-feed-cache', `${profileId}.v1.json`)
  const certifiedPath = path.join(homeDir, 'state', 'marketplace-certified', `${profileId}.v1.json`)
  const [rawCache, rawCertified] = await Promise.all([
    readFile(cachePath, 'utf8').catch(() => undefined),
    readFile(certifiedPath, 'utf8').catch(() => undefined),
  ])
  if (rawCertified !== undefined) {
    try {
      const parsed = JSON.parse(rawCertified) as { readonly sources?: Record<string, unknown> }
      for (const [sourceUrl, item] of Object.entries(parsed.sources ?? {})) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const feedText = (item as { readonly feedText?: unknown }).feedText
        if (typeof feedText !== 'string' || Buffer.byteLength(feedText) > MAX_FEED_BYTES) continue
        const normalized = normalizeMarketplaceRequestUrl(sourceUrl).href
        entries.set(normalized, { text: feedText, updatedAt: 0 })
      }
    } catch { /* ignore unreadable certified seed */ }
  }
  if (rawCache !== undefined) {
    try {
      const parsed = JSON.parse(rawCache) as { readonly feeds?: Record<string, unknown> }
      for (const [sourceUrl, item] of Object.entries(parsed.feeds ?? {})) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const record = item as { readonly text?: unknown; readonly updatedAt?: unknown }
        if (typeof record.text !== 'string' || Buffer.byteLength(record.text) > MAX_FEED_BYTES) continue
        const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
          ? record.updatedAt
          : 0
        const normalized = normalizeMarketplaceRequestUrl(sourceUrl).href
        entries.set(normalized, { text: record.text, updatedAt })
      }
    } catch { /* ignore corrupt cache file */ }
  }
  return entries
}

async function writeDiskFeedCache(
  homeDir: string,
  profileId: string,
  cache: ReadonlyMap<string, CachedMarketplaceFeedEntry>,
): Promise<void> {
  if (!SAFE_PROFILE_ID.test(profileId)) return
  const dir = path.join(homeDir, 'state', 'marketplace-feed-cache')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(dir, 0o700).catch(() => undefined)
  const feeds: Record<string, CachedMarketplaceFeedEntry> = Object.create(null)
  for (const [url, entry] of [...cache.entries()].slice(-32)) {
    feeds[url] = { text: entry.text, updatedAt: entry.updatedAt }
  }
  const target = path.join(dir, `${profileId}.v1.json`)
  const temp = path.join(dir, `.${profileId}.v1.json.${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(temp, `${JSON.stringify({ version: 1, feeds })}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, target)
    if (process.platform !== 'win32') await chmod(target, 0o600).catch(() => undefined)
  } catch {
    await unlink(temp).catch(() => undefined)
  }
}

/** Read configured feeds through the owner without granting arbitrary network access to a page. */
export function createManagerRendererMarketplaceChannel(input: {
  readonly homeDir?: string
  readonly profileId: string
  readonly generation: string
  readonly service: Pick<PluginManagementService, 'query'>
  readonly isCurrent: (context: ManagerRendererChannelContext) => boolean
  readonly fetchFeed?: typeof fetchMarketplaceFeed
  readonly trustedAuthority?: TrustedMarketplaceAuthority
  readonly now?: () => number
  readonly revalidateAfterMs?: number
  readonly fetchTimeoutMs?: number
}): ManagerRendererChannel {
  const seen = new WeakMap<AbortSignal, Set<string>>()
  const active = new WeakMap<AbortSignal, number>()
  const now = input.now ?? Date.now
  const revalidateAfterMs = input.revalidateAfterMs ?? DEFAULT_REVALIDATE_AFTER_MS
  const fetchTimeoutMs = input.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const fetcher = input.fetchFeed ?? fetchMarketplaceFeed
  const useCache = input.homeDir !== undefined && SAFE_PROFILE_ID.test(input.profileId)
  let memoryCache: Map<string, CachedMarketplaceFeedEntry> | undefined
  let diskHydration: Promise<Map<string, CachedMarketplaceFeedEntry>> | undefined
  const revalidating = new Set<string>()
  const ensureCache = async (): Promise<Map<string, CachedMarketplaceFeedEntry> | undefined> => {
    if (!useCache || input.homeDir === undefined) return undefined
    if (memoryCache !== undefined) return memoryCache
    diskHydration ??= readDiskFeedCache(input.homeDir, input.profileId).then(loaded => {
      memoryCache = loaded
      return loaded
    })
    return await diskHydration
  }
  const current = (context: ManagerRendererChannelContext) => {
    try {
      return !context.signal.aborted && context.profileId === input.profileId
        && context.ownerGeneration === input.generation && input.isCurrent(context)
    } catch {
      return false
    }
  }
  const trustedFeedText = (url: string): string | undefined => {
    const entry = input.trustedAuthority?.enabledFeedTexts().find(item => item.root === url)
    return entry !== undefined && Buffer.byteLength(entry.feedText) <= MAX_FEED_BYTES ? entry.feedText : undefined
  }
  const authorizedSource = async (
    url: string,
  ): Promise<{ readonly enabled: boolean; readonly trusted?: boolean } | undefined> => {
    const snapshot = await input.service.query()
    return snapshot.sources.find(source => {
      try {
        return source.enabled && normalizeMarketplaceRequestUrl(source.url).href === url
      } catch {
        return false
      }
    })
  }
  const storeCachedFeed = async (url: string, text: string): Promise<void> => {
    const cache = await ensureCache()
    if (cache === undefined || input.homeDir === undefined) return
    cache.delete(url)
    cache.set(url, { text, updatedAt: now() })
    await writeDiskFeedCache(input.homeDir, input.profileId, cache)
  }
  const revalidateInBackground = (url: string, trusted: boolean): void => {
    if (!useCache || revalidating.has(url)) return
    revalidating.add(url)
    void (async () => {
      try {
        if (trusted && input.trustedAuthority !== undefined) {
          await input.trustedAuthority.refresh().catch(() => undefined)
          const verified = trustedFeedText(url)
          if (verified !== undefined && await authorizedSource(url) !== undefined) {
            await storeCachedFeed(url, verified)
            return
          }
        }
        const result = await fetcher(url, AbortSignal.timeout(fetchTimeoutMs))
        if (
          result.status >= 200 && result.status < 300
          && typeof result.text === 'string' && Buffer.byteLength(result.text) <= MAX_FEED_BYTES
          && await authorizedSource(url) !== undefined
        ) {
          await storeCachedFeed(url, result.text)
        }
      } catch {
        /* retain last known good cached feed on background timeout/error */
      } finally {
        revalidating.delete(url)
      }
    })()
  }
  return {
    prepare(payload, context) {
      if (!current(context) || typeof payload !== 'string' || Buffer.byteLength(payload) > 4096) {
        throw new Error('MARKETPLACE_UNAVAILABLE')
      }
      const value: unknown = JSON.parse(payload)
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('MARKETPLACE_INVALID')
      const item = value as Record<string, unknown>
      if (
        Object.keys(item).length !== 2 || Object.keys(item).some(key => !['requestId', 'url'].includes(key))
        || typeof item.requestId !== 'string' || !/^[A-Za-z0-9-]{1,96}$/u.test(item.requestId)
        || typeof item.url !== 'string' || item.url.length === 0 || item.url.length > 2048
      ) throw new Error('MARKETPLACE_INVALID')
      const requestId = item.requestId
      const url = normalizeMarketplaceRequestUrl(item.url).href
      return {
        mode: 'read',
        dispatch: async () => {
          const requests = seen.get(context.signal) ?? new Set<string>()
          if (!current(context) || requests.has(requestId) || requests.size >= 4096) {
            throw new Error('MARKETPLACE_UNAVAILABLE')
          }
          requests.add(requestId)
          seen.set(context.signal, requests)
          if ((active.get(context.signal) ?? 0) >= 4) {
            return { requestId, ok: false, error: 'Marketplace feed is unavailable.' }
          }
          active.set(context.signal, (active.get(context.signal) ?? 0) + 1)
          try {
            const source = await authorizedSource(url)
            if (source === undefined || !current(context)) throw new Error('MARKETPLACE_UNAVAILABLE')
            const trusted = source.trusted === true && input.trustedAuthority !== undefined
            const cache = await ensureCache()
            const cached = cache?.get(url)
            const currentVerified = trusted ? trustedFeedText(url) : undefined
            if (cached !== undefined) {
              if (!current(context) || await authorizedSource(url) === undefined || !current(context)) {
                throw new Error('MARKETPLACE_UNAVAILABLE')
              }
              if (now() - cached.updatedAt >= revalidateAfterMs) {
                revalidateInBackground(url, trusted)
              }
              return { requestId, ok: true, status: 200, text: currentVerified ?? cached.text }
            }
            if (trusted && input.trustedAuthority !== undefined) {
              await input.trustedAuthority.refresh().catch(() => undefined)
              const refreshedVerified = trustedFeedText(url)
              if (refreshedVerified !== undefined) {
                if (!current(context) || await authorizedSource(url) === undefined || !current(context)) {
                  throw new Error('MARKETPLACE_UNAVAILABLE')
                }
                if (useCache) await storeCachedFeed(url, refreshedVerified)
                return { requestId, ok: true, status: 200, text: refreshedVerified }
              }
            }
            const signal = useCache
              ? AbortSignal.any([context.signal, AbortSignal.timeout(fetchTimeoutMs)])
              : context.signal
            const result = await fetcher(url, signal)
            if (
              !current(context) || await authorizedSource(url) === undefined || !current(context)
              || !Number.isInteger(result.status) || result.status < 100 || result.status > 599
              || typeof result.text !== 'string' || Buffer.byteLength(result.text) > MAX_FEED_BYTES
            ) throw new Error('MARKETPLACE_UNAVAILABLE')
            if (useCache && result.status >= 200 && result.status < 300) {
              await storeCachedFeed(url, result.text)
            }
            return {
              requestId,
              ok: result.status >= 200 && result.status < 300,
              status: result.status,
              text: result.text,
            }
          } catch {
            return { requestId, ok: false, error: 'Marketplace feed is unavailable.' }
          } finally {
            active.set(context.signal, (active.get(context.signal) ?? 1) - 1)
          }
        },
      }
    },
  }
}
