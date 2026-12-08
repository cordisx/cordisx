import type { parseChannelServiceConfig } from '@cordisx/channel-runtime'
import type { HomeConfig } from '../config/home-config.js'
import { modelsForApp, servicesForApp } from './model-service-projection.js'
import {
  collectSelfModelApiPorts,
  isSelfLoopingModelServiceEndpoint,
  requiredModelServiceEnvironmentVariables,
} from './model-service-validation.js'

/** Only saved variables referenced by enabled Codex services enter the native process. */
export function prepareHeadlessModelServices(
  config: Pick<HomeConfig, 'providers' | 'environmentVariables'>,
  base: NodeJS.ProcessEnv,
  nativeCredentialNames: readonly string[] = [],
) {
  const services = servicesForApp(config.providers, 'codex')
    .filter(service => modelsForApp(service, 'codex').length > 0)
  const names = new Set(services.flatMap(service => [
    service.apiKeyEnv,
    ...Object.values(service.runtimeOptions?.codex?.env_http_headers ?? {}),
  ]))
  for (const name of nativeCredentialNames) names.add(name)
  const environment = { ...base }
  for (const entry of config.environmentVariables) {
    if (names.has(entry.name)) environment[entry.name] = entry.enabled ? entry.value : undefined
  }
  return {
    environment,
    services,
  }
}

/** Availability uses this launch's environment after Channel credentials have been removed. */
export function availableHeadlessModelServices(
  prepared: ReturnType<typeof prepareHeadlessModelServices>,
  environment: NodeJS.ProcessEnv,
  report: (code: string) => void,
  options: { readonly selfModelApiPorts?: readonly number[] } = {},
) {
  const selfPorts = collectSelfModelApiPorts({
    ...(options.selfModelApiPorts === undefined ? {} : { explicitPorts: options.selfModelApiPorts }),
    environment,
  })
  return prepared.services.filter(service => {
    if (isSelfLoopingModelServiceEndpoint(service.baseUrl, selfPorts)) {
      report('HEADLESS_MODEL_SERVICE_SELF_LOOP:' + service.id)
      return false
    }
    const required = requiredModelServiceEnvironmentVariables(service)
    if (required.every(name => environment[name]?.trim())) return true
    report('HEADLESS_MODEL_SERVICE_CREDENTIAL_UNAVAILABLE:' + service.id)
    return false
  })
}

/** Channel credentials must be removed before preparing the model process environment. */
export function channelCredentialReferences(configuration: ReturnType<typeof parseChannelServiceConfig>) {
  return [
    ...configuration.connections.map(connection => connection.secretRef),
    ...(configuration.schemaVersion === 3
      ? configuration.pendingConnections.map(connection => connection.secretRef)
      : []),
  ]
}
