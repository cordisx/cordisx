/**
 * Recognize the launcher-owned native workspace while excluding ephemeral
 * overlay and helper routes. Keep this function self-contained because
 * `cdp-installation-bootstrap.ts` serializes it with `.toString()` into
 * `Runtime.evaluate`.
 */
export function nativeMainDocumentUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol !== 'app:' || url.hostname !== '-' || url.pathname !== '/index.html') return false
    if (url.username || url.password || url.port) return false
    const searchRoutes = url.searchParams.getAll('initialRoute')
    if (searchRoutes.length > 1) return false
    const hashBody = url.hash.slice(1)
    const hashRoutes = new URLSearchParams(hashBody).getAll('initialRoute')
    if (hashRoutes.length > 1) return false
    // Ephemeral / non-primary window routes in Codex Desktop (including 26.1215.22330+).
    const excluded = [
      '/avatar-overlay',
      '/detached-window',
      '/spotlight',
      '/global-dictation',
      '/global-dictation/setup',
    ]
    const isExcluded = (raw: string | undefined): boolean => {
      const normalized = (raw ?? '').split(/[?#]/u, 1)[0]?.replace(/\/+$/u, '') ?? ''
      if (normalized.length === 0) return false
      return excluded.some(route => normalized === route || normalized.startsWith(`${route}/`))
    }
    return !isExcluded(searchRoutes[0])
      && !isExcluded(hashRoutes[0])
      && !isExcluded(hashBody)
  } catch {
    return false
  }
}
