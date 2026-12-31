import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as tar from 'tar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MARKETPLACE_TRUST_SOURCE,
  ensureHomeConfig,
  updateHomeConfigAtomic,
} from '../packages/cli/src/config/home-config.js'
import { OfficialPluginProvenanceAuthority } from '../packages/cli/src/launcher/official-plugin-provenance.js'
import { PLUGIN_PACKAGE_SCHEMA_V13 } from '../packages/cli/src/launcher/packages/manifest.js'
import { PluginLifecycleCoordinator } from '../packages/cli/src/launcher/plugin-lifecycle.js'
import { openPluginManagementService } from '../packages/cli/src/management/service.js'
import type { CordisXCertifiedPermissionProjectionV1 } from '../packages/cli/src/permission-contracts.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { FakeRuntime } from './suites/plugin-lifecycle.fixtures.js'

const OFFICIAL_SOURCE = 'https://github.com/cordisx/plugin-live-sync-smoke'
const NON_OFFICIAL_SOURCE = 'https://github.com/third-party/plugin-live-sync-smoke'
const PLUGIN_ID = 'live-sync-smoke'
const PACKAGE_NAME = '@cordisx/plugin-live-sync-smoke'
const BASE_FEED = JSON.parse(
  await readFile(new URL('./fixtures/marketplace-trust-v3.json', import.meta.url), 'utf8'),
) as Record<string, unknown>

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
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await Promise.all(
    tempRoots.splice(0).map(async root => {
      await makeWritableRecursive(root)
      await rm(root, { recursive: true, force: true })
    }),
  )
})

function sha256(bytes: Buffer | string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

async function createTempHome(): Promise<
  { readonly root: string; readonly homeDir: string; readonly configPath: string }
> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-trust-live-sync-'))
  tempRoots.push(root)
  const homeDir = path.join(root, 'home')
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  await updateHomeConfigAtomic(
    current => ({
      ...current,
      marketplaceSources: [{ url: DEFAULT_MARKETPLACE_TRUST_SOURCE, enabled: true, trusted: true }],
    }),
    configPath,
  )
  return { root, homeDir, configPath }
}

function buildTrustedFeed(input: {
  readonly generatedAt: string
  readonly version: string
  readonly integrity: `sha256:${string}`
  readonly downloadUrl?: string
  readonly includeCertification?: boolean
}): string {
  const feed = structuredClone(BASE_FEED) as Record<string, unknown>
  feed.generatedAt = input.generatedAt
  const trust = feed.trust as Record<string, unknown>
  trust.root = DEFAULT_MARKETPLACE_TRUST_SOURCE
  feed.plugins = [{
    $schema:
      'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/marketplace-plugin.v3.schema.json',
    schemaVersion: 3,
    id: PLUGIN_ID,
    fallbackLocale: 'en',
    name: 'Live Sync Smoke',
    description: 'Verifies live trust synchronization without restarting the service.',
    localizations: {},
    version: input.version,
    source: OFFICIAL_SOURCE,
    artifact: {
      publisherIdentity: 'npm:@cordisx',
      packageNamespace: '@cordisx',
      packageName: PACKAGE_NAME,
      downloadUrl: input.downloadUrl ?? `https://registry.npmjs.org/${PACKAGE_NAME}/-/live-sync-${input.version}.tgz`,
      integrity: input.integrity,
    },
    license: 'MIT',
    compatibility: { cordisx: '^0.1.0' },
    authors: [{ name: 'CordisX Team' }],
    keywords: ['official', 'smoke'],
  }]
  feed.official = [{
    $schema:
      'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/marketplace-official.v1.schema.json',
    schemaVersion: 1,
    designation: 'cordisx-official',
    identity: {
      pluginId: PLUGIN_ID,
      canonicalSource: OFFICIAL_SOURCE,
      publisherIdentity: 'npm:@cordisx',
      packageNamespace: '@cordisx',
      packageName: PACKAGE_NAME,
    },
    verificationPolicy: { id: 'cordisx-official-publisher', version: '1.0.0' },
    verifiedAt: '2026-08-20T00:00:00Z',
    reviewer: {
      authority: 'cordisx.marketplace.codeowners/v1',
      evidenceRef: 'https://github.com/cordisx/marketplace/commit/4e5fc0beea5cd18fe789f8b15278e22f19a6af66',
    },
    status: 'active',
    label: { key: 'official.label', fallback: 'Official' },
    description: { key: 'official.description', fallback: 'Created and maintained by CordisX.' },
  }]
  feed.certifications = input.includeCertification === false
    ? []
    : [{
      $schema:
        'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/marketplace-certification.v1.schema.json',
      schemaVersion: 1,
      level: 'cordisx-certified',
      identity: {
        pluginId: PLUGIN_ID,
        version: input.version,
        canonicalSource: OFFICIAL_SOURCE,
        integrity: input.integrity,
      },
      reviewPolicy: { id: 'cordisx-marketplace-review', version: '1.0.0' },
      reviewedAt: '2026-08-20T00:00:00Z',
      expiresAt: '2027-08-20T00:00:00Z',
      reviewer: {
        authority: 'cordisx.marketplace.codeowners/v1',
        evidenceRef: 'https://github.com/cordisx/marketplace/commit/4e5fc0beea5cd18fe789f8b15278e22f19a6af66',
      },
      status: 'active',
      label: { key: 'certified.label', fallback: 'CordisX Certified' },
      description: { key: 'certified.description', fallback: 'Reviewed under policy 1.0.0.' },
    }]
  return JSON.stringify(feed)
}

