import type { ProviderFleet } from '../providers/fleet.js'
import type { AnyLocalRuntimeConfig, LocalCodexProviderConfig } from '../providers/contracts.js'
import type { CordisXRuntimeModelTarget } from '../platform-contracts.js'
import { loadHomeConfig } from '../config/home-config.js'
import { readAllRuntimeDefaultExecutionPolicies } from '../providers/runtime-default-execution-policy.js'

type Service = { readonly providerId: string; readonly title?: string }

export async function serviceRuntimeModelCatalog(
  fleet: ProviderFleet,
  providers: readonly Service[],
  locals: readonly AnyLocalRuntimeConfig[],
  remote: readonly LocalCodexProviderConfig[],
  configPath?: string,
  managedRuntime?: { readonly catalog: () => Promise<readonly Service[]> },
  env: NodeJS.ProcessEnv = process.env,
) {
  const [base, ...localPages] = await Promise.all([
    providers.length
      ? fleet.listModels({ providerIds: providers.map(provider => provider.providerId) })
      : Promise.resolve({ ok: true as const, value: { models: [] } }),
    ...locals.map(local => fleet.listModels({ providerIds: [local.id] })),
  ])
  if (!base.ok) return base
  const targets: CordisXRuntimeModelTarget[] = base.value.models.map(model => {
    const service = providers.find(provider => provider.providerId === model.ref.providerId)!
    return {
      runtimeId: 'codex',
      runtimeLabel: 'Codex',
      serviceId: service.providerId,
      serviceLabel: typeof service.title === 'string' && service.title.trim() ? service.title : service.providerId,
      model,
    }
  })
  let serviceLabels = new Map<string, string>()
  if (configPath) {
    try {
      const config = await loadHomeConfig(configPath)
      serviceLabels = new Map(config.providers.map(service => [service.id, service.displayName]))
    } catch { /* No labels are exposed from an unreadable configuration. */ }
  }
  if (managedRuntime) {
    try {
      for (const service of await managedRuntime.catalog()) {
        if (!serviceLabels.has(service.providerId) && service.title) {
          serviceLabels.set(service.providerId, service.title)
        }
      }
    } catch { /* Labels are optional when a managed service is unavailable. */ }
  }
  for (let index = 0; index < localPages.length; index++) {
    const local = localPages[index]
    const config = locals[index]
    if (!local?.ok || !config) continue
    targets.push(...local.value.models.map(model => ({
      runtimeId: config.runtime ?? 'agy',
      runtimeLabel: config.displayName,
      serviceId: config.serviceId ?? 'native:agy',
      serviceLabel: config.kind === 'native-cli-acp'
        ? config.serviceLabel
        : config.serviceId
        ? serviceLabels.get(config.serviceId) ?? config.serviceId
        : 'AGY',
      model,
    })))
  }
  for (const config of remote) {
    const page = await fleet.listModels({ providerIds: [config.id] })
    if (!page.ok || !config.remoteWorkspace) continue
    for (const model of page.value.models) {
      targets.push({
        runtimeId: 'codex',
        runtimeLabel: 'Codex',
        serviceId: config.id,
        serviceLabel: config.sourceProviderId + ' · ' + config.displayName,
        workspace: { kind: 'ssh', cwd: config.remoteWorkspace.cwd },
        model,
      })
    }
  }
  const runtimeDefaultPolicies = await readAllRuntimeDefaultExecutionPolicies(
    targets.map(target => target.runtimeId),
    env,
  )
  return {
    ok: true as const,
    value: {
      contract: 'cordisx.platform-runtime-catalog/v1' as const,
      schemaVersion: 1 as const,
      targets,
      runtimeDefaultPolicies,
    },
  }
}
