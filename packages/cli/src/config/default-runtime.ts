import { type HomeConfigPathOptions, loadHomeConfig, updateHomeConfigAtomic } from './home-config.js'

export const CORDISX_RUNTIMES = ['codex', 'claude-code', 'agy', 'dsh'] as const
export type CordisXRuntime = typeof CORDISX_RUNTIMES[number]
export const DEFAULT_RUNTIME_VARIABLE = 'CORDISX_DEFAULT_RUNTIME'

export function isCordisXRuntime(value: unknown): value is CordisXRuntime {
  return typeof value === 'string' && (CORDISX_RUNTIMES as readonly string[]).includes(value)
}

/** Use a version-1 configuration entry so existing Hosts can still load the home. */
export async function readDefaultRuntime(options: HomeConfigPathOptions): Promise<CordisXRuntime> {
  let config
  try {
    config = await loadHomeConfig(options)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'codex'
    throw error
  }
  const entry = config.environmentVariables.find(item => item.name === DEFAULT_RUNTIME_VARIABLE)
  if (!entry?.enabled) return 'codex'
  if (entry.generator || !isCordisXRuntime(entry.value)) {
    throw new Error(`GLOBAL_RUNTIME_CONFIGURATION_INVALID: ${DEFAULT_RUNTIME_VARIABLE}`)
  }
  return entry.value
}

export async function writeDefaultRuntime(runtime: CordisXRuntime, options: HomeConfigPathOptions): Promise<void> {
  await updateHomeConfigAtomic(config => {
    const previous = config.environmentVariables.find(item => item.name === DEFAULT_RUNTIME_VARIABLE)
    if (previous && (previous.generator || !isCordisXRuntime(previous.value))) {
      throw new Error(`Cannot replace existing ${DEFAULT_RUNTIME_VARIABLE}; review the configuration entry`)
    }
    const entry = { ...previous, name: DEFAULT_RUNTIME_VARIABLE, value: runtime, enabled: true }
    return {
      ...config,
      environmentVariables: previous
        ? config.environmentVariables.map(item => item.name === DEFAULT_RUNTIME_VARIABLE ? entry : item)
        : [...config.environmentVariables, entry],
    }
  }, options)
}
