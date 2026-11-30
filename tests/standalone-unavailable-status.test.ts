import { expect, it } from 'vitest'
import { PluginConsoleAspect } from '../packages/cli/src/renderer/plugin-console.js'
import { createController, type RuntimeBrowserPlugin } from '../packages/cli/src/renderer/runtime-shared.js'

it('distinguishes an unavailable configured plugin from a disabled installed package', () => {
  const console = new PluginConsoleAspect('fixture')
  const configured: RuntimeBrowserPlugin = {
    id: 'fixture',
    source: 'https://example.test/fixture',
    enabled: false,
    config: {},
    revision: 0,
    standaloneUnavailable: true,
  }
  const packageInfo = {
    version: '1.0.0',
    digest: `sha256:${'a'.repeat(64)}` as const,
    moduleGeneration: 'fixture-1',
    dependencies: [],
  }
  expect(createController(configured, console)).toMatchObject({ status: 'failed', error: expect.any(String) })
  expect(createController({ ...configured, package: packageInfo }, console)).toMatchObject({
    status: 'configured-disabled',
  })
  expect(createController({ ...configured, package: packageInfo, enabled: true }, console)).toMatchObject({
    status: 'failed',
    error: expect.any(String),
  })
})
