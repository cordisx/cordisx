import type { ProviderFleet } from '../providers/fleet.js'
import type { CordisXExactProviderAdapter } from '../renderer/platform/platform-service.js'
import type { AnyLocalRuntimeConfig, LocalCodexProviderConfig } from '../providers/contracts.js'
import type {
  CordisXPlatformResult,
  CordisXRuntimeModelTarget,
  CordisXSessionPage,
  CordisXSessionSummary,
  CordisXTaskControlOutcome,
  CordisXTaskReadInput,
  CordisXTasksListInput,
  CordisXTurnControlOutcome,
  CordisXTurnStart,
} from '../platform-contracts.js'
import { loadHomeConfig } from '../config/home-config.js'
import {
  applyProviderModelPreferences,
  MODEL_FAVORITE_FEATURE,
  MODEL_PINNED_FEATURE,
} from '../config/home-config-model-preferences.js'
import type { ModelPreferencesMap } from '../model-service-contracts.js'
import { resolveCanonicalServiceId, resolveTargetNodeId } from '../canonical-service-id.js'
import { parseMeshProviderId } from '../mesh/protocol-v1.js'
import { readAllRuntimeDefaultExecutionPolicies } from '../providers/runtime-default-execution-policy.js'

export function inferMeshRemoteRuntimeId(remoteProviderId: string): string {
  if (remoteProviderId === 'acp-aiden' || remoteProviderId === 'aiden-local') {
    return 'aiden'
  }
  if (remoteProviderId === 'agy-local' || remoteProviderId === 'agy' || remoteProviderId.startsWith('acp-agy-')) {
    return 'agy'
  }
  if (
    remoteProviderId === 'claude-code-local'
    || remoteProviderId === 'claude-code'
    || remoteProviderId.startsWith('acp-claude-code-')
  ) {
    return 'claude-code'
  }
  if (remoteProviderId.startsWith('acp-dsh-')) return 'dsh'
  return 'codex'
}

export function canonicalMeshRuntimeLabel(runtimeId: string): string {
  switch (runtimeId) {
    case 'agy':
      return 'AGY'
    case 'claude-code':
      return 'Claude Code'
    case 'aiden':
      return 'Aiden'
    case 'dsh':
      return 'DSH'
    default:
      return 'Codex'
  }
}

export function resolveMeshReadProviderId(
  providerId: string,
  providerStatuses: readonly { readonly providerId: string; readonly state: string }[],
): string {
  const parsed = parseMeshProviderId(providerId)
  if (!parsed) return providerId
  const ready = providerStatuses.filter(status => status.state === 'ready')
  if (ready.some(status => status.providerId === providerId)) return providerId
  const sameNode = ready.filter(status => parseMeshProviderId(status.providerId)?.nodeId === parsed.nodeId)
  if (sameNode.length === 0) return providerId
  const desiredRuntime = inferMeshRemoteRuntimeId(parsed.remoteProviderId)
  const runtimeMatch = sameNode.find(status => {
    const candidate = parseMeshProviderId(status.providerId)
    return candidate !== null && inferMeshRemoteRuntimeId(candidate.remoteProviderId) === desiredRuntime
  })
  return (runtimeMatch ?? sameNode[0]!).providerId
}

function rewriteProviderRefBack<Ref extends { readonly providerId: string }>(
  ref: Ref,
  resolvedProviderId: string,
  aliasProviderId: string,
): Ref {
  return ref.providerId === resolvedProviderId ? { ...ref, providerId: aliasProviderId } : ref
}

function rewriteSessionSummaryProviderId<Summary extends CordisXSessionSummary>(
  summary: Summary,
  resolvedProviderId: string,
  aliasProviderId: string,
): Summary {
  const nextRef = rewriteProviderRefBack(summary.ref, resolvedProviderId, aliasProviderId)
  const nextModel = rewriteProviderRefBack(summary.model, resolvedProviderId, aliasProviderId)
  if (nextRef === summary.ref && nextModel === summary.model) return summary
  return { ...summary, ref: nextRef, model: nextModel }
}

