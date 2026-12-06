import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'

/** Only a current, unambiguous model may authorize an image attempt. */
export async function nativeImageAttemptAllowed(
  catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>,
  selection: Readonly<{ providerId: string; model: string }>,
): Promise<boolean> {
  try {
    const providers = (await catalog()).filter(provider => provider.providerId === selection.providerId)
    // Built-in Codex models can be absent from the managed catalog; this is
    // unknown capability, while native model selection remains independently checked.
    if (providers.length === 0 && selection.providerId === 'openai') return true
    if (providers.length !== 1) return false
    const models = providers[0]!.models.filter(model => model.id === selection.model)
    return models.length === 1 && models[0]!.supportsImageInput !== false
  } catch {
    return false
  }
}

/** Refresh remote capabilities from their pinned owner before authorizing an image. */
export function nativeImageSelectionGuard(options: {
  catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>
  source: (providerId: string) => 'managed' | 'config' | 'remote' | undefined
  refreshRemote?: () => Promise<void>
}) {
  return async (selection: { providerId: string; model: string }) => {
    if (options.source(selection.providerId) === 'remote') {
      if (!options.refreshRemote) return false
      try {
        await options.refreshRemote()
      } catch {
        return false
      }
      if (options.source(selection.providerId) !== 'remote') return false
    }
    return await nativeImageAttemptAllowed(options.catalog, selection)
  }
}

/** Bind an unmarked native turn to an independently read thread before checking its model. */
export async function nativeUnmarkedImageAttemptAllowed(
  readThread: (threadId: string) => Promise<{ id?: string; modelProvider?: string; model?: string } | undefined>,
  catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>,
  input: { threadId?: string; providerId?: string; model?: string },
  validate: (selection: { providerId: string; model: string }) => Promise<boolean> = selection =>
    nativeImageAttemptAllowed(catalog, selection),
): Promise<boolean> {
  try {
    const thread = input.threadId ? await readThread(input.threadId) : undefined
    if (input.threadId && (thread?.id !== input.threadId || !thread.modelProvider)) return false
    if (thread?.modelProvider && input.providerId && thread.modelProvider !== input.providerId) return false
    const providerId = thread?.modelProvider ?? input.providerId
    const model = input.model ?? thread?.model
    if (typeof providerId !== 'string' || typeof model !== 'string') return false
    if (!await validate({ providerId, model })) return false
    if (!input.threadId) return true
    const after = await readThread(input.threadId)
    return after?.id === input.threadId && after.modelProvider === thread?.modelProvider
      && after.model === thread?.model
  } catch {
    return false
  }
}
