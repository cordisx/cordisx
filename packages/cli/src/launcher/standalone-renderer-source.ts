import type { StandaloneHostBundle } from './standalone-host-archive.js'

/** Secret-free, JSON-serializable per-session config passed to the immutable static runtime entry. */
export interface StandaloneBootstrapConfigV1 {
  readonly version: 1
  readonly certifiedWebPublicKey: JsonWebKey | null
  readonly plugins: readonly Record<string, unknown>[]
  readonly metadata: Record<string, unknown>
}

const hostContainsCache = new WeakMap<StandaloneHostBundle, Map<string, boolean>>()
const ARTIFACT_LEASE_PREFIX = /^(https?:\/\/[^/]+\/cordisx-plugin-artifacts\/[a-f0-9]{64}\/)[a-f0-9]{64}\/$/u

function hostBundleContains(host: StandaloneHostBundle, value: string): boolean {
  let cache = hostContainsCache.get(host)
  if (cache === undefined) {
    cache = new Map()
    hostContainsCache.set(host, cache)
  }
  const cached = cache.get(value)
  if (cached !== undefined) return cached
  const leasePrefix = ARTIFACT_LEASE_PREFIX.exec(value)?.[1]
  if (leasePrefix !== undefined && !hostBundleContains(host, leasePrefix)) {
    return false
  }
  let found = false
  for (const chunk of host.chunks.values()) {
    if (chunk.includes(value)) {
      found = true
      break
    }
  }
  if (cache.size >= 512) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(value, found)
  return found
}

/** Immutable Host code and the owner-built launch remain separate until a legacy consumer needs one string. */
export class StandaloneRendererSource {
  constructor(
    readonly runtime: string,
    readonly launch: string,
    readonly host?: StandaloneHostBundle,
    readonly bootstrapConfig?: StandaloneBootstrapConfigV1,
  ) {}

  static fromHost(
    host: StandaloneHostBundle,
    launch: string,
    bootstrapConfig?: StandaloneBootstrapConfigV1,
  ): StandaloneRendererSource {
    return new StandaloneRendererSource('', launch, host, bootstrapConfig)
  }

  includes(value: string): boolean {
    if (this.host !== undefined) {
      if (this.launch.includes(value)) return true
      return hostBundleContains(this.host, value)
    }
    if (this.runtime.includes(value) || this.launch.includes(value)) return true
    if (value.length < 2) return false
    const edge = value.length - 1
    return (this.runtime.slice(-edge) + this.launch.slice(0, edge)).includes(value)
  }

  combined(): string {
    return this.host !== undefined ? this.launch : this.runtime + this.launch
  }
}

export function isRendererBundleSource(value: unknown): value is string | StandaloneRendererSource {
  return typeof value === 'string' || value instanceof StandaloneRendererSource
}
