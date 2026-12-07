import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'

/** Image capability metadata does not block a user-requested image attempt. */
export async function nativeImageAttemptAllowed(
  _catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>,
  _selection: Readonly<{ providerId: string; model: string }>,
): Promise<boolean> {
  return true
}

/** Selection and provider availability are checked by the normal send path. */
export function nativeImageSelectionGuard(_options: {
  catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>
  source: (providerId: string) => 'managed' | 'config' | 'remote' | undefined
  refreshRemote?: () => Promise<void>
}) {
  return async (_selection: { providerId: string; model: string }) => true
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
    if (typeof providerId !== 'string') return false
    // Some native requests inherit the model from the thread without exposing
    // it in thread/read. Absence of model metadata must not block an image.
    if (typeof model === 'string' && !await validate({ providerId, model })) return false
    if (!input.threadId) return true
    const after = await readThread(input.threadId)
    return after?.id === input.threadId && after.modelProvider === thread?.modelProvider
      && after.model === thread?.model
  } catch {
    return false
  }
}