async function createPluginArchive(input: {
  readonly directory: string
  readonly version: string
}): Promise<{ readonly bytes: Buffer; readonly integrity: `sha256:${string}` }> {
  const pkgRoot = path.join(input.directory, `${PLUGIN_ID}-${input.version}`, 'package')
  await mkdir(path.join(pkgRoot, 'dist'), { recursive: true })
  const runtimeText = `${
    JSON.stringify(
      {
        $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
        schemaVersion: 13,
        id: PLUGIN_ID,
        name: 'Live Sync Smoke',
        services: [],
        capabilities: [
          { name: 'models.read', required: false, scope: {} },
          { name: 'ui.extension-points.render', required: false, scope: { extensionPoints: ['manager.content'] } },
        ],
      },
      null,
      2,
    )
  }\n`
  const cordisxPkg = {
    $schema: PLUGIN_PACKAGE_SCHEMA_V13,
    schemaVersion: 13,
    id: PLUGIN_ID,
    version: input.version,
    entry: './dist/index.js',
    readme: './README.md',
    canonicalSource: OFFICIAL_SOURCE,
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
      `${JSON.stringify({ name: PACKAGE_NAME, version: input.version, type: 'module' }, null, 2)}\n`,
    ),
    writeFile(path.join(pkgRoot, 'cordisx-package.json'), `${JSON.stringify(cordisxPkg, null, 2)}\n`),
    writeFile(path.join(pkgRoot, 'runtime-manifest.json'), runtimeText),
    writeFile(path.join(pkgRoot, 'README.md'), `# ${PLUGIN_ID}\n`),
    writeFile(
      path.join(pkgRoot, 'dist', 'index.js'),
      'export const name = "live-sync-smoke";\nexport function apply() {}\n',
    ),
  ])
  const archivePath = path.join(input.directory, `${PLUGIN_ID}-${input.version}.tgz`)
  await tar.c({ gzip: true, file: archivePath, cwd: path.dirname(pkgRoot) }, ['package'])
  const bytes = await readFile(archivePath)
  return { bytes, integrity: sha256(bytes) }
}

