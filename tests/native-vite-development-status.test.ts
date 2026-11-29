import { expect, it, vi } from 'vitest'
import { NativeViteDevelopmentClient } from '../packages/cli/src/renderer/vite-development-client.js'

it('reports only the latest local development result while retaining the last good plugin', async () => {
  const status = vi.fn()
  const runtime = { updateLocalDevelopmentStatus: status, dispose: vi.fn(async () => {}) }
  const development = {
    origin: 'local-dev',
    pluginId: 'fixture',
    sourcePath: '/fixture.ts',
    state: 'ready',
    lastSuccessfulAt: '2026-01-01T00:00:00.000Z',
  }
  const client = new NativeViteDevelopmentClient(
    { profileId: 'test', generation: 'generation' } as never,
    [{
      plugin: {
        id: 'fixture',
        enabled: true,
        development,
        package: {
          version: '1.0.0',
          digest: 'sha256:test',
          moduleGeneration: 'vite-test',
          dependencies: [],
        },
      },
      ownerDocumentBindings: [],
    }] as never,
    () => {},
  )
  await client.restart(async () => runtime as never)
  const stale = client.beginPluginReplacement('fixture')
  const latest = client.beginPluginReplacement('fixture')
  client.finishPluginReplacement('fixture', stale, new Error('stale failure'))
  expect(status).not.toHaveBeenCalled()
  client.finishPluginReplacement('fixture', latest, new Error('syntax failed'))
  expect(status).toHaveBeenLastCalledWith({ ...development, state: 'failed', error: 'syntax failed' })
  const fixed = client.beginPluginReplacement('fixture')
  client.finishPluginReplacement('fixture', fixed)
  expect(status).toHaveBeenLastCalledWith(development)
  await client.dispose()
  client.finishPluginReplacement('fixture', fixed, new Error('after disposal'))
  expect(status).toHaveBeenCalledTimes(2)
})
