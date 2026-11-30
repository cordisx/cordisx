import type { CordisXExactProviderAdapter } from '../renderer/platform.js'
import type { ProviderAdapterRegistry } from '../renderer/provider-registry.js'
import type { ProviderConnection } from './contracts.js'

export function exactProviderAdapter(
  providerId: string,
  connection: ProviderConnection,
): CordisXExactProviderAdapter {
  return {
    listModels: async () => {
      const result = await connection.listModels()
      return result.ok
        ? {
          ok: true,
          value: {
            contract: 'cordisx.platform-model-page/v1',
            schemaVersion: 1,
            providerIds: [providerId],
            models: result.value,
          },
        }
        : result
    },
    readTask: async input => await connection.readSession(input.session),
    createTask: async (input, fence) => await connection.createSession(input, fence?.isCurrent),
    controlTask: async (input, fence) => await connection.controlSession(input, fence?.isCurrent),
    submitTurn: async (input, fence) => await connection.submitTurn(input, fence?.isCurrent),
    controlTurn: async (input, fence) => await connection.controlTurn(input, fence?.isCurrent),
  }
}

export async function withExactProviderGeneration<Value>(
  registry: ProviderAdapterRegistry<ProviderConnection>,
  providerId: string,
  operation: (adapter: CordisXExactProviderAdapter) => Promise<Value>,
): Promise<Value> {
  const lease = registry.acquire(providerId)
  try {
    return await operation(exactProviderAdapter(providerId, lease.adapter))
  } finally {
    lease.release()
  }
}
