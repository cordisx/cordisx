import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export interface ChromeProfileAvatarInfo {
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
}

interface ChromeLocalStateProfileEntry {
  readonly gaia_name?: unknown
  readonly name?: unknown
  readonly gaia_picture_file_name?: unknown
  readonly use_gaia_picture?: unknown
  readonly is_ephemeral?: unknown
}

interface ChromeLocalStateShape {
  readonly profile?: {
    readonly last_used?: unknown
    readonly last_active_profiles?: unknown
    readonly info_cache?: Record<string, ChromeLocalStateProfileEntry | undefined>
  }
}

interface CacheEntry {
  readonly localStateMtimeMs: number
  readonly expiresAt: number
  readonly value: ChromeProfileAvatarInfo
}

const MAX_AVATAR_BYTES = 512 * 1024
const CACHE_TTL_MS = 30_000
const avatarCache = new Map<string, CacheEntry>()

function isSinglePathSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false
  if (segment.includes('/') || segment.includes('\\') || segment.includes('\0')) return false
  return path.basename(segment) === segment
}

function isPathStrictlyInside(parentRealPath: string, candidateRealPath: string): boolean {
  const prefix = parentRealPath.endsWith(path.sep) ? parentRealPath : `${parentRealPath}${path.sep}`
  return candidateRealPath.startsWith(prefix)
}

function detectImageMimeFromMagicBytes(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | undefined {
  if (buf.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89
      && buf[1] === 0x50
      && buf[2] === 0x4e
      && buf[3] === 0x47
      && buf[4] === 0x0d
      && buf[5] === 0x0a
      && buf[6] === 0x1a
      && buf[7] === 0x0a
    ) {
      return 'image/png'
    }
  }
  if (buf.length >= 3) {
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg'
    }
  }
  if (buf.length >= 12) {
    // WebP: RIFF....WEBP
    if (
      buf[0] === 0x52
      && buf[1] === 0x49
      && buf[2] === 0x46
      && buf[3] === 0x46
      && buf[8] === 0x57
      && buf[9] === 0x45
      && buf[10] === 0x42
      && buf[11] === 0x50
    ) {
      return 'image/webp'
    }
  }
  return undefined
}

function selectActiveProfileDir(parsed: ChromeLocalStateShape): string | undefined {
  const profile = parsed.profile
  if (!profile || typeof profile !== 'object') return undefined
  const infoCache = profile.info_cache
  if (!infoCache || typeof infoCache !== 'object') return undefined

  const candidates: string[] = []
  if (Array.isArray(profile.last_active_profiles)) {
    for (const item of profile.last_active_profiles) {
      if (typeof item === 'string' && item.trim()) candidates.push(item.trim())
    }
  }
  if (typeof profile.last_used === 'string' && profile.last_used.trim()) {
    candidates.push(profile.last_used.trim())
  }
  candidates.push('Default')

  for (const dir of candidates) {
    if (isSinglePathSegment(dir) && infoCache[dir] && typeof infoCache[dir] === 'object') {
      return dir
    }
  }
  return undefined
}

export function clearChromeProfileAvatarCache(): void {
  avatarCache.clear()
}

/**
 * Safely reads the active Chrome profile's account label and avatar image (`data:image/*;base64,...`)
 * from `<userDataDir>/Local State` and `<userDataDir>/<profileDir>/<gaia_picture_file_name>`
 * with zero network calls and zero CDP popups.
 *
 * Strictly enforces:
 * - Single-segment `profileDir` & picture filename (no path traversal)
 * - `realpath` containment inside `userDataDir` (rejects escaping symlinks)
 * - Regular file size cap (`<= 512KB`)
 * - Binary magic-byte inspection (PNG / JPEG / WebP only)
 */
export async function readChromeProfileAvatar(
  userDataDir: string | undefined,
  options: { readonly now?: (() => number) | undefined } = {},
): Promise<ChromeProfileAvatarInfo> {
  if (!userDataDir || !userDataDir.trim()) return {}
  const now = (options.now ?? Date.now)()

  try {
    const realUserDataDir = await realpath(userDataDir)
    const localStatePath = path.join(realUserDataDir, 'Local State')
    const realLocalStatePath = await realpath(localStatePath)
    if (!isPathStrictlyInside(realUserDataDir, realLocalStatePath)) return {}

    const localStateStat = await stat(realLocalStatePath)
    if (!localStateStat.isFile() || localStateStat.size <= 0 || localStateStat.size > 16 * 1024 * 1024) {
      return {}
    }

    const cached = avatarCache.get(realUserDataDir)
    if (cached && cached.localStateMtimeMs === localStateStat.mtimeMs && now < cached.expiresAt) {
      return cached.value
    }

    const raw = await readFile(realLocalStatePath, 'utf8')
    const parsed = JSON.parse(raw) as ChromeLocalStateShape
    const profileDir = selectActiveProfileDir(parsed)
    if (!profileDir) {
      const empty: ChromeProfileAvatarInfo = {}
      avatarCache.set(realUserDataDir, {
        localStateMtimeMs: localStateStat.mtimeMs,
        expiresAt: now + CACHE_TTL_MS,
        value: empty,
      })
      return empty
    }

    const entry = parsed.profile?.info_cache?.[profileDir]
    if (!entry || entry.is_ephemeral === true) {
      const empty: ChromeProfileAvatarInfo = {}
      avatarCache.set(realUserDataDir, {
        localStateMtimeMs: localStateStat.mtimeMs,
        expiresAt: now + CACHE_TTL_MS,
        value: empty,
      })
      return empty
    }

    const gaiaName = typeof entry.gaia_name === 'string' ? entry.gaia_name.trim() : ''
    const displayName = typeof entry.name === 'string' ? entry.name.trim() : ''
    const accountLabel = gaiaName || displayName || undefined

    let accountAvatarUrl: string | undefined
    const rawPicName = typeof entry.gaia_picture_file_name === 'string' ? entry.gaia_picture_file_name.trim() : ''
    if (entry.use_gaia_picture !== false && rawPicName && isSinglePathSegment(rawPicName)) {
      const candidatePicPath = path.resolve(realUserDataDir, profileDir, rawPicName)
      if (isPathStrictlyInside(realUserDataDir, candidatePicPath)) {
        try {
          const realPicPath = await realpath(candidatePicPath)
          if (isPathStrictlyInside(realUserDataDir, realPicPath)) {
            const picStat = await stat(realPicPath)
            if (picStat.isFile() && picStat.size > 0 && picStat.size <= MAX_AVATAR_BYTES) {
              const bytes = await readFile(realPicPath)
              const mime = detectImageMimeFromMagicBytes(bytes)
              if (mime) {
                accountAvatarUrl = `data:${mime};base64,${bytes.toString('base64')}`
              }
            }
          }
        } catch {
          // Missing or unreadable picture -> keep accountLabel without avatar
        }
      }
    }

    const value: ChromeProfileAvatarInfo = {
      ...(accountLabel ? { accountLabel } : {}),
      ...(accountAvatarUrl ? { accountAvatarUrl } : {}),
    }
    avatarCache.set(realUserDataDir, {
      localStateMtimeMs: localStateStat.mtimeMs,
      expiresAt: now + CACHE_TTL_MS,
      value,
    })
    return value
  } catch {
    return {}
  }
}
