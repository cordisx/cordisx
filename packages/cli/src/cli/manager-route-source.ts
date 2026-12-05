import { createHash } from 'node:crypto'

/** Stable navigation locator. Renderer grants and reverse source aliases remain unique per renderer. */
export function managerRouteSource(profileId: string, id: string, source: string): string {
  return createHash('sha256').update(JSON.stringify(['manager-route-source/v1', profileId, id, source])).digest('hex')
}
