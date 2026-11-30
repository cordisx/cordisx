import { expect, it } from 'vitest'
import { DesktopOwnerRendererLifecycle } from '../packages/cli/src/cli/desktop-owner-renderer-lifecycle.js'
import { CdpPluginLifecycleRuntime } from '../packages/cli/src/launcher/cdp-plugin-lifecycle-runtime.js'
import type { PluginGenerationGraphLease } from '../packages/cli/src/launcher/plugin-generation-artifact-server.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'

it('borrows only a live graph owned by the active Desktop generation', () => {
  const cdp = new CdpPluginLifecycleRuntime()
  const unregister = cdp.register({ send: async () => ({}) } as never)
  const lease: PluginGenerationGraphLease = {
    leaseId: 'lease',
    pluginId: 'demo',
    moduleGeneration: 'demo-1',
    baseUrl: 'http://127.0.0.1/',
    entryUrl: 'http://127.0.0.1/module.js',
    initialStyleUrls: [],
    importSource: '',
    publishSource: '',
    retireSource: '',
    retire: () => {},
  }
  let serverOwnsLease = true
  const owner = new DesktopOwnerRendererLifecycle({
    scope: { homeDigest: 'a'.repeat(64), ownerAppId: 'codex', profileId: 'work', generation: 'g' },
    cdp,
    artifactServer: {
      isActiveLease: (value: PluginGenerationGraphLease) => serverOwnsLease && value === lease,
    } as never,
    projectManagerMutation: () => undefined,
  })
  const active = {
    $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
    schemaVersion: 1 as const,
    recordKind: 'active' as const,
    profileId: 'work',
    revision: 0,
    lastGoodRevision: 0,
    runtimeGeneration: 'g',
    plugins: [{
      id: 'demo',
      version: '1.0.0',
      digest: `sha256:${'a'.repeat(64)}`,
      moduleGeneration: 'demo-1',
      enabled: true,
      dependencies: [],
    }],
  }
  try {
    expect(owner.isActiveGraphLease(lease)).toBe(false)
    owner.initialize(active, false)
    expect(owner.isActiveGraphLease(lease)).toBe(false)
    cdp.registerActivePluginGenerationLease(lease)
    expect(owner.isActiveGraphLease(lease)).toBe(true)
    expect(owner.isActiveGraphLease({ ...lease })).toBe(false)
    expect(owner.isActiveGraphLease({ ...lease, moduleGeneration: 'old' })).toBe(false)
    expect(owner.isActiveGraphLease({ ...lease, pluginId: 'other' })).toBe(false)
    serverOwnsLease = false
    expect(owner.isActiveGraphLease(lease)).toBe(false)
    serverOwnsLease = true
    owner.terminal(new Error('fixture failure'))
    expect(owner.isActiveGraphLease(lease)).toBe(false)
    owner.close()
    expect(owner.isActiveGraphLease(lease)).toBe(false)
  } finally {
    owner.close()
    unregister()
  }
})
