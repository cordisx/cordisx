import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { AnyLocalRuntimeConfig } from '../providers/contracts.js'
import { type AcpRealtimeEvent, acquireAcpOwner } from '../providers/local-acp-owner.js'
import { acquireNativeCliAcpOwner } from '../providers/native-cli-acp-provider.js'

interface RealtimeOwnerLease {
  readonly detach: () => void
  readonly release: () => Promise<void>
}

function forwardAcpRealtimeEvent(hub: SessionRealtimeHub, providerId: string, event: AcpRealtimeEvent): void {
  if (event.kind === 'dispatch') {
    hub.ingestTurnStatus(providerId, event.sessionId, event.turnId, 'running')
    return
  }
  if (event.kind === 'update') {
    hub.ingestAcpUpdate(providerId, event.sessionId, event.turnId, event.update)
    return
  }
  hub.ingestTurnStatus(
    providerId,
    event.sessionId,
    event.turnId,
    event.state === 'failed' ? 'failed' : event.state === 'unknown' ? 'interrupted' : 'completed',
  )
}

/** Keeps local ACP runtime owners attached to the profile's real-time WebSocket hub. */
export class LocalRuntimeRealtimeAttachments {
  private readonly leases = new Map<string, RealtimeOwnerLease>()

  async sync(
    hub: SessionRealtimeHub | undefined,
    configs: readonly AnyLocalRuntimeConfig[],
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    if (!hub) return
    for (const [id, lease] of this.leases) {
      if (configs.some(config => config.id === id)) continue
      lease.detach()
      await lease.release().catch(() => undefined)
      this.leases.delete(id)
    }
    for (const local of configs) {
      if (this.leases.has(local.id)) continue
      if (local.kind === 'native-cli-acp') {
        let leased: Awaited<ReturnType<typeof acquireNativeCliAcpOwner>> | undefined
        try {
          leased = await acquireNativeCliAcpOwner(local, env)
          const detach = leased.owner.subscribeRealtime(event => forwardAcpRealtimeEvent(hub, local.id, event))
          this.leases.set(local.id, { detach, release: leased.release })
        } catch {
          await leased?.release().catch(() => undefined)
        }
        continue
      }
      let owner: Awaited<ReturnType<typeof acquireAcpOwner>> | undefined
      try {
        owner = await acquireAcpOwner(
          local.stateDirectory,
          env,
          local.runtime
            ? { runtime: local.runtime, providerId: local.serviceId!, configPath: local.configPath! }
            : {},
        )
        const detach = owner.subscribeRealtime(event => forwardAcpRealtimeEvent(hub, local.id, event))
        this.leases.set(local.id, { detach, release: owner.release })
      } catch {
        await owner?.release().catch(() => undefined)
      }
    }
  }

  async close(): Promise<void> {
    for (const lease of this.leases.values()) {
      lease.detach()
      await lease.release().catch(() => undefined)
    }
    this.leases.clear()
  }
}
