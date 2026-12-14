import type { PluginPackageReadbackProof } from './plugin-package-readback-proof.js'
import type { StagedPluginPackageReadbackCache } from './plugin-package-readback-cache.js'
import type { CordisXConfigPlugin } from './config.js'
import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import { PluginActivationStore, topologicalPluginOrder } from './plugin-activation.js'
import { loadStagedPluginPackage, stagedPluginModulePath } from './plugin-package.js'
import { PackagePluginConfigStore } from './package-plugin-config.js'

/** Load and integrity-check the durable package set for initial renderer composition. */
export async function loadActivatedPluginComposition(
  store: PluginActivationStore,
): Promise<readonly CordisXConfigPlugin[]> {
  const active = await store.bindRuntimeGeneration()
  return await loadPluginComposition(store, active)
}

/** Compose an authority-selected activation tuple without publishing it durable. */
export async function loadPluginComposition(
  store: PluginActivationStore,
  active: CordisXPluginActivationRecordV1,
  proofs?: ReadonlyMap<string, PluginPackageReadbackProof>,
  readbackCache?: StagedPluginPackageReadbackCache,
): Promise<readonly CordisXConfigPlugin[]> {
  const configs = new PackagePluginConfigStore(store.homeDir, store.profileId, store.runtimeGeneration)
  const byId = new Map(active.plugins.map(item => [item.id, item]))
  const orderedIds = topologicalPluginOrder(active.plugins)
  return await Promise.all(orderedIds.map(async id => {
    const item = byId.get(id)!
    const [staged, configuration] = await Promise.all([
      readbackCache !== undefined
        ? readbackCache.load(store.homeDir, item.digest, proofs?.get(item.digest))
        : loadStagedPluginPackage(store.homeDir, item.digest, proofs?.get(item.digest)),
      configs.load(item.id),
    ])
    if (
      staged.manifest.id !== item.id
      || staged.manifest.version !== item.version
      || JSON.stringify(staged.manifest.dependencies) !== JSON.stringify(item.dependencies)
    ) {
      throw new Error(`active plugin package metadata failed readback for ${item.id}`)
    }
    return {
      id: item.id,
      entry: stagedPluginModulePath(store.homeDir, item.digest),
      source: staged.identitySource,
      enabled: item.enabled,
      config: configuration.config,
      revision: configuration.revision,
      manifest: staged.manifest.runtimeManifest,
      package: {
        version: item.version,
        digest: item.digest,
        ...(staged.artifactIntegrity === undefined ? {} : { artifactIntegrity: staged.artifactIntegrity }),
        moduleGeneration: item.moduleGeneration,
        dependencies: item.dependencies,
        ...(item.canonicalSource === undefined ? {} : { canonicalSource: item.canonicalSource }),
      },
      ...(staged.readme === undefined ? {} : { readme: staged.readme }),
      ...(staged.readmes === undefined ? {} : { readmes: staged.readmes }),
      ...(staged.documents === undefined ? {} : { documents: staged.documents }),
    }
  }))
}
