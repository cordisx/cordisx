import { expect, it, vi } from 'vitest'
import type { CordisXPluginActivationRecordV1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { ServiceRendererCompositionReads } from '../packages/cli/src/cli/service-renderer-composition-reads.js'
import { PluginActivationStore } from '../packages/cli/src/launcher/plugin-activation.js'
import * as composition from '../packages/cli/src/launcher/plugin-composition.js'

it('shares only queued reads of the same activation, preserves caller ownership, and recovers after failure', async () => {
  const store = new PluginActivationStore('/unused', 'default', 'fixture')
  const active = { plugins: [], revision: 1 } as unknown as CordisXPluginActivationRecordV1
  const plugin = { id: 'fixture', entry: './index.js', enabled: true, config: { label: 'first' } }
  let release!: () => void
  const blocked = new Promise<void>(resolve => release = resolve)
  const spy = vi.spyOn(composition, 'loadPluginComposition')
    .mockImplementationOnce(async () => {
      await blocked
      return [plugin]
    })
    .mockRejectedValueOnce(new Error('readback changed'))
    .mockResolvedValue([plugin])
  try {
    const reader = new ServiceRendererCompositionReads(store)
    const first = reader.read(active)
    const together = reader.read(structuredClone(active))
    await Promise.resolve()
    expect(spy).toHaveBeenCalledTimes(1)
    const later = reader.read(active)
    const sameWait = reader.read(structuredClone(active))
    const different = reader.read({ ...active, revision: 2 })
    const outcomes = Promise.allSettled([later, sameWait, different])
    release()
    const [left, right] = await Promise.all([first, together])
    expect(left).toEqual(right)
    expect(left[0]?.config).not.toBe(right[0]?.config)
    expect((await outcomes).map(row => row.status)).toEqual(['rejected', 'rejected', 'fulfilled'])
    expect(spy).toHaveBeenCalledTimes(3)
    await expect(reader.read(active)).resolves.toEqual([plugin])
    expect(spy).toHaveBeenCalledTimes(4)
  } finally {
    release()
    spy.mockRestore()
  }
})
