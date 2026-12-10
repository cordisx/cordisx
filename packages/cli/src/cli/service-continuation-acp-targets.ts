import { AGY_NATIVE_PROVIDER } from '../launcher/channel-agy-native.js'
import type { AnyLocalRuntimeConfig, LocalPlatformRuntimeConfig } from '../providers/contracts.js'
import { type AcpContinuationHistoryBridge, acquireAcpOwner } from '../providers/local-acp-owner.js'

type Lease = Awaited<ReturnType<typeof acquireAcpOwner>>
type Target = {
  config: LocalPlatformRuntimeConfig
  runtime: 'agy' | 'claude-code'
  serviceId: string
  owner: Lease
  detach: () => void
}

/** Leases the exact Fleet owners. All destinations share the profile's one intent and relation store. */
export class ServiceContinuationAcpTargets {
  private readonly targets = new Map<string, Target>()
  private tail: Promise<void> = Promise.resolve()
  private closed = false

  get(providerId: string) {
    return this.closed ? undefined : this.targets.get(providerId)
  }

  sync(
    configurations: readonly AnyLocalRuntimeConfig[],
    env: NodeJS.ProcessEnv,
    bridge: (id: string) => AcpContinuationHistoryBridge,
    restore: (route: Target) => Promise<void>,
  ) {
    const run = this.tail.then(async () => {
      if (this.closed) return
      const eligible = configurations.filter(
        (config): config is LocalPlatformRuntimeConfig =>
          config.kind === 'local-acp'
          && (!config.runtime || config.runtime === 'claude-code' || config.runtime === 'agy'),
      )
      for (const [id, target] of this.targets) {
        if (
          eligible.some(config =>
            config.id === id && config.stateDirectory === target.config.stateDirectory
            && config.serviceId === target.config.serviceId && config.configPath === target.config.configPath
          )
        ) continue
        this.targets.delete(id)
        target.detach()
        await target.owner.release()
      }
      for (const config of eligible) {
        if (this.closed || this.targets.has(config.id)) continue
        const runtime: Target['runtime'] = config.runtime === 'claude-code' ? 'claude-code' : 'agy'
        const serviceId = config.serviceId ?? AGY_NATIVE_PROVIDER
        const options = config.runtime
          ? { runtime, providerId: serviceId, configPath: config.configPath! }
          : {}
        const owner = await acquireAcpOwner(config.stateDirectory, env, options)
        try {
          if (this.closed) {
            await owner.release()
            return
          }
          const detach = owner.setContinuationBridge(bridge(config.id))
          const target = { config, runtime, serviceId, owner, detach }
          try {
            await restore(target)
          } catch (error) {
            detach()
            throw error
          }
          this.targets.set(config.id, target)
        } catch (error) {
          await owner.release()
          throw error
        }
      }
    })
    this.tail = run.catch(() => undefined)
    return run
  }

  async close() {
    this.closed = true
    await this.tail
    for (const target of this.targets.values()) {
      target.detach()
      await target.owner.release()
    }
    this.targets.clear()
  }
}
