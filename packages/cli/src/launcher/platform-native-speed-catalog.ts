import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import type { CodexAppServerRpc } from '../providers/codex-app-server.js'
import { nativeAccountModelCapabilities } from '../providers/native-account-speed.js'

/** Only decorate the native OpenAI entry with its own signed-in runtime catalog. */
export async function platformNativeSpeedCatalog(
  providers: readonly NativeModelProviderCatalogEntry[],
  server: CodexAppServerRpc,
) {
  const native = providers.find(p =>
    p.providerId === 'openai' && (p.pluginId === 'codex' || p.pluginId === 'codex-config')
  )
  if (!native) return providers
  const available = await nativeAccountModelCapabilities(server)
  return providers.map(p =>
    p === native
      ? {
        ...p,
        models: p.models.map(m => ({
          ...m,
          supportsFastMode: available.fast.has(m.id),
          supportsImageInput: available.imageInput.get(m.id),
        })),
      }
      : p
  )
}
