import { PluginPackageReadbackProof } from '../launcher/plugin-package-readback-proof.js'
import { StagedPluginPackageReadbackCache } from '../launcher/plugin-package-readback-cache.js'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import { loadPluginComposition } from '../launcher/plugin-composition.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { PluginActivationStore } from '../launcher/plugin-activation.js'
import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'

interface WaitingRead {
  readonly active: CordisXPluginActivationRecordV1
  readonly result: Promise<readonly CordisXConfigPlugin[]>
}

// Persisted configuration dictionaries have null prototypes. Lifecycle preflight
// compares the snapshot with an independent, strictly verified disk read.
function copyConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyConfig)
  if (value === null || typeof value !== 'object') return value
  const copy = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copyConfig(child)]))
  if (Object.getPrototypeOf(value) === null) Object.setPrototypeOf(copy, null)
  return copy
}

function copyComposition(plugins: readonly CordisXConfigPlugin[]): readonly CordisXConfigPlugin[] {
  return plugins.map(plugin => {
    if (!Object.hasOwn(plugin, 'config')) return structuredClone(plugin)
    const { config, ...metadata } = plugin
    return { ...structuredClone(metadata), config: copyConfig(config) }
  })
}

/** Owner-local. Only callers already waiting when verification starts share its observation. */
export class ServiceRendererCompositionReads {
  private proofs = new Map<string, PluginPackageReadbackProof>()
  private readonly readbackCache = new StagedPluginPackageReadbackCache()
  private readonly waiting = new Set<WaitingRead>()
  private tail = Promise.resolve()

  constructor(private readonly store: PluginActivationStore) {}

  async read(active: CordisXPluginActivationRecordV1): Promise<readonly CordisXConfigPlugin[]> {
    const waiting = [...this.waiting].find(item => attachmentEqual(active, item.active))
    if (waiting) return copyComposition(await waiting.result)
    const result = this.tail.then(async () => {
      this.waiting.delete(item)
      const activeDigests = new Set(active.plugins.map(plugin => plugin.digest))
      this.proofs = new Map(active.plugins.map(({ digest }) => [
        digest,
        this.proofs.get(digest) ?? new PluginPackageReadbackProof(),
      ]))
      this.readbackCache.prune(activeDigests)
      return await loadPluginComposition(this.store, active, this.proofs, this.readbackCache)
    })
    const item = { active, result }
    this.waiting.add(item)
    this.tail = result.then(() => undefined, () => undefined)
    return copyComposition(await result)
  }

  invalidate(): void {
    this.readbackCache.clear()
  }
}
