import { loadHomeConfig } from '../config/home-config.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import type { ManagedServiceNativeActivation } from './managed-service-plugin-lifecycle.js'
import type { NativeManagedGatewayConnectionSession } from './managed-service-native-connection.js'
import { nativeModelProviderCatalog } from './native-model-provider-catalog.js'
import { modelServicesOf } from './model-service-projection.js'
import {
  collectSelfModelApiPorts,
  isSelfLoopingModelServiceEndpoint,
  requiredModelServiceEnvironmentVariables,
  selfLoopEndpointError,
} from './model-service-validation.js'
import { startModelApiServer } from './model-api-server.js'
import { ModelApiLifecycleClients } from './model-api-lifecycle-clients.js'
import type { ManagedCatalogComposition } from './model-catalog/managed-catalog-composition.js'

export async function startServiceModelApi(input: {
  homeDir: string
  configPath: string
  profileId: string
  environment: NodeJS.ProcessEnv
  activation: ManagedServiceNativeActivation
  managed?: ManagedCatalogComposition
}) {
  const clients = new ModelApiLifecycleClients()
  const pluginCatalog = nativeModelProviderCatalog(input.activation)
  let listeningPort: number | undefined
  const selfPorts = () =>
    collectSelfModelApiPorts({
      ...(listeningPort === undefined ? {} : { explicitPorts: [listeningPort] }),
      environment: input.environment,
    })
  const declarations = async () => {
    const config = await loadHomeConfig(input.configPath)
    return {
      providers: modelServicesOf(config.providers).filter(provider => provider.enabled !== false),
      environment: mergeHomeEnvironment(input.environment, config.environmentVariables),
    }
  }
  const connectManaged = (
    session: NativeManagedGatewayConnectionSession,
    signal: AbortSignal,
    options: { readonly modelId?: string; readonly responsesOnly?: boolean; readonly isCurrent?: () => boolean },
  ) => {
    try {
      signal.throwIfAborted()
      if (
        options.modelId !== undefined
        && !session.value.models.aliases.some(model => model.gatewayModelId === options.modelId)
      ) {
        throw new Error('Model catalog changed; refresh /v1/models')
      }
      if (options.isCurrent && !options.isCurrent()) throw new Error('Managed model is unavailable')
      const { endpoint } = session.value
      return {
        baseUrl: `${endpoint.origin}${endpoint.apiPath}`,
        headers: endpoint.auth.scheme === 'bearer' ? { authorization: `Bearer ${endpoint.auth.token}` } : {},
        ...(options.responsesOnly ? { protocols: ['openai-responses'] } : {}),
        dispose: () => session.dispose(),
      }
    } catch (error) {
      session.dispose()
      throw error
    }
  }
  const catalog = async () => {
    const plugins = await pluginCatalog()
    const managed = input.managed?.catalog() ?? []
    const ids = new Set([...managed, ...plugins].map(provider => provider.providerId))
    const shared =
      (await declarations().catch(() => undefined))?.providers.filter(provider =>
        !ids.has(provider.id) && !isSelfLoopingModelServiceEndpoint(provider.baseUrl, selfPorts())
      )
        ?? []
    return [
      ...managed,
      ...plugins.filter(provider => !input.managed?.owns(provider.providerId)),
      ...shared.map(provider => ({
        providerId: provider.id,
        pluginId: 'cordisx.model-service',
        title: provider.displayName,
        models: [
          ...new Set(
            Object.entries(provider.models ?? {}).flatMap(([app, models]) =>
              provider.appliesTo === undefined || provider.appliesTo.includes(app) ? models : []
            ),
          ),
        ].map(id => ({ id, label: id, aliases: [] })),
      })),
    ]
  }
  const ownsManaged = (providerId: string) =>
    input.managed?.owns(providerId) === true || input.activation.nativeProviderIds.includes(providerId)
  const connect: Parameters<typeof startModelApiServer>[0]['connect'] = async (providerId, modelId, signal) => {
    return await clients.open(signal, async () => {
      signal.throwIfAborted()
      const managed = input.managed
      if (managed?.owns(providerId)) {
        if (!await managed.validateSelection(providerId, modelId)) {
          throw new Error('Managed model is unavailable')
        }
        const session = await managed.nativeConnection(providerId)
        return {
          connection: connectManaged(session, signal, {
            responsesOnly: true,
            isCurrent: () => managed.isCurrentNativeConnection(providerId, modelId, session.value),
          }),
          pluginId: session.value.service.pluginId,
        }
      }
      if (input.activation.nativeProviderIds.includes(providerId)) {
        const session = input.activation.prepareNativeConnection(providerId)
        return { connection: connectManaged(session, signal, { modelId }), pluginId: session.value.service.pluginId }
      }
      const configured = await declarations()
      const provider = configured.providers.find(provider => provider.id === providerId)
      if (
        !provider
        || !Object.entries(provider.models ?? {}).some(([app, models]) =>
          (provider.appliesTo === undefined || provider.appliesTo.includes(app)) && models.includes(modelId)
        )
      ) throw new Error('Model service is unavailable')
      if (isSelfLoopingModelServiceEndpoint(provider.baseUrl, selfPorts())) {
        throw selfLoopEndpointError(provider.id, provider.baseUrl)
      }
      const missing = requiredModelServiceEnvironmentVariables(provider).filter(name =>
        !configured.environment[name]?.trim()
      )
      if (missing.length > 0) {
        throw new Error(`Provider credential is unavailable: ${missing.join(', ')}`)
      }
      const key = configured.environment[provider.apiKeyEnv]!
      return {
        connection: {
          baseUrl: provider.baseUrl,
          headers: { authorization: `Bearer ${key}` },
          protocols: provider.protocols,
          dispose() {},
        },
      }
    })
  }
  const server = await startModelApiServer({
    homeDir: input.homeDir,
    profileId: input.profileId,
    port: Number(input.environment.CORDISX_MODEL_API_PORT ?? 8398),
    catalog,
    connect,
    invocation: () => 'model',
  })
  listeningPort = Number(new URL(server.baseUrl).port)
  return {
    ...server,
    catalog,
    // Service-owned callers receive a lifecycle-tracked lease, never the
    // managed endpoint or its credentials through the renderer.
    managedRuntime: {
      catalog,
      owns: ownsManaged,
      connect: async (providerId: string, modelId: string, signal: AbortSignal) => {
        if (!ownsManaged(providerId)) throw new Error('Managed model is unavailable')
        return await connect(providerId, modelId, signal)
      },
    },
    reserveForLifecycle: (pluginIds: readonly string[]) => clients.reserveForLifecycle(pluginIds),
    async close() {
      let failure: unknown
      try {
        clients.close()
      } catch (error) {
        failure = error
      }
      try {
        await server.close()
      } catch (error) {
        failure ??= error
      }
      if (failure !== undefined) throw failure
    },
  }
}
