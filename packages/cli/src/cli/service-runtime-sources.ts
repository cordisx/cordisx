import { loadHomeConfig } from '../config/home-config.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import { codexConfigModelProviders, type CodexConfigNativeProvider } from '../launcher/codex-config-model-providers.js'
import { validateChannelServiceHeaders } from '../launcher/channel-claude-route.js'
import { NativeCatalogManagement } from '../launcher/model-catalog/native-catalog-management.js'
import type { ManagementOverlayStore } from '../model-catalog/management-overlay.js'
import type { createServiceCodexPlatform } from './service-codex-platform.js'

type Authority = NonNullable<Parameters<typeof createServiceCodexPlatform>[0]['managedRuntime']>
type NativeRoute = {
  provider: Awaited<ReturnType<typeof codexConfigModelProviders>>['providers'][number]
  baseUrl: string
  headers: Readonly<Record<string, string>>
  environmentNames: readonly string[]
}

/**
 * The model-services page includes native sources already known to this profile.
 * Keep their connection facts in the service owner and expose only usable targets.
 */
export function serviceRuntimeSources(input: {
  readonly managed: Authority
  readonly configPath: string
  readonly codexHome: string
  readonly profileId: string
  readonly environment: NodeJS.ProcessEnv
  readonly preferences?: ManagementOverlayStore
}): Authority {
  let admitted = new Set<string>()

  const native = async (processEnvironment?: NodeJS.ProcessEnv) => {
    const config = await loadHomeConfig(input.configPath)
    const profile = config.apps.codex?.profiles[input.profileId]
    if (!profile) throw new Error('MODEL_SERVICE_UNAVAILABLE')
    let privateProviders: readonly CodexConfigNativeProvider[] = []
    const projection = await codexConfigModelProviders(
      input.codexHome,
      profile.configModelCatalogs,
      profile.selectorIcons,
      providers => privateProviders = providers,
    )
    const configuredEnvironment = mergeHomeEnvironment(input.environment, config.environmentVariables)
    const environment = processEnvironment ?? configuredEnvironment
    const managed = await input.managed.catalog()
    const shadowed = new Set(managed.map(provider => provider.providerId))
    // Respect the same per-model disabled choices as CordisX management. If
    // its preference authority is unavailable, do not widen the catalog.
    if (!input.preferences) return { managed, routes: new Map<string, NativeRoute>() }
    const management = await NativeCatalogManagement.open({
      load: async () => projection,
      overlayStore: input.preferences,
      shadowed: id => shadowed.has(id),
    })
    let available: typeof projection.providers
    try {
      available = await management.catalog()
    } finally {
      management.close()
    }
    const routes = new Map<string, NativeRoute>()
    for (const provider of available) {
      const details = privateProviders.find(candidate => candidate.providerId === provider.providerId)
      if (
        shadowed.has(provider.providerId) || !details?.endpoint || details.wireApi !== 'responses'
        || details.requiresOpenAiAuth || !details.runtimeOptionsValid || !provider.models.length
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,118}$/u.test(provider.providerId)
      ) continue
      let endpoint: URL
      try {
        endpoint = new URL(details.endpoint)
      } catch {
        continue
      }
      const local = endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
      if (
        endpoint.protocol !== 'https:' && !local || endpoint.username || endpoint.password
        || endpoint.search || endpoint.hash
      ) continue
      const environmentNames = [
        ...(details.credential.kind === 'environment' ? [details.credential.reference] : []),
        ...Object.values(details.runtimeOptions?.codex?.env_http_headers ?? {}),
      ]
      if (processEnvironment && environmentNames.some(name => environment[name] !== configuredEnvironment[name])) {
        continue
      }
      const key = details.credential.kind === 'inline-private'
        ? details.credential.token
        : details.credential.kind === 'environment'
        ? environment[details.credential.reference]
        : undefined
      if (!key || /[\r\n\0]/u.test(key)) continue
      const extra = { ...details.runtimeOptions?.codex?.http_headers }
      let missing = false
      for (const [name, reference] of Object.entries(details.runtimeOptions?.codex?.env_http_headers ?? {})) {
        const value = environment[reference]
        if (value === undefined) missing = true
        else extra[name] = value
      }
      if (missing) continue
      try {
        validateChannelServiceHeaders(extra)
      } catch {
        continue
      }
      routes.set(provider.providerId, {
        provider,
        environmentNames,
        baseUrl: details.endpoint,
        headers: { authorization: `Bearer ${key}`, ...extra },
      })
    }
    return { managed, routes }
  }

  return {
    async catalog() {
      const snapshot = await native()
      admitted = new Set(snapshot.routes.keys())
      return [...snapshot.managed, ...[...snapshot.routes.values()].map(route => route.provider)]
    },
    async nativeCodexCredentialNames() {
      // Import dedicated credential variables only. A provider may reference another existing
      // environment variable, but its model declaration may never modify executable lookup or loader settings.
      return [
        ...new Set(
          [...((await native()).routes.values())].flatMap(route => route.environmentNames)
            .filter(name => /^[A-Z][A-Z0-9_]{0,112}_(?:KEY|TOKEN)$/u.test(name)),
        ),
      ]
    },
    async nativeCodexCatalog(effective, environment) {
      const snapshot = await native(environment)
      return [...snapshot.routes.values()].filter(route => {
        const entry = effective[route.provider.providerId]
        return entry?.wire_api === 'responses' && entry.base_url === route.baseUrl
      }).map(route => route.provider)
    },
    owns: id => input.managed.owns(id) || admitted.has(id),
    async connect(id, model, signal) {
      if (input.managed.owns(id)) return await input.managed.connect(id, model, signal)
      signal.throwIfAborted()
      const snapshot = await native()
      const route = snapshot.routes.get(id)
      if (!route || !route.provider.models.some(item => item.id === model)) throw new Error('MODEL_SERVICE_UNAVAILABLE')
      signal.throwIfAborted()
      return { baseUrl: route.baseUrl, headers: route.headers, protocols: ['openai-responses'], dispose() {} }
    },
  }
}
