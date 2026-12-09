import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React, { act } from 'react'
import * as tar from 'tar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createManagerRendererMarketplaceChannel } from '../packages/cli/src/cli/manager-renderer-marketplace.js'
import type { ManagerRendererChannelContext } from '../packages/cli/src/cli/manager-renderer-sessions.js'
import { createServiceRendererModels } from '../packages/cli/src/cli/service-renderer-models.js'
import { ServiceRendererRuntimeGrants } from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { createServiceRendererTasks } from '../packages/cli/src/cli/service-renderer-tasks.js'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { stageLocalPluginArchive } from '../packages/cli/src/launcher/configured-plugin-archive.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V14 } from '../packages/cli/src/launcher/latest-runtime-manifest.js'
import {
  OfficialPluginProvenanceAuthority,
  recordOfficialOwnerArchiveReceipt,
} from '../packages/cli/src/launcher/official-plugin-provenance.js'
import { PLUGIN_PACKAGE_SCHEMA_V13, PLUGIN_PACKAGE_SCHEMA_V14 } from '../packages/cli/src/launcher/packages/manifest.js'
import { PluginActivationStore } from '../packages/cli/src/launcher/plugin-activation.js'
import { loadStagedPluginPackage } from '../packages/cli/src/launcher/plugin-package.js'
import { PluginPackageReadbackProof } from '../packages/cli/src/launcher/plugin-package-readback-proof.js'
import type { PluginManagementSnapshot } from '../packages/cli/src/management/contracts.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { BrowserPluginManagementBinding } from '../packages/cli/src/renderer/management-binding.js'
import type { ManagerModel } from '../packages/cli/src/renderer/manager.js'
import { installReactCordisXManager } from '../packages/cli/src/renderer/manager/install.js'
import {
  createManagerMarketplaceStore,
  useMarketplaceSnapshot,
} from '../packages/cli/src/renderer/manager/model/marketplace-store.js'
import { HostManagerNavigationController } from '../packages/cli/src/renderer/manager/navigation-controller.js'
import { MARKETPLACE_FEED_CACHE_KEY } from '../packages/cli/src/renderer/marketplace-cache.js'
import { normalizeMarketplaceSource, OFFICIAL_MARKETPLACE_SOURCE } from '../packages/cli/src/renderer/marketplace.js'
import { nativeModelProviderRegistry } from '../packages/cli/src/renderer/model-providers.js'
import type { ManagedManagerPageMount } from '../packages/cli/src/renderer/navigation-pages.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { managerSnapshot, reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  BrandMark: () => <span />,
  createBrandMarkElement: (doc: Document) => doc.createElement('span'),
}))

const tempRoots: string[] = []

async function makeWritableRecursive(target: string): Promise<void> {
  await chmod(target, 0o700).catch(() => undefined)
  const entries = await readdir(target, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    entries.map(entry =>
      entry.isDirectory()
        ? makeWritableRecursive(path.join(target, entry.name))
        : chmod(path.join(target, entry.name), 0o600).catch(() => undefined)
    ),
  )
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map(async root => {
      await makeWritableRecursive(root)
      await rm(root, { recursive: true, force: true })
    }),
  )
})