function rewriteTaskControlOutcomeProviderId(
  outcome: CordisXTaskControlOutcome,
  resolvedProviderId: string,
  aliasProviderId: string,
): CordisXTaskControlOutcome {
  if (outcome.action === 'delete') {
    const nextSession = rewriteProviderRefBack(outcome.session, resolvedProviderId, aliasProviderId)
    return nextSession === outcome.session ? outcome : { ...outcome, session: nextSession }
  }
  const nextSession = rewriteSessionSummaryProviderId(outcome.session, resolvedProviderId, aliasProviderId)
  return nextSession === outcome.session ? outcome : { ...outcome, session: nextSession }
}

function rewriteTurnSessionProviderId<Outcome extends CordisXTurnStart | CordisXTurnControlOutcome>(
  outcome: Outcome,
  resolvedProviderId: string,
  aliasProviderId: string,
): Outcome {
  const nextSession = rewriteProviderRefBack(outcome.session, resolvedProviderId, aliasProviderId)
  return nextSession === outcome.session ? outcome : { ...outcome, session: nextSession }
}

export function resolveMeshListProviderIds(
  providerIds: readonly string[] | undefined,
  providerStatuses: readonly { readonly providerId: string; readonly state: string }[],
): {
  readonly providerIds?: readonly string[]
  readonly aliases: ReadonlyMap<string, string>
} {
  if (!providerIds || providerIds.length === 0) {
    return { aliases: new Map() }
  }
  const aliases = new Map<string, string>()
  const resolved = new Set<string>()
  for (const providerId of providerIds) {
    const target = resolveMeshReadProviderId(providerId, providerStatuses)
    resolved.add(target)
    if (target !== providerId && !aliases.has(target)) {
      aliases.set(target, providerId)
    }
  }
  return { providerIds: [...resolved].sort(), aliases }
}

export function resolveMeshListQuery<Query extends { readonly providerIds?: readonly string[] }>(
  query: Query,
  providerStatuses: readonly { readonly providerId: string; readonly state: string }[],
): Query {
  if (!query.providerIds?.some(id => parseMeshProviderId(id) !== null)) return query
  const { providerIds } = resolveMeshListProviderIds(query.providerIds, providerStatuses)
  return providerIds ? { ...query, providerIds } : query
}

function isMeshOnlyProviderIds(providerIds: readonly string[] | undefined): boolean {
  return providerIds !== undefined
    && providerIds.length > 0
    && providerIds.every(id => parseMeshProviderId(id) !== null)
}

export async function listTasksWithMeshAliases(
  fleet: ProviderFleet,
  external: { list(query: CordisXTasksListInput): Promise<CordisXPlatformResult<CordisXSessionPage>> } | undefined,
  query: CordisXTasksListInput,
): Promise<CordisXPlatformResult<CordisXSessionPage>> {
  const resolved = resolveMeshListQuery(query, fleet.providerStatuses())
  if (isMeshOnlyProviderIds(resolved.providerIds)) {
    return await fleet.listTasks(resolved)
  }
  return external ? await external.list(resolved) : await fleet.listTasks(resolved)
}

export async function listServiceFallbackTasks(input: {
  readonly getWarmFleet: () => ProviderFleet | undefined
  readonly ensureFleet: () => Promise<ProviderFleet>
  readonly external:
    | { list(query: CordisXTasksListInput): Promise<CordisXPlatformResult<CordisXSessionPage>> }
    | undefined
  readonly query: CordisXTasksListInput
}): Promise<CordisXPlatformResult<CordisXSessionPage>> {
  const warmFleet = isMeshOnlyProviderIds(input.query.providerIds) ? input.getWarmFleet() : undefined
  const activeFleet = warmFleet ?? await input.ensureFleet()
  return await listTasksWithMeshAliases(activeFleet, input.external, input.query)
}

export async function readFleetTaskWithMeshAlias(
  fleet: ProviderFleet,
  requestOrSession: CordisXTaskReadInput | { readonly providerId: string; readonly remoteSessionId: string },
) {
  const isFullRequest = 'session' in requestOrSession
  const session = isFullRequest ? requestOrSession.session : requestOrSession
  const resolvedProviderId = resolveMeshReadProviderId(session.providerId, fleet.providerStatuses())
  const targetSession = resolvedProviderId === session.providerId
    ? session
    : { ...session, providerId: resolvedProviderId }
  const result = await fleet.readTask(
    isFullRequest ? { ...requestOrSession, session: targetSession } : { session: targetSession },
  )
  if (!result.ok || resolvedProviderId === session.providerId) return result
  return {
    ok: true as const,
    value: rewriteSessionSummaryProviderId(result.value, resolvedProviderId, session.providerId),
  }
}

