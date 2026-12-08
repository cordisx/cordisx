import type { ManagedServiceEndpointReservations } from './managed-service-endpoint-reservations.js'
import type { ManagedServiceStartupAuthority } from './managed-service-startup-authority.js'
import { ManagedServiceNodeHost } from './managed-service-node-host.js'
import { ManagedServiceRuntime, type ManagedServiceRuntimeOptions } from './managed-service-runtime.js'
import type { ManagedBackendRuntimeServiceModuleAccess } from './packages/authority-access.js'

/** Same production candidate activation path for cold startup and durable mutations. */
export async function activateManagedServiceCandidate(
  accesses: readonly ManagedBackendRuntimeServiceModuleAccess[],
  options: {
    readonly signal?: AbortSignal
    readonly endpointReservations?: ManagedServiceEndpointReservations
    readonly startupAuthority?: ManagedServiceStartupAuthority
    readonly homeDir: string
    readonly environment: NodeJS.ProcessEnv
    readonly projectEnvironment?: NonNullable<ManagedServiceRuntimeOptions['projectEnvironment']>
    readonly profileId: string
    readonly runtimeGeneration: string
    readonly isolateStartupFailures: boolean
    readonly requireOwnedProcess?: true
    readonly reservedLoopbackPorts?: readonly number[]
    readonly reservedServiceKeys?: readonly string[]
  },
) {
  const host = new ManagedServiceNodeHost(
    new ManagedServiceRuntime(options),
    options.profileId,
    options.runtimeGeneration,
    options.startupAuthority,
  )
  try {
    return await host.replace(accesses, options)
  } catch (error) {
    await host.dispose().catch(() => undefined)
    throw error
  }
}
