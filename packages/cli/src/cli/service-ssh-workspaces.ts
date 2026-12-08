import { LocalCodexProviderAdapter } from '../providers/local-codex-adapter.js'
import { readSshWorkspaces } from '../providers/ssh-workspace-config.js'
import {
  SshWorkspaceError,
  type SshWorkspaceErrorCode,
  type SshWorkspaceTransportOptions,
  startSshWorkspace,
} from '../providers/ssh-workspace-rpc.js'
import type { LocalCodexProviderConfig } from '../providers/contracts.js'
import type { ProviderFleet } from '../providers/fleet.js'
import type { ProviderFleetPublication } from '../providers/fleet-publication.js'

export interface SshWorkspaceStatus {
  readonly id: string
  readonly label: string
  readonly host: string
  readonly port: number
  readonly user: string
  readonly cwd: string
  readonly modelProvider: string
  readonly state: 'connected' | 'unreachable' | 'disconnected'
  readonly errorCode?: SshWorkspaceErrorCode
  readonly errorMessage?: string
  readonly lastCheckedAt?: string
}

export interface SshWorkspacesSnapshot {
  readonly configError?: string
  readonly workspaces: readonly SshWorkspaceStatus[]
}

export interface ServiceSshWorkspacesOptions extends SshWorkspaceTransportOptions {
  readonly retryIntervalMs?: number
  readonly onDiagnostic?: (message: string) => void
}

type Entry = {
  readonly config: LocalCodexProviderConfig
  publication?: ProviderFleetPublication
  connected: boolean
  state: 'connected' | 'unreachable' | 'disconnected'
  errorCode?: SshWorkspaceErrorCode
  errorMessage?: string
  lastCheckedAt?: string
  retryAfter: number
}

/** The service serializes sync and close. A changed or disconnected pair retires only its own generation. */
export class ServiceSshWorkspaces {
  private readonly pairs = new Map<string, Entry>()
  private configError?: string

  constructor(
    private readonly directory: string,
    private readonly environment?: NodeJS.ProcessEnv,
    private readonly options?: ServiceSshWorkspacesOptions,
  ) {}

  get available() {
    return [...this.pairs.values()].filter(e => e.connected).map(e => e.config)
  }

  statuses(): SshWorkspacesSnapshot {
    return {
      ...(this.configError ? { configError: this.configError } : {}),
      workspaces: [...this.pairs.values()].map(entry => {
        const remote = entry.config.remoteWorkspace!
        return {
          id: entry.config.id,
          label: entry.config.displayName,
          host: remote.host,
          port: remote.port,
          user: remote.user,
          cwd: remote.cwd,
          modelProvider: entry.config.sourceProviderId,
          state: entry.state,
          ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
          ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
          ...(entry.lastCheckedAt ? { lastCheckedAt: entry.lastCheckedAt } : {}),
        }
      }),
    }
  }

  async sync(fleet: ProviderFleet, reserved: ReadonlySet<string>) {
    let loaded: LocalCodexProviderConfig[]
    try {
      loaded = await readSshWorkspaces(this.directory)
      delete this.configError
    } catch (error) {
      this.configError = error instanceof Error ? error.message : String(error)
      this.options?.onDiagnostic?.(`SSH workspace configuration error: ${this.configError}`)
      loaded = []
    }
    const desired = loaded.filter(config => !reserved.has(config.id))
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
    const retryIntervalMs = this.options?.retryIntervalMs ?? 10_000
    await Promise.all(desired.map(async config => {
      const entry = this.pairs.get(config.id) ?? {
        config,
        connected: false,
        state: 'unreachable',
        retryAfter: 0,
      } as Entry
      this.pairs.set(config.id, entry)
      if (entry.connected || entry.retryAfter > Date.now()) return
      await entry.publication?.dispose()
      delete entry.publication
      entry.retryAfter = Date.now() + retryIntervalMs
      entry.lastCheckedAt = new Date().toISOString()
      let rpc: Awaited<ReturnType<typeof startSshWorkspace>>
      try {
        rpc = await startSshWorkspace(config, this.environment, this.options)
      } catch (error) {
        const classified = error instanceof SshWorkspaceError
          ? error
          : new SshWorkspaceError(
            'ssh-protocol-failed',
            error instanceof Error ? error.message : String(error),
          )
        entry.connected = false
        entry.state = 'unreachable'
        entry.errorCode = classified.code
        entry.errorMessage = classified.message
        this.options?.onDiagnostic?.(
          `SSH workspace ${config.displayName} (${config.id}) unreachable [${classified.code}]: ${classified.message}`,
        )
        return
      }
      let live = true
      void rpc.disconnected?.then(() => {
        live = false
        const publication = entry.publication
        if (publication?.generation === rpc.generation) {
          entry.connected = false
          entry.state = 'disconnected'
          entry.errorCode = 'ssh-unreachable'
          entry.errorMessage = 'SSH workspace connection closed'
          entry.lastCheckedAt = new Date().toISOString()
          delete entry.publication
          this.options?.onDiagnostic?.(`SSH workspace ${config.displayName} (${config.id}) disconnected`)
          void publication.dispose().catch(() => undefined)
        }
      })
      try {
        entry.publication = await fleet.publishConnections([{
          connection: new LocalCodexProviderAdapter(config, rpc),
          displayName: config.displayName,
        }])
        if (live) {
          entry.connected = true
          entry.state = 'connected'
          delete entry.errorCode
          delete entry.errorMessage
        } else {
          const stale = entry.publication
          delete entry.publication
          entry.connected = false
          entry.state = 'disconnected'
          entry.errorCode = 'ssh-unreachable'
          entry.errorMessage = 'SSH workspace connection closed'
          await stale?.dispose().catch(() => undefined)
        }
      } catch (error) {
        entry.connected = false
        entry.state = 'unreachable'
        entry.errorCode = 'ssh-protocol-failed'
        entry.errorMessage = error instanceof Error ? error.message : String(error)
        await rpc.close().catch(() => undefined)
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
