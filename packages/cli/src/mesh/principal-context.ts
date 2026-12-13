import { AsyncLocalStorage } from 'node:async_hooks'
import { LOCAL_OWNER_PRINCIPAL, type ManagerPrincipal } from '../cli/manager-auth-principal.js'

const principalStorage = new AsyncLocalStorage<ManagerPrincipal>()

/** Execute an async/sync operation bound to the originating `ManagerPrincipal` for cross-peer Mesh assertions. */
export function runWithMeshPrincipal<T>(principal: ManagerPrincipal, fn: () => T): T {
  return principalStorage.run(principal, fn)
}

/** Return the active `ManagerPrincipal` in context, or `LOCAL_OWNER_PRINCIPAL` for local CLI/daemon callers. */
export function currentMeshPrincipal(): ManagerPrincipal {
  return principalStorage.getStore() ?? LOCAL_OWNER_PRINCIPAL
}
