import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import {
  buildRendererBundle,
  buildStandaloneRendererParts,
  rendererRuntimeImport,
} from '../packages/cli/src/launcher/bundle.js'
import { packStandaloneHostArchive } from '../packages/cli/src/launcher/standalone-host-archive.js'
import { StandaloneRuntimeBundleCache } from '../packages/cli/src/launcher/standalone-runtime-bundle.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { createPermissionPolicyRecord } from '../packages/cli/src/permissions.js'

const config = {
  version: 1 as const,
  rootDir: path.resolve('.'),
  codex: { debugPort: 9229 },
  providers: [],
  plugins: [],
}
const profileId = 'work'
const generation = 'owner-test'
const activation = {
  $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  schemaVersion: 1 as const,
  recordKind: 'active' as const,
  profileId,
  revision: 0,
  lastGoodRevision: 0,
  runtimeGeneration: generation,
  plugins: [],
}

function options(rendererId: string, source: string, isCurrent: () => boolean | Promise<boolean> = () => true) {
  return {
    managerPresentationMode: 'standalone' as const,
    standaloneOwner: { rendererId, profileId, generation, managerOrigin: 'http://127.0.0.1:43123', isCurrent },
    profileId,
    generation,
    pluginActivation: activation,
    initialRegistryEpoch: 0,
    permission: {
      profileId,
      policies: [createPermissionPolicyRecord({
        profileId,
        identity: { source, id: 'fixture' },
        capability: 'models.read',
        scope: { providers: ['fixture'] },
        policy: 'deny',
      })],
    },
  }
}

it('shares only Host code across concurrent sessions and rejects stale owners', async () => {
  const cache = new StandaloneRuntimeBundleCache()
  const firstId = 'a'.repeat(64)
  const secondId = 'b'.repeat(64)
  const firstSource = 'https://first.fixture.invalid'
  const secondSource = 'https://second.fixture.invalid'
  try {
    const [, first, second] = await Promise.all([
      cache.prewarm(rendererRuntimeImport()),
      buildRendererBundle(config, options(firstId, firstSource), cache),
      buildRendererBundle(config, options(secondId, secondSource), cache),
    ])
    expect(first).toContain(firstId)
    expect(first).toContain(firstSource)
    expect(first).not.toContain(secondId)
    expect(first).not.toContain(secondSource)
    expect(second).toContain(secondId)
    expect(second).toContain(secondSource)
    expect(second).not.toContain(firstId)
    expect(second).not.toContain(firstSource)
    expect(first).not.toContain(config.rootDir)
    const parts = await buildStandaloneRendererParts(config, options(firstId, firstSource), cache)
    expect(parts.host).toBeDefined()
    expect(parts.host!.digest).toMatch(/^[a-f0-9]{64}$/u)
    expect(parts.host!.entry).toMatch(/^host-[A-Za-z0-9_-]+\.js$/u)
    expect(parts.host!.chunks.size).toBeGreaterThan(1)
    expect(parts.launch).toContain(`/api/renderer/host/${parts.host!.digest}/${parts.host!.entry}`)
    expect(parts.launch).toContain(firstId)
    for (const chunk of parts.host!.chunks.values()) {
      expect(chunk.includes(firstId)).toBe(false)
      expect(chunk.includes(firstSource)).toBe(false)
      expect(chunk.includes(config.rootDir)).toBe(false)
      expect(chunk.includes('/** @license')).toBe(false)
    }
    const current = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false)
    await expect(buildRendererBundle(config, options(firstId, firstSource, current), cache))
      .rejects.toThrow('owner attachment is unavailable')
    expect(current).toHaveBeenCalledTimes(3)
  } finally {
    cache.close()
  }
  await expect(buildRendererBundle(config, options(firstId, firstSource), cache))
    .rejects.toThrow('standalone-runtime-bundle-unavailable')
  await expect(cache.prewarm(rendererRuntimeImport())).rejects.toThrow('standalone-runtime-bundle-unavailable')
  await expect(buildRendererBundle(config, {}, cache)).rejects.toThrow('cache requires an owner')
}, 30_000)

it('does not return a bundle when the owner closes during compilation', async () => {
  const cache = new StandaloneRuntimeBundleCache()
  const runtime = fileURLToPath(new URL('../packages/cli/src/renderer/runtime.ts', import.meta.url))
  const source = 'import { installCordisX, installCordisXComposition } from ' + JSON.stringify(runtime)
    + '\nexport const fixture = true\n'
  const warming = cache.prewarm(runtime)
  const pending = cache.compose(source, runtime)
  cache.close()
  await Promise.all([
    expect(warming).rejects.toThrow('standalone-runtime-bundle-unavailable'),
    expect(pending).rejects.toThrow('standalone-runtime-bundle-unavailable'),
  ])
}, 30_000)

it('rebuilds only when a local development revision changes and retains the last good build on failure', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-dev-revision-'))
  const revisionFile = path.join(directory, 'revision')
  const runtime = rendererRuntimeImport()
  const cache = new StandaloneRuntimeBundleCache({ bundleDirectory: directory, revisionFile })
  const firstArchive = packStandaloneHostArchive(
    'host-1.js',
    new Map([['host-1.js', Buffer.from('export const v=1;')]]),
  )
  const secondArchive = packStandaloneHostArchive(
    'host-2.js',
    new Map([['host-2.js', Buffer.from('export const v=2;')]]),
  )
  const compile = vi.spyOn(
    cache as unknown as { readDevelopmentBundle(revision: string): Promise<typeof firstArchive> },
    'readDevelopmentBundle',
  )
    .mockResolvedValueOnce(firstArchive).mockRejectedValueOnce(new Error('bad build')).mockResolvedValueOnce(
      secondArchive,
    )
  try {
    await writeFile(revisionFile, 'a'.repeat(64))
    await Promise.all([cache.prewarm(runtime), cache.prewarm(runtime)])
    expect(compile).toHaveBeenCalledTimes(1)
    await writeFile(revisionFile, 'b'.repeat(64))
    await expect(cache.prewarm(runtime)).rejects.toThrow('bad build')
    await cache.prewarm(runtime)
    expect(compile).toHaveBeenCalledTimes(3)
    await cache.prewarm(runtime)
    expect(compile).toHaveBeenCalledTimes(3)
    expect((await cache.currentHost())?.digest).toBe(secondArchive.digest)
  } finally {
    cache.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('round-trips a compiled development snapshot archive from disk', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cordisx-dev-snapshot-'))
  const revisionFile = path.join(directory, 'revision')
  const revision = 'c'.repeat(64)
  const runtime = rendererRuntimeImport()
  const compiler = new StandaloneRuntimeBundleCache()
  const reader = new StandaloneRuntimeBundleCache({ bundleDirectory: directory, revisionFile })
  try {
    const snapshot = await compiler.snapshot(runtime)
    await writeFile(path.join(directory, `${revision}.js`), snapshot)
    await writeFile(revisionFile, revision)
    await reader.prewarm(runtime)
    const loaded = await reader.currentHost()
    expect(loaded).toBeDefined()
    expect(loaded!.archive.equals(snapshot)).toBe(true)
    expect(loaded!.chunks.has(loaded!.entry)).toBe(true)
  } finally {
    compiler.close()
    reader.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
