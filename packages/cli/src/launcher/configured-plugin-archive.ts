import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CordisXConfigPlugin } from './config.js'
import { normalizeLatestRuntimeManifest } from './latest-runtime-manifest.js'
import { PluginPackageSourceSnapshotter } from './packages/integrity.js'
import { JsonPackageManifestV2Resolver } from './packages/manifest.js'
import { PackageLifecycleError } from './packages/types.js'
import { stagedPluginModulePath, stageResolvedPluginPackage } from './plugin-package.js'

export interface LocalArchiveIdentity {
  readonly version: string
  readonly canonicalSource: string
  readonly integrity: string
}

/** Snapshot an operator-selected regular file without following links or reading a growing stream. */
async function copyReviewedArchive(entry: string, target: string) {
  const limit = 64 * 1024 * 1024
  const source = await open(entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await source.stat()
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) {
      throw new Error('Expected a regular plugin archive of at most 64 MiB.')
    }
    const data = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await source.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw new Error('Plugin archive changed during inspection.')
      offset += bytesRead
    }
    if ((await source.stat()).size !== data.length) throw new Error('Plugin archive changed during inspection.')
    await writeFile(target, data, { mode: 0o600, flag: 'wx' })
  } finally {
    await source.close()
  }
}

/** Hash and extract the same private snapshot before publishing its immutable graph. */
export async function stageLocalPluginArchive(
  homeDir: string,
  entry: string,
  pluginId: string,
  expected?: LocalArchiveIdentity,
) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'cordisx-configured-archive-'))
  try {
    const archive = path.join(temporary, 'source.tgz')
    if (expected) await copyReviewedArchive(entry, archive)
    else await copyFile(entry, archive)
    const integrity = `sha256:${createHash('sha256').update(await readFile(archive)).digest('hex')}` as const
    if (expected && expected.integrity !== integrity) {
      throw new PackageLifecycleError(
        'integrity-mismatch',
        'Plugin archive SHA-256 does not match the expected integrity.',
      )
    }
    const snapshot = await new PluginPackageSourceSnapshotter(temporary).snapshot({
      kind: 'local-package',
      path: archive,
      distributionIntegrity: integrity,
    })
    const runtimeValidators = Object.fromEntries([12, 13, 14, 15, 16, 17].map(version => [
      `https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v${version}.schema.json`,
      (value: unknown) => {
        const manifest = normalizeLatestRuntimeManifest(value, pluginId)
        if (!manifest) throw new Error('Unsupported configured archive runtime manifest')
        return manifest
      },
    ]))
    const resolved = await new JsonPackageManifestV2Resolver({ runtimeValidators }).resolve(snapshot.payloadDirectory)
    if (resolved.packageManifest.pluginId !== pluginId) throw new Error('Configured archive identity mismatch')
    if (
      expected
      && (resolved.packageManifest.version !== expected.version
        || resolved.packageManifest.canonicalSource !== expected.canonicalSource)
    ) {
      throw new PackageLifecycleError(
        'archive-identity-mismatch',
        'Plugin archive version or canonical source does not match the selection.',
      )
    }
    const staged = await stageResolvedPluginPackage(homeDir, snapshot.payloadDirectory, resolved, {
      artifactIntegrity: integrity,
    })
    return { ...staged, artifactIntegrity: integrity }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export async function configuredPluginArchive(
  plugin: CordisXConfigPlugin,
  homeDir: string,
): Promise<CordisXConfigPlugin> {
  const staged = await stageLocalPluginArchive(homeDir, plugin.entry, plugin.id)
  return {
    ...plugin,
    entry: stagedPluginModulePath(homeDir, staged.digest),
    source: staged.identitySource,
    manifest: staged.manifest.runtimeManifest,
    manifestFiles: [plugin.entry],
    distributionArtifact: { version: staged.manifest.version, integrity: staged.artifactIntegrity },
    configuredArchiveDigest: staged.digest,
    configuredServiceEntry: './services/runtime.mjs',
    ...(staged.readme === undefined ? {} : { readme: staged.readme }),
    ...(staged.documents === undefined ? {} : { documents: staged.documents }),
  }
}
