import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { CordisXConfigPlugin } from './config.js'
import { bundledPluginRoot } from './bundled-plugin.js'
import { configuredPluginArchive } from './configured-plugin-archive.js'
import { PluginPackageReadbackProof } from './plugin-package-readback-proof.js'
import { loadStagedPluginPackage, stagedPluginModulePath } from './plugin-package.js'

const MAX_CACHED_BUNDLED_CHANNELS = 32
const stagedBundledChannels = new Map<
  string,
  { readonly digest: `sha256:${string}`; readonly proof: PluginPackageReadbackProof }
>()

/** Select one verified bundled package for both the service and Manager graph. */
export async function configuredBundledChannelArchive(
  plugin: CordisXConfigPlugin,
  homeDir: string,
  root = bundledPluginRoot('channel'),
): Promise<CordisXConfigPlugin | undefined> {
  try {
    if (!plugin.enabled || plugin.id !== 'channel' || plugin.entry !== path.join(root, 'dist/channel.js')) {
      return undefined
    }
    const parent = path.dirname(root)
    const archive = path.join(parent, 'channel.archive')
    const [hostBytes, packageBytes, metadataBytes, archiveBytes] = await Promise.all([
      readFile(path.join(root, '../../../..', 'package.json')),
      readFile(path.join(root, 'package.json')),
      readFile(path.join(parent, 'channel-archive.json')),
      readFile(archive),
    ])
    const host = JSON.parse(hostBytes.toString('utf8')) as { cordisxSources?: Record<string, unknown> }
    const bundled = JSON.parse(packageBytes.toString('utf8')) as {
      name?: unknown
      version?: unknown
      cordisxSource?: unknown
    }
    const metadata = JSON.parse(metadataBytes.toString('utf8')) as { source?: unknown; integrity?: unknown }
    const source = host.cordisxSources?.['@cordisx/channel']
    const integrity = `sha256:${createHash('sha256').update(archiveBytes).digest('hex')}` as const
    if (
      typeof source !== 'string' || bundled.name !== '@cordisx/channel' || bundled.cordisxSource !== source
      || metadata.source !== source || metadata.integrity !== integrity
    ) return undefined
    const cacheKey = `${path.resolve(homeDir)}\u0000${integrity}`
    let cached = stagedBundledChannels.get(cacheKey)
    let staged = cached
      ? await loadStagedPluginPackage(homeDir, cached.digest, cached.proof).catch(() => undefined)
      : undefined
    if (!staged) {
      const selected = await configuredPluginArchive({ ...plugin, entry: archive }, homeDir)
      if (!selected.configuredArchiveDigest || selected.distributionArtifact?.integrity !== integrity) return undefined
      const proof = new PluginPackageReadbackProof()
      staged = await loadStagedPluginPackage(homeDir, selected.configuredArchiveDigest, proof)
      cached = { digest: selected.configuredArchiveDigest, proof }
      if (stagedBundledChannels.size >= MAX_CACHED_BUNDLED_CHANNELS) {
        const oldest = stagedBundledChannels.keys().next().value
        if (oldest !== undefined) stagedBundledChannels.delete(oldest)
      }
      stagedBundledChannels.set(cacheKey, cached)
    }
    const manifest = staged.manifest.runtimeManifest
    if (
      staged.manifest.version !== bundled.version || manifest.schemaVersion !== 16
      || !('services' in manifest) || manifest.services.length !== 1
      || manifest.services[0]?.id !== 'runtime' || manifest.services[0]?.kind !== 'channel-adapter'
      || staged.serviceModules.length !== 1 || staged.serviceModules[0]?.declaration.id !== 'runtime'
      || !staged.browserArtifact?.manifest.initialStyles.length
    ) return undefined
    return {
      ...plugin,
      entry: stagedPluginModulePath(homeDir, staged.digest),
      source: staged.identitySource,
      manifest: staged.manifest.runtimeManifest,
      manifestFiles: [archive],
      distributionArtifact: { version: staged.manifest.version, integrity },
      configuredArchiveDigest: staged.digest,
      configuredServiceEntry: './services/runtime.mjs',
      configuredBundledChannel: true,
      ...(staged.readme === undefined ? {} : { readme: staged.readme }),
      ...(staged.documents === undefined ? {} : { documents: staged.documents }),
    }
  } catch {
    // A missing or invalid Manager archive must not stop the existing service.
    return undefined
  }
}
