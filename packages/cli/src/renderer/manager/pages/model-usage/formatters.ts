export function formatCompactTokens(value: number): string {
  const n = Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/u, '')}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 1 : 2).replace(/\.?0+$/u, '')}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/u, '')}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2).replace(/\.?0+$/u, '')}K`
  return String(n)
}

export function formatExactTokens(value: number, locale: string): string {
  const n = Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  try {
    return new Intl.NumberFormat(locale).format(n)
  } catch {
    return n.toLocaleString('en-US')
  }
}

export function formatPercent(ratio: number, digits = 1): string {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0
  if (clamped === 0) return '0%'
  if (clamped < 0.001) return '<0.1%'
  const pct = clamped * 100
  return `${pct >= 99.95 ? '100' : pct.toFixed(digits).replace(/\.0+$/u, '')}%`
}

export function formatShortDate(isoDate: string): string {
  const parts = isoDate.split('-')
  if (parts.length === 3) return `${parts[1]}-${parts[2]}`
  return isoDate
}

export function formatRelativeActivity(isoTimestamp: string, locale: string, nowMs = Date.now()): string {
  const parsed = Date.parse(isoTimestamp)
  if (!Number.isFinite(parsed)) return isoTimestamp
  const zh = locale.toLowerCase().startsWith('zh')
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000))
  if (diffSec < 60) return zh ? '刚刚' : 'Just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return zh ? `${diffHr} 小时前` : `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 14) return zh ? `${diffDay} 天前` : `${diffDay}d ago`
  return formatShortDate(new Date(parsed).toISOString().slice(0, 10))
}

const OPAQUE_GATEWAY_SEGMENT_RE = /^(?:[a-z0-9._-]+::)?fm-[0-9a-f]{8,}$/iu

export interface FormattedModelName {
  readonly name: string
  readonly qualifier?: string
}

/**
 * Formats long gateway/FakeModel slugs (e.g.
 * `fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/gpt-6.1-terra` or
 * `fm-aiden::fm-1dfff787.../aiden/aiden-fengzili-4188/gpt-6.1-sol`) into a crisp
 * primary model name plus a concise human-readable qualifier while preserving the
 * raw model ID for exact filtering and hover tooltips.
 */
export function formatDisplayModelName(rawModel: string): FormattedModelName {
  const trimmed = rawModel.trim()
  if (!trimmed) return { name: 'unknown' }
  if (!trimmed.includes('/')) {
    const colonIdx = trimmed.indexOf('::')
    if (colonIdx > 0 && colonIdx < trimmed.length - 2) {
      return {
        name: trimmed.slice(colonIdx + 2),
        qualifier: trimmed.slice(0, colonIdx),
      }
    }
    return { name: trimmed }
  }
  const segments = trimmed.split('/').map(s => s.trim()).filter(Boolean)
  if (segments.length <= 1) return { name: segments[0] ?? trimmed }
  const name = segments.at(-1)!
  const meaningfulPrefix = segments.slice(0, -1).filter(seg => !OPAQUE_GATEWAY_SEGMENT_RE.test(seg))
  // Collapse redundant leading vendor segment when the next segment already starts with it
  // (e.g. `['aiden', 'aiden-local-fakemodel-admin']` -> `aiden-local-fakemodel-admin`).
  const compactPrefix = meaningfulPrefix.length >= 2
      && meaningfulPrefix[1]!.toLowerCase().startsWith(`${meaningfulPrefix[0]!.toLowerCase()}-`)
    ? meaningfulPrefix.slice(1)
    : meaningfulPrefix
  const qualifier = compactPrefix.join(' / ')
  return qualifier ? { name, qualifier } : { name }
}

export function buildModelOptionLabels(models: readonly string[]): ReadonlyMap<string, string> {
  const parsed = models.map(raw => ({ raw, formatted: formatDisplayModelName(raw) }))
  const nameCounts = new Map<string, number>()
  for (const entry of parsed) {
    nameCounts.set(entry.formatted.name, (nameCounts.get(entry.formatted.name) ?? 0) + 1)
  }
  const labels = new Map<string, string>()
  for (const { raw, formatted } of parsed) {
    const duplicate = (nameCounts.get(formatted.name) ?? 0) > 1
    labels.set(
      raw,
      duplicate && formatted.qualifier ? `${formatted.name} (${formatted.qualifier})` : formatted.name,
    )
  }
  return labels
}
