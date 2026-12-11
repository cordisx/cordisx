import type { StandaloneHostBundle } from './standalone-host-archive.js'

/** Immutable Host code and the owner-built launch remain separate until a legacy consumer needs one string. */
export class StandaloneRendererSource {
  constructor(
    readonly runtime: string,
    readonly launch: string,
    readonly host?: StandaloneHostBundle,
  ) {}

  static fromHost(host: StandaloneHostBundle, launch: string): StandaloneRendererSource {
    return new StandaloneRendererSource('', launch, host)
  }

  includes(value: string): boolean {
    if (this.host !== undefined) {
      if (this.launch.includes(value)) return true
      for (const chunk of this.host.chunks.values()) {
        if (chunk.includes(value)) return true
      }
      return false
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
