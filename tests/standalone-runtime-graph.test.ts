import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildRendererCompositionSource } from '../packages/cli/src/launcher/bundle.js'
import {
  createStandaloneRuntimeGraph,
  isStandaloneRuntimeGraph,
} from '../packages/cli/src/launcher/standalone-runtime-graph.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../packages/cli/src/standalone-permission-contract.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V4 } from '../packages/cli/src/permission-contracts.js'

const origin = 'http://127.0.0.1:43123'
const baseUrl = `${origin}/api/renderer/graphs/${'b'.repeat(64)}/`
const descriptor = {
  leaseId: 'a'.repeat(64),
  pluginId: 'generation-base',
  moduleGeneration: 'generation-1',
  baseUrl,
  entryUrl: baseUrl + 'module.js',
  initialStyleUrls: [baseUrl + 'style.css'],
}

it('issues a frozen same-origin runtime graph without original lease source or URLs', () => {
  const graph = createStandaloneRuntimeGraph(descriptor, origin)
  const scope = { origin, pluginId: descriptor.pluginId, generation: descriptor.moduleGeneration }
  expect(isStandaloneRuntimeGraph(graph, scope)).toBe(true)
  expect(Object.isFrozen(graph)).toBe(true)
  expect(graph.loadSource).toContain(descriptor.entryUrl)
  expect(graph.loadSource).not.toContain('cordisx-plugin-artifacts')
  expect(graph.loadSource).not.toMatch(/\beval\s*\(/u)
  expect(isStandaloneRuntimeGraph({ ...graph }, scope)).toBe(false)
  expect(isStandaloneRuntimeGraph(graph, { ...scope, pluginId: 'other' })).toBe(false)
  expect(() => createStandaloneRuntimeGraph({ ...descriptor, entryUrl: 'http://127.0.0.1:9999/module.js' }, origin))
    .toThrow()
  expect(() => createStandaloneRuntimeGraph(descriptor, 'https://example.test')).toThrow()
})

it('accepts only owner-issued graph values matching the active package and manager origin', async () => {
  const graph = createStandaloneRuntimeGraph(descriptor, origin)
  const digest = `sha256:${'c'.repeat(64)}` as const
  const item = {
    id: descriptor.pluginId,
    version: '1.0.0',
    digest,
    moduleGeneration: descriptor.moduleGeneration,
    enabled: true,
    dependencies: [],
  }
  const plugin = {
    id: item.id,
    entry: path.resolve('tests/fixtures/generation-base-plugin.ts'),
    enabled: true,
    config: {},
    package: { version: item.version, digest, moduleGeneration: item.moduleGeneration, dependencies: [] },
    runtimeGraph: graph,
  }
  const config = {
    version: 1 as const,
    rootDir: path.resolve('.'),
    codex: { debugPort: 9229 },
    providers: [],
    plugins: [plugin],
  }
  const activation = {
    $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
    schemaVersion: 1 as const,
    recordKind: 'active' as const,
    profileId: 'work',
    revision: 1,
    lastGoodRevision: 1,
    runtimeGeneration: 'owner-test',
    plugins: [item],
  }
  const owner = {
    rendererId: 'd'.repeat(64),
    profileId: 'work',
    generation: 'owner-test',
    managerOrigin: origin,
    isCurrent: vi.fn(() => true),
  }
  const options = {
    managerPresentationMode: 'standalone' as const,
    standaloneOwner: owner,
    profileId: 'work',
    generation: 'owner-test',
    pluginActivation: activation,
    initialRegistryEpoch: 0,
    permission: { profileId: 'work', policies: [] },
  }
  const composition = await buildRendererCompositionSource(config, options)
  expect(composition.metadataSource).toContain('hostKind: "standalone"')
  expect(composition.source).toContain(descriptor.entryUrl)
  expect(composition.source).not.toContain('cordisx-plugin-artifacts')
  expect(owner.isCurrent).toHaveBeenCalledTimes(2)
  const publicOrigin = 'https://manager.example.test'
  const publicBase = baseUrl.replace(origin, publicOrigin)
  const publicDescriptor = {
    ...descriptor,
    baseUrl: publicBase,
    entryUrl: publicBase + 'module.js',
    initialStyleUrls: [publicBase + 'style.css'],
  }
  const publicGraph = createStandaloneRuntimeGraph(publicDescriptor, publicOrigin)
  const publicComposition = await buildRendererCompositionSource({
    ...config,
    plugins: [{ ...plugin, runtimeGraph: publicGraph }],
  }, {
    ...options,
    standaloneOwner: { ...owner, managerOrigin: publicOrigin },
  })
  expect(publicComposition.source).toContain(publicDescriptor.entryUrl)
  await expect(buildRendererCompositionSource({
    ...config,
    plugins: [{ ...plugin, runtimeGraph: publicGraph }],
  }, {
    ...options,
    standaloneOwner: { ...owner, managerOrigin: 'https://other.example.test' },
  })).rejects.toThrow('plugin graph projection is unavailable')
  const { runtimeGraph: _runtimeGraph, ...metadata } = plugin
  void _runtimeGraph
  const unavailable = {
    ...metadata,
    entry: path.resolve('tests/fixtures/not-loaded.ts'),
    standaloneUnavailable: true as const,
    readme: '',
    readmes: {},
    documents: [],
  }
  const degraded = await buildRendererCompositionSource({ ...config, plugins: [unavailable] }, options)
  expect(degraded.source).toContain('standaloneUnavailable: true')
  expect(degraded.source).not.toContain(descriptor.entryUrl)
  const permissionManifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V4,
    schemaVersion: 4 as const,
    id: item.id,
    services: [],
    capabilities: [{ name: 'models.read' as const, required: false, scope: { providers: ['codex'] } }],
  }
  const permissionOnly = { ...unavailable, standalonePermissionManifest: permissionManifest }
  await expect(buildRendererCompositionSource({ ...config, plugins: [permissionOnly] }, options))
    .rejects.toThrow('unavailable permission projection is invalid')
  const permissionOptions = {
    ...options,
    standaloneOwner: { ...owner, installedPermissionPolicy: true },
    permission: { ...options.permission, bridgeToken: STANDALONE_PERMISSION_BINDING_MARKER },
  }
  const permissionComposition = await buildRendererCompositionSource({
    ...config,
    plugins: [permissionOnly],
  }, permissionOptions)
  expect(permissionComposition.source).toContain('standalonePermissionManifest')
  expect(permissionComposition.source).not.toContain(descriptor.entryUrl)
  const projectedSessions = { ...permissionOnly, standalonePolicySessions: ['session-a'] }
  await expect(buildRendererCompositionSource({ ...config, plugins: [projectedSessions] }, options))
    .rejects.toThrow('Session policy projection is invalid')
  const sessionComposition = await buildRendererCompositionSource(
    { ...config, plugins: [projectedSessions] },
    permissionOptions,
  )
  expect(sessionComposition.source).toContain('standalonePolicySessions: ["session-a"]')
  await expect(
    buildRendererCompositionSource({
      ...config,
      plugins: [{ ...projectedSessions, standalonePolicySessions: ['session-a', 'session-a'] }],
    }, permissionOptions),
  )
    .rejects.toThrow('Session policy projection is invalid')
  await expect(buildRendererCompositionSource({
    ...config,
    plugins: [{ ...permissionOnly, standaloneUnavailable: undefined }],
  }, permissionOptions)).rejects.toThrow('unavailable permission projection is invalid')
  await expect(buildRendererCompositionSource({
    ...config,
    plugins: [{ ...unavailable, config: { private: 'value' } }],
  }, options)).rejects.toThrow('unavailable plugin projection is invalid')
  await expect(buildRendererCompositionSource({
    ...config,
    plugins: [{ ...unavailable, runtimeGraph: graph }],
  }, options)).rejects.toThrow('unavailable plugin projection is invalid')
  await expect(buildRendererCompositionSource({
    ...config,
    plugins: [{ ...unavailable, enabled: false }],
  }, options)).rejects.toThrow('activation projection is stale')
  await expect(buildRendererCompositionSource({
    ...config,
    plugins: [{ ...plugin, runtimeGraph: { ...graph } }],
  }, options)).rejects.toThrow('plugin graph projection is unavailable')
  await expect(buildRendererCompositionSource({
    ...config,
    plugins: [{ ...plugin, runtimeGraph: undefined }],
  } as never, options)).rejects.toThrow('plugin graph projection is unavailable')
  await expect(buildRendererCompositionSource(config, {
    ...options,
    standaloneOwner: { ...owner, managerOrigin: 'http://127.0.0.1:43124' },
  })).rejects.toThrow('plugin graph projection is unavailable')
})

