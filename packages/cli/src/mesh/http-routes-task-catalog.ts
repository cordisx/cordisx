import type { CordisXModelDescriptor, CordisXPlatformResult, CordisXSessionPage } from '../contracts.js'
import type { MeshRemoteProviderCatalogEntry } from '../providers/mesh-peer-provider.js'
import type { MeshLocalTaskBridge } from './http-routes.js'
import { inferLocalProviderRuntimeId } from './http-routes-support.js'
import { type MeshTaskListRequest, parseMeshProviderId } from './protocol-v1.js'

const inFlightRuntimeTargetFallbacks = new WeakSet<MeshLocalTaskBridge>()

function filterReadyLocalStatuses(
  statuses: ReturnType<NonNullable<MeshLocalTaskBridge['providerStatuses']>> | undefined,
  requestedProvider?: string,
) {
  return (statuses ?? [])
    .filter(s => s.state === 'ready' && parseMeshProviderId(s.providerId) === null)
    .filter(s => !requestedProvider || s.providerId === requestedProvider)
}

async function listLocalModelsResilient(
  taskBridge: MeshLocalTaskBridge,
  providerIds: readonly string[],
): Promise<readonly CordisXModelDescriptor[]> {
  if (providerIds.length === 0) {
    const fallback = await taskBridge.listModels({}).catch(() => undefined)
    return fallback?.ok
      ? fallback.value.models.filter(m => parseMeshProviderId(m.ref.providerId) === null)
      : []
  }

  const batch = await taskBridge.listModels({ providerIds }).catch(() => undefined)
  if (batch?.ok) {
    return batch.value.models.filter(m => parseMeshProviderId(m.ref.providerId) === null)
  }
  if (providerIds.length === 1) return []

  const settled = await Promise.allSettled(
    providerIds.map(async id => await taskBridge.listModels({ providerIds: [id] })),
  )
  const collected: CordisXModelDescriptor[] = []
  for (const item of settled) {
    if (item.status === 'fulfilled' && item.value.ok) {
      for (const model of item.value.value.models) {
        if (parseMeshProviderId(model.ref.providerId) === null) collected.push(model)
      }
    }
  }
  return collected
}

/**
 * Resolves the local non-mesh providers and models advertised by `GET /mesh/v1/tasks/models`.
 * Warms cold nodes via `ensureReady()` and queries ONLY local non-mesh providers so peer-to-peer
 * discovery never triggers recursive mesh fan-out. Falls back to `listModels({})` / `listRuntimeTargets()`
 * / local session discovery when `providerStatuses()` is absent or still empty on cold nodes.
 */
