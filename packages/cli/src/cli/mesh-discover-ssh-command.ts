import type { MeshNodeService } from '../mesh/node-service.js'
import {
  discoverSshMeshCandidates,
  formatSshDiscoveryCliOutput,
  type SshDiscoveryResponse,
  type SshProbeRunner,
} from '../mesh/ssh-discovery.js'

export async function executeMeshDiscoverSshSubcommand(input: {
  readonly positionals: readonly string[]
  readonly jsonOut: boolean
  readonly options: {
    readonly homedir?: string
    readonly sshConfigPath?: string
    readonly runSshProbe?: SshProbeRunner
  }
  readonly tryDaemonRequest: () => Promise<
    { readonly ok: true; readonly data: SshDiscoveryResponse } | { readonly ok: false }
  >
  readonly createLocalService: () => MeshNodeService
  readonly createError: (message: string, code?: string) => Error
}): Promise<{ readonly output: string }> {
  if (input.positionals.length > 0) {
    throw input.createError('`cordisx mesh discover-ssh` does not accept positional arguments', 'invalid-request')
  }
  const { homedir, sshConfigPath, runSshProbe } = input.options
  const viaDaemon = !sshConfigPath && !runSshProbe
    ? await input.tryDaemonRequest()
    : ({ ok: false } as const)
  const discovered = viaDaemon.ok
    ? viaDaemon.data
    : await (async () => {
      const service = input.createLocalService()
      try {
        const existing = await service.identityStore.load()
        if (existing) await service.init()
        return await discoverSshMeshCandidates({
          ...(existing ? { service } : {}),
          ...(homedir ? { homeDir: homedir } : {}),
          ...(sshConfigPath ? { sshConfigPath } : {}),
          ...(runSshProbe ? { runSshProbe } : {}),
          forceRefresh: true,
        })
      } finally {
        await service.close()
      }
    })()
  return { output: input.jsonOut ? JSON.stringify(discovered, null, 2) : formatSshDiscoveryCliOutput(discovered) }
}