it('advertises configured policy review only for an owner-issued graph and permission channel', async () => {
  const graph = createStandaloneRuntimeGraph(descriptor, origin)
  const plugin = {
    id: descriptor.pluginId,
    entry: path.resolve('tests/fixtures/generation-base-plugin.ts'),
    enabled: true,
    config: {},
    runtimeGraph: graph,
  }
  const config = {
    version: 1 as const,
    rootDir: path.resolve('.'),
    codex: { debugPort: 9229 },
    providers: [],
    plugins: [plugin],
  }
  const owner = {
    rendererId: 'd'.repeat(64),
    profileId: 'work',
    generation: 'owner-test',
    managerOrigin: origin,
    configuredPluginPermissionPolicy: [plugin.id],
    isCurrent: () => true,
  }
  const options = {
    managerPresentationMode: 'standalone' as const,
    standaloneOwner: owner,
    profileId: 'work',
    generation: 'owner-test',
    pluginActivation: {
      $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
      schemaVersion: 1 as const,
      recordKind: 'active' as const,
      profileId: 'work',
      revision: 0,
      lastGoodRevision: 0,
      runtimeGeneration: 'owner-test',
      plugins: [],
    },
    initialRegistryEpoch: 0,
    permission: { profileId: 'work', policies: [], bridgeToken: STANDALONE_PERMISSION_BINDING_MARKER },
  }
  const result = await buildRendererCompositionSource(config, options)
  expect(result.metadataSource).toContain('standaloneConfiguredPluginPolicyReview')
  expect(result.metadataSource).toContain(plugin.id)
  await expect(buildRendererCompositionSource(config, {
    ...options,
    permission: { profileId: 'work', policies: [] },
  })).rejects.toThrow('owner scope is invalid')
  await expect(buildRendererCompositionSource(config, {
    ...options,
    standaloneOwner: { ...owner, configuredPluginPermissionPolicy: ['unissued'] },
  })).rejects.toThrow('owner scope is invalid')
  await expect(buildRendererCompositionSource({
    ...config,
    plugins: [{ ...plugin, runtimeGraph: { ...graph } }],
  }, options)).rejects.toThrow('owner scope is invalid')
})
