import { LocalCodexProviderAdapter } from '../providers/local-codex-adapter.js'
import { readSshWorkspaces } from '../providers/ssh-workspace-config.js'
import { startSshWorkspace } from '../providers/ssh-workspace-rpc.js'
import type { LocalCodexProviderConfig } from '../providers/contracts.js'
import type { ProviderFleet } from '../providers/fleet.js'
import type { ProviderFleetPublication } from '../providers/fleet-publication.js'

type Entry = {
  readonly config: LocalCodexProviderConfig
  publication?: ProviderFleetPublication
  connected: boolean
  retryAfter: number
}

/** The service serializes sync and close. A changed or disconnected pair retires only its own generation. */
export class ServiceSshWorkspaces {
  private readonly pairs = new Map<string, Entry>()
  constructor(private readonly directory: string, private readonly environment?: NodeJS.ProcessEnv) {}
  get available() {
    return [...this.pairs.values()].filter(e => e.connected).map(e => e.config)
  }

  async sync(fleet: ProviderFleet, reserved: ReadonlySet<string>) {
    const desired = (await readSshWorkspaces(this.directory).catch(() => [])).filter(config => !reserved.has(config.id))
    for (const [id, entry] of this.pairs) {
      if (
        desired.some(config =>
          config.id === id && config.displayName === entry.config.displayName
          && config.remoteWorkspace?.agentSocket === entry.config.remoteWorkspace?.agentSocket
        )
      ) continue
      this.pairs.delete(id)
      entry.connected = false
      await entry.publication?.dispose()
    }
    await Promise.all(desired.map(async config => {
      const entry = this.pairs.get(config.id) ?? { config, connected: false, retryAfter: 0 } as Entry
      this.pairs.set(config.id, entry)
      if (entry.connected || entry.retryAfter > Date.now()) return
      await entry.publication?.dispose()
      delete entry.publication
      entry.retryAfter = Date.now() + 10_000
      const rpc = await startSshWorkspace(config, this.environment).catch(() => undefined)
      if (!rpc) return
      let live = true
      void rpc.disconnected?.then(() => {
        live = false
        if (entry.publication?.generation === rpc.generation) entry.connected = false
      })
      try {
        entry.publication = await fleet.publishConnections([{
          connection: new LocalCodexProviderAdapter(config, rpc),
          displayName: config.displayName,
        }])
        entry.connected = live
      } catch {
        await rpc.close()
      }
    }))
  }

  async close() {
    for (const entry of this.pairs.values()) {
      entry.connected = false
      await entry.publication?.dispose()
    }
    this.pairs.clear()
  }
}