export function wrapMeshAliasExactAdapter(
  adapter: CordisXExactProviderAdapter,
  aliasProviderId: string,
  resolvedProviderId: string,
): CordisXExactProviderAdapter {
  if (resolvedProviderId === aliasProviderId) return adapter
  const rewriteSession = (session: { readonly providerId: string; readonly remoteSessionId: string }) =>
    session.providerId === aliasProviderId ? { ...session, providerId: resolvedProviderId } : session
  return {
    ...adapter,
    readTask: async req => {
      const shouldRewriteBack = req.session.providerId === aliasProviderId
      const result = await adapter.readTask({ ...req, session: rewriteSession(req.session) })
      if (!result.ok || !shouldRewriteBack) return result
      return {
        ok: true,
        value: rewriteSessionSummaryProviderId(result.value, resolvedProviderId, aliasProviderId),
      }
    },
    controlTask: async (req, fence) => {
      const shouldRewriteBack = req.session.providerId === aliasProviderId
      const result = await adapter.controlTask({ ...req, session: rewriteSession(req.session) }, fence)
      if (!result.ok || !shouldRewriteBack) return result
      return {
        ok: true,
        value: rewriteTaskControlOutcomeProviderId(result.value, resolvedProviderId, aliasProviderId),
      }
    },
    submitTurn: async (req, fence) => {
      const shouldRewriteBack = req.session.providerId === aliasProviderId
      const result = await adapter.submitTurn({ ...req, session: rewriteSession(req.session) }, fence)
      if (!result.ok || !shouldRewriteBack) return result
      return {
        ok: true,
        value: rewriteTurnSessionProviderId(result.value, resolvedProviderId, aliasProviderId),
      }
    },
    controlTurn: async (req, fence) => {
      const shouldRewriteBack = req.session.providerId === aliasProviderId
      const result = await adapter.controlTurn({ ...req, session: rewriteSession(req.session) }, fence)
      if (!result.ok || !shouldRewriteBack) return result
      return {
        ok: true,
        value: rewriteTurnSessionProviderId(result.value, resolvedProviderId, aliasProviderId),
      }
    },
  }
}

export async function withMeshExactProviderGeneration<Value>(
  fleet: ProviderFleet,
  providerId: string,
  operation: (adapter: CordisXExactProviderAdapter) => Promise<Value>,
  wrap: (adapter: CordisXExactProviderAdapter) => CordisXExactProviderAdapter = adapter => adapter,
): Promise<Value> {
  const resolvedProviderId = resolveMeshReadProviderId(providerId, fleet.providerStatuses())
  return await fleet.withExactProviderGeneration(
    resolvedProviderId,
    adapter => operation(wrap(wrapMeshAliasExactAdapter(adapter, providerId, resolvedProviderId))),
  )
}

type Service = { readonly providerId: string; readonly title?: string }

const DEFAULT_RUNTIME_PROBE_TIMEOUT_MS = 20_000

