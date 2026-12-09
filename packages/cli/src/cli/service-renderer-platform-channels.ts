import { createServiceRendererCertified } from './service-renderer-certified.js'
import { createServiceRendererMcpApps } from './service-renderer-mcp-apps.js'
import { createServiceRendererModels } from './service-renderer-models.js'
import { createServiceRendererTasks } from './service-renderer-tasks.js'

type Models = Parameters<typeof createServiceRendererModels>[0]
type Tasks = Parameters<typeof createServiceRendererTasks>[0]
type Certified = Parameters<typeof createServiceRendererCertified>[0]

/** Bind renderer channels to the document, permission and certification authorities present on this owner. */
export function createServiceRendererPlatformChannels(options: {
  homeDir: string
  profileId: string
  bootstrap: Models['bootstrap']
  catalog: Models['catalog']
  hasPermissionAuthority: boolean
  platform: Tasks['platform'] | undefined
  signer: Certified['signer'] | undefined
  lookup: Certified['lookup'] | undefined
  signal?: AbortSignal
}) {
  const { homeDir, profileId, bootstrap, catalog, platform, signer, lookup, signal } = options
  const documents = bootstrap.documentAuthority()
  const channels: {
    rendererModels?: ReturnType<typeof createServiceRendererModels>
    rendererTasks?: ReturnType<typeof createServiceRendererTasks>
    rendererMcpApps?: ReturnType<typeof createServiceRendererMcpApps>
    rendererCertified?: ReturnType<typeof createServiceRendererCertified>
  } = {}
  if (documents && options.hasPermissionAuthority) {
    const scope = {
      homeDir,
      profileId,
      documents,
      bootstrap,
      ...(lookup && { certifiedPermissionForArtifact: lookup }),
    }
    channels.rendererModels = createServiceRendererModels({ ...scope, catalog })
    if (platform) channels.rendererTasks = createServiceRendererTasks({ ...scope, platform })
    const mcpApps = createServiceRendererMcpApps({ homeDir, profileId, documents, bootstrap })
    signal?.addEventListener('abort', () => {
      void mcpApps.dispose()
    }, { once: true })
    channels.rendererMcpApps = mcpApps
  }
  if (signer && lookup) channels.rendererCertified = createServiceRendererCertified({ bootstrap, signer, lookup })
  return channels
}
