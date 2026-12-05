import { PluginPackageReadbackProof } from '../launcher/plugin-package-readback-proof.js'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import { loadPluginComposition } from '../launcher/plugin-composition.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { PluginActivationStore } from '../launcher/plugin-activation.js'
import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'

interface WaitingRead {
  readonly active: CordisXPluginActivationRecordV1
  readonly result: Promise<readonly CordisXConfigPlugin[]>
}

/** Owner-local. Only callers already waiting when verification starts share its observation. */
export class ServiceRendererCompositionReads {
  private proofs = new Map<string, PluginPackageReadbackProof>()
  private readonly waiting = new Set<WaitingRead>()
  private tail = Promise.resolve()

  constructor(private readonly store: PluginActivationStore) {}

  async read(active: CordisXPluginActivationRecordV1): Promise<readonly CordisXConfigPlugin[]> {
    const waiting = [...this.waiting].find(item => attachmentEqual(active, item.active))
    if (waiting) return structuredClone(await waiting.result)
    const result = this.tail.then(async () => {
      this.waiting.delete(item)
      this.proofs = new Map(active.plugins.map(({ digest }) => [
        digest,
        this.proofs.get(digest) ?? new PluginPackageReadbackProof(),
      ]))
      return await loadPluginComposition(this.store, active, this.proofs)
    })
    const item = { active, result }
    this.waiting.add(item)
    this.tail = result.then(() => undefined, () => undefined)
    return structuredClone(await result)
  }
}
