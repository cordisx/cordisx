import type { CordisXPageMountContext } from '../contracts.js'

export type PageRouteSnapshot = Pick<CordisXPageMountContext, 'routeId' | 'routeDefinitionId' | 'params'>

type Update = (route: PageRouteSnapshot) => void

// Only the Host React adapter can opt a live mount into same-page reconciliation.
const updates = new WeakMap<() => unknown, Update>()

export function registerReactPageRouteUpdates(dispose: () => unknown, update: Update): void {
  updates.set(dispose, update)
}

export function getReactPageRouteUpdates(dispose?: () => unknown): Update | undefined {
  return dispose && updates.get(dispose)
}