export async function resolveMeshLocalModelsCatalog(input: {
  readonly taskBridge: MeshLocalTaskBridge
  readonly requestedProvider?: string
}): Promise<{
  readonly providers: readonly MeshRemoteProviderCatalogEntry[]
  readonly models: readonly CordisXModelDescriptor[]
}> {
  const { taskBridge, requestedProvider } = input
  let localStatuses = filterReadyLocalStatuses(taskBridge.providerStatuses?.(), requestedProvider)

  if (localStatuses.length === 0 && taskBridge.ensureReady) {
    await taskBridge.ensureReady().catch(() => undefined)
    localStatuses = filterReadyLocalStatuses(taskBridge.providerStatuses?.(), requestedProvider)
  }

  const providerEntryMap = new Map<string, MeshRemoteProviderCatalogEntry>()
  const modelMap = new Map<string, CordisXModelDescriptor>()

  const recordModel = (model: CordisXModelDescriptor) => {
    if (parseMeshProviderId(model.ref.providerId) !== null) return
    if (requestedProvider && model.ref.providerId !== requestedProvider) return
    const key = `${model.ref.providerId}\0${model.ref.modelId}`
    if (!modelMap.has(key)) modelMap.set(key, model)
  }

  const queryProviderIds = requestedProvider
    ? [requestedProvider]
    : localStatuses.map(s => s.providerId)
  const listedModels = await listLocalModelsResilient(taskBridge, queryProviderIds)
  for (const model of listedModels) {
    recordModel(model)
  }
  localStatuses = filterReadyLocalStatuses(taskBridge.providerStatuses?.(), requestedProvider)

  // Only fall back to listRuntimeTargets() when we still have no local providers/models
  // and guard against re-entrancy because listRuntimeTargets() fans out to mesh:* peers.
  if (
    localStatuses.length === 0
    && modelMap.size === 0
    && taskBridge.listRuntimeTargets
    && !inFlightRuntimeTargetFallbacks.has(taskBridge)
  ) {
    inFlightRuntimeTargetFallbacks.add(taskBridge)
    try {
      const targetsRes = await taskBridge.listRuntimeTargets().catch(() => undefined)
      localStatuses = filterReadyLocalStatuses(taskBridge.providerStatuses?.(), requestedProvider)
      if (targetsRes?.ok) {
        for (const target of targetsRes.value.targets) {
          const providerId = target.model.ref.providerId
          if (parseMeshProviderId(providerId) !== null) continue
          if (requestedProvider && providerId !== requestedProvider) continue
          recordModel(target.model)
          if (!providerEntryMap.has(providerId)) {
            providerEntryMap.set(providerId, {
              providerId,
              displayName: target.serviceLabel || target.runtimeLabel || providerId,
              runtimeId: target.runtimeId || inferLocalProviderRuntimeId(providerId),
              serviceId: target.serviceId || providerId,
              serviceLabel: target.serviceLabel || target.runtimeLabel || providerId,
            })
          }
        }
      }
    } finally {
      inFlightRuntimeTargetFallbacks.delete(taskBridge)
    }
  }

  for (const st of localStatuses) {
    if (!providerEntryMap.has(st.providerId)) {
      providerEntryMap.set(st.providerId, {
        providerId: st.providerId,
        displayName: st.displayName,
        runtimeId: inferLocalProviderRuntimeId(st.providerId),
        serviceId: st.providerId,
        serviceLabel: st.displayName,
      })
    }
  }

  for (const model of modelMap.values()) {
    if (!providerEntryMap.has(model.ref.providerId)) {
      providerEntryMap.set(model.ref.providerId, {
        providerId: model.ref.providerId,
        displayName: model.ref.providerId,
        runtimeId: inferLocalProviderRuntimeId(model.ref.providerId),
        serviceId: model.ref.providerId,
        serviceLabel: model.ref.providerId,
      })
    }
  }

  if (!requestedProvider && providerEntryMap.size === 0) {
    const listed = await taskBridge.listTasks({ limit: 50 }).catch(() => undefined)
    if (listed?.ok) {
      for (const session of listed.value.sessions) {
        const providerId = session.ref.providerId
        if (parseMeshProviderId(providerId) !== null) continue
        if (!providerEntryMap.has(providerId)) {
          providerEntryMap.set(providerId, {
            providerId,
            displayName: session.runtimeLabel || providerId,
            runtimeId: session.runtimeId ?? session.runtime ?? inferLocalProviderRuntimeId(providerId),
            serviceId: providerId,
            serviceLabel: session.runtimeLabel || providerId,
          })
        }
      }
    }
  }

  return {
    providers: [...providerEntryMap.values()],
    models: [...modelMap.values()],
  }
}

/**
 * Lists local non-mesh tasks for `POST /mesh/v1/tasks/list`, warming cold nodes cleanly
 * when no local providers are ready yet.
 */
export async function listMeshLocalTasks(input: {
  readonly taskBridge: MeshLocalTaskBridge
  readonly reqBody: MeshTaskListRequest
}): Promise<CordisXPlatformResult<CordisXSessionPage>> {
  const { taskBridge, reqBody } = input
  let localReadyProviders = filterReadyLocalStatuses(taskBridge.providerStatuses?.()).map(s => s.providerId)

  if (!reqBody.providerId && localReadyProviders.length === 0 && taskBridge.ensureReady) {
    await taskBridge.ensureReady().catch(() => undefined)
    localReadyProviders = filterReadyLocalStatuses(taskBridge.providerStatuses?.()).map(s => s.providerId)
  }

  const runList = async (providerIds: readonly string[] | undefined) =>
    await taskBridge.listTasks({
      ...(providerIds ? { providerIds } : {}),
      ...(reqBody.cursor ? { cursor: reqBody.cursor } : {}),
      ...(reqBody.limit !== undefined ? { limit: reqBody.limit } : {}),
      ...(reqBody.cwd ? { cwd: reqBody.cwd } : {}),
      ...(reqBody.searchTerm ? { searchTerm: reqBody.searchTerm } : {}),
      ...(reqBody.includeArchived !== undefined ? { includeArchived: reqBody.includeArchived } : {}),
    })

  const providerIds = reqBody.providerId
    ? [reqBody.providerId]
    : localReadyProviders.length > 0
    ? localReadyProviders
    : undefined

  const listed = await runList(providerIds)
  if (
    listed.ok
    && listed.value.sessions.length === 0
    && reqBody.providerId
    && localReadyProviders.length === 0
    && taskBridge.ensureReady
  ) {
    await taskBridge.ensureReady().catch(() => undefined)
    return await runList(providerIds)
  }
  return listed
}
