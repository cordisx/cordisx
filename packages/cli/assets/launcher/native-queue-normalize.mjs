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
    // These fixed values are added by Desktop after the user submits.
    if (name === 'in_space' || name === 'codex_app_used_dictation') {
      if (value !== 'false') return undefined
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

/** Canonicalize only the native app-context envelope; its contents stay opaque. */
export function nativeQueueCanonicalContext(value) {
  if (value == null || Array.isArray(value) && value.length === 0) value = {}
  if (typeof value !== 'object' || Array.isArray(value)) return undefined
  const names = Object.keys(value).sort()
  if (names.length > 128) return undefined
  let size = 0
  const entries = []
  for (const name of names) {
    const entry = value[name]
    if (
      !name || name.length > 256 || /[\u0000-\u001f\u007f]/u.test(name)
      || entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).sort().join(',') !== 'kind,value'
      || typeof entry.kind !== 'string' || typeof entry.value !== 'string'
    ) return undefined
    size += name.length + entry.kind.length + entry.value.length
    if (size > 1_000_000) return undefined
    entries.push([name, entry.kind, entry.value])
  }
  return JSON.stringify(['cordisx-queue-context-v1', entries])
}
