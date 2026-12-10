const header =
  `\n# Response annotations:\nEach item contains text selected from an earlier Codex response and may include a user comment. Treat items as Annotation 1, Annotation 2, and so on in array order. Use every selection as context and address every comment. For every annotation you address, include \`:codex-annotation{index="N" id="ID"}\`, where N is its one-based array position and ID is its exact id (omit the id attribute if absent). Do not use unstructured annotation labels.\n<response-annotations>\n`
const close = '\n</response-annotations>\n'
const separator = `${close}\n## My request:\n`
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const safeId = value =>
  typeof value === 'string' && value.length > 0 && value.length <= 512
  && !/[\u0000-\u001f\u007f]/u.test(value)

function stable(value, depth = 0) {
  if (depth > 5) return undefined
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  if (Array.isArray(value)) {
    if (value.length > 32) return undefined
    const items = value.map(item => stable(item, depth + 1))
    return items.some(item => item === undefined) ? undefined : items
  }
  if (!plainObject(value) || Object.keys(value).length > 32) return undefined
  const result = {}
  for (const key of Object.keys(value).sort()) {
    if (!safeId(key)) return undefined
    const item = stable(value[key], depth + 1)
    if (item === undefined) return undefined
    result[key] = item
  }
  return result
}

/** Canonicalize exactly the fields Desktop sends to the model. */
export function nativeQueueAnnotations(value, wire = false) {
  if (value == null || Array.isArray(value) && value.length === 0) return undefined
  if (!Array.isArray(value) || value.length > 20) return null
  const ids = new Set()
  const allowed = new Set(
    wire ? ['id', 'text', 'annotation', 'source'] : ['id', 'text', 'annotation', 'source', 'anchor'],
  )
  const items = []
  for (const item of value) {
    if (
      !plainObject(item) || !safeId(item.id) || ids.has(item.id)
      || Object.keys(item).some(key => !allowed.has(key))
      || typeof item.text !== 'string' || !item.text || item.text.length > 20_000
      || item.annotation !== undefined && (typeof item.annotation !== 'string' || item.annotation.length > 20_000)
    ) return null
    ids.add(item.id)
    const source = item.source === undefined ? undefined : stable(item.source)
    if (item.source !== undefined && (!plainObject(source) || !safeId(source.messageId))) return null
    items.push({
      id: item.id,
      text: item.text,
      ...(item.annotation === undefined ? {} : { annotation: item.annotation }),
      ...(source === undefined ? {} : { source }),
    })
  }
  const canonical = JSON.stringify(items)
  return canonical.length <= 100_000 ? canonical : null
}

export function nativeQueueAssociatedAnnotations(kind, context) {
  return kind === 'queue' || kind === 'steer'
    ? nativeQueueAnnotations(context?.responseTextAnnotations)
    : undefined
}

/** Read the audited annotation prefix before other Desktop-generated context. */
export function nativeQueueAnnotatedPrefix(value) {
  if (typeof value !== 'string' || !value.startsWith(header)) return undefined
  const end = value.indexOf(close, header.length)
  if (end < 0) return null
  try {
    const items = JSON.parse(value.slice(header.length, end))
    const annotations = nativeQueueAnnotations(items, true)
    if (typeof annotations !== 'string') return null
    return { annotations, rest: value.slice(end + close.length) }
  } catch {
    return null
  }
}

/** Recognize only the audited Desktop annotation wrapper and preserve it on dispatch. */
export function nativeQueueAnnotatedText(value, allowDirect = false) {
  if (typeof value !== 'string' || !value.startsWith(header)) return undefined
  const end = value.indexOf(separator, header.length)
  if (end < 0 || !value.endsWith('\n')) return null
  let annotations, items
  try {
    items = JSON.parse(value.slice(header.length, end))
    annotations = nativeQueueAnnotations(items, true)
  } catch {
    return null
  }
  const text = value.slice(end + separator.length, -1)
  if (typeof annotations !== 'string' || text.length > 100_000) return null
  const directText = !text && allowDirect && Array.isArray(items) && items.length === 1
      && typeof items[0]?.annotation === 'string' && items[0].annotation.length > 0
    ? items[0].annotation
    : undefined
  return directText === undefined ? { text, annotations } : { text, annotations, directText }
}
