import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ProviderFleet } from '../packages/cli/src/providers/fleet.js'
import { fleetProviderConfig as config } from './fixtures/provider-fleet-config.js'

it('retains each provider catalog order across pages and filters', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-catalog-order-'))
  const fleet = await ProviderFleet.create([config(root, 'alpha'), config(root, 'beta')], {
    startServer: async provider => ({
      generation: provider.id,
      async request<Result>(method: string, params: unknown): Promise<Result> {
        if (method !== 'model/list') throw new Error('unexpected method')
        const more = (params as { cursor?: string }).cursor !== undefined
        const ids = more ? ['middle'] : provider.id === 'alpha' ? ['zulu', 'alpha'] : ['alpha', 'zulu']
        return { data: ids.map(id => ({ id, displayName: id })), nextCursor: more ? null : 'next' } as Result
      },
      async close() {},
    }),
  })
  try {
    const all = await fleet.listModels({})
    expect(all.ok && all.value.models.map(({ ref }) => [ref.providerId, ref.modelId])).toEqual([
      ['alpha', 'zulu'],
      ['alpha', 'alpha'],
      ['alpha', 'middle'],
      ['beta', 'alpha'],
      ['beta', 'zulu'],
      ['beta', 'middle'],
    ])
    const filtered = await fleet.listModels({ providerIds: ['beta'] })
    expect(filtered.ok && filtered.value.models.map(({ ref }) => ref.modelId)).toEqual(['alpha', 'zulu', 'middle'])
  } finally {
    await fleet.close()
    await rm(root, { recursive: true, force: true })
  }
})
