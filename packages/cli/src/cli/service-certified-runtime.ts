import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'
import type { StagedPluginPackage } from '../launcher/plugin-package.js'
import { normalizeCertifiedPermissionProjectionV1 } from '../permission-model-v4.js'

/** The service independently checks trust; renderer claims never authorize effects. */
export async function captureServiceCertifiedRuntime(
  staged: StagedPluginPackage,
  lookup: CoordinatorOptions['certifiedPermissionForArtifact'],
): Promise<(() => Promise<boolean>) | undefined> {
  if (!lookup || !staged.artifactIntegrity) return undefined
  const artifact = {
    source: staged.identitySource,
    pluginId: staged.manifest.id,
    version: staged.manifest.version,
    integrity: staged.artifactIntegrity,
  } as const
  const read = async () => {
    try {
      return normalizeCertifiedPermissionProjectionV1(await lookup(artifact), artifact, artifact, new Date())
    } catch {
      return undefined
    }
  }
  const captured = await read()
  if (!captured) return undefined
  return async () => {
    const current = await read()
    return current !== undefined && current.fingerprint === captured.fingerprint
      && current.revision === captured.revision
  }
}
