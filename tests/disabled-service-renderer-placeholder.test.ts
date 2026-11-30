import { expect, it, vi } from 'vitest'
import { stagedPluginModulePath } from '../packages/cli/src/launcher/plugin-package.js'
import { prepareServiceRendererInstalledGraphs } from '../packages/cli/src/cli/service-renderer-installed-graphs.js'
import { ServiceRendererIdentityProjection } from '../packages/cli/src/cli/service-renderer-identity.js'

const staged = vi.hoisted(() => ({
  manifest: { runtimeManifest: {} },
  identitySource: 'https://example.test/channel',
  digest: `sha256:${'a'.repeat(64)}`,
}))
vi.mock('../packages/cli/src/cli/service-renderer-projection.js', () => ({
  inspectServiceRendererInitialPackage: async () => ({ staged, supported: false, safeToOmit: false }),
}))

it('projects a disabled unsupported service as a non-executable placeholder', async () => {
  const item = {
    id: 'channel',
    enabled: false,
    version: '1.0.0',
    digest: staged.digest as `sha256:${string}`,
    moduleGeneration: 'module-1',
    dependencies: [],
  }
  const server = vi.fn()
  const input = {
    homeDir: '/fixture',
    plugins: [item],
    unprojectedConfigIds: new Set<string>(),
    managedServiceUIAvailable: true,
    leases: [],
    server,
    current: () => true,
  }
  const graphs = await prepareServiceRendererInstalledGraphs(input)
  expect(graphs.unavailable.has('channel')).toBe(true)
  expect(server).not.toHaveBeenCalled()
  const context = {
    rendererId: 'b'.repeat(64),
    profileId: 'default',
    ownerGeneration: 'owner',
    admitted: true,
    signal: new AbortController().signal,
  }
  const plugin = {
    id: item.id,
    enabled: false,
    entry: stagedPluginModulePath('/fixture', item.digest),
    source: staged.identitySource,
    config: {},
    manifest: {},
    package: { ...item },
  }
  const projection = new ServiceRendererIdentityProjection({ homeDir: '/fixture', context, isCurrent: () => true })
  try {
    expect(await projection.issueInstalled(context, plugin, item, { unavailable: true })).toMatch(
      /^https:\/\/renderer\.cordisx\.invalid\/plugin\/[a-f0-9]{64}$/u,
    )
    const enabled = { ...item, enabled: true }
    await expect(prepareServiceRendererInstalledGraphs({ ...input, plugins: [enabled] })).rejects.toThrow(
      'renderer-bootstrap-plugin-unsupported',
    )
  } finally {
    projection.close()
  }
})
