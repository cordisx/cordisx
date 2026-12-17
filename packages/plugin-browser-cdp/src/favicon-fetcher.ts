import type { CdpClient } from './cdp-client.js'

const MAX_FAVICON_BYTES = 128 * 1024
const MAX_CACHE_ENTRIES = 256
const CACHE_TTL_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 3000

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,/iu

export interface FaviconFetchResult {
  readonly faviconDataUrl?: string | undefined
  readonly sourceUrl?: string | undefined
}

export interface FaviconCacheEntry {
  readonly dataUrl: string | undefined
  readonly expiresAt: number
}

export type FaviconCache = Map<string, FaviconCacheEntry>

const EXTRACT_FAVICON_SCRIPT = `(() => {
  try {
    const href = typeof location !== 'undefined' ? String(location.href || '') : '';
    const origin = typeof location !== 'undefined' ? String(location.origin || '') : '';
    const links = Array.from(document.querySelectorAll('link[rel]'));
    const scored = [];
    for (const link of links) {
      const rel = String(link.getAttribute('rel') || '').toLowerCase().trim();
      if (!rel) continue;
      const tokens = rel.split(/\\s+/u);
      const isIcon = tokens.includes('icon') || rel === 'shortcut icon' || rel === 'apple-touch-icon' || rel === 'apple-touch-icon-precomposed';
      if (!isIcon) continue;
      const rawHref = link.href || link.getAttribute('href') || '';
      if (!rawHref) continue;
      let priority = 3;
      if (tokens.includes('icon') && String(link.getAttribute('type') || '').toLowerCase().includes('svg')) priority = 0;
      else if (tokens.includes('icon')) priority = 1;
      else if (rel === 'shortcut icon') priority = 2;
      scored.push({ url: String(rawHref), priority });
    }
    scored.sort((a, b) => a.priority - b.priority);
    const candidates = scored.map(item => item.url);
    if (origin && (origin.startsWith('http://') || origin.startsWith('https://'))) {
      candidates.push(origin + '/favicon.ico');
    }
    return { pageUrl: href, candidates: Array.from(new Set(candidates)).slice(0, 6) };
  } catch {
    return { pageUrl: '', candidates: [] };
  }
})()`

function inferImageMime(contentType: string | null, url: string): string | undefined {
  const normalized = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (normalized.startsWith('image/')) return normalized
  const lower = url.toLowerCase().split('?')[0] ?? ''
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.ico')) return 'image/x-icon'
  return undefined
}

function isFetchableHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function extractHttpOrigin(raw?: string): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

function setBoundedCache(cache: FaviconCache, key: string, dataUrl: string | undefined, now: number): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, { dataUrl, expiresAt: now + CACHE_TTL_MS })
}

function cacheResolvedPageFavicon(
  cache: FaviconCache,
  dataUrl: string,
  targetId: string,
  pageUrl: string | undefined,
  now: number,
): void {
  if (pageUrl) {
    setBoundedCache(cache, `page:${pageUrl}`, dataUrl, now)
    const origin = extractHttpOrigin(pageUrl)
    if (origin) {
      setBoundedCache(cache, `origin:${origin}`, dataUrl, now)
    }
  } else if (targetId) {
    setBoundedCache(cache, `target:${targetId}`, dataUrl, now)
  }
}

/** Pure in-memory lookup for a previously fetched favicon without touching CDP or the network. */
export function getCachedTargetFavicon(
  cache: FaviconCache,
  options: {
    readonly targetId?: string | undefined
    readonly url?: string | undefined
    readonly now?: number | undefined
  },
): string | undefined {
  const now = options.now ?? Date.now()
  const url = options.url?.trim()
  const readValid = (key: string): string | undefined => {
    const hit = cache.get(key)
    return hit && hit.expiresAt > now && hit.dataUrl ? hit.dataUrl : undefined
  }
  if (url) {
    const byPage = readValid(`page:${url}`)
    if (byPage) return byPage
    const origin = extractHttpOrigin(url)
    if (origin) {
      const byOrigin = readValid(`origin:${origin}`)
      if (byOrigin) return byOrigin
      const byDefaultIcon = readValid(`${origin}/favicon.ico`)
      if (byDefaultIcon) return byDefaultIcon
    }
  }
  if ((!url || url.toLowerCase() === 'about:blank') && options.targetId) {
    const byTarget = readValid(`target:${options.targetId}`)
    if (byTarget) return byTarget
  }
  return undefined
}

