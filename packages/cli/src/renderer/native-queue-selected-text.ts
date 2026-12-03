import { fields, object, str } from './native-queue-visual-target.js'

function location(value: unknown): value is { line: number; character: number } {
  return object(value) && fields(value, ['line', 'character'])
    && typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line >= 0
    && value.line < Number.MAX_SAFE_INTEGER
    && typeof value.character === 'number' && Number.isSafeInteger(value.character) && value.character >= 0
}

/** Desktop puts plain selections and annotated file ranges after browser comments. */
export function nativeSelectedTextHeader(value: unknown): string | null {
  if (value == null || Array.isArray(value) && !value.length) return ''
  if (!Array.isArray(value) || value.length > 16) return null
  const ids = new Set<string>()
  let header = '\n# Selected text:\n'
  for (const [index, item] of value.entries()) {
    if (
      !object(item) || !fields(item, ['id', 'text', 'source']) || !str(item.id, 512) || !item.id
      || ids.has(item.id) || !str(item.text, 20_000) || !item.text
    ) return null
    ids.add(item.id)
    let selection: string | object = item.text
    const source = item.source
    if (source != null) {
      if (
        !object(source) || !fields(source, ['kind', 'hostId', 'path', 'range', 'annotation']) || source.kind !== 'file'
        || !str(source.path, 4096) || !source.path || (source.hostId != null && !str(source.hostId, 512))
        || (source.annotation !== undefined && !str(source.annotation, 20_000))
        || !object(source.range) || !fields(source.range, ['start', 'end'])
      ) return null
      const { start, end } = source.range
      if (
        !location(start) || !location(end) || end.line < start.line
        || end.line === start.line && end.character <= start.character
      ) return null
      selection = {
        path: source.path,
        startLine: start.line + 1,
        endLine: end.line + Number(end.character !== 0),
        text: item.text,
        annotation: source.annotation,
      }
    }
    const title = `\n## Selection ${index + 1}`
    if (
      typeof selection === 'string' && selection.trim() === selection && !selection.includes('## My request')
      && !/^#/mu.test(selection)
    ) {
      header += `${title}\n${selection}\n`
    } else {
      const json = JSON.stringify(selection).replaceAll('#', '\\u0023')
      header += `${title} (${typeof selection === 'string' ? 'text' : 'file'})\n${json}\n`
    }
  }
  return header
}
