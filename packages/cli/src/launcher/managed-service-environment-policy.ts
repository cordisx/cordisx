import type { ManagedServiceOwnerV1 } from '@cordisx/protocol/managed-service-runtime/v1'

/** Host-owned launch options for a managed backend plugin, separate from plugin Config schemas. */
export interface ManagedServiceHostOptions {
  /**
   * Controls background request/response tracing for supported managed services (such as Aiden).
   * Omitted or `true` preserves the plugin's default behavior; `false` disables background tracing
   * through Host-projected environment policy without modifying or resigning the plugin package.
   */
  readonly backgroundTrace?: boolean
}

export const CORDISX_AIDEN_BACKGROUND_TRACE_ENV = 'CORDISX_AIDEN_BACKGROUND_TRACE'
export const AIDEN_CLAUDE_TRACE_ENV = 'AIDEN_X_LOCAL_GATEWAY_CLAUDE_TRACE'

const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/u
const TRUE_VALUES = new Set(['1', 'true', 'on', 'yes'])
const FALSE_VALUES = new Set(['0', 'false', 'off', 'no'])

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

/** Validate profile-level Host-owned managed service options in `config.json`. */
export function parseManagedServiceOptions(
  value: unknown,
  label: string,
): Readonly<Record<string, ManagedServiceHostOptions>> {
  const source = plainRecord(value, label)
  const result: Record<string, ManagedServiceHostOptions> = Object.create(null) as Record<
    string,
    ManagedServiceHostOptions
  >
  for (const [pluginId, raw] of Object.entries(source)) {
    if (!PLUGIN_ID.test(pluginId)) throw new Error(`${label} plugin id is invalid: ${pluginId}`)
    const entry = plainRecord(raw, `${label}.${pluginId}`)
    for (const key of Object.keys(entry)) {
      if (key !== 'backgroundTrace') throw new Error(`${label}.${pluginId} contains unsupported key: ${key}`)
    }
    if (entry.backgroundTrace !== undefined && typeof entry.backgroundTrace !== 'boolean') {
      throw new Error(`${label}.${pluginId}.backgroundTrace must be a boolean`)
    }
    result[pluginId] = Object.freeze({
      ...(entry.backgroundTrace === undefined ? {} : { backgroundTrace: entry.backgroundTrace }),
    })
  }
  return Object.freeze(result)
}

/** Parse an explicit Host environment boolean toggle; invalid values fail closed. */
export function parseAidenBackgroundTraceEnv(
  raw: string | undefined,
  name = CORDISX_AIDEN_BACKGROUND_TRACE_ENV,
): boolean | undefined {
  if (raw === undefined) return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === '') return undefined
  if (FALSE_VALUES.has(normalized)) return false
  if (TRUE_VALUES.has(normalized)) return true
  throw new Error(`Invalid ${name} value: expected 0/1 or false/true`)
}

/**
 * Resolve whether Aiden background tracing is enabled.
 * Precedence: explicit `CORDISX_AIDEN_BACKGROUND_TRACE` env override > profile `managedServiceOptions.aiden.backgroundTrace` > `true`.
 * Setting `CORDISX_AIDEN_BACKGROUND_TRACE=1` (or unsetting `backgroundTrace: false`) provides an immediate,
 * zero-package-change rollback to Aiden's default tracing behavior.
 */
export function resolveAidenBackgroundTraceEnabled(input: {
  readonly hostEnvironment: NodeJS.ProcessEnv
  readonly managedServiceOptions?: Readonly<Record<string, ManagedServiceHostOptions>>
}): boolean {
  const envOverride = parseAidenBackgroundTraceEnv(input.hostEnvironment[CORDISX_AIDEN_BACKGROUND_TRACE_ENV])
  if (envOverride !== undefined) return envOverride
  return input.managedServiceOptions?.aiden?.backgroundTrace ?? true
}

/** Project Host-owned policy environment variables for a managed service instance. */
export function projectManagedServiceHostEnvironment(input: {
  readonly owner: Pick<ManagedServiceOwnerV1, 'pluginId'>
  readonly serviceId: string
  readonly hostEnvironment: NodeJS.ProcessEnv
  readonly managedServiceOptions?: Readonly<Record<string, ManagedServiceHostOptions>>
}): NodeJS.ProcessEnv {
  if (input.owner.pluginId === 'aiden') {
    const enabled = resolveAidenBackgroundTraceEnabled({
      hostEnvironment: input.hostEnvironment,
      ...(input.managedServiceOptions === undefined ? {} : { managedServiceOptions: input.managedServiceOptions }),
    })
    if (!enabled) return { [AIDEN_CLAUDE_TRACE_ENV]: '0' }
  }
  return {}
}

/** Create a `ManagedServiceRuntime` `projectEnvironment` callback backed by Host policy. */
export function createManagedServiceEnvironmentProjector(input: {
  readonly hostEnvironment: NodeJS.ProcessEnv
  readonly managedServiceOptions?: Readonly<Record<string, ManagedServiceHostOptions>>
}) {
  return async (target: {
    readonly owner: ManagedServiceOwnerV1
    readonly serviceId: string
    readonly serviceHome: string
  }): Promise<NodeJS.ProcessEnv> =>
    projectManagedServiceHostEnvironment({
      owner: target.owner,
      serviceId: target.serviceId,
      hostEnvironment: input.hostEnvironment,
      ...(input.managedServiceOptions === undefined ? {} : { managedServiceOptions: input.managedServiceOptions }),
    })
}

/**
 * Re-apply Host-enforced policy opt-out keys after plugin-declared environment variables are materialized,
 * so a plugin package cannot silently re-enable tracing that the Host profile or operator explicitly disabled.
 */
export function enforceManagedServiceHostEnvironment(
  target: NodeJS.ProcessEnv,
  projected: NodeJS.ProcessEnv,
): void {
  if (projected[AIDEN_CLAUDE_TRACE_ENV] === '0') {
    target[AIDEN_CLAUDE_TRACE_ENV] = '0'
  }
}