async function fetchFaviconAsDataUrl(
  candidateUrl: string,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  if (SAFE_DATA_IMAGE_RE.test(candidateUrl)) {
    return candidateUrl.length <= MAX_FAVICON_BYTES * 1.4 ? candidateUrl : undefined
  }
  if (!isFetchableHttpUrl(candidateUrl)) return undefined

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetchImpl(candidateUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
    })
    if (!response.ok) return undefined
    const contentType = response.headers.get('content-type')
    if (contentType && contentType.toLowerCase().includes('text/html')) return undefined
    const mime = inferImageMime(contentType, candidateUrl)
    if (!mime) return undefined
    const arrayBuffer = await response.arrayBuffer()
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_FAVICON_BYTES) return undefined
    const base64 = Buffer.from(arrayBuffer).toString('base64')
    return `data:${mime};base64,${base64}`
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Extract the active page's favicon via CDP and proxy-encode it as a safe,
 * size-capped `data:image/*` URI with bounded caching so Host CSP renders
 * real site favicons cleanly without CORS or cross-origin leaks.
 */
export async function extractPageFavicon(
  cdp: CdpClient,
  targetId: string,
  options: {
    readonly fetchImpl?: typeof fetch | undefined
    readonly cache?: FaviconCache | undefined
    readonly now?: (() => number) | undefined
  } = {},
): Promise<FaviconFetchResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const cache = options.cache
  const now = (options.now ?? Date.now)()

  try {
    const cdpSessionId = await cdp.attachToTarget(targetId)
    const evalRes = await cdp.send<{ result?: { value?: { pageUrl?: string; candidates?: string[] } } }>(
      'Runtime.evaluate',
      {
        expression: EXTRACT_FAVICON_SCRIPT,
        returnByValue: true,
        awaitPromise: false,
      },
      cdpSessionId,
    )
    const value = evalRes.result?.value
    const pageUrl = typeof value?.pageUrl === 'string' && value.pageUrl ? value.pageUrl : undefined
    const candidates = Array.isArray(value?.candidates)
      ? value.candidates.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : []

    for (const candidate of candidates) {
      if (cache) {
        const hit = cache.get(candidate)
        if (hit && hit.expiresAt > now) {
          if (hit.dataUrl) {
            cacheResolvedPageFavicon(cache, hit.dataUrl, targetId, pageUrl, now)
            return { faviconDataUrl: hit.dataUrl, sourceUrl: pageUrl }
          }
          continue
        }
      }
      const dataUrl = await fetchFaviconAsDataUrl(candidate, fetchImpl)
      if (cache) setBoundedCache(cache, candidate, dataUrl, now)
      if (dataUrl) {
        if (cache) cacheResolvedPageFavicon(cache, dataUrl, targetId, pageUrl, now)
        return { faviconDataUrl: dataUrl, sourceUrl: pageUrl }
      }
    }
    return { sourceUrl: pageUrl }
  } catch {
    return {}
  }
}

export type ThumbnailCache = Map<string, { readonly dataUrl: string; readonly expiresAt: number }>

const THUMBNAIL_TTL_MS = 30 * 1000
const THUMBNAIL_CACHE_MAX = 64

/** Pure in-memory lookup for a previously captured JPEG thumbnail without touching CDP. */
export function getCachedTargetThumbnail(
  cache: ThumbnailCache,
  targetId: string,
  now: number = Date.now(),
): string | undefined {
  const cached = cache.get(targetId)
  return cached && cached.expiresAt > now ? cached.dataUrl : undefined
}

/**
 * Capture a lightweight JPEG thumbnail (`quality: 45`, no clip so active screencasts stay intact)
 * with a bounded 30s TTL cache for New Tab window preview cards.
 */
export async function captureCachedTargetThumbnail(
  client: CdpClient,
  targetId: string,
  cache: ThumbnailCache,
  now: number = Date.now(),
): Promise<{ readonly thumbnailDataUrl?: string | undefined }> {
  const cached = cache.get(targetId)
  if (cached && cached.expiresAt > now) {
    return { thumbnailDataUrl: cached.dataUrl }
  }
  try {
    const cdpSessionId = await client.attachToTarget(targetId)
    const shot = await client.send<{ data?: string }>(
      'Page.captureScreenshot',
      { format: 'jpeg', quality: 45 },
      cdpSessionId,
    )
    if (!shot.data) return {}
    const dataUrl = `data:image/jpeg;base64,${shot.data}`
    if (cache.size >= THUMBNAIL_CACHE_MAX) {
      const oldest = cache.keys().next().value
      if (oldest) cache.delete(oldest)
    }
    cache.set(targetId, { dataUrl, expiresAt: now + THUMBNAIL_TTL_MS })
    return { thumbnailDataUrl: dataUrl }
  } catch {
    return {}
  }
}