function applyRuntimeTargetPreferences(
  targets: readonly CordisXRuntimeModelTarget[],
  preferences: ModelPreferencesMap,
): CordisXRuntimeModelTarget[] {
  if (Object.keys(preferences).length === 0 || targets.length === 0) return [...targets]
  const groups = new Map<string, CordisXRuntimeModelTarget[]>()
  for (const target of targets) {
    const key = `${target.runtimeId}\0${target.serviceId}\0${target.workspace?.cwd ?? ''}`
    const list = groups.get(key)
    if (list) list.push(target)
    else groups.set(key, [target])
  }
  const output: CordisXRuntimeModelTarget[] = []
  for (const group of groups.values()) {
    const first = group[0]!
    const pref = preferences[first.serviceId] ?? preferences[first.model.ref.providerId]
    if (!pref) {
      output.push(...group)
      continue
    }
    const fallbackDefault = group.find(item => item.model.isDefault === true)?.model.ref.modelId
    const projected = applyProviderModelPreferences(
      group.map(target => ({ id: target.model.ref.modelId, target })),
      pref,
      fallbackDefault,
    )
    for (const item of projected.models) {
      const model = item.target.model
      const isPinned = projected.pinnedIds.has(item.id)
      const isFavorite = projected.favoriteIds.has(item.id)
      const baseFeatures = (model.features ?? []).filter(f =>
        f !== MODEL_PINNED_FEATURE && f !== MODEL_FAVORITE_FEATURE
      )
      const features = [
        ...baseFeatures,
        ...(isPinned ? [MODEL_PINNED_FEATURE] : []),
        ...(isFavorite ? [MODEL_FAVORITE_FEATURE] : []),
      ]
      const { isDefault: _oldDefault, features: _oldFeatures, ...modelRest } = model
      const isDefault = projected.defaultModelId !== undefined && item.id === projected.defaultModelId
      output.push({
        ...item.target,
        model: {
          ...modelRest,
          ...(isDefault ? { isDefault: true } : {}),
          ...(features.length === 0 ? {} : { features }),
        },
      })
    }
  }
  return output
}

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
  options?: { readonly probeTimeoutMs?: number; readonly modelPreferences?: ModelPreferencesMap },
) {
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_RUNTIME_PROBE_TIMEOUT_MS
  const meshProbeTimeoutMs = options?.probeTimeoutMs ?? 2_500
  const meshProviders = (typeof fleet.providerStatuses === 'function' ? fleet.providerStatuses() : []).filter(
    status => status.state === 'ready' && parseMeshProviderId(status.providerId) !== null,
  )
  const [base, localPages, remotePages, meshPages] = await Promise.all([
    providers.length
      ? fleet.listModels({ providerIds: providers.map(provider => provider.providerId) })
      : Promise.resolve({ ok: true as const, value: { models: [] } }),
    Promise.all(locals.map(local => listModelsBounded(fleet, local.id, probeTimeoutMs))),
    Promise.all(remote.map(config => listModelsBounded(fleet, config.id, probeTimeoutMs))),
    Promise.all(meshProviders.map(status => listModelsBounded(fleet, status.providerId, meshProbeTimeoutMs))),
  ])
  if (!base.ok) return base
  const seen = new Set<string>()
  const rawTargets: CordisXRuntimeModelTarget[] = []
  const pushTarget = (target: CordisXRuntimeModelTarget) => {
    const key = JSON.stringify([target.model.ref.providerId, target.model.ref.modelId])
    if (seen.has(key)) return
    seen.add(key)
    const canonicalServiceId = target.canonicalServiceId ?? resolveCanonicalServiceId({
      providerId: target.model.ref.providerId,
      serviceId: target.serviceId,
    })
    const nodeId = target.nodeId ?? resolveTargetNodeId(target.model.ref.providerId)
    rawTargets.push({
      ...target,
      ...(canonicalServiceId ? { canonicalServiceId } : {}),
      nodeId,
    })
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
  let modelPreferences: ModelPreferencesMap = options?.modelPreferences ?? {}
  if (configPath) {
    try {
      const config = await loadHomeConfig(configPath)
      serviceLabels = new Map(config.providers.map(service => [service.id, service.displayName]))
      if (!options?.modelPreferences && config.modelPreferences) {
        modelPreferences = config.modelPreferences
      }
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
  for (let index = 0; index < meshPages.length; index++) {
    const page = meshPages[index]
    const status = meshProviders[index]
    if (!page?.ok || !status) continue
    const parsed = parseMeshProviderId(status.providerId)
    if (!parsed) continue
    const runtimeId = inferMeshRemoteRuntimeId(parsed.remoteProviderId)
    for (const model of page.value.models) {
      pushTarget({
        runtimeId,
        runtimeLabel: canonicalMeshRuntimeLabel(runtimeId),
        serviceId: status.providerId,
        serviceLabel: status.displayName,
        model,
      })
    }
  }
  const targets = applyRuntimeTargetPreferences(rawTargets, modelPreferences)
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
