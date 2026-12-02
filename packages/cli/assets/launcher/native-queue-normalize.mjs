/** Shared by the initial native row and the final app-server request. */
export function nativeQueueCanonicalPayload(text, metadata) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 100_000) return undefined
  if (metadata == null) metadata = {}
  if (typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const entries = []
  for (const name of Object.keys(metadata).sort()) {
    const value = metadata[name]
    // Native serialization drops undefined values. Any reserved marker or
    // non-string metadata must not acquire a queue authorization.
    if (value === undefined) continue
    // The current native desktop request builder supplies this fixed value
    // even when it was absent from the original row.
    if (name === 'client_type') {
      if (value !== 'desktop_app') return undefined
      continue
    }
    // Metadata is captured after the user clicks Send. Until the native
    // composer exposes its original metadata at that point, only the fixed
    // source marker is safe to accept; arbitrary fields could carry context
    // that the user never authorized.
    if (name !== 'source' || value !== 'codex') return undefined
    entries.push([name, value])
  }
  entries.push(['client_type', 'desktop_app'])
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  return JSON.stringify(['cordisx-queue-payload-v1', text, entries])
}
