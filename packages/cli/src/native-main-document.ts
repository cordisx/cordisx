/** Recognize the launcher-owned native workspace while excluding the avatar overlay. */
export function nativeMainDocumentUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol !== 'app:' || url.hostname !== '-' || url.pathname !== '/index.html') return false
    if (url.username || url.password || url.port) return false
    const routes = url.searchParams.getAll('initialRoute')
    if (routes.length > 1) return false
    const path = (routes[0] ?? '').split(/[?#]/u, 1)[0]
    const fragment = url.hash.slice(1).split(/[?#]/u, 1)[0]
    const excluded = new Set(['/avatar-overlay', '/detached-window'])
    return !excluded.has(path ?? '') && !excluded.has(fragment ?? '')
  } catch {
    return false
  }
}
