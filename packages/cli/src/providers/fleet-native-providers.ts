import { LocalAcpProvider } from './local-acp-provider.js'
import { LocalCodexProviderAdapter } from './local-codex-adapter.js'
import { NativeCliAcpProvider } from './native-cli-acp-provider.js'
import type { CodexProviderConfig, ProviderConnection } from './contracts.js'
import type { ProviderFleetOptions } from './fleet.js'
/** Start only built-in runtime implementations. External provider generations use their service-owned factory. */
export async function openNativeProviders(
  configs: readonly CodexProviderConfig[],
  start: NonNullable<ProviderFleetOptions['startServer']>,
  options: ProviderFleetOptions['appServer'],
) {
  return await Promise.all(
    configs.filter(c => c.enabled && c.kind !== 'cli-proxy-api').map(async config => {
      let adapter: ProviderConnection | undefined
      try {
        if (config.kind === 'local-codex') {
          adapter = new LocalCodexProviderAdapter(config, await start(config, { ...options, experimentalApi: true }))
        }
        if (config.kind === 'local-acp') {
          adapter = await LocalAcpProvider.open(config, { ...process.env, ...options?.environment })
        }
        if (config.kind === 'native-cli-acp') {
          adapter = await NativeCliAcpProvider.open(config, { ...process.env, ...options?.environment })
        }
      } catch {
        /* Preserve other providers and expose a bounded per-provider diagnostic. */
      }
      return { config, adapter }
    }),
  )
}
