import type { ProviderFleet } from '../providers/fleet.js'
import type { AnyLocalRuntimeConfig, LocalCodexProviderConfig } from '../providers/contracts.js'
import type { CordisXRuntimeModelTarget } from '../platform-contracts.js'
import { loadHomeConfig } from '../config/home-config.js'
import { readAllRuntimeDefaultExecutionPolicies } from '../providers/runtime-default-execution-policy.js'

type Service = { readonly providerId: string; readonly title?: string }

const DEFAULT_RUNTIME_PROBE_TIMEOUT_MS = 20_000

async function listModelsBounded(
  fleet: ProviderFleet,
  providerId: string,
  timeoutMs: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fleet.listModels({ providerIds: [providerId] }).catch(() => ({
        ok: false as const,
        error: { code: 'adapter-unavailable' as const, message: `Runtime ${providerId} is unavailable` },
      })),
      new Promise<{
        readonly ok: false
        readonly error: { readonly code: 'adapter-unavailable'; readonly message: string }
      }>(resolve => {
        timer = setTimeout(() => {
          resolve({
            ok: false,
            error: { code: 'adapter-unavailable', message: `Runtime ${providerId} discovery timed out` },
          })
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function serviceRuntimeModelCatalog(
  fleet: ProviderFleet,
  providers: readonly Service[],
  locals: readonly AnyLocalRuntimeConfig[],
  remote: readonly LocalCodexProviderConfig[],
  configPath?: string,
  managedRuntime?: { readonly catalog: () => Promise<readonly Service[]> },
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly probeTimeoutMs?: number },
) {
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_RUNTIME_PROBE_TIMEOUT_MS
  const [base, localPages, remotePages] = await Promise.all([
    providers.length
      ? fleet.listModels({ providerIds: providers.map(provider => provider.providerId) })
      : Promise.resolve({ ok: true as const, value: { models: [] } }),
    Promise.all(locals.map(local => listModelsBounded(fleet, local.id, probeTimeoutMs))),
    Promise.all(remote.map(config => listModelsBounded(fleet, config.id, probeTimeoutMs))),
  ])
  if (!base.ok) return base
  const seen = new Set<string>()
  const targets: CordisXRuntimeModelTarget[] = []
  const pushTarget = (target: CordisXRuntimeModelTarget) => {
    const key = JSON.stringify([target.model.ref.providerId, target.model.ref.modelId])
    if (seen.has(key)) return
    seen.add(key)
    targets.push(target)
  }
  for (const model of base.value.models) {
    const service = providers.find(provider => provider.providerId === model.ref.providerId)
    if (!service) continue
    pushTarget({
      runtimeId: 'codex',
      runtimeLabel: 'Codex',
      serviceId: service.providerId,
      serviceLabel: typeof service.title === 'string' && service.title.trim() ? service.title : service.providerId,
      model,
    })
  }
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
    for (const model of local.value.models) {
      pushTarget({
        runtimeId: config.runtime ?? 'agy',
        runtimeLabel: config.displayName,
        serviceId: config.serviceId ?? 'native:agy',
        serviceLabel: config.kind === 'native-cli-acp'
          ? config.serviceLabel
          : config.serviceId
          ? serviceLabels.get(config.serviceId) ?? config.serviceId
          : 'AGY',
        model,
      })
    }
  }
  for (let index = 0; index < remotePages.length; index++) {
    const page = remotePages[index]
    const config = remote[index]
    if (!page?.ok || !config?.remoteWorkspace) continue
    for (const model of page.value.models) {
      pushTarget({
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
