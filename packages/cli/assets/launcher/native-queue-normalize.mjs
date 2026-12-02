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
    // The audited Desktop row builder attaches this bounded browser-context
    // setting while handling the user's Send. Bind the exact value to the row
    // so it cannot be substituted in the later native request.
    if (name === 'browser_preview_history_requested') {
      if (!['true', 'thread_attachment'].includes(value)) return undefined
    } else if (name !== 'source' || value !== 'codex') return undefined
    entries.push([name, value])
  }
  entries.push(['client_type', 'desktop_app'])
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  return JSON.stringify(['cordisx-queue-payload-v1', text, entries])
}
