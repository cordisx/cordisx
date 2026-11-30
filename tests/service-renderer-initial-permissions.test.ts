import { beforeEach, expect, it, vi } from 'vitest'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V14 } from '../packages/cli/src/launcher/latest-runtime-manifest.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V11 } from '../packages/cli/src/usage-permissions.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V5 } from '../packages/cli/src/permission-contracts.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { loadStagedPluginPackage } from '../packages/cli/src/launcher/plugin-package.js'
import {
  inspectServiceRendererInitialPackage,
  loadServiceRendererInitialPackage,
  loadServiceRendererPackage,
} from '../packages/cli/src/cli/service-renderer-projection.js'
import { prepareServiceRendererInstalledGraphs } from '../packages/cli/src/cli/service-renderer-installed-graphs.js'

vi.mock('../packages/cli/src/launcher/plugin-package.js', async importOriginal => ({
  ...await importOriginal<typeof import('../packages/cli/src/launcher/plugin-package.js')>(),
  loadStagedPluginPackage: vi.fn(),
}))

const item = {
  id: 'fixture-plugin',
  version: '1.0.0',
  digest: `sha256:${'1'.repeat(64)}` as `sha256:${string}`,
  moduleGeneration: 'fixture-generation',
  enabled: true,
  dependencies: [],
}

function staged() {
  const service = { id: 'fixture-service', kind: 'managed-backend', owner: 'host' }
  return {
    manifest: {
      id: item.id,
      version: item.version,
      dependencies: [],
      runtimeManifest: {
        $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V14,
        schemaVersion: 14,
        id: item.id,
        capabilities: [] as unknown[],
        services: [service],
      },
    },
    serviceModules: [{ declaration: service }],
    managedServiceResources: [{ path: './fixture.mjs' }],
    entityTemplates: [] as unknown[],
    documents: [] as unknown[],
    browserArtifact: {},
  }
}

beforeEach(() => vi.mocked(loadStagedPluginPackage).mockReset())

it('admits the narrow initial managed slice while retaining the dynamic lifecycle gate', async () => {
  const value = staged()
  vi.mocked(loadStagedPluginPackage).mockResolvedValue(value as never)
  expect(await loadServiceRendererInitialPackage('/fixture', item)).toBe(value)
  await expect(loadServiceRendererPackage('/fixture', item)).rejects.toThrow('renderer-projection-plugin-unsupported')
})

it('admits only the supported service-free visual capability slice', async () => {
  const value = staged()
  const visual = {
    ...value,
    manifest: {
      ...value.manifest,
      runtimeManifest: {
        $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V11,
        schemaVersion: 11,
        id: item.id,
        name: 'Fixture',
        services: [],
        capabilities: [
          {
            name: 'ui.extension-points.render',
            required: true,
            scope: { extensionPoints: ['composer.frame.overlay'] },
          },
          {
            name: 'ui.extension-points.interact',
            required: false,
            scope: { extensionPoints: ['composer.frame.overlay'], events: ['drag'] },
          },
          { name: 'usage.read', required: false, scope: { profile: 'current' } },
        ],
      },
    },
    serviceModules: [],
    managedServiceResources: [],
  }
  vi.mocked(loadStagedPluginPackage).mockResolvedValue(visual as never)
  expect(await loadServiceRendererPackage('/fixture', item)).toBe(visual)
  expect(await loadServiceRendererInitialPackage('/fixture', item)).toBe(visual)
  for (
    const capability of [
      { name: 'usage.read', required: true, scope: { profile: 'current' } },
      {
        name: 'ui.extension-points.interact',
        required: true,
        scope: { extensionPoints: ['composer.frame.overlay'], events: ['drag'] },
      },
      { name: 'models.read', required: false, scope: { providers: ['codex'], unexpected: true } },
    ]
  ) {
    vi.mocked(loadStagedPluginPackage).mockResolvedValueOnce({
      ...visual,
      manifest: {
        ...visual.manifest,
        runtimeManifest: { ...visual.manifest.runtimeManifest, capabilities: [capability] },
      },
    } as never)
    await expect(loadServiceRendererPackage('/fixture', item)).rejects.toThrow('renderer-projection-plugin-unsupported')
  }
})

