import { asObj, asStr } from './transcript-parser-common.js'

export const MAX_INLINE_COMPACTION_SUMMARY_CHARS = 16_000
export const MAX_RETAINED_EXCERPTS = 10
export const MAX_REPLACEMENT_PREVIEWS = 5
const MAX_EXCERPT_CHARS = 180

export function estimateJsonBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4
  if (depth > 16) return 16
  switch (typeof value) {
    case 'string':
      return Buffer.byteLength(value, 'utf8') + 2
    case 'number':
      return String(value).length
    case 'boolean':
      return value ? 4 : 5
    case 'object': {
      if (Array.isArray(value)) {
        let total = 2
        for (let i = 0; i < value.length; i += 1) {
          total += estimateJsonBytes(value[i], depth + 1) + (i > 0 ? 1 : 0)
        }
        return total
      }
      let total = 2
      let first = true
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue
        if (!first) total += 1
        first = false
        total += Buffer.byteLength(k, 'utf8') + 3 + estimateJsonBytes(v, depth + 1)
      }
      return total
    }
    default:
      return 0
  }
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function sanitizeExcerpt(text: string | undefined, maxChars = MAX_EXCERPT_CHARS): string | undefined {
  if (!text) return undefined
  const singleLine = text.replace(/\s+/gu, ' ').trim()
  if (!singleLine) return undefined
  return singleLine.length <= maxChars ? singleLine : `${singleLine.slice(0, maxChars - 1)}…`
}

export function extractReadableTextFromUnknown(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const part of value) {
      if (typeof part === 'string' && part.trim()) {
        parts.push(part)
        continue
      }
      const obj = asObj(part)
      if (!obj) continue
      const partType = asStr(obj.type)?.toLowerCase()
      if (partType === 'input_image' || partType === 'image') continue
      const text = asStr(obj.text) ?? asStr(obj.message) ?? asStr(obj.content)
      if (text?.trim()) parts.push(text)
    }
    const joined = parts.join(' ').trim()
    return joined || undefined
  }
  const obj = asObj(value)
  if (!obj) return undefined
  return extractReadableTextFromUnknown(obj.text ?? obj.message ?? obj.content ?? obj.body ?? obj.summary ?? obj.output)
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}

export function pushLatestSample(target: string[], line: string | undefined, maxCount: number): void {
  if (!line) return
  target.push(line)
  if (target.length > maxCount) target.shift()
}

function extractRetainedEntryLine(entry: unknown, fallbackLabel?: string): string | undefined {
  const obj = asObj(entry)
  const text = obj
    ? extractReadableTextFromUnknown(obj.text ?? obj.message ?? obj.content ?? obj.body ?? obj.summary ?? obj.output)
    : extractReadableTextFromUnknown(entry)
  const excerpt = sanitizeExcerpt(text)
  if (!excerpt) return undefined
  if (!obj) return `- ${excerpt}`
  const metaParts: string[] = []
  const order = typeof obj.order === 'number' && Number.isFinite(obj.order)
    ? `#${Math.round(obj.order)}`
    : typeof obj.index === 'number' && Number.isFinite(obj.index)
    ? `#${Math.round(obj.index)}`
    : undefined
  if (order) metaParts.push(order)
  const sender = asStr(obj.sender) ?? asStr(obj.from) ?? asStr(obj.role)
  if (sender && !fallbackLabel) metaParts.push(sender)
  const turnId = asStr(obj.turn_id) ?? asStr(obj.root_turn_id)
  if (turnId) metaParts.push(turnId.length > 24 ? `${turnId.slice(0, 23)}…` : turnId)
  const prefix = metaParts.length > 0 ? `[${metaParts.join(' · ')}] ` : ''
  return `- ${prefix}${excerpt}`
}

export function formatIncompleteFlag(value: unknown): string | undefined {
  if (value === undefined || value === null || value === false) return undefined
  if (value === true) return 'true'
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined
    const labels = value
      .slice(0, 5)
      .map(item =>
        sanitizeExcerpt(
          typeof item === 'string' ? item : asStr(asObj(item)?.reason) ?? asStr(asObj(item)?.kind),
          60,
        )
      )
      .filter((item): item is string => Boolean(item))
    return labels.length > 0 ? `${value.length} (${labels.join(', ')})` : String(value.length)
  }
  const obj = asObj(value)
  if (obj) {
    const keys = Object.entries(obj).filter(([, v]) => Boolean(v)).map(([k]) => k)
    return keys.length > 0 ? keys.slice(0, 6).join(', ') : undefined
  }
  const str = asStr(value)
  return str ? sanitizeExcerpt(str, 80) : undefined
}

export function extractRetainedSectionLines(
  heading: string,
  rawList: unknown,
  fallbackLabel?: string,
): readonly string[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  const samples: string[] = []
  for (const item of rawList) {
    pushLatestSample(samples, extractRetainedEntryLine(item, fallbackLabel), MAX_RETAINED_EXCERPTS)
  }
  const header = rawList.length > samples.length
    ? `Count: ${rawList.length} (showing latest ${samples.length})`
    : `Count: ${rawList.length}`
  return [heading, header, ...samples]
}

export function extractLatestTokenUsageLines(rawRecord: unknown): readonly string[] {
  const rec = asObj(rawRecord)
  if (!rec) return []
  const usage = asObj(rec.usage) ?? rec
  const model = asStr(rec.model)
  const input = typeof usage.input_tokens === 'number' && Number.isFinite(usage.input_tokens)
    ? Math.round(usage.input_tokens)
    : undefined
  const cached = typeof usage.cached_input_tokens === 'number' && Number.isFinite(usage.cached_input_tokens)
    ? Math.round(usage.cached_input_tokens)
    : undefined
  const output = typeof usage.output_tokens === 'number' && Number.isFinite(usage.output_tokens)
    ? Math.round(usage.output_tokens)
    : undefined
  const total = typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)
    ? Math.round(usage.total_tokens)
    : undefined
  const lines: string[] = []
  if (model) lines.push(`- Model: ${model}`)
  if (input !== undefined) lines.push(`- Input tokens: ${formatNumber(input)}`)
  if (cached !== undefined) lines.push(`- Cached input tokens: ${formatNumber(cached)}`)
  if (output !== undefined) lines.push(`- Output tokens: ${formatNumber(output)}`)
  if (total !== undefined) lines.push(`- Total tokens: ${formatNumber(total)}`)
  return lines.length > 0 ? ['## Latest Token Usage', ...lines] : []
}
