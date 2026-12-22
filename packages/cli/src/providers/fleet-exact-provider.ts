import type { CordisXTaskReadInput } from '../contracts.js'
import type { CordisXExactProviderAdapter } from '../renderer/platform.js'
import type { ProviderAdapterRegistry } from '../renderer/provider-registry.js'
import type { ProviderConnection } from './contracts.js'

export function extractReadSessionOptions(
  input: Pick<CordisXTaskReadInput, 'limit' | 'beforeCursor'>,
): { readonly limit?: number; readonly beforeCursor?: string } | undefined {
  if (input.limit === undefined && input.beforeCursor === undefined) return undefined
  return {
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.beforeCursor !== undefined ? { beforeCursor: input.beforeCursor } : {}),
  }
}

export async function dispatchProviderTurn(
  connection: ProviderConnection,
  input: Parameters<ProviderConnection['submitTurn']>[0],
  beforeEffect?: () => boolean,
): ReturnType<ProviderConnection['submitTurn']> {
  if (input.files !== undefined && !connection.acceptsTurnFiles) {
    return {
      ok: false,
      error: {
        code: 'adapter-read-only',
        message: 'This provider cannot submit files',
        ...(input.files.items.some(item => item.mediaType.startsWith('image/'))
          ? { fileInput: { kind: 'image', reason: 'unsupported', dispatch: 'not-dispatched' } as const }
          : {}),
      },
    }
  }
  return await connection.submitTurn(input, beforeEffect)
}

export async function dispatchProviderControl(
  connection: ProviderConnection,
  input: Parameters<ProviderConnection['controlTurn']>[0],
  beforeEffect?: () => boolean,
): ReturnType<ProviderConnection['controlTurn']> {
  if (input.action === 'steer' && input.files && !connection.acceptsSteerFiles) {
    return { ok: false, error: { code: 'adapter-read-only', message: 'This provider cannot steer with files' } }
  }
  return await connection.controlTurn(input, beforeEffect)
}

export function exactProviderAdapter(
  providerId: string,
  connection: ProviderConnection,
): CordisXExactProviderAdapter {
  return {
    ...(connection.reviewedExecution ? { reviewedExecution: connection.reviewedExecution.bind(connection) } : {}),
    ...(connection.reviewMcpCatalog ? { reviewMcpCatalog: async () => await connection.reviewMcpCatalog!() } : {}),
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
    readTask: async input => await connection.readSession(input.session, extractReadSessionOptions(input)),
    createTask: async (input, fence) => await connection.createSession(input, fence?.isCurrent),
    controlTask: async (input, fence) =>
      input.action === 'configure-model-v1'
        ? connection.configureModel
          ? await connection.configureModel(input, fence?.isCurrent)
          : { ok: false, error: { code: 'invalid-request', message: 'Unsupported model change' } }
        : await connection.controlSession(input, fence?.isCurrent),
    ...(connection.acceptsTurnFiles ? { acceptsTurnFiles: true } : {}),
    ...(connection.acceptsSteerFiles ? { acceptsSteerFiles: true } : {}),
    submitTurn: async (input, fence) => await dispatchProviderTurn(connection, input, fence?.isCurrent),
    controlTurn: async (input, fence) => await dispatchProviderControl(connection, input, fence?.isCurrent),
  }
}

export async function withExactProviderGeneration<Value>(
  registry: ProviderAdapterRegistry<ProviderConnection>,
  providerId: string,
  operation: (adapter: CordisXExactProviderAdapter) => Promise<Value>,
  expectedGeneration?: string,
): Promise<Value> {
  const lease = registry.acquire(providerId, expectedGeneration)
  try {
    return await operation(exactProviderAdapter(providerId, lease.adapter))
  } finally {
    lease.release()
  }
}
