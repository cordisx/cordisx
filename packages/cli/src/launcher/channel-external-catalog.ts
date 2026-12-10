import { sharedTerminalServices } from '../cli/terminal-shared-service.js'
import type { HomeConfig } from '../config/home-config.js'
import { selectRuntimeServiceProtocol } from './model-service-runtime-protocol.js'
import type { ChannelExternalRuntime } from './channel-external-records.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import { CHANNEL_CLAUDE_EFFORTS } from './channel-acp-effort.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import { AGY_NATIVE_PROVIDER, cachedAgyNativeModels } from './channel-agy-native.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** A Channel catalog must match the protocol accepted by its ACP surface. */
export function channelExternalServices(config: HomeConfig, runtime: ChannelExternalRuntime) {
  return sharedTerminalServices(config, runtime, runtime === 'agy' ? 'acp' : 'cli').flatMap(provider => {
    const service = config.providers.find(item => item.kind === 'model-service' && item.id === provider.providerId)
    if (!service || service.kind !== 'model-service') return []
    const models = provider.models.filter(model => {
      if (runtime === 'claude-code') return true
      if (runtime === 'agy' && (model.id.includes(',') || /[\r\n\0]/u.test(model.id))) return false
      try {
        selectRuntimeServiceProtocol(service, runtime === 'agy' ? 'agy-acp' : 'dsh', model.id)
        return true
      } catch {
        return false
      }
    })
    return models.length
      ? [{
        ...provider,
        models: runtime === 'claude-code'
          ? models.map(model => ({
            ...model,
            reasoningCapabilities: { efforts: [...CHANNEL_CLAUDE_EFFORTS] },
            reasoningCapabilitiesSource: 'runtime-readback-required',
          }))
          : models,
        defaultModelId: models[0]!.id,
      }]
      : []
  })
}

async function listAdmittedManagedProviders(
  input: ChannelNativeSessionsInput,
  runtime: ChannelExternalRuntime,
  existingIds: ReadonlySet<string>,
  beforeEffect?: () => Promise<boolean>,
) {
  if (!input.external?.managed || !input.external.connect || !input.models) return []
  const listed = object(await input.models('list', {}, beforeEffect))
  const existing = new Set(existingIds)
  const managedProviders: {
    providerId: string
    title: string
    managed: true
    source: 'managed'
    models: { id: string; label: string }[]
    defaultModelId: string
  }[] = []
  if (Array.isArray(listed.providers)) {
    for (const entry of listed.providers.map(object)) {
      if (
        typeof entry.providerId !== 'string' || existing.has(entry.providerId)
        || !input.external.managed(entry.providerId) || !Array.isArray(entry.models)
      ) continue
      const models = entry.models.map(object).flatMap(model => {
        if (typeof model.id !== 'string') return []
        if (runtime === 'agy' && (model.id.includes(',') || /[\r\n\0]/u.test(model.id))) return []
        return [{ id: model.id, label: typeof model.label === 'string' ? model.label : model.id }]
      })
      if (!models.length) continue
      managedProviders.push({
        providerId: entry.providerId,
        title: typeof entry.title === 'string' ? entry.title : entry.providerId,
        managed: true,
        source: 'managed',
        models,
        defaultModelId: models[0]!.id,
      })
      existing.add(entry.providerId)
    }
  }
  return managedProviders
}

/** Add only managed providers already admitted by the Host catalog. */
export async function channelExternalCatalog(
  input: ChannelNativeSessionsInput,
  runtime: ChannelExternalRuntime,
  beforeEffect?: () => Promise<boolean>,
  store?: () => ChannelConversationStore | undefined,
) {
  if (!input.external) return { status: 'unavailable', code: 'EXTERNAL_RUNTIME_UNAVAILABLE' }
  const config = await input.external.config()
  const providers = channelExternalServices(config, runtime)
  const existing = new Set(providers.map(provider => provider.providerId))
  if (runtime === 'agy') {
    const managedProviders = await listAdmittedManagedProviders(input, runtime, existing, beforeEffect)
    const consent = store?.()?.snapshot().taskConfig.externalRuntimePermissions === 'runtime-managed'
    const allowed = async () =>
      store?.()?.snapshot().taskConfig.externalRuntimePermissions === 'runtime-managed'
      && (!beforeEffect || await beforeEffect())
    const native = await allowed()
      ? await cachedAgyNativeModels(
        input.external,
        mergeHomeEnvironment(input.external.env, config.environmentVariables),
        allowed,
      )
      : undefined
    return {
      status: 'ok',
      agyNativeStatus: native ? 'available' : consent ? 'unavailable' : 'permission-required',
      providers: [
        ...providers,
        ...managedProviders,
        ...(native ? [{ providerId: AGY_NATIVE_PROVIDER, title: 'Antigravity native account', ...native }] : []),
      ],
    }
  }
  if (runtime !== 'dsh') {
    return { status: 'ok', providers }
  }
  const managedProviders = await listAdmittedManagedProviders(input, runtime, existing, beforeEffect)
  return { status: 'ok', providers: [...providers, ...managedProviders] }
}
