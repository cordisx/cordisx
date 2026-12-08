export function declaredImageSupport(modalities: unknown): boolean | undefined {
  if (
    !Array.isArray(modalities) || !modalities.length
    || !modalities.every(m => m === 'text' || m === 'image' || m === 'audio')
  ) return undefined
  return modalities.includes('image')
}

/** Read a unique visible row from complete, provider-scoped pages of the actual runtime. */
export async function nativeImageSupport(
  query: (params: Readonly<Record<string, unknown>>) => Promise<unknown>,
  providerId: string,
  modelId: string,
): Promise<boolean | undefined> {
  let observed: boolean | undefined, cursor: string | undefined
  const seen = new Set<string>(), names = new Set<string>()
  try {
    for (let page = 0; page < 20; page++) {
      const reply = await query({
        modelProvider: providerId,
        limit: 100,
        includeHidden: false,
        ...(cursor ? { cursor } : {}),
      })
      if (
        !reply || typeof reply !== 'object' || !('data' in reply) || !Array.isArray(reply.data)
        || reply.data.length > 100
      ) return undefined
      for (const item of reply.data) {
        if (!item || typeof item !== 'object') return undefined
        if (item.hidden === true) continue
        if (typeof item.model !== 'string' || !item.model || names.has(item.model)) return undefined
        names.add(item.model)
        if (item.model === modelId) observed = declaredImageSupport(item.inputModalities)
      }
      if (!('nextCursor' in reply) || reply.nextCursor == null) return observed
      if (typeof reply.nextCursor !== 'string' || !reply.nextCursor || seen.has(reply.nextCursor)) return undefined
      cursor = reply.nextCursor
      seen.add(cursor)
    }
  } catch {
    return undefined
  }
  return undefined
}