function sha256(content: string | Uint8Array): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`
}

async function createTempHome(): Promise<{
  readonly root: string
  readonly homeDir: string
  readonly configPath: string
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-hydration-perf-'))
  tempRoots.push(root)
  const homeDir = path.join(root, 'home')
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  return { root, homeDir, configPath }
}

const SAMPLE_FEED = JSON.stringify({
  $schema: 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/marketplace-feed.v3.schema.json',
  schemaVersion: 3,
  generatedAt: '2026-12-08T12:00:00Z',
  trust: {
    authority: 'cordisx.marketplace.codeowners/v1',
    root: OFFICIAL_MARKETPLACE_SOURCE,
    grantModel: 'protected-merge-chain-v1',
    cryptographicAttestation: 'unsupported',
  },
  fallbackLocale: 'en',
  name: 'CordisX Marketplace',
  homepage: 'https://cordisx.github.io/marketplace/',
  official: [],
  certifications: [],
  plugins: [
    {
      $schema:
        'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/marketplace-plugin.v3.schema.json',
      schemaVersion: 3,
      id: 'conversations',
      fallbackLocale: 'en',
      name: 'Conversations',
      description: 'Official conversations workspace.',
      version: '0.1.0',
      source: 'https://github.com/cordisx/plugin-conversations',
      artifact: {
        publisherIdentity: 'npm:@cordisx',
        packageNamespace: '@cordisx',
        packageName: '@cordisx/plugin-conversations',
        downloadUrl: 'https://github.com/cordisx/plugin-conversations/releases/download/v0.1.0/conversations-0.1.0.tgz',
        integrity: `sha256:${'a'.repeat(64)}`,
      },
      license: 'MIT',
      compatibility: { cordisx: '^0.1.0' },
      authors: [{ name: 'CordisX' }],
      keywords: ['chat'],
    },
  ],
})

describe('Web Manager fast hydration & SWR performance invariants', () => {
  it('caches verified large managed-service runtime resources across readbacks while rejecting tampered files', async () => {
    const { root, homeDir } = await createTempHome()
    const pkgRoot = path.join(root, 'large-service', 'package')
    await mkdir(path.join(pkgRoot, 'dist'), { recursive: true })
    await mkdir(path.join(pkgRoot, 'services'), { recursive: true })
    await mkdir(path.join(pkgRoot, 'bin'), { recursive: true })
    const largeBinary = Buffer.alloc(96 * 1024, 0x5a)
    const binaryDigest = sha256(largeBinary)
    const definitionSchema =
      'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/managed-service-definition.v1.schema.json'
    const runtimeManifest = {
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V14,
      schemaVersion: 14,
      id: 'large-svc',
      name: 'Large Service',
      capabilities: [],
      services: [
        {
          id: 'daemon',
          kind: 'managed-backend',
          owner: 'host',
          entry: './services/daemon.mjs',
          definitionSchema,
          consumerGrants: [],
          runtimeResources: [
            {
              path: './bin/daemon-bin',
              mode: 'executable',
              byteLength: largeBinary.byteLength,
              digest: binaryDigest,
            },
          ],
        },
      ],
    }
    const runtimeText = `${JSON.stringify(runtimeManifest, null, 2)}\n`
    const cordisxPkg = {
      $schema: PLUGIN_PACKAGE_SCHEMA_V14,
      schemaVersion: 14,
      id: 'large-svc',
      version: '1.0.0',
      entry: './dist/index.js',
      readme: './README.md',
      canonicalSource: 'https://github.com/cordisx/plugin-large-svc',
      distribution: { mode: 'explicit-local-v1', signature: 'unsupported' },
      compatibility: { runtimeAbi: 1, protocolSchemas: [CORDISX_PLUGIN_MANIFEST_SCHEMA_V14] },
      dependencies: [],
      runtimeManifest: {
        path: './runtime-manifest.json',
        schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V14,
        digest: sha256(runtimeText),
      },
    }
    await Promise.all([
      writeFile(
        path.join(pkgRoot, 'package.json'),
        `${JSON.stringify({ name: '@cordisx/plugin-large-svc', version: '1.0.0', type: 'module' }, null, 2)}\n`,
      ),
      writeFile(path.join(pkgRoot, 'cordisx-package.json'), `${JSON.stringify(cordisxPkg, null, 2)}\n`),
      writeFile(path.join(pkgRoot, 'runtime-manifest.json'), runtimeText),
      writeFile(path.join(pkgRoot, 'README.md'), '# Large Service\n'),
      writeFile(
        path.join(pkgRoot, 'dist', 'index.js'),
        'export const name = "large-svc";\nexport function apply() {}\n',
      ),
      writeFile(path.join(pkgRoot, 'services', 'daemon.mjs'), 'export async function apply() {}\n'),
      writeFile(path.join(pkgRoot, 'bin', 'daemon-bin'), largeBinary, { mode: 0o755 }),
    ])
    const archivePath = path.join(root, 'large-svc-1.0.0.tgz')
    await tar.c({ gzip: true, file: archivePath, cwd: path.dirname(pkgRoot) }, ['package'])
    const integrity = sha256(await readFile(archivePath))
    const staged = await stageLocalPluginArchive(homeDir, archivePath, 'large-svc', {
      version: '1.0.0',
      canonicalSource: 'https://github.com/cordisx/plugin-large-svc',
      integrity,
    })

    const proof = new PluginPackageReadbackProof()
    const first = await loadStagedPluginPackage(homeDir, staged.digest, proof)
    const second = await loadStagedPluginPackage(homeDir, staged.digest, proof)
    expect(second.digest).toBe(first.digest)
    expect(second.managedServiceResources[0]?.contents).toBe(first.managedServiceResources[0]?.contents)

    // Mutate 1 byte of the large binary in-place (changing mode & mtimeNs/ctimeNs) and ensure tamper detection triggers
    const packageDir = path.join(homeDir, 'packages', 'sha256', staged.digest.slice('sha256:'.length))
    const stagedBin = path.join(packageDir, 'bin', 'daemon-bin')
    await chmod(packageDir, 0o700)
    await chmod(path.dirname(stagedBin), 0o700)
    await chmod(stagedBin, 0o700)
    const mutated = Buffer.from(largeBinary)
    mutated[0] = 0x00
    await writeFile(stagedBin, mutated, { mode: 0o500 })
    await expect(loadStagedPluginPackage(homeDir, staged.digest, proof)).rejects.toThrow(/integrity/i)
  })

  it('serves repeated OfficialPluginProvenanceAuthority.lookupCurrent via stat watermark and invalidates on receipt write', async () => {
    const { root, homeDir, configPath } = await createTempHome()
    const canonicalSource = 'https://github.com/cordisx/plugin-conversations'
    const pkgRoot = path.join(root, 'conv', 'package')
    await mkdir(path.join(pkgRoot, 'dist'), { recursive: true })
    const runtime = {
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
      schemaVersion: 13,
      id: 'conversations',
      name: 'Conversations',
      services: [],
      capabilities: [{ name: 'models.read', required: false, scope: {} }],
    }
    const runtimeText = `${JSON.stringify(runtime, null, 2)}\n`
    const cordisxPkg = {
      $schema: PLUGIN_PACKAGE_SCHEMA_V13,
      schemaVersion: 13,
      id: 'conversations',
      version: '0.1.2',
      entry: './dist/index.js',
      readme: './README.md',
      canonicalSource,
      distribution: { mode: 'explicit-local-v1', signature: 'unsupported' },
      compatibility: { runtimeAbi: 1, protocolSchemas: [CORDISX_PLUGIN_MANIFEST_SCHEMA_V13] },
      dependencies: [],
      runtimeManifest: {
        path: './runtime-manifest.json',
        schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
        digest: sha256(runtimeText),
      },
    }
    await Promise.all([
      writeFile(
        path.join(pkgRoot, 'package.json'),
        `${JSON.stringify({ name: '@cordisx/plugin-conversations', version: '0.1.2', type: 'module' }, null, 2)}\n`,
      ),
      writeFile(path.join(pkgRoot, 'cordisx-package.json'), `${JSON.stringify(cordisxPkg, null, 2)}\n`),
      writeFile(path.join(pkgRoot, 'runtime-manifest.json'), runtimeText),
      writeFile(path.join(pkgRoot, 'README.md'), '# Conversations\n'),
      writeFile(
        path.join(pkgRoot, 'dist', 'index.js'),
        'export const name = "conversations";\nexport function apply() {}\n',
      ),
    ])
    const archivePath = path.join(root, 'conversations-0.1.2.tgz')
    await tar.c({ gzip: true, file: archivePath, cwd: path.dirname(pkgRoot) }, ['package'])
    const integrity = sha256(await readFile(archivePath))
    const staged = await stageLocalPluginArchive(homeDir, archivePath, 'conversations', {
      version: '0.1.2',
      canonicalSource,
      integrity,
    })

    const authority = await OfficialPluginProvenanceAuthority.open({
      homeDir,
      configPath,
      profileId: 'default',
      watchConfig: false,
      fetcher: async url => ({ url, status: 503, text: '' }),
    })
    try {
      const target = { source: canonicalSource, pluginId: 'conversations', version: '0.1.2', integrity }
      expect((await authority.lookupCurrent(target)).projection).toBeUndefined()
      // Second lookup hits watermark fast path
      expect((await authority.lookupCurrent(target)).projection).toBeUndefined()

      // Writing an owner CLI receipt updates receiptPath stat fingerprint and invalidates watermark immediately
      await recordOfficialOwnerArchiveReceipt({
        homeDir,
        profileId: 'default',
        pluginId: 'conversations',
        canonicalSource,
        version: '0.1.2',
        digest: staged.digest,
        integrity,
      })
      const store = new PluginActivationStore(homeDir, 'default', 'gen-1')
      await store.writeCandidate({
        $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
        schemaVersion: 1,
        recordKind: 'candidate',
        transactionId: 'tx-1',
        profileId: 'default',
        revision: 1,
        lastGoodRevision: 0,
        runtimeGeneration: 'gen-1',
        plugins: [{
          id: 'conversations',
          version: '0.1.2',
          digest: staged.digest,
          moduleGeneration: 'conv-1',
          enabled: true,
          dependencies: [],
          canonicalSource,
        }],
      })
      await store.commitCandidate('tx-1')

      const updated = await authority.lookupCurrent(target)
      expect(updated.projection).toMatchObject({
        pluginId: 'conversations',
        source: canonicalSource,
        version: '0.1.2',
        integrity,
      })
    } finally {
      await authority.dispose()
    }
  })

  it('serves marketplace feeds immediately from certified/disk SWR cache and revalidates in background', async () => {
    const { homeDir } = await createTempHome()
    const feedUrl = 'https://raw.githubusercontent.com/cordisx/marketplace/main/marketplace.json'
    const certifiedDir = path.join(homeDir, 'state', 'marketplace-certified')
    await mkdir(certifiedDir, { recursive: true, mode: 0o700 })
    await writeFile(
      path.join(certifiedDir, 'default.v1.json'),
      JSON.stringify({
        contract: 'cordisx.launcher-marketplace-certified-authority/v1',
        revision: 1,
        projectionDigest: `sha256:${'0'.repeat(64)}`,
        sources: {
          [feedUrl]: {
            enabled: true,
            generatedAt: '2026-12-08T12:00:00Z',
            digest: sha256(SAMPLE_FEED),
            feedText: SAMPLE_FEED,
            requiresNewer: false,
          },
        },
      }),
      { mode: 0o600 },
    )

    let releaseRevalidation!: () => void
    const revalidationGate = new Promise<void>(resolve => releaseRevalidation = resolve)
    const updatedFeed = SAMPLE_FEED.replace('"0.1.0"', '"0.1.1"')
    const fetchFeed = vi.fn(async (url: string) => {
      await revalidationGate
      return { url, status: 200, text: updatedFeed }
    })
    const service = {
      query: async () => ({ sources: [{ url: OFFICIAL_MARKETPLACE_SOURCE, enabled: true }] }),
    } as unknown as Pick<PluginManagementService, 'query'>
    const controller = new AbortController()
    const context: ManagerRendererChannelContext = {
      rendererId: 'renderer-1',
      profileId: 'default',
      ownerGeneration: 'gen-1',
      signal: controller.signal,
      admitted: true,
    }
    const channel = createManagerRendererMarketplaceChannel({
      homeDir,
      profileId: 'default',
      generation: 'gen-1',
      service,
      isCurrent: () => true,
      fetchFeed,
      revalidateAfterMs: 1_000,
    })

    // First request resolves immediately from certified seed even while fetchFeed is blocked on revalidationGate!
    const first = await channel.prepare(JSON.stringify({ requestId: 'req-1', url: feedUrl }), context).dispatch()
    expect(first).toEqual({ requestId: 'req-1', ok: true, status: 200, text: SAMPLE_FEED })
    expect(fetchFeed).toHaveBeenCalledTimes(1)

    // Complete background revalidation and verify updated feed is served from cache + persisted on disk
    releaseRevalidation()
    await new Promise(resolve => setTimeout(resolve, 30))
    const second = await channel.prepare(JSON.stringify({ requestId: 'req-2', url: feedUrl }), context).dispatch()
    expect(second).toEqual({ requestId: 'req-2', ok: true, status: 200, text: updatedFeed })

    const diskCache = JSON.parse(
      await readFile(path.join(homeDir, 'state', 'marketplace-feed-cache', 'default.v1.json'), 'utf8'),
    ) as { feeds: Record<string, { text: string }> }
    expect(diskCache.feeds[feedUrl]?.text).toContain('"0.1.1"')
  })

  it('hydrates localStorage marketplace SWR cache (including secondary feeds) with pluginManagement and skips background fetch until Marketplace mounts', async () => {
    const fixture = reactManagerFixture()
    const secondaryUrl = normalizeMarketplaceSource('https://cdn.example.com/cordisx/marketplace.json')
    const secondaryFeed = SAMPLE_FEED.replace('"conversations"', '"enterprise-suite"')
    fixture.dom.window.localStorage.setItem(
      MARKETPLACE_FEED_CACHE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          { url: normalizeMarketplaceSource(OFFICIAL_MARKETPLACE_SOURCE), text: SAMPLE_FEED, storedAt: Date.now() },
          { url: secondaryUrl, text: secondaryFeed, storedAt: Date.now() },
        ],
      }),
    )
    const fetchSpy = vi.fn(async (url: string) =>
      new Response(url === secondaryUrl ? secondaryFeed : SAMPLE_FEED, { status: 200 })
    )
    fixture.dom.window.fetch = fetchSpy as unknown as typeof fetch

    const managementSnap: PluginManagementSnapshot = {
      profileId: 'default',
      revision: 1,
      sources: [
        { url: OFFICIAL_MARKETPLACE_SOURCE, enabled: true },
        { url: secondaryUrl, enabled: true },
      ],
      hiddenCatalogEntries: [],
      migrations: { legacyBrowserSourcesV2: true },
      runtime: { kind: 'active', runtimeGeneration: 'gen-1' },
      activationRevision: 1,
      plugins: [],
    }
    const binding = {
      query: vi.fn(async () => managementSnap),
      subscribe: vi.fn(() => () => {}),
      mutate: vi.fn(),
      migrateLegacySources: vi.fn(),
    }
    const store = createManagerMarketplaceStore(fixture.document, binding as never)
    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      // Both official and secondary CDN feeds hydrated immediately from localStorage WITHOUT premature pruning or remote fetch!
      expect(store.model.snapshot().plugins.map(item => item.id).sort()).toEqual(['conversations', 'enterprise-suite'])
      expect(fetchSpy).not.toHaveBeenCalled()

      // Mounting a consumer via useMarketplaceSnapshot triggers background SWR revalidation
      function Consumer() {
        const snap = useMarketplaceSnapshot(store.model)
        return <div data-plugin-count={snap.plugins.length} />
      }
      await fixture.render(<Consumer />)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 30))
      })
      expect(fixture.element('[data-plugin-count="2"]')).toBeDefined()
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    } finally {
      store.dispose()
      await fixture.dispose()
    }
  })

  it('coalesces concurrent BrowserPluginManagementBinding.query and nativeModelProviderRegistry loads, and aborts in-flight read RPCs on F5 retire', async () => {
    // 1. BrowserPluginManagementBinding.query coalescing
    const fixture = reactManagerFixture()
    let sentRequests: Array<{ requestId: string }> = []
    ;(fixture.dom.window as unknown as Record<string, unknown>).__cordisxPluginManagementRequestV1 = (raw: string) => {
      sentRequests.push(JSON.parse(raw) as { requestId: string })
    }
    const prevWindow = globalThis.window
    ;(globalThis as unknown as { window: Window }).window = fixture.dom.window as unknown as Window
    try {
      const binding = new BrowserPluginManagementBinding('t'.repeat(64), 'default')
      const p1 = binding.query()
      const p2 = binding.query()
      const p3 = binding.query()
      expect(sentRequests).toHaveLength(1)
      ;(fixture.dom.window as unknown as Record<string, (p: string) => void>).__cordisxPluginManagementReceiveV1!(
        JSON.stringify({
          requestId: sentRequests[0]!.requestId,
          ok: true,
          value: {
            profileId: 'default',
            revision: 3,
            sources: [],
            hiddenCatalogEntries: [],
            migrations: { legacyBrowserSourcesV2: true },
            runtime: { kind: 'active', runtimeGeneration: 'g' },
            activationRevision: 1,
            plugins: [],
          },
        }),
      )
      const [r1, r2, r3] = await Promise.all([p1, p2, p3])
      expect(r1.revision).toBe(3)
      expect(r2.revision).toBe(3)
      expect(r3.revision).toBe(3)
      binding.dispose()
    } finally {
      ;(globalThis as unknown as { window: Window }).window = prevWindow
      await fixture.dispose()
    }

    // 2. nativeModelProviderRegistry concurrent refresh coalescing
    let releaseManaged!: () => void
    const managedGate = new Promise<void>(resolve => releaseManaged = resolve)
    const managedCalls = vi.fn(async () => {
      await managedGate
      return [{ providerId: 'codex', pluginId: 'codex', models: [{ id: 'gpt-5', label: 'GPT-5' }] }]
    })
    const registry = nativeModelProviderRegistry({ nativeProviders: managedCalls })
    const refreshes = Promise.all([registry.refresh(), registry.refresh(), registry.refresh()])
    expect(managedCalls).toHaveBeenCalledTimes(1)
    releaseManaged()
    await refreshes
    expect(registry.snapshot().providers.map(p => p.providerId)).toEqual(['codex'])
    registry.dispose()

    // 3. Abortable service-renderer-tasks & service-renderer-models read dispatch
    const abortController = new AbortController()
    const neverEnding = new Promise<never>(() => {})
    const webContext = {
      rendererId: 'f'.repeat(64),
      profileId: 'default',
      ownerGeneration: 'gen-1',
      signal: abortController.signal,
      admitted: true,
    }
    const alias = `https://renderer.cordisx.invalid/plugin/${'e'.repeat(64)}`
    const manifest = {
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
      schemaVersion: 13,
      id: 'conversations',
      name: 'Conversations',
      services: [],
      capabilities: [
        { name: 'models.read', required: false, scope: {} },
        { name: 'tasks.catalog.read', required: false, scope: {} },
      ],
    }
    const digest = `sha256:${'1'.repeat(64)}` as const
    const evidence = {
      kind: 'installed' as const,
      identity: { id: 'conversations', source: alias },
      ownerIdentity: { id: 'conversations', source: 'https://github.com/cordisx/plugin-conversations' },
      moduleGeneration: 'conv-1',
      digest,
      artifact: { version: '0.1.0', integrity: digest },
      policies: [],
      isCurrent: () => true,
    }
    const bootstrap = {
      permissionAccess: {
        evidence: () => evidence,
        isCurrentEvidence: () => true,
        snapshot: () => [],
        runtimeOnceGrants: new ServiceRendererRuntimeGrants(),
      },
    }
    const documents = {
      principal: () => ({
        kind: 'active',
        identity: evidence.identity,
        ownerIdentity: evidence.ownerIdentity,
        moduleGeneration: 'conv-1',
        isCurrent: () => true,
      }),
    }
    const loadPackage = (async () => ({
      digest,
      artifactIntegrity: digest,
      identitySource: 'https://github.com/cordisx/plugin-conversations',
      manifest: { id: 'conversations', version: '0.1.0', runtimeManifest: manifest },
    })) as unknown as typeof loadStagedPluginPackage
    const lookup = async () => ({
      $schema: 'https://cordisx.dev/schemas/certified-permission-projection.v1.json',
      schemaVersion: 1,
      kind: 'cordisx-certified-permission-eligibility',
      status: 'active',
      source: 'https://github.com/cordisx/plugin-conversations',
      pluginId: 'conversations',
      version: '0.1.0',
      integrity: digest,
      reviewedAt: '2026-12-08T00:00:00Z',
      expiresAt: '2027-12-08T00:00:00Z',
      policy: { id: 'cordisx-official-provenance', version: '1.0.0' },
      reviewer: {
        authority: 'cordisx.official-provenance/v1',
        evidenceRef: 'https://github.com/cordisx/plugin-conversations',
      },
      fingerprint: digest,
      revision: '2026-12-08T00:00:00Z',
    })

    const tasksChannel = createServiceRendererTasks({
      homeDir: '/tmp',
      profileId: 'default',
      documents: documents as never,
      bootstrap: bootstrap as never,
      platform: { listTasks: () => neverEnding } as never,
      loadPackage,
      certifiedPermissionForArtifact: lookup as never,
    })
    const modelsChannel = createServiceRendererModels({
      homeDir: '/tmp',
      profileId: 'default',
      documents: documents as never,
      bootstrap: bootstrap as never,
      catalog: () => neverEnding,
      loadPackage,
      certifiedPermissionForArtifact: lookup as never,
    })
    const token = '2'.repeat(64)
    const taskPromise = tasksChannel.prepare(
      JSON.stringify({
        version: 1,
        requestId: 't-1',
        token,
        authorizationRequestId: 'a-1',
        operation: 'list',
        input: {},
      }),
      webContext,
    ).dispatch()
    const modelPromise = modelsChannel.prepare(
      JSON.stringify({ version: 1, requestId: 'm-1', token, authorizationRequestId: 'a-2' }),
      webContext,
    ).dispatch()

    await new Promise(resolve => setTimeout(resolve, 10))
    abortController.abort()
    await expect(taskPromise).resolves.toMatchObject({ ok: true, value: { ok: false } })
    await expect(modelPromise).resolves.toMatchObject({ ok: true, value: { ok: false } })
  })

  it('keeps active plugin ManagerContentPage warm across Settings route transitions and tears down on modal close', async () => {
    const fixture = reactManagerFixture()
    fixture.document.body.innerHTML = '<button id="native-trigger" type="button">Trigger</button>'
    const controller = new HostManagerNavigationController()
    const mountSpy = vi.fn(
      async (
        _id: string,
        reference: { readonly id: string },
        container: HTMLElement,
        options?: { headerActions?: HTMLElement },
      ): Promise<ManagedManagerPageMount> => {
        const body = container.ownerDocument.createElement('div')
        body.dataset.warmPluginBody = reference.id
        container.append(body)
        if (options?.headerActions) {
          const action = container.ownerDocument.createElement('button')
          action.dataset.warmHeaderAction = 'true'
          action.textContent = 'New Chat'
          options.headerActions.append(action)
        }
        const abort = new AbortController()
        return {
          owner: 'conversations',
          contributionId: 'conversations:open-web',
          routeId: 'conversations:web-chat',
          pageId: 'conversations:web-chat',
          signal: abort.signal,
          abort: () => abort.abort(),
          dispose: async () => body.remove(),
        }
      },
    )
    const closeSpy = vi.fn(async () => {})
    const state = managerSnapshot({
      settingsNavigationItems: [
        {
          id: 'conversations:open-web',
          owner: 'conversations',
          label: 'Conversations',
          icon: 'host:chat',
          order: 0,
          target: { kind: 'route', route: { id: 'web-chat' } },
        },
      ],
    })
    const model = {
      snapshot: () => state,
      subscribe: () => () => {},
      managerContentPresentation: () => ({ title: 'Conversations', description: '', tabs: [] }),
      mountManagerContent: mountSpy,
      closeManagerContent: closeSpy,
      setPluginBlocked: async () => {},
      setPermissionPolicy: async () => {},
    } as unknown as ManagerModel
    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installReactCordisXManager(fixture.document, model, {
          triggerTarget: () => fixture.document.getElementById('native-trigger') ?? undefined,
          navigationController: controller,
          legacyModal: true,
        })
        await Promise.resolve()
      })
      await act(async () => {
        controller.openManagerContent({
          contributionId: 'conversations:open-web',
          root: { id: 'web-chat' },
          target: { id: 'web-chat' },
        })
        await Promise.resolve()
      })
      expect(mountSpy).toHaveBeenCalledTimes(1)
      expect(fixture.document.querySelector('[data-warm-plugin-body="web-chat"]')).not.toBeNull()
      const headerSeat = fixture.element('[data-manager-page-header-actions="true"]')
      expect(headerSeat.hidden).toBe(false)

      // Navigate to Plugins Settings page: warm plugin stays mounted & hidden, header actions hidden, closeManagerContent NOT called!
      await act(async () => {
        controller.openRoute({ kind: 'primary', page: 'plugins' })
        await Promise.resolve()
      })
      expect(closeSpy).not.toHaveBeenCalled()
      expect(fixture.element('[data-manager-content-keepalive="hidden"]').hidden).toBe(true)
      expect(fixture.document.querySelector('[data-warm-plugin-body="web-chat"]')).not.toBeNull()
      expect(headerSeat.hidden).toBe(true)

      // Navigate back to Conversations: 0 remounts, instantly active!
      await act(async () => {
        controller.openManagerContent({
          contributionId: 'conversations:open-web',
          root: { id: 'web-chat' },
          target: { id: 'web-chat' },
        })
        await Promise.resolve()
      })
      expect(mountSpy).toHaveBeenCalledTimes(1)
      expect(closeSpy).not.toHaveBeenCalled()
      expect(fixture.element('[data-manager-content-keepalive="active"]').hidden).toBe(false)
      expect(headerSeat.hidden).toBe(false)

      // Closing Manager modal tears down warm plugin page cleanly
      await act(async () => {
        fixture.document.querySelector<HTMLButtonElement>('.cxr-header [aria-label="Close CordisX Manager"]')!.click()
        await Promise.resolve()
      })
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => dispose?.())
      await fixture.dispose()
    }
  })
})