it('admits service-free model reads with a provider-only scope', async () => {
  const value = staged()
  for (const required of [false, true]) {
    const model = {
      ...value,
      manifest: {
        ...value.manifest,
        runtimeManifest: {
          $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V11,
          schemaVersion: 11,
          id: item.id,
          name: 'Fixture',
          services: [],
          capabilities: [{ name: 'models.read', required, scope: { providers: ['codex'] } }],
        },
      },
      serviceModules: [],
      managedServiceResources: [],
    }
    vi.mocked(loadStagedPluginPackage).mockResolvedValue(model as never)
    expect(await loadServiceRendererPackage('/fixture', item)).toBe(model)
    expect(await loadServiceRendererInitialPackage('/fixture', item)).toBe(model)
  }
})

it('admits optional Agent and Session declarations without granting unavailable runtime operations', async () => {
  const value = staged()
  const scope = { sessionIds: { kind: 'host-route-param', routeId: 'session.timeline', param: 'sessionId' } }
  const runtime = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V5,
    schemaVersion: 5,
    id: item.id,
    name: 'Session fixture',
    services: [],
    capabilities: ['sessions.get', 'sessions.read', 'sessions.subscribe', 'agents.create', 'approvals.answer'].map(
      name => ({
        name,
        required: false,
        scope,
      }),
    ),
  }
  const optional = {
    ...value,
    manifest: { ...value.manifest, runtimeManifest: runtime },
    serviceModules: [],
    managedServiceResources: [],
  }
  vi.mocked(loadStagedPluginPackage).mockResolvedValue(optional as never)
  expect(await loadServiceRendererPackage('/fixture', item)).toBe(optional)
  expect(await loadServiceRendererInitialPackage('/fixture', item)).toBe(optional)
  for (
    const capabilities of [
      [{ name: 'sessions.get', required: true, scope }],
      [{ name: 'agents.create', required: true, scope }],
      [{ name: 'sessions.subscribe', required: false, scope: { sessionIds: '*' } }],
      [],
    ]
  ) {
    vi.mocked(loadStagedPluginPackage).mockResolvedValueOnce({
      ...optional,
      manifest: { ...optional.manifest, runtimeManifest: { ...runtime, capabilities } },
    } as never)
    await expect(loadServiceRendererPackage('/fixture', item)).rejects.toThrow('renderer-projection-plugin-unsupported')
  }
})

it('admits modern UI or model graphs with optional Sessions while rejecting required Sessions', async () => {
  const value = staged()
  const session = {
    name: 'sessions.get',
    required: false,
    scope: { sessionIds: { kind: 'host-route-param', routeId: 'session.timeline', param: 'sessionId' } },
  }
  const model = { name: 'models.read', required: true, scope: { providers: ['codex'] } }
  const optionalUsage = { name: 'usage.read', required: false, scope: { profile: 'current' } }
  const optionalInteraction = {
    name: 'ui.extension-points.interact',
    required: false,
    scope: { extensionPoints: ['composer.frame.overlay'], events: ['drag'] },
  }
  const ui = {
    name: 'ui.extension-points.render',
    required: true,
    scope: { extensionPoints: ['composer.frame.overlay'] },
  }
  const runtime = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
    schemaVersion: 13,
    id: item.id,
    services: [],
    capabilities: [session, ui],
  }
  const prepared = {
    ...value,
    manifest: { ...value.manifest, runtimeManifest: runtime },
    serviceModules: [],
    managedServiceResources: [],
  }
  for (
    const capabilities of [
      [session, ui],
      [session, model, ui],
      [session, ui, optionalUsage],
      [session, model, ui, optionalInteraction],
    ]
  ) {
    const candidate = { ...prepared, manifest: { ...prepared.manifest, runtimeManifest: { ...runtime, capabilities } } }
    vi.mocked(loadStagedPluginPackage).mockResolvedValueOnce(candidate as never)
    expect(await loadServiceRendererPackage('/fixture', item)).toBe(candidate)
  }
  for (
    const capabilities of [
      [{ ...session, required: true }, ui],
      [{ ...session, required: true }, model],
      [session, model, { ...optionalUsage, required: true }],
      [session, model, { ...optionalInteraction, required: true }],
    ]
  ) {
    vi.mocked(loadStagedPluginPackage).mockResolvedValueOnce({
      ...prepared,
      manifest: { ...prepared.manifest, runtimeManifest: { ...runtime, capabilities } },
    } as never)
    await expect(loadServiceRendererPackage('/fixture', item)).rejects.toThrow('renderer-projection-plugin-unsupported')
  }
})

