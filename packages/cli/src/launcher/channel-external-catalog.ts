import { sharedTerminalServices } from '../cli/terminal-shared-service.js'
import type { HomeConfig } from '../config/home-config.js'
import { selectRuntimeServiceProtocol } from './model-service-runtime-protocol.js'
import type { ChannelExternalRuntime } from './channel-external-records.js'

/** A Channel catalog must match the protocol accepted by its ACP surface. */
export function channelExternalServices(config: HomeConfig, runtime: ChannelExternalRuntime) {
  return sharedTerminalServices(config, runtime).flatMap(provider => {
    const service = config.providers.find(item => item.kind === 'model-service' && item.id === provider.providerId)
    if (!service || service.kind !== 'model-service') return []
    const models = provider.models.filter(model => {
      if (runtime === 'claude-code') return true
      try {
        selectRuntimeServiceProtocol(service, runtime === 'agy' ? 'agy-acp' : 'dsh', model.id)
        return true
      } catch {
        return false
      }
    })
    return models.length ? [{ ...provider, models, defaultModelId: models[0]!.id }] : []
  })
}
