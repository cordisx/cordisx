import { isDeepStrictEqual } from 'node:util'
import { expect, it, vi } from 'vitest'
import type { CordisXPluginActivationRecordV1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { ServiceRendererCompositionReads } from '../packages/cli/src/cli/service-renderer-composition-reads.js'
import type { CordisXConfigPlugin } from '../packages/cli/src/launcher/config.js'
import { PluginActivationStore } from '../packages/cli/src/launcher/plugin-activation.js'
import * as composition from '../packages/cli/src/launcher/plugin-composition.js'

it('shares only queued reads of the same activation, preserves caller ownership, and recovers after failure', async () => {
  const store = new PluginActivationStore('/unused', 'default', 'fixture')
  const active = { plugins: [], revision: 1 } as unknown as CordisXPluginActivationRecordV1
  const privateRecord = Object.create(null) as Record<string, string>
  privateRecord['__proto__'] = 'fixture'
  const config = { records: [privateRecord] }
  const plugin = { id: 'fixture', entry: './index.js', enabled: true, config }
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
    expect(isDeepStrictEqual(left[0], plugin)).toBe(true)
    const leftConfig = left[0]?.config as typeof config
    const rightConfig = right[0]?.config as typeof config
    expect(leftConfig.records[0]).not.toBe(rightConfig.records[0])
    expect(leftConfig.records[0]).not.toBe(privateRecord)
    expect((await outcomes).map(row => row.status)).toEqual(['rejected', 'rejected', 'fulfilled'])
    expect(spy).toHaveBeenCalledTimes(3)
    await expect(reader.read(active)).resolves.toEqual([plugin])
    expect(spy).toHaveBeenCalledTimes(4)
  } finally {
    release()
    spy.mockRestore()
  }
})

it('preserves missing, undefined, and populated configuration fields when copying runtime metadata', async () => {
  const store = new PluginActivationStore('/unused', 'default', 'fixture')
  const active = { plugins: [], revision: 1 } as unknown as CordisXPluginActivationRecordV1
  const metadata = { id: 'fixture', entry: './index.js', enabled: true }
  // The current loader always supplies config. Include its absent runtime shape at the copy boundary.
  const plugins = [metadata as CordisXConfigPlugin, { ...metadata, config: undefined }, { ...metadata, config: {} }]
  const spy = vi.spyOn(composition, 'loadPluginComposition').mockResolvedValue(plugins)
  try {
    const copied = await new ServiceRendererCompositionReads(store).read(active)
    expect(copied.map(plugin => Object.hasOwn(plugin, 'config'))).toEqual([false, true, true])
    expect(isDeepStrictEqual(copied, plugins)).toBe(true)
  } finally {
    spy.mockRestore()
  }
})
