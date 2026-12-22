import type { QuotaSnapshot, RuntimeProfileSummary } from '../../../quota/types.js'
import type { AggregatedRuntimeGroup } from './quota-format.js'

const RUNTIME_PROFILES_CACHE_KEY = 'cordisx.runtime-profiles.v1'
const QUOTA_SNAPSHOT_CACHE_KEY = 'cordisx.quota-snapshot.v1'
const CLIENT_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1_000

interface CachedPayload<T> {
  readonly savedAt: number
  readonly data: T
}

function getStorage(view: Window | null | undefined): Storage | undefined {
  try {
    return view?.localStorage
  } catch {
    return undefined
  }
}

function readCached<T>(view: Window | null | undefined, key: string): T | undefined {
  const storage = getStorage(view)
  if (!storage) return undefined
  try {
    const raw = storage.getItem(key)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<CachedPayload<T>>
    if (
      !parsed
      || typeof parsed !== 'object'
      || typeof parsed.savedAt !== 'number'
      || !Number.isFinite(parsed.savedAt)
      || Date.now() - parsed.savedAt > CLIENT_CACHE_MAX_AGE_MS
      || parsed.data === undefined
    ) {
      return undefined
    }
    return parsed.data
  } catch {
    return undefined
  }
}

function writeCached<T>(view: Window | null | undefined, key: string, data: T): void {
  const storage = getStorage(view)
  if (!storage) return
  try {
    const payload: CachedPayload<T> = { savedAt: Date.now(), data }
    storage.setItem(key, JSON.stringify(payload))
  } catch {
    // Ignore storage quota or private-browsing failures.
  }
}

/** Read cached runtime profile summaries from the current window's `localStorage`. */
export function readCachedRuntimeProfiles(
  view: Window | null | undefined,
): readonly RuntimeProfileSummary[] | undefined {
  const data = readCached<unknown>(view, RUNTIME_PROFILES_CACHE_KEY)
  return Array.isArray(data) ? (data as readonly RuntimeProfileSummary[]) : undefined
}

/** Persist runtime profile summaries to the current window's `localStorage`. */
export function writeCachedRuntimeProfiles(
  view: Window | null | undefined,
  profiles: readonly RuntimeProfileSummary[],
): void {
  writeCached(view, RUNTIME_PROFILES_CACHE_KEY, profiles)
}

/** Read cached quota snapshot from the current window's `localStorage`. */
export function readCachedQuotaSnapshot(view: Window | null | undefined): QuotaSnapshot | undefined {
  const data = readCached<unknown>(view, QUOTA_SNAPSHOT_CACHE_KEY)
  if (!data || typeof data !== 'object') return undefined
  const candidate = data as Partial<QuotaSnapshot>
  if (!Array.isArray(candidate.entries) || typeof candidate.fetchedAt !== 'string') return undefined
  return candidate as QuotaSnapshot
}

/** Persist quota snapshot to the current window's `localStorage`. */
export function writeCachedQuotaSnapshot(view: Window | null | undefined, snapshot: QuotaSnapshot): void {
  writeCached(view, QUOTA_SNAPSHOT_CACHE_KEY, snapshot)
}

/** Immediate cold-start runtime placeholders shown before any cache or network data exists. */
export const DEFAULT_RUNTIME_PLACEHOLDERS: readonly RuntimeProfileSummary[] = Object.freeze([
  {
    runtime: 'codex',
    id: 'default',
    displayName: 'Codex',
    dataMode: 'shared',
    isDefault: true,
    authStatus: 'unknown',
  },
  {
    runtime: 'agy',
    id: 'default',
    displayName: 'AGY',
    dataMode: 'shared',
    isDefault: true,
    authStatus: 'unknown',
  },
  {
    runtime: 'claude-code',
    id: 'default',
    displayName: 'Claude Code',
    dataMode: 'shared',
    isDefault: true,
    authStatus: 'unknown',
  },
  {
    runtime: 'dsh',
    id: 'default',
    displayName: 'DSH',
    dataMode: 'shared',
    isDefault: true,
    authStatus: 'unknown',
  },
])

/** True only when a runtime group is known to be unauthenticated (`unknown` placeholders stay in active section). */
export function isUnauthenticatedRuntimeGroup(group: AggregatedRuntimeGroup): boolean {
  const effectiveStatus = group.primary.quota?.status
    ?? (group.primary.authStatus === 'authenticated'
      ? 'ok'
      : group.primary.authStatus === 'unauthenticated'
      ? 'unauthenticated'
      : 'unknown')
  return effectiveStatus === 'unauthenticated'
}
