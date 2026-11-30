import React from 'react'
import { expect, it, vi } from 'vitest'
import { managerModel, managerRouter, managerSnapshot, reactManagerFixture } from './helpers/react-manager.js'

const reviewChoice = vi.hoisted(() => vi.fn())
vi.mock('../packages/cli/src/renderer/standalone-lifecycle-review.js', async importOriginal => ({
  ...await importOriginal<typeof import('../packages/cli/src/renderer/standalone-lifecycle-review.js')>(),
  reviewStandaloneLifecycle: reviewChoice,
}))

it('opens the pending Web review and submits the choice to the service after reconnect', async () => {
  const fixture = reactManagerFixture()
  const { PluginsPage } = await import('../packages/cli/src/renderer/manager/pages/PluginsPage.js')
  const { StandalonePluginLifecycleContext } = await import(
    '../packages/cli/src/renderer/manager/model/standalone-plugin-lifecycle.js'
  )
  const id = 'plugin-operation-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const key = `cordisx:plugin-operation:test:${id}`
  fixture.dom.window.sessionStorage.setItem(key, 'pending')
  const state = managerSnapshot({
    plugins: [{
      id: 'channel',
      name: 'Channel',
      source: 'alias',
      status: 'configured-disabled',
      inject: [],
      config: {},
    }],
    pluginLifecycle: { profileId: 'test', revision: 1, runtimeGeneration: 'runtime', operationsAvailable: false },
  } as never)
  let approved = false
  const decision = { schemaVersion: 7, origin: 'explicit-user' }
  reviewChoice.mockResolvedValue({ requestId: 'web-choice', decision, proof: { signature: 'fixture' } })
  const binding: any = {
    queryPluginOperation: vi.fn(async () => ({
      operationId: id,
      pluginId: 'channel',
      action: 'enable',
      source: 'web',
      status: approved ? 'applied' : 'permission-review-required',
    })),
    queryPluginOperationReview: vi.fn(async () => ({
      status: 'permission-review-required',
      candidateId: 'renderer-review-token',
      permissionPlan: { schemaVersion: 7, identity: { source: 'alias' } },
    })),
    applyDetachedLifecycleReview: vi.fn(async () => {
      approved = true
      return { status: 'accepted', operationId: id }
    }),
  }
  try {
    await fixture.render(
      <StandalonePluginLifecycleContext.Provider value={{ binding, snapshot: undefined }}>
        <PluginsPage model={managerModel(state)} snapshot={state} router={managerRouter()} />
      </StandalonePluginLifecycleContext.Provider>,
    )
    await vi.waitFor(() =>
      expect(binding.applyDetachedLifecycleReview).toHaveBeenCalledWith(
        'renderer-review-token',
        decision,
        { signature: 'fixture' },
        'web-choice',
      )
    )
    expect(reviewChoice).toHaveBeenCalledWith(
      fixture.document,
      expect.objectContaining({ id: 'channel' }),
      expect.anything(),
      expect.anything(),
      'renderer-review-token',
      'service-channel',
    )
    await vi.waitFor(() => expect(fixture.dom.window.sessionStorage.getItem(key)).toBeNull(), { timeout: 3_000 })
  } finally {
    await fixture.dispose()
  }
})