describe('OfficialPluginProvenanceAuthority live trust sync', () => {
  it('refreshes official misses with cooldown while avoiding fetches for hits and non-official plugins', async () => {
    const { homeDir, configPath } = await createTempHome()
    let nowMs = Date.parse('2026-08-25T00:00:00Z')
    let fetchCount = 0
    const v1Integrity = `sha256:${'1'.repeat(64)}` as const
    const v2Integrity = `sha256:${'2'.repeat(64)}` as const
    const v3Integrity = `sha256:${'3'.repeat(64)}` as const
    let currentFeed = buildTrustedFeed({
      generatedAt: '2026-08-24T12:00:00Z',
      version: '1.0.0',
      integrity: v1Integrity,
    })

    const authority = await OfficialPluginProvenanceAuthority.open({
      homeDir,
      configPath,
      profileId: 'default',
      watchConfig: false,
      now: () => nowMs,
      fetcher: async url => {
        fetchCount += 1
        return { url, status: 200, text: currentFeed }
      },
    })
    try {
      expect(fetchCount).toBe(1)

      // 1. Cache hit does 0 fetches.
      const hit = await authority.lookupOrRefreshOfficial({
        source: OFFICIAL_SOURCE,
        pluginId: PLUGIN_ID,
        version: '1.0.0',
        integrity: v1Integrity,
      })
      expect(hit.projection).toMatchObject({ pluginId: PLUGIN_ID, version: '1.0.0', integrity: v1Integrity })
      expect(fetchCount).toBe(1)

      // 2. Non-official miss does 0 fetches.
      const nonOfficial = await authority.lookupOrRefreshOfficial({
        source: NON_OFFICIAL_SOURCE,
        pluginId: PLUGIN_ID,
        version: '1.0.0',
        integrity: v1Integrity,
      })
      expect(nonOfficial.projection).toBeUndefined()
      expect(fetchCount).toBe(1)

      // 3. Official miss triggers 1 fetch and admits new (version, sha256).
      currentFeed = buildTrustedFeed({
        generatedAt: '2026-08-24T12:05:00Z',
        version: '1.0.1',
        integrity: v2Integrity,
        includeCertification: false,
      })
      const missed = await authority.lookupOrRefreshOfficial({
        source: OFFICIAL_SOURCE,
        pluginId: PLUGIN_ID,
        version: '1.0.1',
        integrity: v2Integrity,
      })
      expect(missed.projection).toMatchObject({ pluginId: PLUGIN_ID, version: '1.0.1', integrity: v2Integrity })
      expect(fetchCount).toBe(2)

      // 4. Repeated miss within cooldown (30s) does 0 fetches.
      currentFeed = buildTrustedFeed({
        generatedAt: '2026-08-24T12:10:00Z',
        version: '1.0.2',
        integrity: v3Integrity,
        includeCertification: false,
      })
      nowMs += 10_000
      const cooledDown = await authority.lookupOrRefreshOfficial({
        source: OFFICIAL_SOURCE,
        pluginId: PLUGIN_ID,
        version: '1.0.2',
        integrity: v3Integrity,
      })
      expect(cooledDown.projection).toBeUndefined()
      expect(fetchCount).toBe(2)

      // 5. Miss after cooldown refetches and admits v1.0.2.
      nowMs += 20_000
      const afterCooldown = await authority.lookupOrRefreshOfficial({
        source: OFFICIAL_SOURCE,
        pluginId: PLUGIN_ID,
        version: '1.0.2',
        integrity: v3Integrity,
      })
      expect(afterCooldown.projection).toMatchObject({ pluginId: PLUGIN_ID, version: '1.0.2', integrity: v3Integrity })
      expect(fetchCount).toBe(3)
    } finally {
      await authority.dispose()
    }
  })

  it('updates an official plugin live without restarting authority, coordinator, or management service', async () => {
    const { root, homeDir, configPath } = await createTempHome()
    const v1 = await createPluginArchive({ directory: root, version: '1.0.0' })
    const v2 = await createPluginArchive({ directory: root, version: '1.0.1' })
    const v1Url = `https://registry.npmjs.org/${PACKAGE_NAME}/-/live-sync-1.0.0.tgz`
    const v2Url = `https://registry.npmjs.org/${PACKAGE_NAME}/-/live-sync-1.0.1.tgz`
    const archives = new Map<string, Buffer>([
      [v1Url, v1.bytes],
      [v2Url, v2.bytes],
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = typeof input === 'string' ? input : input.href
        const bytes = archives.get(url)
        if (bytes === undefined) return new Response('not found', { status: 404 })
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: { 'content-type': 'application/gzip', 'content-length': String(bytes.byteLength) },
        })
      }),
    )

    let feedFetchCount = 0
    let currentFeed = buildTrustedFeed({
      generatedAt: '2026-08-24T12:00:00Z',
      version: '1.0.0',
      integrity: v1.integrity,
      downloadUrl: v1Url,
      includeCertification: false,
    })

    const authority = await OfficialPluginProvenanceAuthority.open({
      homeDir,
      configPath,
      profileId: 'default',
      watchConfig: false,
      now: () => Date.parse('2026-08-25T00:00:00Z'),
      fetcher: async url => {
        feedFetchCount += 1
        return { url, status: 200, text: currentFeed }
      },
    })
    const coordinator = new PluginLifecycleCoordinator({
      homeDir,
      profileId: 'default',
      runtimeGeneration: 'runtime-live-1',
      permissionPolicies: [],
      runtime: new FakeRuntime(),
      certifiedPermissionForArtifact: async artifact =>
        (await authority.lookupOrRefreshOfficial(artifact)).projection as
          | CordisXCertifiedPermissionProjectionV1
          | undefined,
    })
    const service = await openPluginManagementService({
      homeDir,
      configPath,
      profileId: 'default',
      watch: false,
      lifecycle: { coordinator, runtimeGeneration: 'runtime-live-1' },
      certifiedAuthority: authority,
    })

    try {
      expect(feedFetchCount).toBe(1)

      // Initial install at v1.0.0
      await service.refreshCatalog(DEFAULT_MARKETPLACE_TRUST_SOURCE)
      expect(feedFetchCount).toBe(2)
      const installPlan = await service.plan({
        kind: 'plugin-plan-marketplace',
        pluginId: PLUGIN_ID,
        sourceUrl: DEFAULT_MARKETPLACE_TRUST_SOURCE,
        version: '1.0.0',
        expectedCanonicalSource: OFFICIAL_SOURCE,
        expectedArtifactIntegrity: v1.integrity,
      })
      expect(installPlan.status).toBe('planned')
      const installResult = await service.execute(installPlan.executionRequest!)
      expect(installResult.status).toBe('applied')

      // Advance mock trusted feed to v1.0.1 WITHOUT restarting anything.
      currentFeed = buildTrustedFeed({
        generatedAt: '2026-08-24T12:15:00Z',
        version: '1.0.1',
        integrity: v2.integrity,
        downloadUrl: v2Url,
        includeCertification: false,
      })

      const fetchesBeforeRefresh = feedFetchCount
      const catalogSnapshot = await service.refreshCatalog(DEFAULT_MARKETPLACE_TRUST_SOURCE)
      // Single shared verified snapshot: only 1 fetch for refreshCatalog, not 2 split fetches.
      expect(feedFetchCount).toBe(fetchesBeforeRefresh + 1)
      expect(catalogSnapshot.sources).toEqual([
        expect.objectContaining({ url: DEFAULT_MARKETPLACE_TRUST_SOURCE, status: 'loaded', pluginCount: 1 }),
      ])

      const synced = await authority.lookupCurrent({
        source: OFFICIAL_SOURCE,
        pluginId: PLUGIN_ID,
        version: '1.0.1',
        integrity: v2.integrity,
      })
      expect(synced.projection).toMatchObject({ pluginId: PLUGIN_ID, version: '1.0.1', integrity: v2.integrity })

      const updatePlan = await service.plan({
        kind: 'plugin-plan-marketplace',
        pluginId: PLUGIN_ID,
        sourceUrl: DEFAULT_MARKETPLACE_TRUST_SOURCE,
        version: '1.0.1',
        expectedCanonicalSource: OFFICIAL_SOURCE,
        expectedArtifactIntegrity: v2.integrity,
      })
      expect(updatePlan.status).toBe('planned')
      const updateResult = await service.execute(updatePlan.executionRequest!)
      expect(updateResult.status).toBe('applied')
      expect(feedFetchCount).toBe(fetchesBeforeRefresh + 1)
    } finally {
      service.close()
      await authority.dispose()
    }
  })
})