it('classifies only owner-matched service-free packages as safe to omit', async () => {
  const safe = staged()
  safe.manifest.runtimeManifest.services = []
  safe.manifest.runtimeManifest.capabilities.push({ name: 'models.read', required: true, scope: {} })
  safe.serviceModules = []
  safe.managedServiceResources = []
  vi.mocked(loadStagedPluginPackage).mockResolvedValueOnce(safe as never)
  expect(await inspectServiceRendererInitialPackage('/fixture', item)).toMatchObject({
    supported: false,
    safeToOmit: true,
  })
  const service = staged()
  service.manifest.runtimeManifest.capabilities.push({
    name: 'usage.read',
    required: true,
    scope: { profile: 'current' },
  })
  vi.mocked(loadStagedPluginPackage).mockResolvedValueOnce(service as never)
  expect(await inspectServiceRendererInitialPackage('/fixture', item)).toMatchObject({
    supported: false,
    safeToOmit: false,
  })
  safe.manifest.id = 'other-plugin'
  vi.mocked(loadStagedPluginPackage).mockResolvedValueOnce(safe as never)
  await expect(inspectServiceRendererInitialPackage('/fixture', item))
    .rejects.toThrow('renderer-projection-plugin-unsupported')
})

it('still rejects an unsupported managed package instead of omitting its service graph', async () => {
  const value = staged()
  value.manifest.runtimeManifest.capabilities.push({
    name: 'usage.read',
    required: true,
    scope: { profile: 'current' },
  })
  vi.mocked(loadStagedPluginPackage).mockResolvedValue(value as never)
  const server = vi.fn()
  await expect(prepareServiceRendererInstalledGraphs({
    homeDir: '/fixture',
    plugins: [item],
    unprojectedConfigIds: new Set([item.id]),
    managedServiceUIAvailable: true,
    leases: [],
    server,
    current: () => true,
  })).rejects.toThrow('renderer-bootstrap-plugin-unsupported')
  expect(server).not.toHaveBeenCalled()
})

it('admits mixed Host services with optional Platform declarations only for the initial projection', async () => {
  const value = staged()
  const provider = {
    id: 'fixture-provider',
    kind: 'platform-provider',
    owner: 'host',
    entry: './provider.mjs',
    schema: 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/provider.v1.schema.json',
    applicationMode: 'service-restart',
  }
  value.manifest.runtimeManifest.services.push(provider)
  value.serviceModules.push({ declaration: provider })
  value.manifest.runtimeManifest.capabilities.push(
    { name: 'models.read', required: false, scope: {} },
    { name: 'turns.submit', required: false, scope: { runtime: 'exact-request' } },
  )
  vi.mocked(loadStagedPluginPackage).mockResolvedValue(value as never)
  expect(await loadServiceRendererInitialPackage('/fixture', item)).toBe(value)
  await expect(loadServiceRendererPackage('/fixture', item)).rejects.toThrow('renderer-projection-plugin-unsupported')
})

it('rejects declared permissions, unrelated services, documents and mismatched owner metadata', async () => {
  const cases = [
    () => {
      const value = staged()
      value.manifest.runtimeManifest.capabilities.push({ id: 'fixture-permission' })
      return value
    },
    () => {
      const value = staged()
      value.manifest.runtimeManifest.capabilities.push({
        name: 'usage.read',
        required: true,
        scope: { profile: 'current' },
      })
      return value
    },
    () => {
      const value = staged()
      value.manifest.runtimeManifest.capabilities.push({ name: 'connector.send', required: false, scope: {} })
      return value
    },
    () => {
      const value = staged()
      value.manifest.runtimeManifest.services[0]!.kind = 'platform-provider'
      return value
    },
    () => {
      const value = staged()
      value.manifest.runtimeManifest.services[0]!.owner = 'foreign'
      return value
    },
    () => {
      const value = staged()
      value.serviceModules = []
      return value
    },
    () => {
      const value = staged()
      value.entityTemplates.push({})
      return value
    },
    () => {
      const value = staged()
      value.documents.push({})
      return value
    },
    () => {
      const value = staged()
      value.manifest.id = 'other-plugin'
      return value
    },
  ]
  for (const create of cases) {
    vi.mocked(loadStagedPluginPackage).mockResolvedValueOnce(create() as never)
    await expect(loadServiceRendererInitialPackage('/fixture', item)).rejects.toThrow(
      'renderer-projection-plugin-unsupported',
    )
  }
})
